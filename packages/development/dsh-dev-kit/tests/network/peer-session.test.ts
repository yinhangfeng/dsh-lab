import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerSession, type PeerSessionEvent } from '../../src/network/peer-session.js'
import {
  ACK_FLAG_SACK,
  ARQ_RTO_MS,
  ARQ_WINDOW_INITIAL_PACKETS,
  MAX_UDP_FRAME_BYTES,
  MUX_HEADER_BYTES,
  MuxType,
  PEER_UDP_DEMOTE_MS,
  RELAY_STREAM_DATA_CHUNK,
  UDP_STREAM_DATA_CHUNK,
  WireType,
  decodeWireFrame,
  encodeMuxFrame,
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
    const heldAcks: Buffer[] = []
    let holdAcks = false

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
            if (holdAcks && decoded.type === WireType.ACK) {
              heldAcks.push(Buffer.from(frame))
              return true
            }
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
    holdAcks = true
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

    // New writes during pending use the safe UDP chunk size while still going over relay.
    const beforePendingWrite = gatewayFromA.length
    await stream.writeAsync(Buffer.alloc(3_000, 8))
    const pendingDataPayloads = gatewayFromA
      .slice(beforePendingWrite)
      .map((frame) => decodeWireFrame(frame))
      .filter((frame): frame is NonNullable<typeof frame> => frame?.type === WireType.DATA)
      .map((frame) => frame.payload.length - 16)
    expect(pendingDataPayloads.length).toBeGreaterThan(0)
    expect(Math.max(...pendingDataPayloads)).toBeLessThanOrEqual(UDP_STREAM_DATA_CHUNK + MUX_HEADER_BYTES)
    expect(udpFromA).toHaveLength(0)

    // ACK-driven drain alone applies the pending path; no manual resendUnacked() is needed.
    ;(sessionB as unknown as { sendAckNow(): void }).sendAckNow()
    for (const frame of heldAcks.splice(0)) {
      const decoded = decodeWireFrame(frame)
      if (decoded !== undefined) sessionA.handleRaw(decoded, { kind: 'gateway' })
    }
    expect((sessionA as unknown as { path: string }).path).toBe('lan')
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

  it('demotes a blackholed UDP path to relay and retransmits in-flight stream bytes without loss or duplicates', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let clock = 1_000
    let udpBlocked = false
    const endpointA: UdpEndpoint = { host: '192.168.1.10', port: 4100 }
    const endpointB: UdpEndpoint = { host: '192.168.1.11', port: 4200 }
    let sessionA!: PeerSession
    let sessionB!: PeerSession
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
          if (side === 'A') sessionB.handleRaw(decoded, { kind: 'gateway' })
          else sessionA.handleRaw(decoded, { kind: 'gateway' })
          return true
        },
        sendUdp: (frame) => {
          if (udpBlocked) return true
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A') sessionB.handleRaw(decoded, { kind: 'udp', endpoint: endpointA })
          else sessionA.handleRaw(decoded, { kind: 'udp', endpoint: endpointB })
          return true
        },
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

    ;(sessionA as unknown as { markUdpSeen(endpoint: UdpEndpoint): void }).markUdpSeen(endpointB)
    const outbound = await sessionA.openStream('rpc', 1000)
    const inbound = await incoming
    expect((sessionA as unknown as { path: string }).path).toBe('lan')
    expect((sessionB as unknown as { path: string }).path).toBe('lan')
    const received: Buffer[] = []
    let remoteEnded = false
    inbound.onData((chunk) => received.push(Buffer.from(chunk)))
    inbound.onEnd(() => {
      remoteEnded = true
    })

    const payload = Buffer.alloc(64 * 1024, 5)
    udpBlocked = true
    await outbound.writeAsync(payload)
    outbound.end()
    expect(received).toHaveLength(0)
    expect((sessionA as unknown as { unacked: Map<number, unknown> }).unacked.size).toBeGreaterThan(0)

    clock += PEER_UDP_DEMOTE_MS + 1
    ;(sessionA as unknown as { tick(): void }).tick()
    expect((sessionA as unknown as { path: string }).path).toBe('relay')
    expect(received.length).toBeGreaterThan(0)
    ;(sessionB as unknown as { tick(): void }).tick()
    expect((sessionB as unknown as { path: string }).path).toBe('relay')
    ;(sessionB as unknown as { sendAckNow(): void }).sendAckNow()
    expect(Buffer.concat(received).equals(payload)).toBe(true)
    expect(remoteEnded).toBe(true)
    expect((sessionA as unknown as { unacked: Map<number, unknown> }).unacked.size).toBe(0)
  })

  it('blocks writeAsync above the outbound high-water mark and resumes once ACKs drain below low water', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    let deliverToB = true

    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
          if (side === 'A') {
            if (deliverToB) sessionB.handleRaw(decoded, { kind: 'gateway' })
          } else if (decoded.type !== WireType.ACK) {
            sessionA.handleRaw(decoded, { kind: 'gateway' })
          }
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
    const outbound = await sessionA.openStream('rpc', 1000)
    deliverToB = false

    const internal = sessionA as unknown as {
      unacked: Map<number, unknown>
      outQueueBytes: number
      handleAck(ack: number, payload?: Buffer, flags?: number): void
    }
    internal.unacked.clear()
    let settled = false
    const writing = outbound.writeAsync(Buffer.alloc(2_100_000, 3)).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(internal.unacked.size).toBe(ARQ_WINDOW_INITIAL_PACKETS)
    expect(internal.outQueueBytes).toBeGreaterThan(1024 * 1024)
    const queuedBeforeAck = internal.outQueueBytes

    internal.handleAck(3)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(internal.outQueueBytes).toBeLessThan(queuedBeforeAck)
    expect(internal.outQueueBytes).toBeGreaterThan(512 * 1024)

    internal.handleAck(67)
    await writing
    expect(settled).toBe(true)
    expect(internal.outQueueBytes).toBeLessThanOrEqual(512 * 1024)
  })

  it('handles ARQ sequence wrap during ACK processing and receive reordering', () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    const received: Buffer[] = []
    const session = new PeerSession({
      local: identityA,
      networkId: 'a'.repeat(32),
      peer: { nodeId: identityB.nodeId, publicKeyHex: identityB.publicKeyHex, displayName: 'peer' },
      sendGateway: () => false,
      sendUdp: () => false,
      isGatewayReady: () => false,
      verifyPeerKey: () => true,
      classifyUdp: () => 'lan',
      onOpenStream: (_kind, stream) => {
        stream.onData((chunk) => received.push(Buffer.from(chunk)))
        return true
      },
      onEvent: () => undefined,
      log: () => undefined,
    })
    cleanups.push(() => session.close(false))
    const internal = session as unknown as {
      unacked: Map<
        number,
        { dataSeq: number; payload: Buffer; firstSentAt: number; lastSentAt: number; rto: number; tries: number }
      >
      recvNextDataSeq: number
      recvBuffer: Map<number, Buffer>
      handleAck(ack: number, payload?: Buffer, flags?: number): void
      handleData(dataSeq: number, muxPayload: Buffer): void
    }
    const packet = (dataSeq: number) => ({
      dataSeq,
      payload: Buffer.alloc(0),
      firstSentAt: 0,
      lastSentAt: 0,
      rto: ARQ_RTO_MS,
      tries: 1,
    })
    internal.unacked.set(0xffffffff, packet(0xffffffff))
    internal.unacked.set(1, packet(1))
    internal.handleAck(2)
    expect(internal.unacked.size).toBe(0)

    internal.recvNextDataSeq = 0xffffffff
    internal.handleData(1, encodeMuxFrame(MuxType.DATA, 9, Buffer.from('late')))
    expect(internal.recvBuffer.has(1)).toBe(true)
    internal.handleData(0xffffffff, encodeMuxFrame(MuxType.OPEN, 9, Buffer.from(JSON.stringify({ kind: 'rpc' }))))
    expect(internal.recvNextDataSeq).toBe(2)
    expect(Buffer.concat(received).toString()).toBe('late')
  })

  it('preserves stream id odd/even parity across 32-bit wrap', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let sessionA!: PeerSession
    let sessionB!: PeerSession
    const create = (local: typeof identityA, remote: typeof identityA, side: 'A' | 'B') =>
      new PeerSession({
        local,
        networkId: 'a'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: (frame) => {
          const decoded = decodeWireFrame(frame)
          if (decoded === undefined) return false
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
    await sessionA.openStream('rpc', 1000)
    const internal = sessionA as unknown as { nextStreamId: number }
    const odd = internal.nextStreamId % 2 === 1
    internal.nextStreamId = odd ? 0xffffffff : 0xfffffffe
    await sessionA.openStream('rpc', 1000)
    expect(internal.nextStreamId).toBe(odd ? 1 : 2)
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
