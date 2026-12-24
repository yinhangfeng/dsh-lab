import { describe, expect, it, vi } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerEngine, type EnginePeerRuntime } from '../../src/network/engine.js'
import type { GatewayServer } from '../../src/network/gateway.js'
import type { PeerSession, PeerSessionEvent } from '../../src/network/peer-session.js'
import type { PeerPresence } from '../../src/network/protocol.js'
import { NETWORK_PROTOCOL_VERSION, type NetworkConfig } from '../../src/network/types.js'

interface FakeSocket {
  open: boolean
  sent: string[]
  binaries: Buffer[]
  destroyed: number
  sendText(text: string): void
  sendBinary(frame: Buffer): boolean
  destroy(): void
  ping(): void
}

function fakeSocket(open = true): FakeSocket {
  return {
    open,
    sent: [],
    binaries: [],
    destroyed: 0,
    sendText(text) {
      this.sent.push(text)
    },
    sendBinary(frame) {
      this.binaries.push(Buffer.from(frame))
      return true
    },
    destroy() {
      this.destroyed += 1
      this.open = false
    },
    ping() {},
  }
}

interface Internals {
  started: boolean
  clientState: string
  clientLastError: string | null
  fatalClientError: string | null
  gatewayWs: unknown
  members: Map<string, unknown>
  presenceByNode: Map<string, PeerPresence>
  desiredPeers: Map<string, PeerPresence>
  sessions: Map<string, PeerSession>
  waiters: Map<string, unknown[]>
  peerRuntime: Map<string, EnginePeerRuntime>
  mismatchByNode: Map<string, unknown>
  trustPins: Map<string, unknown>
  handleGatewayMessage(ws: unknown, message: Record<string, unknown>): void
  handleChallenge(ws: unknown, message: Record<string, unknown>): void
  handleWelcome(message: Record<string, unknown>): void
  handleClientStateMessage(message: Record<string, unknown>): void
  handlePresenceMessage(message: Record<string, unknown>): void
  buildPresence(): PeerPresence
  ensureSession(nodeId: string, timeoutMs?: number): Promise<PeerSession>
}

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    displayName: 'test-node',
    description: '',
    role: 'member',
    gatewayUrl: 'http://127.0.0.1:39871',
    networkId: 'a'.repeat(32),
    joinKey: 'B'.repeat(43),
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
    ...overrides,
  }
}

function createEngine(options: { config?: Partial<NetworkConfig>; gateway?: unknown } = {}) {
  const identity = generateIdentity()
  const onPeersChanged = vi.fn()
  const engine = new PeerEngine({
    config: config(options.config),
    identity,
    store: { listTrustPins: () => [], setTrustPin: async () => {} } as never,
    pluginVersion: '0.4.4',
    ...(options.gateway === undefined ? {} : { gateway: options.gateway as GatewayServer }),
    getWorkspaces: () => [],
    onRpcStream: () => false,
    onExecStream: () => false,
    onPeersChanged,
  })
  return { engine, identity, internals: engine as unknown as Internals, onPeersChanged }
}

describe('PeerEngine start guards', () => {
  it('reports an incomplete network instead of starting', async () => {
    const disabled = createEngine({ config: { enabled: false } })
    await disabled.engine.start()
    expect(disabled.engine.clientDiagnostics).toMatchObject({
      state: 'offline',
      lastError: 'network-incomplete',
    })
    expect(disabled.engine.sessionFor('x')).toBeUndefined()
    await disabled.engine.stop()
  })

  it('rejects a member without a gateway URL', async () => {
    const { engine } = createEngine({ config: { gatewayUrl: '' } })
    await engine.start()
    expect(engine.clientDiagnostics.lastError).toBe('gateway-invalid')
    await engine.stop()
  })
})

