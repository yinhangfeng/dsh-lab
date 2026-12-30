import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { EnginePeerSnapshot, PeerEngine } from '../../src/network/engine.js'
import type { PeerPresence } from '../../src/network/protocol.js'
import { generateIdentity } from '../../src/network/crypto.js'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  type ForkImportPayload,
  type NetworkConfig,
} from '../../src/network/types.js'

const SOURCE_ID = '0123456789abcdef'
const MAC_ID = 'fedcba9876543210'
const identity = generateIdentity()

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

function shares(entries: Record<string, string>): WorkspaceShareProvider {
  return {
    list: () => Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId })),
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      Object.entries(entries).some(([id, value]) => value === sharedId && id !== exceptWorkspaceId),
    subscribe: () => () => {},
  }
}

function presence(overrides: Partial<PeerPresence> = {}): PeerPresence {
  return {
    nodeId: MAC_ID,
    displayName: 'MacBook Pro',
    publicKeyHex: 'b'.repeat(64),
    protocolVersion: NETWORK_PROTOCOL_VERSION,
    pluginVersion: '0.4.3',
    capabilities: [...NETWORK_CAPABILITIES],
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
    nodeId: MAC_ID,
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

function makeStore() {
  const imports = new Map<
    string,
    {
      sourceNode: string
      sourceSession: string
      atSeq: number
      sharedId: string
      nodeId: string
      sessionId: string
      cwd: string
      createdAt: number
    }
  >()
  const sources: Array<Record<string, unknown>> = []
  const calls: Array<Record<string, unknown>> = []
  return {
    imports,
    sources,
    calls,
    getSession: () => undefined,
    setSession: async (_id: string, state: unknown) => state,
    getTrustPin: () => undefined,
    recordCall: async (entry: Record<string, unknown>) => {
      calls.push(entry)
      return entry
    },
    listCalls: () => [],
    getForkImport: (key: string) => imports.get(key),
    recordForkImport: vi.fn(async (record: typeof imports extends Map<string, infer V> ? V : never) => {
      imports.set(`${record.sourceNode}\u0000${record.sourceSession}\u0000${record.atSeq}`, record)
      return record
    }),
    removeForkImport: vi.fn(async (key: string) => {
      imports.delete(key)
    }),
    listSourceForks: (sessionId: string) => sources.filter((record) => record.sourceSession === sessionId) as never[],
    recordSourceFork: vi.fn(async (record: Record<string, unknown>) => {
      sources.push(record)
      return record
    }),
  }
}

function events() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: {} },
    { seq: 1, type: 'message', time: 2, data: {} },
    { seq: 2, type: 'turn/end', time: 3, data: {} },
    { seq: 3, type: 'turn/start', time: 4, data: {} },
  ] as never[]
}

function payload(overrides: Partial<ForkImportPayload> = {}): ForkImportPayload {
  return {
    schemaVersion: 10,
    atSeq: 2,
    inheritedEventCount: 3,
    sourceNode: SOURCE_ID,
    sourceSession: 's1',
    sharedId: 'dsh-lab',
    agentPreset: 'coding',
    seed: [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'message', time: 2, data: {} },
      { seq: 2, type: 'turn/end', time: 3, data: {} },
    ] as never[],
    ...overrides,
  }
}

