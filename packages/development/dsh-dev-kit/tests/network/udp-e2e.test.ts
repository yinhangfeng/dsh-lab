import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerSession, type PeerSessionEvent } from '../../src/network/peer-session.js'
import { decodeWireFrame } from '../../src/network/protocol.js'
import { classifyUdpEndpoint, UdpTransport } from '../../src/network/udp.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('real local UDP peer session e2e', () => {
  it('completes the handshake, opens a stream and echoes data over real UDP datagrams', async () => {
    const identityA = generateIdentity()
    const identityB = generateIdentity()
    let sessionA: PeerSession | undefined
    let sessionB: PeerSession | undefined
    const eventsA: PeerSessionEvent[] = []

    const transportA = new UdpTransport({
      localNodeId: identityA.nodeId,
      networkId: 'd'.repeat(32),
      identity: identityA,
      onFrame: (message, endpoint) => {
        const frame = decodeWireFrame(message)
        if (frame !== undefined) sessionA?.handleRaw(frame, { kind: 'udp', endpoint })
      },
      log: () => undefined,
    })
    const transportB = new UdpTransport({
      localNodeId: identityB.nodeId,
      networkId: 'd'.repeat(32),
      identity: identityB,
      onFrame: (message, endpoint) => {
        const frame = decodeWireFrame(message)
        if (frame !== undefined) sessionB?.handleRaw(frame, { kind: 'udp', endpoint })
      },
      log: () => undefined,
    })
    cleanups.push(() => transportA.close())
    cleanups.push(() => transportB.close())
    await transportA.start()
    await transportB.start()
    const portA = (transportA as unknown as { port4: number }).port4
    const portB = (transportB as unknown as { port4: number }).port4

    const makeSession = (
      local: typeof identityA,
      remote: typeof identityA,
      transport: UdpTransport,
      events?: PeerSessionEvent[],
    ) =>
      new PeerSession({
        local,
        networkId: 'd'.repeat(32),
        peer: { nodeId: remote.nodeId, publicKeyHex: remote.publicKeyHex, displayName: 'peer' },
        sendGateway: () => false,
        sendUdp: (frame, endpoint) => transport.send(frame, endpoint),
        isGatewayReady: () => false,
        verifyPeerKey: () => true,
        classifyUdp: (endpoint) => classifyUdpEndpoint(endpoint.host, []),
        onOpenStream: (kind, stream) => {
          if (kind !== 'exec') return false
          stream.onData((chunk) => stream.write(chunk))
          stream.onEnd(() => stream.end())
          return true
        },
        onEvent: (event) => events?.push(event),
        log: () => undefined,
      })

    sessionA = makeSession(identityA, identityB, transportA, eventsA)
    sessionB = makeSession(identityB, identityA, transportB)
    cleanups.push(() => sessionA?.close(false))
    cleanups.push(() => sessionB?.close(false))
    sessionA.setUdpEndpoints([{ host: '127.0.0.1', port: portB }])
    sessionB.setUdpEndpoints([{ host: '127.0.0.1', port: portA }])

    sessionA.start()
    await vi.waitFor(
      () => {
        expect(sessionA?.isOpen).toBe(true)
        expect(sessionB?.isOpen).toBe(true)
      },
      { timeout: 5_000, interval: 50 },
    )
    expect(sessionA.transport).toBe('lan')
    expect(sessionB.transport).toBe('lan')
    expect(eventsA.some((event) => event.type === 'open' && event.path === 'lan')).toBe(true)

    const stream = await sessionA.openStream('exec', 3_000)
    const echoed: Buffer[] = []
    stream.onData((chunk) => echoed.push(chunk))
    stream.write('real-udp-echo')
    await vi.waitFor(() => expect(Buffer.concat(echoed).toString('utf8')).toBe('real-udp-echo'))
    stream.end()
    await vi.waitFor(() => expect(stream.isClosed).toBe(true))
  })
})