describe('PeerEngine gateway control messages', () => {
  it('rejects challenges from another network, malformed values and other protocol versions', () => {
    const { internals } = createEngine()
    const wrongNetwork = fakeSocket()
    internals.handleChallenge(wrongNetwork, {
      challenge: 'a'.repeat(32),
      networkId: 'b'.repeat(32),
      ts: 1,
      protocolVersion: 13,
    })
    expect(internals.clientLastError).toBe('network-mismatch')
    expect(wrongNetwork.destroyed).toBe(1)

    const malformed = fakeSocket()
    internals.handleChallenge(malformed, {
      challenge: 'not-hex',
      networkId: 'a'.repeat(32),
      ts: 1,
      protocolVersion: 13,
    })
    expect(internals.clientLastError).toBe('challenge-invalid')
    expect(malformed.destroyed).toBe(1)

    const oldProtocol = fakeSocket()
    internals.handleChallenge(oldProtocol, {
      challenge: 'a'.repeat(32),
      networkId: 'a'.repeat(32),
      ts: 1,
      protocolVersion: 12,
    })
    expect(internals.clientLastError).toBe('protocol-mismatch')
    expect(oldProtocol.destroyed).toBe(1)
  })

  it('answers a valid challenge with a signed auth frame', () => {
    const { engine, identity, internals } = createEngine({ config: { description: 'idle Linux box' } })
    const socket = fakeSocket()
    internals.handleChallenge(socket, {
      challenge: 'c'.repeat(64),
      networkId: 'a'.repeat(32),
      ts: 1_700_000_000_000,
      protocolVersion: NETWORK_PROTOCOL_VERSION,
    })
    expect(socket.destroyed).toBe(0)
    const auth = JSON.parse(socket.sent[0]!) as Record<string, unknown>
    expect(auth).toMatchObject({
      type: 'auth',
      nodeId: identity.nodeId,
      publicKeyHex: identity.publicKeyHex,
      networkId: engine.config.networkId,
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      description: 'idle Linux box',
    })
    expect(typeof auth.signature).toBe('string')
    expect(typeof auth.joinKeyProof).toBe('string')
  })

  it('treats a welcome from another network as fatal and ignores unknown states', () => {
    const { internals } = createEngine()
    const socket = fakeSocket()
    internals.gatewayWs = socket
    internals.handleWelcome({ networkId: 'b'.repeat(32), state: 'authorized' })
    expect(internals.clientLastError).toBe('network-mismatch')
    expect(internals.fatalClientError).toBe('network-mismatch')
    expect(socket.destroyed).toBe(1)

    internals.fatalClientError = null
    internals.handleWelcome({ networkId: 'a'.repeat(32), state: 'weird' })
    expect(internals.clientState).toBe('offline')
  })

  it('settles pending, revoked and authorized client states', () => {
    const { internals } = createEngine()
    internals.handleWelcome({ networkId: 'a'.repeat(32), state: 'pending' })
    expect(internals.clientState).toBe('pending')

    internals.handleClientStateMessage({ state: 'revoked' })
    expect(internals.clientState).toBe('revoked')
    expect(internals.fatalClientError).toBe('revoked')

    internals.handleClientStateMessage({ state: 'nonsense' })
    expect(internals.clientState).toBe('revoked')
  })

  it('marks a peer offline when presence disappears and ignores stale or foreign presence', () => {
    const { internals } = createEngine()
    const peer = createEngine()
    const presence = peer.internals.buildPresence()
    internals.clientState = 'authorized'

    internals.handlePresenceMessage({ nodeId: presence.nodeId, presence })
    expect(internals.presenceByNode.get(presence.nodeId)).toEqual(presence)

    internals.handlePresenceMessage({ nodeId: presence.nodeId, presence: null })
    expect(internals.presenceByNode.has(presence.nodeId)).toBe(false)

    internals.handlePresenceMessage({ nodeId: 'zzz', presence })
    internals.handlePresenceMessage({ nodeId: presence.nodeId, presence: { nodeId: presence.nodeId } })
    expect(internals.presenceByNode.size).toBe(0)
  })

  it('broadcasts the configured node description in presence and omits it when empty', () => {
    const described = createEngine({ config: { description: '  macOS laptop with Xcode  ' } })
    expect(described.internals.buildPresence()).toMatchObject({ description: 'macOS laptop with Xcode' })
    const plain = createEngine({ config: { description: '   ' } })
    expect(plain.internals.buildPresence()).not.toHaveProperty('description')
  })

  it('keeps fatal error codes sticky and reports benign ones through diagnostics', () => {
    const { engine, internals } = createEngine()
    const socket = fakeSocket()
    internals.handleGatewayMessage(socket, { type: 'error', code: 'join-key-required' })
    expect(internals.fatalClientError).toBe('join-key-required')
    expect(engine.clientDiagnostics.lastError).toBe('join-key-required')

    internals.handleGatewayMessage(socket, { type: 'error', code: 'rate-limited' })
    expect(engine.clientDiagnostics.lastError).toBe('rate-limited')
    internals.handleGatewayMessage(socket, { type: 'error' })
    internals.handleGatewayMessage(socket, { type: 'unknown' })
    expect(engine.clientDiagnostics.lastError).toBe('rate-limited')
  })
})

