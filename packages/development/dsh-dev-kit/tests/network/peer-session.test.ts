import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerSession, type PeerSessionEvent } from '../../src/network/peer-session.js'
import { decodeWireFrame, WireType } from '../../src/network/protocol.js'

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
