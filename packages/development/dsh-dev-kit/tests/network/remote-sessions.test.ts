import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { EnginePeerSnapshot, PeerEngine } from '../../src/network/engine.js'
import type { PeerPresence } from '../../src/network/protocol.js'
import { generateIdentity } from '../../src/network/crypto.js'
import { NetworkService } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  NETWORK_SCHEMA_VERSION,
  type ForkImportPayload,
  type ForkOriginRecord,
  type NetworkConfig,
} from '../../src/network/types.js'

const REMOTE_ID = 'fedcba9876543210'
const identity = generateIdentity()
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dev-kit-remote-'))
  roots.push(root)
  return root
}

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    displayName: 'Workstation WSL',
    description: '',
    role: 'gateway',
    gatewayUrl: '',
    networkId: 'a'.repeat(32),
    joinKey: 'A'.repeat(43),
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
    ...overrides,
  }
}

function shareProvider(entries: Record<string, string>): WorkspaceShareProvider {
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
    subscribe: () => () => {},
  }
}

function presence(overrides: Partial<PeerPresence> = {}): PeerPresence {
  return {
    nodeId: REMOTE_ID,
    displayName: 'MacBook Pro',
    publicKeyHex: 'b'.repeat(64),
    protocolVersion: NETWORK_PROTOCOL_VERSION,
    pluginVersion: '0.4.4',
    capabilities: [...NETWORK_CAPABILITIES, 'sessions.list', 'fork.export'],
    workspaces: [{ sharedId: 'dsh-lab', path: '/work/mac', title: 'dsh-lab' }],
    presets: [],
    endpoints: { udp4: null, udp6: null, lan: [] },
    natType: 'unknown',
    updatedAt: 1,
    ...overrides,
  }
}

function peer(overrides: Partial<EnginePeerSnapshot> = {}): EnginePeerSnapshot {
  const base: EnginePeerSnapshot = {
    nodeId: REMOTE_ID,
    displayName: 'MacBook Pro',
    publicKeyHex: 'b'.repeat(64),
    online: true,
    compatible: true,
    transport: 'lan',
    sessionStatus: 'open',
    rttMs: 3,
    trustState: 'pinned',
    lastError: null,
    lastAttemptAt: 1,
    lastSuccessAt: 2,
    consecutiveFailures: 0,
    presence: presence(),
    ...overrides,
  }
  if (base.presence !== null) base.presence = { ...presence(), ...overrides.presence, nodeId: base.nodeId }
  return base
}

function ledger() {
  const imports = new Map<string, Record<string, unknown>>()
  const origins = new Map<string, ForkOriginRecord>()
  const sources: Array<Record<string, unknown>> = []
  return {
    imports,
    origins,
    sources,
    getSession: () => undefined,
    getTrustPin: () => undefined,
    setSession: async (_id: string, state: unknown) => state,
    recordCall: async (entry: unknown) => entry,
    getForkImport: (key: string) => imports.get(key),
    recordForkImport: async (record: Record<string, unknown>) => {
      imports.set(
        `${String(record.sourceNode)}\u0000${String(record.sourceSession)}\u0000${String(record.atSeq)}`,
        record,
      )
      return record
    },
    removeForkImport: async (key: string) => {
      imports.delete(key)
    },
    listSourceForks: (sessionId: string) => sources.filter((row) => row.sourceSession === sessionId),
    recordSourceFork: async (record: Record<string, unknown>) => {
      sources.push(record)
      return record
    },
    getForkOrigin: (sessionId: string) => origins.get(sessionId),
    recordForkOrigin: async (record: ForkOriginRecord) => {
      origins.set(record.sessionId, structuredClone(record))
      return record
    },
    markForkOriginNotice: async (sessionId: string, injected: boolean) => {
      const current = origins.get(sessionId)
      if (current !== undefined) origins.set(sessionId, { ...current, noticeInjected: injected })
    },
  }
}

function events(full = true): never[] {
  const list = [
    { seq: 0, type: 'turn/start', time: 1, data: {} },
    { seq: 1, type: 'message', time: 2, data: {} },
  ]
  if (full) list.push({ seq: 2, type: 'turn/end', time: 3, data: {} })
  return list as never[]
}

