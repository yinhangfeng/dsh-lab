import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerSession, type PeerSessionEvent } from '../../src/network/peer-session.js'
import {
  ACK_FLAG_SACK,
  ARQ_RTO_MS,
  ARQ_WINDOW_INITIAL_PACKETS,
  MAX_UDP_FRAME_BYTES,
  MUX_HEADER_BYTES,
  RELAY_STREAM_DATA_CHUNK,
  UDP_STREAM_DATA_CHUNK,
  WireType,
  decodeWireFrame,
  type UdpEndpoint,
} from '../../src/network/protocol.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

describe('PeerSession peer restart recovery', () => {
  it('replaces the open session in place without emitting close or leaking a stale error', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let clock = 1_000
    const eventsA: PeerSessionEvent[] = []
    const eventsB2: PeerSessionEvent[] = []
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    let currentB: PeerSession | undefined
    let sessionB2: PeerSession | undefined

    const create = (
      local: typeof identityA,
      remote: typeof identityA,
      sink: (frame: Buffer) => PeerSession | undefined,
      events: PeerSessionEvent[],
    ) =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        now: () => clock,
        sendGateway: (frame) => {
          const target = sink(frame)
          if (target === undefined) return false
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          target.handleRaw(decoded, { kind: 'gateway' })
          return true
        },
        sendUdp: () => false,
        isGatewayReady: () => true,
        verifyPeerKey: () => true,
        classifyUdp: () => 'lan',
        onOpenStream: () => true,
        onEvent: (event) => events.push(event),
        log: () => undefined,
      })

    sessionA = create(identityA, identityB, () => currentB, eventsA)
    sessionB = create(identityB, identityA, () => sessionA, [])
    currentB = sessionB
    cleanups.push(() => sessionA.close(false))
    cleanups.push(() => sessionB.close(false))

    sessionA.start()
    expect(sessionA.status).toBe('open')
    expect(sessionB.status).toBe('open')
    expect(eventsA.filter((event) => event.type === 'open')).toHaveLength(1)
    expect(eventsA.filter((event) => event.type === 'close')).toHaveLength(0)

    const oldStream = await sessionA.openStream('rpc', 500)
    let oldError: Error | undefined
    oldStream.onClose((error) => {
      oldError = error
    })

    clock += 1_000
    sessionB2 = create(identityB, identityA, () => sessionA, eventsB2)
    currentB = sessionB2
    cleanups.push(() => sessionB2?.close(false))
    sessionB2.start()

    expect(sessionA.status).toBe('open')
    expect(sessionB2.status).toBe('open')
    expect(eventsA.filter((event) => event.type === 'open')).toHaveLength(2)
    expect(eventsA.filter((event) => event.type === 'close')).toHaveLength(0)
    expect(eventsB2.filter((event) => event.type === 'open')).toHaveLength(1)
    expect(sessionA.lastFailure).toBeUndefined()
    expect(sessionB2.lastFailure).toBeUndefined()
    expect(oldStream.isClosed).toBe(true)
    expect(oldError?.message).toBe('replaced-by-peer')

    const freshStream = await sessionA.openStream('rpc', 500)
    expect(freshStream.isClosed).toBe(false)
  })

  it('retries dropped handshake/OPEN frames over ARQ and rejects a rejected stream with a single RST', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let dropHellos = 1
    let dropOpenData = 1
    let acceptIncoming = true
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    const framesFromB: Buffer[] = []

    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A') {
            if (decoded.type === WireType.HELLO && dropHellos > 0) {
              dropHellos--
              return true
            }
            if (decoded.type === WireType.DATA && dropOpenData > 0) {
              dropOpenData--
              return true
            }
            sessionB.handleRaw(decoded, { kind: 'gateway' })
          } else {
            framesFromB.push(frame)
            sessionA.handleRaw(decoded, { kind: 'gateway' })
          }
          return true
        },
        sendUdp: () => false,
        isGatewayReady: () => true,
        verifyPeerKey: () => true,
        classifyUdp: () => 'lan',
        onOpenStream: () => acceptIncoming,
        onEvent: () => undefined,
        log: () => undefined,
      })

    sessionA = create(identityA, identityB, 'A')
    sessionB = create(identityB, identityA, 'B')
    cleanups.push(() => sessionA.close(false))
    cleanups.push(() => sessionB.close(false))

    sessionA.start()
    expect(sessionA.status).toBe('connecting')
    await vi.waitFor(() => expect(sessionA.status).toBe('open'), { timeout: 2_500, interval: 50 })
    expect(sessionB.status).toBe('open')

    const opened = await sessionA.openStream('rpc', 3_000)
    expect(opened.isClosed).toBe(false)

    acceptIncoming = false
    const framesBefore = framesFromB.length
    const rejected = sessionA.openStream('rpc', 3_000)
    await expect(rejected).rejects.toThrow('stream-reset')
    const dataFramesFromB = framesFromB
      .slice(framesBefore)
      .filter((frame) => decodeWireFrame(frame)?.type === WireType.DATA)
    expect(dataFramesFromB).toHaveLength(1)
  })

  it('clears opening waiters and streams when closing during an open handshake', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    let dropData = true

    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A' && dropData && decoded.type === WireType.DATA) return true
          if (side === 'A') sessionB.handleRaw(decoded, { kind: 'gateway' })
          else sessionA.handleRaw(decoded, { kind: 'gateway' })
          return true
        },
        sendUdp: () => false,
        isGatewayReady: () => true,
        verifyPeerKey: () => true,
        classifyUdp: () => 'lan',
        onOpenStream: () => true,
        onEvent: () => undefined,
        log: () => undefined,
      })

    sessionA = create(identityA, identityB, 'A')
    sessionB = create(identityB, identityA, 'B')
    cleanups.push(() => sessionA.close(false))
    cleanups.push(() => sessionB.close(false))
    sessionA.start()
    expect(sessionA.status).toBe('open')

    const pending = sessionA.openStream('rpc', 5_000)
    sessionA.close(false, 'bye')
    await expect(pending).rejects.toThrow()
    expect((sessionA as unknown as { streams: Map<number, unknown> }).streams.size).toBe(0)
    expect((sessionA as unknown as { opening: Map<number, unknown> }).opening.size).toBe(0)
    dropData = false
  })
})