function setup(
  options: {
    root?: string
    peers?: EnginePeerSnapshot[]
    shares?: Record<string, string>
    workspaces?: WorkspaceRegistryEntry[]
    environments?: { mainDirectory: (id: string) => string }
    agents?: unknown
    sessionData?: unknown
    presets?: unknown
    readSession?: unknown
    store?: ReturnType<typeof makeStore>
    config?: Partial<NetworkConfig>
    ctxOn?: (name: string, handler: (...args: unknown[]) => void) => () => void
  } = {},
) {
  const root = options.root ?? '/work/win'
  const workspaces = options.workspaces ?? [{ id: 'ws-win', path: root, title: 'win', sessionIds: ['s1'] }]
  const entity = { attachSession: vi.fn(async () => undefined) }
  const registry = {
    list: () => workspaces,
    get: () => entity,
    ...(options.environments === undefined ? {} : { environments: options.environments }),
  }
  const sessionData = options.sessionData ?? {
    create: vi.fn(async (id: string, meta: Record<string, unknown>, createOptions: unknown) => ({
      header: { id, ...meta },
      createOptions,
      close: vi.fn(async () => undefined),
    })),
  }
  const defaultAgents = {
    createFromData: vi.fn(
      async (data: { header: { id: string } }, creation?: { setup?: (ctx: unknown) => Promise<void> }) => {
        await creation?.setup?.({ on: vi.fn(() => () => undefined) })
        return { agent: { session: { id: data.header.id } }, dispose: async () => undefined }
      },
    ),
  }
  const ctx: Record<string, unknown> = {
    get: (name: string) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'agentPresets') return options.presets
      return undefined
    },
    workspaceRegistry: registry,
    sessions: { get: (id: string) => (id === 's1' ? { header: { cwd: root } } : undefined) },
    sessionQuery: {
      readSession: options.readSession ?? vi.fn(async () => ({ events: events(), session: { agentPreset: 'coding' } })),
    },
    sessionData,
    agents: options.agents === undefined ? defaultAgents : options.agents,
    tools: { getAll: () => [] },
  }
  if (options.ctxOn !== undefined) ctx.on = options.ctxOn
  const store = options.store ?? makeStore()
  const requestRpc = vi.fn(async (..._args: unknown[]) => ({
    ok: true,
    result: { sessionId: 'child-session', cwd: '/work/mac' },
  }))
  const engine = {
    peers: () => options.peers ?? [peer()],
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
  const log = vi.fn()
  const service = new NetworkService(ctx as unknown as Context, {
    readConfig: () => config(options.config),
    store: store as never,
    identity,
    workspaceShares: shares(options.shares ?? { 'ws-win': 'dsh-lab' }),
    now: () => 500,
    log,
  })
  service.setEngine(engine)
  return { service, store, requestRpc, log, entity, ctx, registry, engine }
}

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempDir(prefix = 'dev-kit-fork-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

describe('NetworkService.forkToNode', () => {
  it('builds the seeded payload from the latest completed turn and persists the source record', async () => {
    const { service, store, requestRpc, log } = setup()
    const result = await service.forkToNode('s1', MAC_ID)
    expect(result).toEqual({ targetNode: MAC_ID, targetSessionId: 'child-session', cwd: '/work/mac', atSeq: 2 })
    expect(requestRpc).toHaveBeenCalledWith(
      MAC_ID,
      {
        method: 'fork.import',
        payload: {
          schemaVersion: 10,
          atSeq: 2,
          inheritedEventCount: 3,
          sourceNode: identity.nodeId,
          sourceNodeName: 'Workstation WSL',
          sourceSession: 's1',
          sourceTitle: 's1',
          sourceCwd: '/work/win',
          sourceCategory: null,
          sourcePreset: { id: 'coding' },
          sourceRoute: null,
          sourceAncestors: [],
          sharedId: 'dsh-lab',
          agentPreset: 'coding',
          seed: [
            { seq: 0, type: 'turn/start', time: 1, data: {} },
            { seq: 1, type: 'message', time: 2, data: {} },
            { seq: 2, type: 'turn/end', time: 3, data: {} },
            { seq: 3, type: 'session/end-seed', time: 3, data: { inherited: true } },
          ],
        },
      },
      30_000,
    )
    expect(store.sources).toEqual([
      {
        sourceSession: 's1',
        targetNode: MAC_ID,
        targetSessionId: 'child-session',
        cwd: '/work/mac',
        atSeq: 2,
        sharedId: 'dsh-lab',
        createdAt: 500,
      },
    ])
    expect(log).not.toHaveBeenCalled()
  })

  it('honours an explicit boundary and rejects invalid boundaries or missing query readers', async () => {
    const noPreset = setup({
      readSession: async () => ({ events: events(), session: {} }),
    })
    await expect(noPreset.service.forkToNode('s1', MAC_ID, 1)).resolves.toMatchObject({ atSeq: 1 })
    expect(noPreset.requestRpc.mock.calls[0]![1]).not.toHaveProperty('payload.agentPreset')

    const noTurnEnd = setup({
      readSession: async () => ({
        events: [
          { seq: 0, type: 'turn/start', time: 1, data: {} },
          { seq: 1, type: 'message', time: 2, data: {} },
        ],
        session: { agentPreset: '' },
      }),
    })
    await expect(noTurnEnd.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({
      code: 'fork-no-completed-turn',
    })
    await expect(noTurnEnd.service.forkToNode('s1', MAC_ID, -1)).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(noTurnEnd.service.forkToNode('s1', MAC_ID, 1.5)).rejects.toMatchObject({
      code: 'invalid-request',
    })
    await expect(noTurnEnd.service.forkToNode('s1', MAC_ID, 9)).rejects.toMatchObject({ code: 'invalid-request' })

    const noQuery = setup()
    ;(noQuery.ctx as { sessionQuery?: unknown }).sessionQuery = undefined
    await expect(noQuery.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('validates local service, target and shared workspace capabilities', async () => {
    const disabled = setup({ config: { enabled: false } })
    await expect(disabled.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'disabled' })
    const { service } = setup()
    await expect(service.forkToNode('s1', identity.nodeId)).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(service.forkToNode('missing', MAC_ID)).rejects.toMatchObject({ code: 'workspace-share-missing' })
    await expect(service.forkToNode('s1', 'deadbeefdeadbeef')).rejects.toMatchObject({ code: 'node-unknown' })

    const noShare = setup({ shares: {} })
    await expect(noShare.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'workspace-share-missing' })
    const offline = setup({ peers: [peer({ online: false })] })
    await expect(offline.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'node-offline' })
    const incompatible = setup({ peers: [peer({ compatible: false })] })
    await expect(incompatible.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'peer-incompatible' })
    const noCap = setup({ peers: [peer({ presence: presence({ capabilities: ['health'] }) })] })
    await expect(noCap.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'peer-incompatible' })
    const otherWorkspace = setup({
      peers: [peer({ presence: presence({ workspaces: [{ sharedId: 'other', path: '/x' }] }) })],
    })
    await expect(otherWorkspace.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({
      code: 'workspace-share-missing',
    })
    const disabledPeer = setup({ peers: [peer({ trustState: 'disabled' })] })
    await expect(disabledPeer.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'peer-untrusted' })
    const noEngine = setup()
    noEngine.service.setEngine(undefined)
    await expect(noEngine.service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: 'node-unknown' })
  })

  it('maps peer RPC failures and malformed responses to safe NetworkErrors', async () => {
    const test = async (response: unknown, rejection: Error | undefined, expected: string) => {
      const { service, requestRpc } = setup()
      if (rejection !== undefined) requestRpc.mockRejectedValueOnce(rejection)
      else requestRpc.mockResolvedValueOnce(response as never)
      await expect(service.forkToNode('s1', MAC_ID)).rejects.toMatchObject({ code: expected })
    }
    await test(undefined, new Error('node-offline'), 'node-offline')
    await test(undefined, new Error('identity-mismatch'), 'peer-untrusted')
    await test(undefined, new Error('peer-identity-mismatch'), 'peer-untrusted')
    await test(undefined, new Error('boom'), 'unavailable')
    await test(undefined, 'not-an-error' as never, 'unavailable')
    await test(null, undefined, 'unavailable')
    await test([], undefined, 'unavailable')
    await test({ ok: 'yes' }, undefined, 'unavailable')
    await test({ ok: false, error: 'unavailable' }, undefined, 'unavailable')
    await test({ ok: true }, undefined, 'unavailable')
    await test({ ok: true, result: { sessionId: '', cwd: '/work/mac' } }, undefined, 'unavailable')
    await test({ ok: true, result: { sessionId: 'child', cwd: '' } }, undefined, 'unavailable')
  })

  it('still returns the fork when source fork persistence fails', async () => {
    const store = makeStore()
    store.recordSourceFork.mockRejectedValueOnce(new Error('disk full'))
    const { service, log } = setup({ store })
    await expect(service.forkToNode('s1', MAC_ID)).resolves.toMatchObject({ targetSessionId: 'child-session' })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be persisted: disk full'))
  })
})