function payload(overrides: Partial<ForkImportPayload> = {}): ForkImportPayload {
  return {
    schemaVersion: NETWORK_SCHEMA_VERSION,
    atSeq: 2,
    inheritedEventCount: 3,
    sourceNode: REMOTE_ID,
    sourceNodeName: 'MacBook Pro',
    sourceSession: 's1',
    sourceTitle: 'Remote session',
    sharedId: 'dsh-lab',
    sourceCwd: '/work/mac',
    sourceCategory: { id: 'remote-cat', name: '网络' },
    sourcePreset: { id: 'remote-preset' },
    sourceRoute: { provider: 'deepseek', model: 'v3' },
    sourceAncestors: [],
    agentPreset: 'remote-preset',
    seed: [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'message', time: 2, data: {} },
      { seq: 2, type: 'turn/end', time: 3, data: {} },
    ] as never[],
    ...overrides,
  }
}

function organization(
  options: {
    taskSets?: Array<{ id: string; name: string }>
    assignments?: Array<{ sessionId: string; taskSetId: string | null }>
    classificationEnabled?: boolean
  } = {},
) {
  let taskSets = [
    ...(options.taskSets ?? [
      { id: 't1', name: '网络' },
      { id: 't2', name: '开发' },
    ]),
  ]
  const assignments = [...(options.assignments ?? [])]
  const createTaskSet = vi.fn(async (_workspaceId: string, name: string) => {
    const created = { id: `t${taskSets.length + 1}`, name }
    taskSets = [...taskSets, created]
    return created
  })
  const assignSession = vi.fn(async (_workspaceId: string, sessionId: string, taskSetId: string) => {
    assignments.push({ sessionId, taskSetId })
    return true
  })
  return {
    createTaskSet,
    assignSession,
    bridge: {
      snapshot: () => ({
        classificationEnabled: options.classificationEnabled ?? true,
        rosterRevision: 1,
        taskSets: [...taskSets],
        assignments: [...assignments],
      }),
      createTaskSet,
      assignSession,
    },
  }
}