describe('PeerEngine trust actions', () => {
  it('refuses unknown peers and invalid node ids', async () => {
    const { engine } = createEngine()
    await expect(engine.trustPeer('zzz', 'repin')).rejects.toThrow('identity-invalid')
    await expect(engine.trustPeer(generateIdentity().nodeId, 'repin')).rejects.toThrow('peer-unknown')
    await expect(engine.trustPeer(generateIdentity().nodeId, 'disable')).rejects.toThrow('peer-unknown')
    await expect(engine.trustPeer(generateIdentity().nodeId, 'enable')).rejects.toThrow('peer-unknown')
  })

  it('pins, disables, re-enables and repins an observed peer', async () => {
    const { engine, internals } = createEngine()
    const peer = createEngine()
    const presence = peer.internals.buildPresence()
    internals.gatewayWs = fakeSocket()
    internals.clientState = 'authorized'
    internals.handlePresenceMessage({ nodeId: presence.nodeId, presence })
    internals.members.set(presence.nodeId, {
      nodeId: presence.nodeId,
      displayName: presence.displayName,
      publicKeyHex: presence.publicKeyHex,
      state: 'authorized',
      online: true,
      presence,
    })
    expect(internals.trustPins.size).toBe(1)

    await engine.trustPeer(presence.nodeId, 'disable')
    expect(internals.trustPins.get(presence.nodeId)).toMatchObject({ disabled: true })
    expect(engine.peers()[0]?.trustState).toBe('disabled')

    await engine.trustPeer(presence.nodeId, 'enable')
    expect(internals.trustPins.get(presence.nodeId)).toMatchObject({ disabled: false, trusted: true })

    internals.mismatchByNode.set(presence.nodeId, {
      observedPublicKeyHex: presence.publicKeyHex,
      displayName: presence.displayName,
    })
    expect(engine.peers()[0]?.trustState).toBe('identity-mismatch')
    await engine.trustPeer(presence.nodeId, 'repin')
    expect(internals.mismatchByNode.has(presence.nodeId)).toBe(false)
    expect(engine.peers()[0]?.trustState).toBe('trusted')
  })

  it('reports the presence description and keeps the switching preference across repins', async () => {
    const { engine, internals, onPeersChanged } = createEngine()
    const peer = createEngine({ config: { description: '  macOS laptop  ' } })
    const presence = peer.internals.buildPresence()
    internals.gatewayWs = fakeSocket()
    internals.clientState = 'authorized'
    internals.handlePresenceMessage({ nodeId: presence.nodeId, presence })
    internals.members.set(presence.nodeId, {
      nodeId: presence.nodeId,
      displayName: presence.displayName,
      publicKeyHex: presence.publicKeyHex,
      state: 'authorized',
      online: true,
      presence,
    })
    expect(engine.peerDiagnostics()[0]).toMatchObject({ description: 'macOS laptop', autoSwitch: true })

    expect(await engine.setTrustAutoSwitch(presence.nodeId, false)).toBe(true)
    expect(engine.peerDiagnostics()[0]?.autoSwitch).toBe(false)
    expect(onPeersChanged).toHaveBeenCalled()

    onPeersChanged.mockClear()
    expect(await engine.setTrustAutoSwitch(presence.nodeId, false)).toBe(false)
    expect(onPeersChanged).not.toHaveBeenCalled()

    internals.mismatchByNode.set(presence.nodeId, {
      observedPublicKeyHex: presence.publicKeyHex,
      displayName: presence.displayName,
    })
    await engine.trustPeer(presence.nodeId, 'repin')
    expect(engine.peerDiagnostics()[0]?.autoSwitch).toBe(false)

    await expect(engine.setTrustAutoSwitch(generateIdentity().nodeId, false)).rejects.toThrow('peer-unknown')
  })
})

