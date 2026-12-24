import { createServer } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateIdentity, type IdentityKeyPair } from '../../src/network/crypto.js'
import { PeerEngine, type EnginePeerRuntime } from '../../src/network/engine.js'
import { GatewayServer } from '../../src/network/gateway.js'
import type { PeerSession, PeerSessionEvent } from '../../src/network/peer-session.js'
import { NetworkStore } from '../../src/network/store.js'
import type { NetworkConfig } from '../../src/network/types.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function memoryUnit() {
  const records = new Map<string, unknown>()
  return {
    records,
    loadAll: async () => {
      const tables: Record<string, Record<string, unknown>> = {}
      for (const [compound, value] of records) {
        const [table, key] = compound.split('\u0000') as [string, string]
        tables[table] ??= {}
        tables[table]![key] = value
      }
      return { tables }
    },
    putRecord: async (table: string, key: string, value: unknown) => {
      records.set(`${table}\u0000${key}`, structuredClone(value))
    },
    close: async () => {},
  }
}

async function createStore(): Promise<{ store: NetworkStore; identity: IdentityKeyPair }> {
  const store = new NetworkStore(memoryUnit() as never)
  await store.load()
  return { store, identity: await store.ensureIdentity() }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('no port')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

function createEngine(): PeerEngine {
  const identity = generateIdentity()
  const config: NetworkConfig = {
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
  mismatchByNode: Map<string, unknown>
  reconcilePeers(): void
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

describe('PeerEngine real gateway reconciliation and waiters', () => {
  it('reconciles pause/approve, rejects and resolves real waiters, and prunes removed peer diagnostics', async () => {
    const networkId = 'b'.repeat(32)
    const joinKey = 'B'.repeat(43)
    const port = await freePort()
    const { store: storeA, identity: identityA } = await createStore()
    const { store: storeB, identity: identityB } = await createStore()
    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Gateway A',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: false,
    }
    const configB: NetworkConfig = {
      enabled: true,
      displayName: 'Member B',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: 39871,
      pendingApproval: false,
    }
    const gateway = new GatewayServer({
      networkId,
      joinKey,
      bindHost: '127.0.0.1',
      port,
      pendingApproval: false,
      identity: identityA,
      store: storeA,
      log: () => undefined,
    })
    const engineA = new PeerEngine({
      config: configA,
      identity: identityA,
      store: storeA,
      pluginVersion: '0.4.4',
      gateway,
      getWorkspaces: () => [],
      onRpcStream: () => false,
      onExecStream: () => true,
      log: () => undefined,
    })
    const engineB = new PeerEngine({
      config: configB,
      identity: identityB,
      store: storeB,
      pluginVersion: '0.4.4',
      getWorkspaces: () => [],
      onRpcStream: () => false,
      onExecStream: () => true,
      log: () => undefined,
    })
    cleanups.push(() => engineA.stop())
    cleanups.push(() => engineB.stop())
    await engineA.start()
    await engineB.start()
    await vi.waitFor(
      () => {
        expect(engineA.sessionFor(identityB.nodeId)?.isOpen).toBe(true)
        expect(engineB.sessionFor(identityA.nodeId)?.isOpen).toBe(true)
      },
      { timeout: 10_000, interval: 50 },
    )

    const internals = engineA as unknown as EngineInternals
    engineA.sessionFor(identityB.nodeId)!.close(false, 'test-reset')
    await vi.waitFor(() => expect(engineA.sessionFor(identityB.nodeId)).toBeUndefined())
    internals.reconcilePeers()
    const rejectedWaiter = engineA.openExecStream(identityB.nodeId, 1_000)
    await engineA.trustPeer(identityB.nodeId, 'disable')
    await expect(rejectedWaiter).rejects.toThrow('trust-disabled')
    expect(engineA.peers().find((peer) => peer.nodeId === identityB.nodeId)).toMatchObject({
      trustState: 'disabled',
      sessionStatus: 'none',
      lastError: 'trust-disabled',
    })

    await engineA.trustPeer(identityB.nodeId, 'enable')
    await vi.waitFor(
      () => {
        expect(engineA.sessionFor(identityB.nodeId)?.isOpen).toBe(true)
        expect(engineB.sessionFor(identityA.nodeId)?.isOpen).toBe(true)
      },
      { timeout: 10_000, interval: 50 },
    )
    expect(engineA.peers().find((peer) => peer.nodeId === identityB.nodeId)).toMatchObject({
      trustState: 'trusted',
      lastError: null,
    })
    expect(engineA.peers().find((peer) => peer.nodeId === identityB.nodeId)?.lastAttemptAt).not.toBeNull()

    engineA.sessionFor(identityB.nodeId)!.close(false, 'test-retry')
    await vi.waitFor(() => expect(engineA.sessionFor(identityB.nodeId)).toBeUndefined())
    internals.reconcilePeers()
    const acceptedStream = await engineA.openExecStream(identityB.nodeId, 3_000)
    expect(acceptedStream.isClosed).toBe(false)
    acceptedStream.destroy(new Error('done'))

    await gateway.pauseMember(identityB.nodeId)
    await vi.waitFor(() => expect(engineA.sessionFor(identityB.nodeId)).toBeUndefined(), {
      timeout: 5_000,
      interval: 50,
    })
    await gateway.approveMember(identityB.nodeId)
    await vi.waitFor(
      () => {
        expect(engineA.sessionFor(identityB.nodeId)?.isOpen).toBe(true)
        expect(engineB.sessionFor(identityA.nodeId)?.isOpen).toBe(true)
      },
      { timeout: 10_000, interval: 50 },
    )

    await engineB.stop()
    await gateway.removeMember(identityB.nodeId)
    await vi.waitFor(
      () => {
        expect(internals.peerRuntime.has(identityB.nodeId)).toBe(false)
        expect(internals.mismatchByNode.has(identityB.nodeId)).toBe(false)
      },
      { timeout: 5_000, interval: 50 },
    )
  })
})