describe('NetworkService.importFork', () => {
  it('rejects malformed payloads strictly', async () => {
    const { service } = setup()
    const invalid: unknown[] = [
      null,
      [],
      'text',
      { ...payload(), schemaVersion: 3 },
      { ...payload(), atSeq: -1 },
      { ...payload(), atSeq: 1.5 },
      { ...payload(), inheritedEventCount: 2 },
      { ...payload(), sourceNode: '' },
      { ...payload(), sourceNode: 1 },
      { ...payload(), sourceSession: '' },
      { ...payload(), sourceSession: null },
      { ...payload(), sharedId: ' bad ' },
      { ...payload(), sharedId: 'bad\u0001id' },
      { ...payload(), agentPreset: 1 },
      { ...payload(), agentPreset: 'x'.repeat(257) },
      { ...payload(), seed: 'bad' },
      { ...payload(), seed: [] },
      { ...payload(), seed: [null, { seq: 1, type: 'x' }, { seq: 2, type: 'y' }] },
      {
        ...payload(),
        seed: [
          { seq: 1, type: 'x' },
          { seq: 1, type: 'x' },
          { seq: 2, type: 'y' },
        ],
      },
      {
        ...payload(),
        seed: [
          { seq: 0, type: 1 },
          { seq: 1, type: 'x' },
          { seq: 2, type: 'y' },
        ],
      },
    ]
    for (const body of invalid) {
      await expect(service.importFork(body)).rejects.toMatchObject({ code: 'invalid-request' })
    }
  })

  it('binds fork.import sourceNode to the authenticated peer identity', async () => {
    const root = await tempDir()
    const { service } = setup({
      root,
      workspaces: [{ id: 'ws-win', path: root, sessionIds: ['s1'] }],
      shares: { 'ws-win': 'dsh-lab' },
    })
    await expect(service.importFork(payload(), MAC_ID)).rejects.toMatchObject({ code: 'invalid-request' })
  })

  it('requires an existing shared workspace directory and a live agents service', async () => {
    const root = await tempDir()
    const missing = join(root, 'missing')
    const file = join(root, 'file.txt')
    await writeFile(file, 'x')
    const relative = setup({
      root,
      workspaces: [{ id: 'ws-win', path: root, sessionIds: ['s1'] }],
      shares: { 'ws-win': 'dsh-lab' },
    })
    await expect(relative.service.importFork({ ...payload(), sharedId: 'other' })).rejects.toMatchObject({
      code: 'workspace-share-missing',
    })
    const missingService = setup({
      root,
      workspaces: [{ id: 'ws-win', path: missing, sessionIds: ['s1'] }],
      shares: { 'ws-win': 'dsh-lab' },
    })
    await expect(missingService.service.importFork(payload())).rejects.toMatchObject({
      code: 'workspace-share-missing',
    })
    const fileService = setup({
      root,
      workspaces: [{ id: 'ws-win', path: file, sessionIds: ['s1'] }],
      shares: { 'ws-win': 'dsh-lab' },
    })
    await expect(fileService.service.importFork(payload())).rejects.toMatchObject({ code: 'workspace-share-missing' })
    const noAgents = setup({ root, agents: {}, workspaces: [{ id: 'ws-win', path: root }] })
    await expect(noAgents.service.importFork(payload())).rejects.toMatchObject({ code: 'unavailable' })
    const noSessionData = setup({ root, sessionData: {}, workspaces: [{ id: 'ws-win', path: root }] })
    await expect(noSessionData.service.importFork(payload())).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('creates a seeded Session through createFromData, attaches it to the workspace, persists the import and is idempotent', async () => {
    const root = await tempDir()
    const dispose = vi.fn(async () => undefined)
    const sessionData = {
      create: vi.fn(async (id: string, meta: Record<string, unknown>, options: unknown) => ({
        header: { id, ...meta },
        createOptions: options,
        close: vi.fn(async () => undefined),
      })),
    }
    const agentCtx = { on: vi.fn(() => () => undefined) }
    const createFromData = vi.fn(
      async (data: { header: { id: string } }, creation?: { setup?: (ctx: unknown) => Promise<void> }) => {
        await creation?.setup?.(agentCtx)
        return { agent: { session: { id: data.header.id } }, dispose }
      },
    )
    const presets = {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => ({ id: 'coding' })),
    }
    const { service, store, entity } = setup({
      root,
      workspaces: [{ id: 'ws-win', path: `${root}/`, title: 'lab', sessionIds: ['s1'] }],
      agents: { createFromData },
      sessionData,
      presets,
    })
    const first = await service.importFork(payload())
    const childId = String(sessionData.create.mock.calls[0]![0])
    expect(first).toEqual({ nodeId: identity.nodeId, sessionId: childId, cwd: root })
    expect(sessionData.create).toHaveBeenCalledWith(
      expect.any(String),
      { cwd: root, isSeeded: true, agentPreset: 'coding' },
      { inheritedEventCount: 3, seed: payload().seed },
    )
    expect(createFromData).toHaveBeenCalledTimes(1)
    expect(createFromData.mock.calls[0]![0]).toMatchObject({
      header: { id: childId, cwd: root, agentPreset: 'coding' },
    })
    expect(createFromData.mock.calls[0]![1]).toMatchObject({ mode: 'create' })
    expect(presets.resolve).toHaveBeenCalledWith('coding')
    expect(presets.mount).toHaveBeenCalledWith(agentCtx, 'coding')
    expect(agentCtx.on).toHaveBeenCalledWith('agent/pre-step', expect.any(Function), { prepend: true })
    expect(entity.attachSession).toHaveBeenCalledWith(childId)
    expect(store.recordForkImport).toHaveBeenCalledWith({
      sourceNode: SOURCE_ID,
      sourceSession: 's1',
      atSeq: 2,
      sharedId: 'dsh-lab',
      nodeId: identity.nodeId,
      sessionId: childId,
      cwd: root,
      createdAt: 500,
    })
    const second = await service.importFork(payload())
    expect(second).toEqual({ ...first, alreadyExisted: true })
    expect(sessionData.create).toHaveBeenCalledTimes(1)
    expect(createFromData).toHaveBeenCalledTimes(1)
    await expect(service.handleRpcRequest({ method: 'fork.import', payload: payload() })).resolves.toEqual({
      ok: true,
      result: { ...first, alreadyExisted: true },
    })
  })

  it('uses createFromData instead of the Host 0.4-rejected seeded agents.create path', async () => {
    const root = await tempDir()
    const create = vi.fn(() => {
      throw new Error(
        'ctx.agents.create() starts an empty Session. Use ctx.agents.createFromData() to import or fork history.',
      )
    })
    const createFromData = vi.fn(async (data: { header: { id: string } }) => ({
      agent: { session: { id: data.header.id } },
      dispose: async () => undefined,
    }))
    const sessionData = {
      create: vi.fn(async (id: string, meta: Record<string, unknown>) => ({
        header: { id, ...meta },
        close: vi.fn(async () => undefined),
      })),
    }
    const { service } = setup({
      root,
      workspaces: [{ id: 'ws-win', path: root, sessionIds: ['s1'] }],
      agents: { create, createFromData },
      sessionData,
    })
    await expect(service.importFork(payload())).resolves.toMatchObject({ cwd: root })
    expect(create).not.toHaveBeenCalled()
    expect(createFromData).toHaveBeenCalledTimes(1)
    expect(sessionData.create).toHaveBeenCalledWith(
      expect.any(String),
      { cwd: root, isSeeded: true, agentPreset: 'coding' },
      { inheritedEventCount: 3, seed: payload().seed },
    )
  })

  it('resolves the shared workspace directory from the default environment on Host 0.4 records', async () => {
    const root = await tempDir()
    const dispose = vi.fn(async () => undefined)
    const sessionData = {
      create: vi.fn(async (id: string, meta: Record<string, unknown>) => ({
        header: { id, ...meta },
        close: vi.fn(async () => undefined),
      })),
    }
    const createFromData = vi.fn(async (data: { header: { id: string } }) => ({
      agent: { session: { id: data.header.id } },
      dispose,
    }))
    const mainDirectory = vi.fn((id: string) => {
      if (id === 'env-win') return root
      throw new Error('unknown environment')
    })
    const { service, entity, requestRpc } = setup({
      root,
      workspaces: [{ id: 'ws-win', defaultEnvironmentId: 'env-win', title: 'win', sessionIds: ['s1'] }],
      environments: { mainDirectory },
      agents: { createFromData },
      sessionData,
    })
    const imported = await service.importFork(payload())
    expect(imported).toEqual({ nodeId: identity.nodeId, sessionId: expect.any(String), cwd: root })
    expect(sessionData.create).toHaveBeenCalledWith(
      expect.any(String),
      { cwd: root, isSeeded: true, agentPreset: 'coding' },
      { inheritedEventCount: 3, seed: payload().seed },
    )
    expect(entity.attachSession).toHaveBeenCalledWith(imported.sessionId)

    const pushed = await service.forkToNode('s1', MAC_ID)
    expect(pushed).toMatchObject({ targetNode: MAC_ID, targetSessionId: 'child-session', atSeq: 2 })
    expect(requestRpc).toHaveBeenCalledWith(
      MAC_ID,
      expect.objectContaining({
        method: 'fork.import',
        payload: expect.objectContaining({ sourceCwd: root }),
      }),
      30_000,
    )
    expect(mainDirectory).toHaveBeenCalledWith('env-win')
    await service.dispose()
  })

  it('handles missing preset, missing workspace get, empty session id fallback and persist failures', async () => {
    const root = await tempDir()
    const createdMeta: Array<Record<string, unknown>> = []
    const sessionData = {
      create: vi.fn(async (id: string, meta: Record<string, unknown>) => {
        createdMeta.push(meta)
        return { header: { id, ...meta }, close: vi.fn(async () => undefined) }
      }),
    }
    const createFromData = vi.fn(async (data: { header: { id: string } }) => ({
      agent: { session: { id: data.header.id } },
      dispose: async () => undefined,
    }))
    const store = makeStore()
    store.recordForkImport.mockRejectedValueOnce(new Error('storage down'))
    const { service, log } = setup({
      root,
      store,
      workspaces: [{ id: 'ws-win', path: root }],
      agents: { createFromData },
      sessionData,
    })
    delete (service.workspaceRegistry() as unknown as { get?: () => unknown }).get
    const { agentPreset: _preset, ...withoutPreset } = payload()
    const result = await service.importFork(withoutPreset)
    expect(result.cwd).toBe(root)
    expect(createdMeta[0]).toEqual({ cwd: root, isSeeded: true })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be persisted: storage down'))

    const fallbackSessionData = {
      create: vi.fn(async (id: string, meta: Record<string, unknown>) => ({
        header: { id, ...meta },
        close: vi.fn(async () => undefined),
      })),
    }
    const fallbackCreate = vi.fn(async () => ({
      agent: { session: { id: undefined } },
      dispose: async () => undefined,
    }))
    const fallback = setup({
      root,
      workspaces: [{ id: 'ws-win', path: root }],
      agents: { createFromData: fallbackCreate },
      sessionData: fallbackSessionData,
    })
    const r = await fallback.service.importFork(payload({ sourceSession: 'other' }))
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('disposes the handle when attaching to the workspace fails', async () => {
    const root = await tempDir()
    const dispose = vi.fn(async () => undefined)
    const createFromData = vi.fn(async () => ({ agent: { session: { id: 'child-fail' } }, dispose }))
    const { service, log, entity } = setup({ root, agents: { createFromData } })
    entity.attachSession.mockRejectedValueOnce(new Error('attach failed'))
    await expect(service.importFork(payload())).rejects.toMatchObject({ code: 'unavailable' })
    expect(dispose).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not attach session child-fail'))
  })

  it('returns persisted imports when still attached and recreates stale ones', async () => {
    const root = await tempDir()
    const store = makeStore()
    const key = `${SOURCE_ID}\u0000s1\u00002`
    store.imports.set(key, {
      sourceNode: SOURCE_ID,
      sourceSession: 's1',
      atSeq: 2,
      sharedId: 'dsh-lab',
      nodeId: identity.nodeId,
      sessionId: 'persisted-child',
      cwd: root,
      createdAt: 1,
    })
    const createFromData = vi.fn(async () => ({
      agent: { session: { id: 'new-child' } },
      dispose: async () => undefined,
    }))
    const attached = setup({
      root,
      store,
      workspaces: [{ id: 'ws-win', path: root, sessionIds: ['s1', 'persisted-child'] }],
      agents: { createFromData },
    })
    await expect(attached.service.importFork(payload())).resolves.toEqual({
      nodeId: identity.nodeId,
      sessionId: 'persisted-child',
      cwd: root,
      alreadyExisted: true,
    })
    expect(createFromData).not.toHaveBeenCalled()

    const stale = setup({
      root,
      store: makeStore(),
      workspaces: [{ id: 'ws-win', path: root, sessionIds: ['s1'] }],
      agents: { createFromData },
    })
    stale.store.imports.set(key, {
      sourceNode: SOURCE_ID,
      sourceSession: 's1',
      atSeq: 2,
      sharedId: 'dsh-lab',
      nodeId: identity.nodeId,
      sessionId: 'stale-child',
      cwd: root,
      createdAt: 1,
    })
    await expect(stale.service.importFork(payload())).resolves.toMatchObject({ sessionId: 'new-child' })
    expect(stale.store.removeForkImport).toHaveBeenCalledWith(key)
    stale.store.removeForkImport.mockRejectedValueOnce(new Error('remove failed'))
    await expect(stale.service.importFork(payload({ sourceSession: 's2' }))).resolves.toMatchObject({
      sessionId: 'new-child',
    })
  })

  it('shares one in-flight import across concurrent retries and recovers after failure', async () => {
    const root = await tempDir()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const createFromData = vi.fn(async () => {
      await gate
      return { agent: { session: { id: 'child-concurrent' } }, dispose: async () => undefined }
    })
    const { service } = setup({ root, agents: { createFromData } })
    const first = service.importFork(payload())
    const second = service.importFork(payload())
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { nodeId: identity.nodeId, sessionId: 'child-concurrent', cwd: root },
      { nodeId: identity.nodeId, sessionId: 'child-concurrent', cwd: root },
    ])
    expect(createFromData).toHaveBeenCalledTimes(1)

    const failingCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error('agent down'))
      .mockResolvedValueOnce({ agent: { session: { id: 'child-retry' } }, dispose: async () => undefined })
    const retry = setup({ root, agents: { createFromData: failingCreate } })
    await expect(retry.service.importFork(payload())).rejects.toMatchObject({ code: 'unavailable' })
    await expect(retry.service.importFork(payload())).resolves.toMatchObject({ sessionId: 'child-retry' })
    expect(failingCreate).toHaveBeenCalledTimes(2)
  })

  it('rejects imports after disposal and releases fork sessions on demand and session disposal', async () => {
    const root = await tempDir()
    const dispose = vi.fn(async () => undefined)
    const listeners: Record<string, (...args: unknown[]) => void> = {}
    const createFromData = vi.fn(async () => ({ agent: { session: { id: 'child-1' } }, dispose }))
    const { service, ctx } = setup({
      root,
      agents: { createFromData },
      ctxOn: (name, handler) => {
        listeners[name] = handler
        return () => undefined
      },
    })
    const result = await service.importFork(payload())
    await service.releaseForkSession(result.sessionId)
    expect(dispose).toHaveBeenCalledTimes(1)
    await service.releaseForkSession('missing')

    const second = await service.importFork(payload({ sourceSession: 's2' }))
    listeners['session/disposed']?.({ id: second.sessionId })
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2))
    await service.dispose()
    await service.dispose()
    ;(ctx as { sessionQuery?: unknown }).sessionQuery = {
      readSession: async () => ({ events: events(), session: {} }),
    }
    await expect(service.importFork(payload({ sourceSession: 'after-dispose' }))).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('evicts the oldest in-memory import once the cache reaches its limit', async () => {
    const root = await tempDir()
    let index = 0
    const createFromData = vi.fn(async () => ({
      agent: { session: { id: `child-${index}` } },
      dispose: async () => undefined,
    }))
    const { service } = setup({ root, agents: { createFromData }, workspaces: [{ id: 'ws-win', path: root }] })
    for (let i = 0; i < 257; i += 1) {
      index += 1
      await service.importFork(payload({ sourceSession: `s-${i}`, sharedId: 'dsh-lab' }))
    }
    expect(createFromData).toHaveBeenCalledTimes(257)
  })
})