describe('PeerEngine session acquisition and gateways', () => {
  it('rejects cancelled and offline acquisitions before opening a session', async () => {
    const { engine } = createEngine()
    const controller = new AbortController()
    controller.abort()
    await expect(engine.requestRpc(generateIdentity().nodeId, {}, 1000, controller.signal)).rejects.toThrow('cancelled')
    await expect(engine.requestRpc(generateIdentity().nodeId, {})).rejects.toThrow('node-offline')
    await expect(engine.openExecStream(generateIdentity().nodeId)).rejects.toThrow('node-offline')
  })

  it('times out a session that never opens', async () => {
    const { engine, internals } = createEngine()
    const peer = createEngine()
    const presence = peer.internals.buildPresence()
    internals.presenceByNode.set(presence.nodeId, presence)
    internals.desiredPeers.set(presence.nodeId, presence)
    internals.sessions.set(presence.nodeId, {
      isOpen: false,
      start: () => undefined,
    } as unknown as PeerSession)
    await expect(internals.ensureSession(presence.nodeId, 20)).rejects.toThrow('node-offline')
  })

  it('requires a gateway for gateway actions and delegates when present', async () => {
    const missing = createEngine()
    await expect(missing.engine.gatewayAction('approve', generateIdentity().nodeId)).rejects.toThrow(
      'gateway-not-running',
    )

    const members = vi.fn(async () => [])
    const gateway = {
      approveMember: members,
      pauseMember: members,
      revokeMember: members,
      removeMember: members,
      members: () => [],
      running: true,
      boundUrl: 'http://127.0.0.1:39871',
      lastError: null,
      boundUdpPorts: [39872],
    }
    const { engine } = createEngine({ gateway })
    const nodeId = generateIdentity().nodeId
    for (const action of ['approve', 'pause', 'revoke', 'remove'] as const) {
      await engine.gatewayAction(action, nodeId)
    }
    expect(members).toHaveBeenCalledTimes(4)
    expect(engine.gatewayRunning).toBe(true)
    expect(engine.gatewayBoundUrl).toBe('http://127.0.0.1:39871')
  })

  it('reports incompatible peers and hides transport for disabled trust', () => {
    const { engine, internals } = createEngine()
    const peer = createEngine()
    const presence = peer.internals.buildPresence()
    const peerIdentity = peer.identity
    internals.gatewayWs = fakeSocket()
    internals.clientState = 'authorized'
    internals.presenceByNode.set(presence.nodeId, presence)
    internals.members.set(presence.nodeId, {
      nodeId: presence.nodeId,
      displayName: presence.displayName,
      publicKeyHex: presence.publicKeyHex,
      state: 'authorized',
      online: true,
      presence,
    })
    internals.sessions.set(presence.nodeId, {
      isOpen: true,
      status: 'open',
      transport: 'lan',
      currentRttMs: 12,
      lastFailure: null,
    } as unknown as PeerSession)

    const [snapshot] = engine.peers()
    expect(snapshot).toMatchObject({ nodeId: presence.nodeId, transport: 'lan', sessionStatus: 'open', rttMs: 12 })
    expect(engine.peerDiagnostics()[0]).toMatchObject({ execRegistered: true, rttMs: 12, status: 'online' })

    const incompatible = {
      ...presence,
      nodeId: peerIdentity.nodeId,
      publicKeyHex: peerIdentity.publicKeyHex,
      protocolVersion: 12,
    }
    internals.presenceByNode.set(peerIdentity.nodeId, incompatible)
    internals.members.set(peerIdentity.nodeId, {
      nodeId: peerIdentity.nodeId,
      displayName: presence.displayName,
      publicKeyHex: peerIdentity.publicKeyHex,
      state: 'authorized',
      online: true,
      presence: incompatible,
    })
    const mismatch = engine.peers().find((item) => item.nodeId === peerIdentity.nodeId)
    expect(mismatch).toMatchObject({ compatible: false, incompatibleReason: 'protocol-mismatch' })
  })
})

describe('PeerEngine stop', () => {
  it('rejects pending waiters and closes sessions', async () => {
    const { engine, internals } = createEngine()
    const closed: string[] = []
    const nodeId = generateIdentity().nodeId
    internals.sessions.set(nodeId, {
      isOpen: true,
      close: (_byRemote: boolean, reason: string) => closed.push(reason),
    } as unknown as PeerSession)
    const waiter = {
      timer: setTimeout(() => undefined, 1000),
      resolve: vi.fn(),
      reject: vi.fn(),
    }
    internals.waiters.set(nodeId, [waiter])
    internals.clientState = 'authorized'
    internals.started = true

    await engine.stop()
    expect(waiter.reject).toHaveBeenCalledWith(new Error('engine-stopped'))
    expect(closed).toEqual(['engine-stopped'])
    expect(internals.clientState).toBe('offline')
  })
})

describe('PeerEngine session events', () => {
  it('ignores events from superseded sessions and counts real failures', () => {
    const { internals } = createEngine()
    const nodeId = generateIdentity().nodeId
    const current = { close: () => undefined } as unknown as PeerSession
    const stale = { close: () => undefined } as unknown as PeerSession
    internals.sessions.set(nodeId, current)
    const handle = (session: PeerSession, event: PeerSessionEvent) =>
      (
        internals as unknown as {
          handleSessionEvent(node: string, session: PeerSession, event: PeerSessionEvent): void
        }
      ).handleSessionEvent(nodeId, session, event)

    handle(stale, { type: 'open' })
    expect(internals.peerRuntime.has(nodeId)).toBe(false)

    handle(current, { type: 'open' })
    expect(internals.peerRuntime.get(nodeId)).toMatchObject({
      consecutiveFailures: 0,
      lastSuccessAt: expect.any(Number),
    })
    handle(current, { type: 'close', reason: 'peer-timeout' })
    expect(internals.peerRuntime.get(nodeId)).toMatchObject({ lastError: 'peer-timeout', consecutiveFailures: 1 })
    expect(internals.sessions.has(nodeId)).toBe(false)
  })
})