describe('remote workspace session listing and pull-fork', () => {
  it('lists summaries and exports a shared workspace session through peer RPC with gates and metadata', async () => {
    const root = await tempDir()
    const org = organization({ assignments: [{ sessionId: 's1', taskSetId: 't1' }] })
    const handlers: Record<string, (...args: unknown[]) => void> = {}
    const registry = {
      list: () => [{ id: 'ws-win', path: root, title: 'win', sessionIds: ['s1', 's2', 'empty'] }],
      get: () => ({ id: 'ws-win', path: root, title: 'win' }),
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agentPresets') {
          return {
            remoteExportList: async () => ({
              presets: [
                { id: 'coding', name: 'Coding', isDefault: true },
                { id: 'broken', name: 'Broken', isDefault: false, broken: 'missing skill' },
              ],
            }),
          }
        }
        return undefined
      },
      workspaceRegistry: registry,
      on: (name: string, listener: (...args: unknown[]) => void) => {
        handlers[name] = listener
        return () => undefined
      },
      sessions: { get: () => ({ header: { cwd: root } }) },
      sessionQuery: {
        readSession: vi.fn(async (id: string) => {
          if (id === 's1') return { events: events(true), session: { agentPreset: 'coding' } }
          if (id === 's2') return { events: events(false), session: { agentPreset: 'coding' } }
          return { events: [], session: {} }
        }),
      },
      tools: { getAll: () => [] },
    } as unknown as Context
    const service = new NetworkService(ctx, {
      readConfig: () => config(),
      store: ledger() as never,
      identity,
      workspaceShares: shareProvider({ 'ws-win': 'dsh-lab' }),
      organization: () => org.bridge,
      log: () => undefined,
    })
    const engine = {
      peers: () => [peer()],
      requestRpc: vi.fn(),
      gatewayRunning: false,
      gatewayLastError: null,
      gatewayMemberDiagnostics: () => [],
      peerDiagnostics: () => [],
      clientDiagnostics: {
        state: 'offline',
        gatewayUrl: null,
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      },
      transportSnapshot: () => ({ natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] }),
      publishPresence: () => undefined,
    } as unknown as PeerEngine
    service.setEngine(engine)

    const listed = await service.handleRpcRequest({ method: 'sessions.list', sharedId: 'dsh-lab' }, REMOTE_ID)
    expect(listed.ok).toBe(true)
    expect(listed.result).toMatchObject({
      schemaVersion: NETWORK_SCHEMA_VERSION,
      nodeId: identity.nodeId,
      nodeName: 'Workstation WSL',
      sharedId: 'dsh-lab',
    })
    const sessions = (listed.result as { sessions: Array<Record<string, unknown>> }).sessions
    expect(sessions).toHaveLength(3)
    expect(sessions.find((row) => row.sessionId === 's1')).toMatchObject({
      forkable: true,
      forkSeq: 2,
      category: { id: 't1', name: '网络' },
      agentPreset: 'coding',
    })
    expect(sessions.find((row) => row.sessionId === 's2')).toMatchObject({
      forkable: false,
      forkSeq: null,
      reason: 'fork-no-completed-turn',
    })
    expect(sessions.find((row) => row.sessionId === 'empty')).toMatchObject({ forkable: false, forkSeq: null })

    await expect(
      service.handleRpcRequest({ method: 'sessions.list', sharedId: 'dsh-lab' }, '0123456789abcdef'),
    ).resolves.toMatchObject({ ok: false, error: 'workspace-share-missing' })
    await expect(
      service.handleRpcRequest({ method: 'sessions.list', sharedId: 'other' }, REMOTE_ID),
    ).resolves.toMatchObject({ ok: false, error: 'workspace-share-missing' })
    await expect(service.handleRpcRequest({ method: 'sessions.list', sharedId: '' }, REMOTE_ID)).resolves.toMatchObject(
      { ok: false, error: 'invalid-request' },
    )
    await expect(service.handleRpcRequest({ method: 'sessions.list' }, REMOTE_ID)).resolves.toMatchObject({
      ok: false,
      error: 'invalid-request',
    })

    const exported = await service.handleRpcRequest(
      { method: 'fork.export', sharedId: 'dsh-lab', sessionId: 's1', atSeq: 2 },
      REMOTE_ID,
    )
    expect(exported.ok).toBe(true)
    expect(exported.result).toMatchObject({
      schemaVersion: NETWORK_SCHEMA_VERSION,
      atSeq: 2,
      sourceNode: identity.nodeId,
      sourceNodeName: 'Workstation WSL',
      sourceSession: 's1',
      sourceTitle: 's1',
      sourceCwd: root,
      sourceCategory: { id: 't1', name: '网络' },
      sourcePreset: { id: 'coding' },
      sourceAncestors: [],
      agentPreset: 'coding',
    })
    await expect(
      service.handleRpcRequest({ method: 'fork.export', sharedId: 'dsh-lab', sessionId: 's2' }, REMOTE_ID),
    ).resolves.toMatchObject({ ok: false, error: 'fork-no-completed-turn' })
    await expect(
      service.handleRpcRequest({ method: 'fork.export', sharedId: 'dsh-lab', sessionId: 'missing' }, REMOTE_ID),
    ).resolves.toMatchObject({ ok: false, error: 'workspace-share-missing' })
    await expect(
      service.handleRpcRequest({ method: 'fork.export', sharedId: 'dsh-lab', sessionId: 's1', atSeq: -1 }, REMOTE_ID),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-request' })
    await service.dispose()
  })

  it('aggregates remote peers for a workspace and maps missing, offline and incompatible nodes truthfully', async () => {
    const root = await tempDir()
    const org = organization({ assignments: [{ sessionId: 'local-1', taskSetId: 't1' }] })
    const registry = {
      list: () => [{ id: 'ws-win', path: root, title: 'win', sessionIds: ['local-1'] }],
      get: (id?: string) =>
        id === undefined || id === 'ws-win'
          ? { id: 'ws-win', path: root, title: 'win', sessionIds: ['local-1'] }
          : undefined,
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agentPresets')
          return { remoteExportList: async () => ({ presets: [{ id: 'coding', isDefault: true }] }) }
        return undefined
      },
      workspaceRegistry: registry,
      sessions: { get: () => ({ header: { cwd: root } }) },
      tools: { getAll: () => [] },
    } as unknown as Context
    const requestRpc = vi.fn(async (_nodeId: string, body: { method: string }) => {
      if (body.method !== 'sessions.list') throw new Error('unexpected')
      return {
        ok: true,
        result: {
          schemaVersion: NETWORK_SCHEMA_VERSION,
          nodeId: REMOTE_ID,
          nodeName: 'MacBook Pro',
          sharedId: 'dsh-lab',
          sessions: [
            {
              sessionId: 'r1',
              title: 'Remote one',
              category: { id: 'rc', name: '网络' },
              agentPreset: 'coding',
              route: { provider: 'deepseek', model: 'v3' },
              updatedAt: 20,
              forkable: true,
              forkSeq: 4,
            },
            {
              sessionId: 'r2',
              title: 'Remote two',
              category: null,
              agentPreset: null,
              route: null,
              updatedAt: 10,
              forkable: false,
              forkSeq: null,
              reason: 'fork-no-completed-turn',
            },
          ],
        },
      }
    })
    const offlineId = '1111111111111111'
    const incompatibleId = '2222222222222222'
    const engine = {
      peers: () => [
        peer(),
        peer({ nodeId: offlineId, displayName: 'Offline box', online: false }),
        peer({
          nodeId: incompatibleId,
          displayName: 'Old box',
          compatible: false,
          incompatibleReason: 'protocol-mismatch',
          presence: presence({ nodeId: incompatibleId, displayName: 'Old box', protocolVersion: 7 }),
        }),
      ],
      requestRpc,
      gatewayRunning: false,
      gatewayLastError: null,
      gatewayMemberDiagnostics: () => [],
      peerDiagnostics: () => [],
      clientDiagnostics: {
        state: 'offline',
        gatewayUrl: null,
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      },
      transportSnapshot: () => ({ natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] }),
      publishPresence: () => undefined,
    } as unknown as PeerEngine
    const service = new NetworkService(ctx, {
      readConfig: () => config(),
      store: ledger() as never,
      identity,
      workspaceShares: shareProvider({ 'ws-win': 'dsh-lab' }),
      organization: () => org.bridge,
      log: () => undefined,
    })
    service.setEngine(engine)

    const result = await service.remoteWorkspaceSessions('ws-win')
    expect(result).toMatchObject({
      schemaVersion: NETWORK_SCHEMA_VERSION,
      enabled: true,
      workspaceId: 'ws-win',
      sharedId: 'dsh-lab',
      categories: [
        { id: 't2', name: '开发' },
        { id: 't1', name: '网络' },
      ].sort((a, b) => a.name.localeCompare(b.name)),
      presets: { available: true, presets: [{ id: 'coding', isDefault: true }] },
    })
    const byId = Object.fromEntries(result.nodes.map((node) => [node.id, node]))
    expect(byId[REMOTE_ID]).toMatchObject({
      status: 'online',
      compatible: true,
      sessions: [
        {
          sessionId: 'r1',
          title: 'Remote one',
          category: { id: 'rc', name: '网络' },
          agentPreset: 'coding',
          route: { provider: 'deepseek', model: 'v3' },
          updatedAt: 20,
          forkable: true,
          forkSeq: 4,
        },
        { sessionId: 'r2', forkable: false, forkSeq: null, reason: 'fork-no-completed-turn' },
      ],
    })
    expect(byId[offlineId]).toMatchObject({ status: 'offline', sessions: [] })
    expect(byId[incompatibleId]).toMatchObject({ compatible: false, sessions: [] })
    expect(requestRpc).toHaveBeenCalledTimes(1)
    expect(requestRpc.mock.calls[0]!.slice(0, 2)).toEqual([REMOTE_ID, { method: 'sessions.list', sharedId: 'dsh-lab' }])

    await expect(service.remoteWorkspaceSessions('unknown')).rejects.toMatchObject({ code: 'invalid-request' })

    const unshared = new NetworkService(ctx, {
      readConfig: () => config({ enabled: false }),
      store: ledger() as never,
      identity,
      workspaceShares: shareProvider({}),
      organization: () => org.bridge,
      log: () => undefined,
    })
    await expect(unshared.remoteWorkspaceSessions('ws-win')).resolves.toMatchObject({
      enabled: false,
      sharedId: null,
      nodes: [],
      categories: result.categories,
    })
    await unshared.dispose()
    await service.dispose()
  })

  it('lists shared peers for the scope switcher and aggregates one node view across Host 0.4 workspaces', async () => {
    const root = await tempDir()
    const org = organization()
    const workspaces = [
      { id: 'ws-win', defaultEnvironmentId: 'env-win', title: 'win', sessionIds: ['local-1'] },
      { id: 'ws-other', defaultEnvironmentId: 'env-other', title: 'other', sessionIds: [] },
    ]
    const registry = {
      list: () => workspaces,
      get: (id?: string) => workspaces.find((row) => row.id === id),
      environments: {
        mainDirectory: (id: string) => {
          if (id === 'env-win') return root
          if (id === 'env-other') return join(root, 'broken-path-that-is-not-used')
          throw new Error('unknown environment')
        },
      },
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agentPresets')
          return { remoteExportList: async () => ({ presets: [{ id: 'coding', isDefault: true }] }) }
        return undefined
      },
      workspaceRegistry: registry,
      sessions: { get: () => ({ header: { cwd: root } }) },
      tools: { getAll: () => [] },
    } as unknown as Context
    const offlineId = '1111111111111111'
    const incompatibleId = '2222222222222222'
    const unrelatedId = '3333333333333333'
    const requestRpc = vi.fn(async (_nodeId: string, body: { method: string; sharedId?: string }) => {
      if (body.method !== 'sessions.list') throw new Error('unexpected')
      return {
        ok: true,
        result: {
          schemaVersion: NETWORK_SCHEMA_VERSION,
          nodeId: REMOTE_ID,
          nodeName: 'MacBook Pro',
          sharedId: body.sharedId,
          sessions: [
            {
              sessionId: 'r1',
              title: 'Remote one',
              category: { id: 'rc', name: '网络' },
              agentPreset: 'coding',
              route: { provider: 'deepseek', model: 'v3' },
              updatedAt: 20,
              forkable: true,
              forkSeq: 4,
            },
          ],
        },
      }
    })
    const engine = {
      peers: () => [
        peer({ presence: presence({ workspaces: [{ sharedId: 'shared-a', path: '/work/mac', title: 'Mac lab' }] }) }),
        peer({
          nodeId: offlineId,
          displayName: 'Offline box',
          online: false,
          presence: presence({
            nodeId: offlineId,
            displayName: 'Offline box',
            workspaces: [{ sharedId: 'shared-a', path: '/work/off', title: 'Offline lab' }],
          }),
        }),
        peer({
          nodeId: incompatibleId,
          displayName: 'Old box',
          compatible: false,
          incompatibleReason: 'protocol-mismatch',
          presence: presence({
            nodeId: incompatibleId,
            displayName: 'Old box',
            protocolVersion: 7,
            workspaces: [{ sharedId: 'shared-a', path: '/work/old', title: 'Old lab' }],
          }),
        }),
        peer({
          nodeId: unrelatedId,
          displayName: 'Other node',
          presence: presence({
            nodeId: unrelatedId,
            displayName: 'Other node',
            workspaces: [{ sharedId: 'shared-z', path: '/work/z', title: 'Zed' }],
          }),
        }),
      ],
      requestRpc,
      gatewayRunning: false,
      gatewayLastError: null,
      gatewayMemberDiagnostics: () => [],
      peerDiagnostics: () => [],
      clientDiagnostics: {
        state: 'offline',
        gatewayUrl: null,
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      },
      transportSnapshot: () => ({ natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] }),
      publishPresence: () => undefined,
    } as unknown as PeerEngine
    const service = new NetworkService(ctx, {
      readConfig: () => config(),
      store: ledger() as never,
      identity,
      workspaceShares: shareProvider({ 'ws-win': 'shared-a', 'ws-other': 'shared-other' }),
      organization: () => org.bridge,
      log: () => undefined,
    })
    service.setEngine(engine)

    const scope = await service.remoteScope()
    expect(scope).toEqual({
      schemaVersion: NETWORK_SCHEMA_VERSION,
      enabled: true,
      nodes: [
        {
          id: REMOTE_ID,
          name: 'MacBook Pro',
          status: 'online',
          transport: 'lan',
          compatible: true,
          sharedWorkspaceCount: 1,
        },
        {
          id: offlineId,
          name: 'Offline box',
          status: 'offline',
          transport: 'lan',
          compatible: true,
          sharedWorkspaceCount: 1,
        },
        {
          id: incompatibleId,
          name: 'Old box',
          status: 'online',
          transport: 'lan',
          compatible: false,
          reason: 'protocol-mismatch',
          sharedWorkspaceCount: 1,
        },
      ],
    })

    const view = await service.remoteNodeWorkspaces(REMOTE_ID)
    expect(view).toMatchObject({
      schemaVersion: NETWORK_SCHEMA_VERSION,
      enabled: true,
      node: { id: REMOTE_ID, name: 'MacBook Pro', status: 'online', compatible: true },
      presets: { available: true, presets: [{ id: 'coding', isDefault: true }] },
    })
    expect(view.workspaces).toEqual([
      {
        workspaceId: 'ws-win',
        sharedId: 'shared-a',
        title: 'Mac lab',
        categories: [
          { id: 't2', name: '开发' },
          { id: 't1', name: '网络' },
        ].sort((a, b) => a.name.localeCompare(b.name)),
        sessions: [
          {
            sessionId: 'r1',
            title: 'Remote one',
            category: { id: 'rc', name: '网络' },
            agentPreset: 'coding',
            route: { provider: 'deepseek', model: 'v3' },
            updatedAt: 20,
            forkable: true,
            forkSeq: 4,
          },
        ],
      },
    ])
    expect(requestRpc).toHaveBeenCalledTimes(1)
    expect(requestRpc.mock.calls[0]!.slice(0, 2)).toEqual([
      REMOTE_ID,
      { method: 'sessions.list', sharedId: 'shared-a' },
    ])

    const offlineView = await service.remoteNodeWorkspaces(offlineId)
    expect(offlineView.workspaces).toEqual([
      {
        workspaceId: 'ws-win',
        sharedId: 'shared-a',
        title: 'Offline lab',
        categories: view.workspaces[0]!.categories,
        sessions: [],
        error: 'node-offline',
      },
    ])
    const oldView = await service.remoteNodeWorkspaces(incompatibleId)
    expect(oldView.workspaces).toMatchObject([
      { workspaceId: 'ws-win', sharedId: 'shared-a', title: 'Old lab', sessions: [], error: 'peer-incompatible' },
    ])
    await expect(service.remoteNodeWorkspaces('not-hex')).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(service.remoteNodeWorkspaces('0123456789abcdef')).rejects.toMatchObject({ code: 'node-unknown' })
    await expect(service.remoteNodeWorkspaces(unrelatedId)).resolves.toMatchObject({ workspaces: [] })

    const disabled = new NetworkService(ctx, {
      readConfig: () => config({ enabled: false }),
      store: ledger() as never,
      identity,
      workspaceShares: shareProvider({ 'ws-win': 'shared-a' }),
      organization: () => org.bridge,
      log: () => undefined,
    })
    disabled.setEngine(engine)
    await expect(disabled.remoteScope()).resolves.toMatchObject({ enabled: false, nodes: [] })
    await expect(disabled.remoteNodeWorkspaces(REMOTE_ID)).resolves.toMatchObject({
      enabled: false,
      node: { id: REMOTE_ID },
      workspaces: [],
    })
    await disabled.dispose()
    await service.dispose()
  })

  it('pulls a fork with explicit category and preset mapping, persists origin, and injects one notice', async () => {
    const root = await tempDir()
    const org = organization()
    const created: Array<{ sessionId: string; meta: Record<string, unknown> }> = []
    const injected: Array<{ sessionId: string; message: unknown }> = []
    const store = ledger()
    const handlers: Record<string, (...args: unknown[]) => void> = {}
    const workspaces = [{ id: 'ws-win', defaultEnvironmentId: 'env-win', title: 'win', sessionIds: ['local-1'] }]
    const registry = {
      list: () => workspaces,
      get: () => workspaces[0],
      environments: {
        mainDirectory: (id: string) => {
          if (id !== 'env-win') throw new Error('unknown environment')
          return root
        },
      },
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agentPresets') {
          return {
            remoteExportList: async () => ({
              presets: [
                { id: 'coding', name: 'Coding', isDefault: true },
                { id: 'other', name: 'Other', isDefault: false },
              ],
            }),
          }
        }
        return undefined
      },
      workspaceRegistry: registry,
      on: (name: string, listener: (...args: unknown[]) => void) => {
        handlers[name] = listener
        return () => undefined
      },
      sessions: { get: () => ({ header: { cwd: root } }) },
      sessionData: {
        create: vi.fn(async (id: string, meta: Record<string, unknown>) => ({
          header: { id, ...meta },
          close: vi.fn(async () => undefined),
        })),
      },
      agents: {
        createFromData: vi.fn(
          async (
            data: { header: { id: string; cwd?: string; agentPreset?: string } },
            creation?: { setup?: (agentCtx: unknown) => Promise<void> },
          ) => {
            await creation?.setup?.({ on: vi.fn(() => () => undefined) })
            const id = `child-${created.length + 1}`
            created.push({ sessionId: String(data.header.id), meta: data.header })
            return {
              agent: {
                session: { id, readEvents: async () => [] },
                inject: (message: unknown) => injected.push({ sessionId: id, message }),
              },
              dispose: async () => undefined,
            }
          },
        ),
      },
      tools: { getAll: () => [] },
    } as unknown as Context
    const requestRpc = vi.fn(async (_nodeId: string, body: { method: string; sessionId?: string }) => {
      if (body.method !== 'fork.export') throw new Error('unexpected')
      return {
        ok: true,
        result: payload({ sourceSession: body.sessionId ?? 's1' }),
      }
    })
    const engine = {
      peers: () => [peer()],
      requestRpc,
      gatewayRunning: false,
      gatewayLastError: null,
      gatewayMemberDiagnostics: () => [],
      peerDiagnostics: () => [],
      clientDiagnostics: {
        state: 'offline',
        gatewayUrl: null,
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      },
      transportSnapshot: () => ({ natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] }),
      publishPresence: () => undefined,
    } as unknown as PeerEngine
    const service = new NetworkService(ctx, {
      readConfig: () => config(),
      store: store as never,
      identity,
      workspaceShares: shareProvider({ 'ws-win': 'dsh-lab' }),
      organization: () => org.bridge,
      log: () => undefined,
    })
    service.setEngine(engine)

    const first = await service.pullForkFromNode({
      workspaceId: 'ws-win',
      sourceNode: REMOTE_ID,
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 't2' },
      preset: { mode: 'set', id: 'coding' },
    })
    expect(first).toMatchObject({
      targetNode: identity.nodeId,
      targetSessionId: 'child-1',
      cwd: root,
      atSeq: 2,
      sourceNode: REMOTE_ID,
      sourceSessionId: 's1',
      categoryApplied: true,
      categoryId: 't2',
      agentPreset: 'coding',
      origin: {
        sessionId: 'child-1',
        source: { nodeId: REMOTE_ID, nodeName: 'MacBook Pro', sessionId: 's1', title: 'Remote session', atSeq: 2 },
        ancestors: [],
        sharedId: 'dsh-lab',
        sourceCwd: '/work/mac',
        targetCwd: root,
        sourceCategory: '网络',
        sourcePreset: 'remote-preset',
        noticeInjected: false,
      },
    })
    expect(created[0]!.meta).toMatchObject({ cwd: root, isSeeded: true, agentPreset: 'coding' })
    expect(org.createTaskSet).not.toHaveBeenCalled()
    expect(org.assignSession).toHaveBeenCalledWith('ws-win', 'child-1', 't2')
    await vi.waitFor(() => expect(injected).toHaveLength(1))
    const notice = injected[0]!
    expect(JSON.stringify(notice.message)).toContain('MacBook Pro')
    expect(JSON.stringify(notice.message)).toContain(root)
    expect(handlers['session/event']).toBeTypeOf('function')
    handlers['session/event']!({ id: notice.sessionId }, { seq: 3, type: 'user/message', data: notice.message })
    await vi.waitFor(() => expect(store.origins.get('child-1')?.noticeInjected).toBe(true))

    const retried = await service.pullForkFromNode({
      workspaceId: 'ws-win',
      sourceNode: REMOTE_ID,
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 't2' },
      preset: { mode: 'set', id: 'coding' },
    })
    expect(retried.alreadyExisted).toBe(true)
    expect(created).toHaveLength(1)
    expect(injected).toHaveLength(1)
    expect(service.forkOrigin('child-1')).toMatchObject({ sessionId: 'child-1', noticeInjected: true })

    const second = await service.pullForkFromNode({
      workspaceId: 'ws-win',
      sourceNode: REMOTE_ID,
      sessionId: 's2',
      atSeq: 2,
      category: { mode: 'create', name: '新分类' },
      preset: { mode: 'host-default' },
    })
    expect(second).toMatchObject({
      targetSessionId: 'child-2',
      categoryApplied: true,
      categoryId: 't3',
      agentPreset: null,
    })
    expect(org.createTaskSet).toHaveBeenCalledWith('ws-win', '新分类')
    expect(org.assignSession).toHaveBeenCalledWith('ws-win', 'child-2', 't3')
    expect(created[1]!.meta).not.toHaveProperty('agentPreset')

    requestRpc.mockClear()
    await expect(
      service.pullForkFromNode({
        workspaceId: 'ws-win',
        sourceNode: REMOTE_ID,
        sessionId: 's1',
        category: { mode: 'existing', taskSetId: 'missing' },
        preset: { mode: 'host-default' },
      }),
    ).rejects.toMatchObject({ code: 'category-unavailable' })
    expect(requestRpc).not.toHaveBeenCalled()
    await expect(
      service.pullForkFromNode({
        workspaceId: 'ws-win',
        sourceNode: REMOTE_ID,
        sessionId: 's1',
        preset: { mode: 'set', id: 'broken-or-missing' },
      }),
    ).rejects.toMatchObject({ code: 'preset-unavailable' })
    expect(requestRpc).not.toHaveBeenCalled()
    await expect(
      service.pullForkFromNode({
        workspaceId: 'ws-win',
        sourceNode: REMOTE_ID,
        sessionId: 's3',
        preset: { mode: 'source' },
      }),
    ).rejects.toMatchObject({ code: 'preset-unavailable' })
    await expect(
      service.pullForkFromNode({
        workspaceId: 'ws-win',
        sourceNode: identity.nodeId,
        sessionId: 's1',
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await service.dispose()
  })

  it('rejects pull-fork when the local workspace is unshared or peers are offline/incompatible', async () => {
    const root = await tempDir()
    const registry = {
      list: () => [{ id: 'ws-win', path: root, title: 'win' }],
      get: () => ({ id: 'ws-win', path: root, title: 'win' }),
    }
    const ctx = {
      get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
      workspaceRegistry: registry,
      sessions: { get: () => ({ header: { cwd: root } }) },
      tools: { getAll: () => [] },
    } as unknown as Context
    const make = (shares: Record<string, string>, peers: EnginePeerSnapshot[]) => {
      const service = new NetworkService(ctx, {
        readConfig: () => config(),
        store: ledger() as never,
        identity,
        workspaceShares: shareProvider(shares),
        log: () => undefined,
      })
      service.setEngine({
        peers: () => peers,
        requestRpc: vi.fn(),
        gatewayRunning: false,
        gatewayLastError: null,
        gatewayMemberDiagnostics: () => [],
        peerDiagnostics: () => [],
        clientDiagnostics: {
          state: 'offline',
          gatewayUrl: null,
          lastError: null,
          lastConnectedAt: null,
          reconnectAttempt: 0,
        },
        transportSnapshot: () => ({
          natType: 'unknown',
          localEndpoints: [],
          publicEndpoint: null,
          gatewayUdpPorts: [],
        }),
        publishPresence: () => undefined,
      } as unknown as PeerEngine)
      return service
    }
    const unshared = make({}, [])
    await expect(
      unshared.pullForkFromNode({ workspaceId: 'ws-win', sourceNode: REMOTE_ID, sessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'workspace-share-missing' })
    await unshared.dispose()
    const offline = make({ 'ws-win': 'dsh-lab' }, [peer({ online: false })])
    await expect(
      offline.pullForkFromNode({ workspaceId: 'ws-win', sourceNode: REMOTE_ID, sessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'node-offline' })
    await offline.dispose()
    const incompatible = make({ 'ws-win': 'dsh-lab' }, [
      peer({ compatible: false, presence: presence({ capabilities: [...NETWORK_CAPABILITIES, 'sessions.list'] }) }),
    ])
    await expect(
      incompatible.pullForkFromNode({ workspaceId: 'ws-win', sourceNode: REMOTE_ID, sessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'peer-incompatible' })
    await incompatible.dispose()
  })
})
