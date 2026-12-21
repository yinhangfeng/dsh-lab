import { afterEach, describe, expect, it } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerSession, type PeerSessionEvent } from '../../src/network/peer-session.js'
import { decodeWireFrame } from '../../src/network/protocol.js'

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
})