describe('PeerSession binary transport, jumbo relay and SACK ARQ', () => {
  it('uses 16KiB chunks on relay, holds pending direct-path switches, and chunks 1120B on UDP', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    const endpoints: UdpEndpoint = { host: '192.168.1.9', port: 4000 }
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    const gatewayFromA: Buffer[] = []
    const gatewayFromB: Buffer[] = []
    const udpFromA: Buffer[] = []

    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A') {
            gatewayFromA.push(Buffer.from(frame))
            sessionB.handleRaw(decoded, { kind: 'gateway' })
          } else {
            gatewayFromB.push(Buffer.from(frame))
            sessionA.handleRaw(decoded, { kind: 'gateway' })
          }
          return true
        },
        sendUdp: (frame) => {
          if (side === 'A') udpFromA.push(Buffer.from(frame))
          return true
        },
        isGatewayReady: () => true,
        verifyPeerKey: () => true,
        classifyUdp: () => 'lan',
        onOpenStream: () => true,
        onEvent: () => undefined,
        log: () => undefined,
      })

    sessionA = create(identityA, identityB, 'A')
    sessionB = create(identityB, identityA, 'B')
    cleanups.push(() => sessionA.close(false))
    cleanups.push(() => sessionB.close(false))
    sessionA.start()
    expect(sessionA.status).toBe('open')
    expect((sessionA as unknown as { path: string }).path).toBe('relay')
    expect((sessionA as unknown as { cwnd: number }).cwnd).toBe(ARQ_WINDOW_INITIAL_PACKETS)

    const stream = await sessionA.openStream('rpc', 1000)
    const beforeJumbo = gatewayFromA.length
    await stream.writeAsync(Buffer.alloc(40_000, 7))

    const jumboFrames = gatewayFromA
      .slice(beforeJumbo)
      .map((frame) => decodeWireFrame(frame))
      .filter((frame): frame is NonNullable<typeof frame> => frame?.type === WireType.DATA)
    expect(jumboFrames.length).toBeGreaterThanOrEqual(3)
    const jumboPayloads = jumboFrames.map((frame) => frame.payload.length - 16)
    expect(Math.max(...jumboPayloads)).toBeLessThanOrEqual(RELAY_STREAM_DATA_CHUNK + MUX_HEADER_BYTES)
    expect(Math.max(...jumboPayloads)).toBeGreaterThan(UDP_STREAM_DATA_CHUNK + MUX_HEADER_BYTES)

    // UDP is observed while jumbo frames are still unacked: defer the switch instead of sending jumbo to UDP.
    ;(sessionA as unknown as { markUdpSeen(endpoint: UdpEndpoint): void }).markUdpSeen(endpoints)
    expect((sessionA as unknown as { path: string }).path).toBe('relay')
    expect((sessionA as unknown as { pendingDirectPath?: string }).pendingDirectPath).toBe('lan')
    ;(sessionA as unknown as { resendUnacked(): void }).resendUnacked()
    expect(udpFromA).toHaveLength(0)

    // Once the jumbo frames drain via ACKs, the pending direct path applies.
    await vi.waitFor(() => expect((sessionA as unknown as { path: string }).path).toBe('lan'), {
      timeout: 1_500,
      interval: 20,
    })
    expect((sessionA as unknown as { pendingDirectPath?: string }).pendingDirectPath).toBeUndefined()

    udpFromA.length = 0
    await stream.writeAsync(Buffer.alloc(40_000, 9))
    expect(udpFromA.length).toBeGreaterThan(0)
    const udpFrames = udpFromA.map((frame) => decodeWireFrame(frame)).filter((frame) => frame !== undefined)
    expect(udpFrames.every((frame) => frame.raw.length <= MAX_UDP_FRAME_BYTES)).toBe(true)
    const udpPayloads = udpFrames
      .filter((frame) => frame.type === WireType.DATA)
      .map((frame) => frame.payload.length - 16)
    expect(Math.max(...udpPayloads)).toBeLessThanOrEqual(UDP_STREAM_DATA_CHUNK + MUX_HEADER_BYTES)
  })

  it('recovers holes with SACK bitmap ACKs and retransmits only the missing packet', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let clock = 1_000
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    let dropNextData = false
    let dropped = 0
    const framesFromB: Buffer[] = []
    let incomingResolve!: (stream: import('../../src/network/peer-stream.js').PeerStream) => void
    const incoming = new Promise<import('../../src/network/peer-stream.js').PeerStream>((resolve) => {
      incomingResolve = resolve
    })

    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        now: () => clock,
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A') {
            if (dropNextData && decoded.type === WireType.DATA) {
              dropNextData = false
              dropped += 1
              return true
            }
            sessionB.handleRaw(decoded, { kind: 'gateway' })
          } else {
            framesFromB.push(Buffer.from(frame))
            sessionA.handleRaw(decoded, { kind: 'gateway' })
          }
          return true
        },
        sendUdp: () => false,
        isGatewayReady: () => true,
        verifyPeerKey: () => true,
        classifyUdp: () => 'lan',
        onOpenStream: (_kind, stream) => {
          incomingResolve(stream)
          return true
        },
        onEvent: () => undefined,
        log: () => undefined,
      })

    sessionA = create(identityA, identityB, 'A')
    sessionB = create(identityB, identityA, 'B')
    cleanups.push(() => sessionA.close(false))
    cleanups.push(() => sessionB.close(false))
    sessionA.start()
    expect(sessionA.status).toBe('open')

    const outbound = await sessionA.openStream('rpc', 1000)
    const inbound = await incoming
    const collected = inbound.collect({ maxBytes: 1024, timeoutMs: 2_000 })

    const parts = [Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3)]
    dropNextData = true
    for (const part of parts) await outbound.writeAsync(part)
    outbound.end()
    expect(dropped).toBe(1)

    await vi.waitFor(
      () =>
        expect(
          framesFromB.some((frame) => {
            const header = decodeWireFrame(frame)
            return header?.type === WireType.ACK && (header.flags & ACK_FLAG_SACK) !== 0
          }),
        ).toBe(true),
      { timeout: 1_000, interval: 10 },
    )
    const sackFrame = framesFromB
      .map((frame) => decodeWireFrame(frame))
      .find((frame) => frame?.type === WireType.ACK && (frame.flags & ACK_FLAG_SACK) !== 0)
    expect(sackFrame?.payload.length).toBeGreaterThanOrEqual(32)

    // SACK acknowledges the three out-of-order packets; only the dropped hole stays unacked.
    await vi.waitFor(() => expect((sessionA as unknown as { unacked: Map<number, unknown> }).unacked.size).toBe(1), {
      timeout: 1_000,
      interval: 10,
    })

    clock += ARQ_RTO_MS + 1_000
    const received = await collected
    expect(received.equals(Buffer.concat(parts))).toBe(true)
    expect(dropped).toBe(1)
    await vi.waitFor(() => expect((sessionA as unknown as { unacked: Map<number, unknown> }).unacked.size).toBe(0), {
      timeout: 1_000,
      interval: 10,
    })
  })
})
