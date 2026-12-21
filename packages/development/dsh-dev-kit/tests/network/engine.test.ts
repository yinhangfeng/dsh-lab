import { describe, expect, it } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerEngine, type EnginePeerRuntime } from '../../src/network/engine.js'
import type { PeerSession, PeerSessionEvent } from '../../src/network/peer-session.js'
import type { NetworkStore } from '../../src/network/store.js'
import type { NetworkConfig } from '../../src/network/types.js'

function createEngine(): PeerEngine {
  const identity = generateIdentity()
  const config: NetworkConfig = {
    enabled: true,
    displayName: 'test-node',
    role: 'member',
    gatewayUrl: 'http://127.0.0.1:39871',
    networkId: 'a'.repeat(32),
    joinKey: 'B'.repeat(43),
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
  }
  return new PeerEngine({
    config,
    identity,
    store: { listTrustPins: () => [], setTrustPin: async () => {} } as unknown as NetworkStore,
    pluginVersion: '0.4.4',
    getWorkspaces: () => [],
    onRpcStream: () => false,
    onExecStream: () => false,
  })
}

interface EngineInternals {
  sessions: Map<string, PeerSession>
  peerRuntime: Map<string, EnginePeerRuntime>
  handleSessionEvent(nodeId: string, session: PeerSession, event: PeerSessionEvent): void
}

describe('PeerEngine session diagnostics', () => {
  it('ignores error and close events from a session that is no longer current', () => {
    const engine = createEngine()
    const internals = engine as unknown as EngineInternals
    const peerId = generateIdentity().nodeId
    const current = {} as PeerSession
    const stale = {} as PeerSession
    internals.sessions.set(peerId, current)
    internals.handleSessionEvent(peerId, current, { type: 'open' })

    internals.handleSessionEvent(peerId, stale, { type: 'error', error: new Error('stale-error') })
    internals.handleSessionEvent(peerId, stale, { type: 'close', reason: 'peer-timeout' })

    expect(internals.sessions.get(peerId)).toBe(current)
    expect(internals.peerRuntime.get(peerId)).toMatchObject({ lastError: null, consecutiveFailures: 0 })

    internals.handleSessionEvent(peerId, current, { type: 'close', reason: 'peer-timeout' })
    expect(internals.sessions.has(peerId)).toBe(false)
    expect(internals.peerRuntime.get(peerId)).toMatchObject({
      lastError: 'peer-timeout',
      consecutiveFailures: 1,
    })
  })
})
