import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { PeerEngine, EnginePeerSnapshot } from '../../src/network/engine.js'
import type { PeerPresence } from '../../src/network/protocol.js'
import { generateIdentity } from '../../src/network/crypto.js'
import { PeerStream } from '../../src/network/peer-stream.js'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import {
  defineGatewayTool,
  defineRemoteTool,
  summarizeToolCatalog,
  type CatalogToolShape,
} from '../../src/network/tool-catalog.js'
import { PROXY_ARGUMENTS_MAX_BYTES, PROXY_RESULT_MAX_BYTES } from '../../src/network/proxy-policy.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  NETWORK_SCHEMA_VERSION,
  type NetworkConfig,
  type NetworkSessionState,
  type NetworkSharedWorkspace,
  type NodeToolCatalog,
  type NodeToolDescriptor,
  type ToolAttribution,
} from '../../src/network/types.js'

const WIN_CWD = '/work/dsh-lab'
const MAC_CWD = '/work/mac-dsh-lab'
const MAC_ID = 'fedcba9876543210'
const OFF_ID = '1111111111111111'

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

function memoryStore(initial?: Record<string, NetworkSessionState>) {
  const sessions = new Map(Object.entries(initial ?? {}))
  const calls: ToolAttribution[] = []
  const sources: Array<Record<string, unknown>> = []
  return {
    sessions,
    calls,
    sources,
    getSession: (sessionId: string) => sessions.get(sessionId),
    setSession: async (sessionId: string, state: NetworkSessionState) => {
      sessions.set(sessionId, state)
      return state
    },
    recordCall: async (entry: ToolAttribution) => {
      calls.push(entry)
      return entry
    },
    updateCallOutcome: async (callId: string, outcome: NonNullable<ToolAttribution['outcome']>) => {
      const index = calls.findIndex((call) => call.callId === callId)
      if (index < 0) return undefined
      const updated = { ...calls[index]!, outcome }
      calls[index] = updated
      return updated
    },
    listCalls: (sessionId: string) => calls.filter((call) => call.sessionId === sessionId),
    getForkImport: () => undefined,
    recordForkImport: async (record: unknown) => record,
    removeForkImport: async () => {},
    listSourceForks: (sessionId: string) => sources.filter((record) => record.sourceSession === sessionId) as never[],
    recordSourceFork: async (record: unknown) => {
      sources.push(record as Record<string, unknown>)
      return record
    },
    setTrustPin: async (record: unknown) => record,
    getTrustPin: () => undefined,
    listTrustPins: () => [],
  }
}

function shares(entries: Record<string, string>): WorkspaceShareProvider {
  const listeners = new Set<() => void>()
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function png() {
  return {
    udp4: null,
    udp6: null,
    lan: [],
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
    workspaces: [{ sharedId: 'dsh-lab', path: MAC_CWD, title: 'dsh-lab' }],
    presets: [],
    endpoints: png(),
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
    rttMs: 7,
    trustState: 'pinned',
    lastError: null,
    lastAttemptAt: 10,
    lastSuccessAt: 11,
    consecutiveFailures: 0,
    presence: presence(),
  }
  const merged = { ...base, ...overrides }
  if (overrides.presence !== undefined && overrides.presence !== null) {
    merged.presence = { ...presence(), ...overrides.presence }
  }
  if (merged.presence !== null && merged.presence.nodeId !== merged.nodeId) {
    merged.presence = { ...merged.presence, nodeId: merged.nodeId, displayName: merged.displayName }
  }
  return merged
}

type MockRpc = (nodeId: string, body: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<unknown>

function mockEngine(initialPeers: EnginePeerSnapshot[] = []) {
  let peers = initialPeers
  const requestRpc = vi.fn<MockRpc>(async () => ({ ok: true }))
  const openExecStream = vi.fn(
    async () =>
      new PeerStream(1, 'exec', {
        sendData: () => undefined,
        sendFin: () => undefined,
        sendRst: () => undefined,
        onClosed: () => undefined,
      }),
  )
  const gatewayAction = vi.fn(async () => undefined)
  const trustPeer = vi.fn(async () => undefined)
  const setTrustAutoSwitch = vi.fn(async () => true)
  const publishPresence = vi.fn()
  let gatewayRunning = false
  let gatewayLastError: string | null = null
  const gatewayMembers = [
    {
      nodeId: MAC_ID,
      displayName: 'MacBook Pro',
      publicKeyHex: 'b'.repeat(64),
      state: 'authorized' as const,
      online: true,
    },
  ]
  const engine = {
    peers: () => peers,
    peerDiagnostics: () =>
      peers.map((item) => ({
        nodeId: item.nodeId,
        name: item.displayName,
        description: item.presence?.description ?? '',
        autoSwitch: true,
        transport: item.sessionStatus === 'open' ? item.transport : 'none',
        status: item.online ? 'online' : 'offline',
        lastAttemptAt: item.lastAttemptAt,
        lastSuccessAt: item.lastSuccessAt,
        lastError: item.lastError,
        consecutiveFailures: item.consecutiveFailures,
        execRegistered: false,
        protocolVersion: item.presence?.protocolVersion ?? null,
        pluginVersion: item.presence?.pluginVersion ?? null,
        capabilities: item.presence?.capabilities ?? [],
        compatible: item.presence === null ? null : item.compatible,
        ...(item.incompatibleReason === undefined ? {} : { incompatibleReason: item.incompatibleReason }),
        rttMs: item.rttMs,
        publicKeyFingerprint: item.nodeId,
        trustState: item.trustState,
      })),
    requestRpc,
    openExecStream,
    gatewayAction,
    trustPeer,
    setTrustAutoSwitch,
    publishPresence,
    get gatewayRunning() {
      return gatewayRunning
    },
    get gatewayLastError() {
      return gatewayLastError
    },
    gatewayMemberDiagnostics: () => gatewayMembers,
    clientDiagnostics: {
      state: 'authorized' as const,
      gatewayUrl: 'http://127.0.0.1:39871',
      lastError: null,
      lastConnectedAt: 20,
      reconnectAttempt: 0,
    },
    transportSnapshot: () => ({
      natType: 'cone',
      localEndpoints: ['192.0.2.10:39871'],
      publicEndpoint: '198.51.100.10:39871',
      gatewayUdpPorts: [39871, 39872],
    }),
  } as unknown as PeerEngine
  return {
    engine,
    requestRpc,
    openExecStream,
    gatewayAction,
    trustPeer,
    publishPresence,
    setPeers(next: EnginePeerSnapshot[]) {
      peers = next
    },
    setGatewayState(running: boolean, error: string | null) {
      gatewayRunning = running
      gatewayLastError = error
    },
  }
}

type TestTool = CatalogToolShape

function context(
  options: {
    cwd?: string
    tools?: TestTool[]
    scopedTools?: TestTool[]
    toolsExecute?: (input: {
      calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
      agent?: unknown
      signal: AbortSignal
    }) => Promise<unknown>
    scopedToolsForAgent?: (agent: { preset?: string }) => TestTool[]
    agentRuntime?: Record<string, unknown>
    presets?: unknown
    userQuestions?: unknown
    attachments?: unknown
    agents?: Map<string, unknown>
    workspaces?: WorkspaceRegistryEntry[]
    environments?: { mainDirectory: (id: string) => string }
    registry?: boolean
  } = {},
) {
  const workspaces = options.workspaces ?? [{ id: 'ws-win', path: WIN_CWD, title: 'dsh-lab', sessionIds: ['s1'] }]
  const registry = {
    list: () => workspaces,
    ...(options.environments === undefined ? {} : { environments: options.environments }),
  }
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const ctx: Record<string, unknown> = {
    sessions: {
      get: (id: string) => (id === 's1' ? { header: { cwd: options.cwd ?? WIN_CWD } } : undefined),
    },
    tools: {
      getAll: (scopeKey?: object) => {
        if (scopeKey === undefined) return options.tools ?? []
        if (options.scopedToolsForAgent !== undefined)
          return options.scopedToolsForAgent(scopeKey as { preset?: string })
        return options.scopedTools ?? []
      },
      ...(options.scopedToolsForAgent === undefined
        ? {}
        : {
            get: (name: string, scopeKey?: object) =>
              options.scopedToolsForAgent!(scopeKey as { preset?: string }).find((tool) => tool.name === name),
          }),
      ...(options.toolsExecute === undefined ? {} : { execute: options.toolsExecute }),
    },
    on: (name: string, listener: (...args: unknown[]) => void) => {
      let set = listeners.get(name)
      if (set === undefined) {
        set = new Set()
        listeners.set(name, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
    __emit: (name: string, ...args: unknown[]) => {
      for (const listener of Array.from(listeners.get(name) ?? [])) listener(...args)
    },
    __askQuestion: async (request: unknown) => {
      const listener = Array.from(listeners.get('user-questions/request') ?? [])[0]
      if (listener === undefined) throw new Error('no user-question listener')
      return await listener(request, async () => {
        throw new Error('no answerer')
      })
    },
  }
  if (options.registry !== false) {
    ctx.get = (name: string) =>
      name === 'workspaceRegistry'
        ? registry
        : name === 'agentPresets'
          ? options.presets
          : name === 'userQuestions'
            ? options.userQuestions
            : name === 'attachments'
              ? options.attachments
              : name === 'agents' && (options.agents !== undefined || options.agentRuntime !== undefined)
                ? {
                    ...(options.agents === undefined ? {} : { get: (id: unknown) => options.agents?.get(String(id)) }),
                    ...options.agentRuntime,
                  }
                : undefined
  }
  return ctx as unknown as Context
}

const identity = generateIdentity()
function make(
  options: {
    config?: Partial<NetworkConfig>
    store?: ReturnType<typeof memoryStore>
    identity?: typeof globalThis extends never ? never : ReturnType<typeof generateIdentity>
    shares?: WorkspaceShareProvider
    ctx?: Context
    engine?: PeerEngine
    hostname?: () => string
    now?: () => number
    log?: (message: string) => void
    pluginVersion?: string
  } = {},
) {
  const store = options.store ?? memoryStore()
  const service = new NetworkService(options.ctx ?? context(), {
    readConfig: () => config(options.config),
    store: store as never,
    identity: { ...identity, ...options.identity },
    ...(options.shares === undefined ? {} : { workspaceShares: options.shares }),
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.pluginVersion === undefined ? {} : { pluginVersion: options.pluginVersion }),
  })
  if (options.engine !== undefined) service.setEngine(options.engine)
  return { service, store }
}

function decodeRpcFrame(chunks: readonly (string | Buffer)[]) {
  const buffer = Buffer.concat(chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))))
  expect(buffer.readUInt32BE(0)).toBe(0x44525350)
  const headerLength = buffer.readUInt32BE(4)
  const response = JSON.parse(buffer.subarray(8, 8 + headerLength).toString('utf8'))
  return { response, blobs: buffer.subarray(8 + headerLength) }
}

function fakeStream(payload: string | Error, options: { closed?: boolean } = {}) {
  const written: Buffer[] = []
  let ended = false
  const append = (data: string | Buffer): boolean => {
    written.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
    return true
  }
  const stream = {
    isClosed: options.closed ?? false,
    collect: async () => {
      if (payload instanceof Error) throw payload
      return Buffer.from(payload)
    },
    write: append,
    writeAsync: async (data: string | Buffer) => append(data),
    end: () => {
      ended = true
      return true
    },
  }
  return { stream: stream as unknown as PeerStream, written, isEnded: () => ended }
}

describe('NetworkService identity, config and advertise', () => {
  it('requires a local node identity and normalizes display names', () => {
    expect(
      () =>
        new NetworkService(context(), {
          readConfig: () => config(),
          store: memoryStore() as never,
          identity: { ...identity, publicKeyHex: '', nodeId: '' },
        }),
    ).toThrow('requires a local node identity')
    expect(make({ config: { displayName: '  ' }, hostname: () => '  my-host  ' }).service.config.displayName).toBe(
      'my-host',
    )
    expect(make({ config: { displayName: '' }, hostname: () => '' }).service.config.displayName).toBe('dsh')
    expect(
      make({
        config: { displayName: '' },
        hostname: () => {
          throw new Error('no host')
        },
      }).service.config.displayName,
    ).toBe('dsh')
  })

  it('reports configuration notes and treats nodes as unconfigured until network is ready', () => {
    const { service } = make({
      config: { networkId: 'bad', joinKey: 'bad', role: 'member', gatewayUrl: 'ftp://bad' },
      engine: mockEngine([peer()]).engine,
    })
    expect(service.configNotes).toEqual(
      expect.arrayContaining(['network-id-invalid', 'join-key-invalid', 'gateway-invalid', 'network-incomplete']),
    )
    expect(service.nodes('s1').find((node) => node.id === MAC_ID)?.status).toBe('unconfigured')
    const disabled = make({ config: { enabled: false } }).service
    expect(disabled.view('s1').notes).toContain('disabled')
    expect(disabled.nodes('s1').find((node) => node.id === identity.nodeId)?.status).toBe('self')
  })

  it('resolves static advertise info and refreshes detected gateway addresses', async () => {
    const manual = make({ config: { gatewayUrl: 'https://gw.example:8443' } }).service
    expect(manual.effectiveAdvertiseUrl()).toBe('https://gw.example:8443')
    expect(await manual.refreshAdvertise()).toMatchObject({ source: 'manual', url: 'https://gw.example:8443' })
    const bound = make({ config: { gatewayBindHost: '192.0.2.1' } }).service
    expect(bound.effectiveAdvertiseUrl()).toBe('http://192.0.2.1:39871')
    const detected = make({
      config: { gatewayBindHost: '0.0.0.0' },
      now: () => 5,
    }).service
    const changed = vi.fn()
    detected.onPeersChanged(changed)
    const info = await detected.refreshAdvertise()
    expect(['default-route', 'interface', 'loopback']).toContain(info.source)
    expect(detected.effectiveAdvertiseUrl()).toBe(info.url)
    const member = make({ config: { role: 'member', gatewayUrl: 'http://gateway.example' } }).service
    expect(await member.refreshAdvertise()).toMatchObject({ source: 'manual' })
  })

  it('wires workspace share subscriptions to presence and fork cleanup to session disposal', () => {
    const listeners: Record<string, (...args: unknown[]) => void> = {}
    const off = vi.fn()
    const ctx = {
      ...(context() as object),
      on: (name: string, handler: (...args: unknown[]) => void) => {
        listeners[name] = handler
        return off
      },
    } as unknown as Context
    const mock = mockEngine()
    const shareListeners = new Set<() => void>()
    const provider: WorkspaceShareProvider = {
      ...shares({ 'ws-win': 'dsh-lab' }),
      subscribe: (listener) => {
        shareListeners.add(listener)
        return () => shareListeners.delete(listener)
      },
    }
    const { service } = make({ ctx, shares: provider, engine: mock.engine })
    for (const listener of shareListeners) listener()
    expect(mock.publishPresence).toHaveBeenCalled()
    listeners['session/disposed']?.({ id: 'unknown' })
    expect(off).toBeDefined()
    const change = vi.fn()
    service.onStateChanged(change)
    service.notifyPeersChanged()
    expect(change).toHaveBeenCalledWith(undefined)
  })
})

describe('NetworkService workspaces, nodes and selection', () => {
  it('resolves local and shared workspaces and exposes only absolute unique entries', () => {
    const ctx = context({
      workspaces: [
        { id: 'ws-win', path: `${WIN_CWD}/`, title: 'dsh-lab', sessionIds: ['s1'] },
        { id: 'ws-dup', path: '/work/other', title: 'dup' },
        { id: 'ws-rel', path: 'relative/path' },
      ],
    })
    const { service } = make({
      ctx,
      shares: shares({ 'ws-win': 'dsh-lab', 'ws-dup': 'dsh-lab', 'ws-rel': 'relative' }),
    })
    expect(service.sharedWorkspaces()).toEqual([{ sharedId: 'dsh-lab', path: WIN_CWD, title: 'dsh-lab' }])
    expect(service.resolveSharedWorkspace(' dsh-lab ')).toBe(WIN_CWD)
    expect(service.resolveSharedWorkspace('bad id')).toBeUndefined()
    expect(service.resolveSharedWorkspace('missing')).toBeUndefined()
    expect(service.localWorkspace('s1')?.id).toBe('ws-win')
    expect(service.sessionSharedId('s1')).toBe('dsh-lab')
    expect(service.localCwd('missing')).toBeNull()
    expect(service.sessionSharedId('missing')).toBeNull()
    expect(service.workspaceShares()).toHaveLength(3)

    const lexical = make({
      ctx: context({ workspaces: [{ id: 'ws-other', path: WIN_CWD }] }),
      shares: shares({ 'ws-other': 'dsh-lab' }),
    }).service
    expect(lexical.localWorkspace('s1')?.id).toBe('ws-other')
    const noRegistry = make({ ctx: context({ registry: false }), shares: shares({}) }).service
    expect(noRegistry.workspaceRegistry()).toBeUndefined()
    expect(noRegistry.sharedWorkspaces()).toEqual([])
    expect(noRegistry.localWorkspace('s1')).toBeUndefined()
    const throwing = make({ ctx: context({ registry: false }) }).service
    Object.assign(throwing, {
      workspaceRegistry: () => ({
        list: () => {
          throw new Error('bad')
        },
      }),
    })
    expect(throwing.localWorkspace('s1')).toBeUndefined()
  })

  it('resolves Host 0.4 workspaces through environments.mainDirectory when path is absent', () => {
    const mainDirectory = vi.fn((id: string) => {
      if (id === 'env-win') return WIN_CWD
      throw new Error('unknown environment')
    })
    const ctx = context({
      workspaces: [
        { id: 'ws-win', defaultEnvironmentId: 'env-win', title: 'dsh-lab', sessionIds: ['s1'] },
        { id: 'ws-missing', defaultEnvironmentId: 'env-missing', title: 'missing' },
        { id: 'ws-no-env', title: 'no-env' },
      ],
      environments: { mainDirectory },
    })
    const { service } = make({
      ctx,
      shares: shares({ 'ws-win': 'dsh-lab', 'ws-missing': 'missing', 'ws-no-env': 'no-env' }),
    })
    expect(service.sharedWorkspaces()).toEqual([{ sharedId: 'dsh-lab', path: WIN_CWD, title: 'dsh-lab' }])
    expect(service.resolveSharedWorkspace('dsh-lab')).toBe(WIN_CWD)
    expect(service.localWorkspace('s1')?.id).toBe('ws-win')
    expect(service.sessionSharedId('s1')).toBe('dsh-lab')
    expect(mainDirectory).toHaveBeenCalledWith('env-win')
    expect(mainDirectory).toHaveBeenCalledWith('env-missing')

    // The cwd fallback also matches a workspace resolved from its default environment.
    const byCwd = make({
      ctx: context({
        workspaces: [{ id: 'ws-win', defaultEnvironmentId: 'env-win', title: 'dsh-lab' }],
        environments: { mainDirectory: () => WIN_CWD },
      }),
      shares: shares({ 'ws-win': 'dsh-lab' }),
    }).service
    expect(byCwd.localWorkspace('s1')?.id).toBe('ws-win')
    expect(byCwd.sessionSharedId('s1')).toBe('dsh-lab')

    // A legacy `path` still wins over the environment lookup.
    const envLookup = vi.fn(() => '/from-env')
    const legacy = make({
      ctx: context({
        workspaces: [{ id: 'ws-legacy', path: '/legacy', defaultEnvironmentId: 'env-win' }],
        environments: { mainDirectory: envLookup },
      }),
      shares: shares({ 'ws-legacy': 'legacy' }),
    }).service
    expect(legacy.sharedWorkspaces()).toEqual([{ sharedId: 'legacy', path: '/legacy' }])
    expect(envLookup).not.toHaveBeenCalled()
  })

  it('builds node views from self and trusted compatible runtime peers', () => {
    const { service } = make({
      shares: shares({ 'ws-win': 'dsh-lab' }),
      engine: mockEngine([
        peer(),
        peer({ nodeId: '2222222222222222', displayName: 'Disabled', trustState: 'disabled' }),
        peer({ nodeId: '3333333333333333', displayName: 'Mismatch', trustState: 'identity-mismatch' }),
        peer({ nodeId: '4444444444444444', displayName: 'No presence', presence: null }),
        peer({
          nodeId: '5555555555555555',
          displayName: 'Old',
          compatible: false,
          incompatibleReason: 'protocol-mismatch',
          presence: presence({ protocolVersion: 1, capabilities: ['health'] }),
        }),
      ]).engine,
    })
    expect(service.nodes(undefined).map((node) => node.id)).toEqual([
      identity.nodeId,
      MAC_ID,
      '4444444444444444',
      '5555555555555555',
    ])
    expect(service.nodes('s1').find((node) => node.id === MAC_ID)).toMatchObject({
      status: 'online',
      transport: 'lan',
      workspace: MAC_CWD,
      sharedId: 'dsh-lab',
      compatible: true,
      rttMs: 7,
    })
    expect(service.nodes('s1').find((node) => node.id === '4444444444444444')).toMatchObject({
      compatible: false,
      incompatibleReason: 'handshake-missing',
      transport: 'lan',
    })
    expect(service.nodes('s1').find((node) => node.id === '5555555555555555')).toMatchObject({
      compatible: false,
      incompatibleReason: 'protocol-mismatch',
    })
    expect(service.nodes('missing').find((node) => node.id === identity.nodeId)).toMatchObject({
      local: true,
      status: 'self',
      workspace: null,
      sharedId: null,
    })
  })

  it('renders selection notes for unknown, offline, incompatible and untrusted targets', () => {
    const store = memoryStore({ s1: { mode: 'fixed', activeNode: OFF_ID, updatedAt: 1 } })
    const mock = mockEngine([
      peer({ nodeId: OFF_ID, displayName: 'Offline', online: false, sessionStatus: 'none', compatible: false }),
      peer({ nodeId: '5555555555555555', displayName: 'Old', compatible: false }),
      peer({ nodeId: '6666666666666666', displayName: 'Disabled', trustState: 'disabled' }),
    ])
    const { service } = make({ store, engine: mock.engine })
    expect(service.view('s1').notes).toContain('node-offline')
    expect(service.view('s1').notes).not.toContain('peer-incompatible')
    store.sessions.set('s1', { mode: 'fixed', activeNode: '5555555555555555', updatedAt: 1 })
    expect(service.view('s1').notes).toContain('peer-incompatible')
    expect(service.view('s1').notes).not.toContain('node-offline')
    store.sessions.set('s1', { mode: 'fixed', activeNode: 'deadbeefdeadbeef', updatedAt: 1 })
    expect(service.sessionState('s1').activeNode).toBe(identity.nodeId)
    expect(service.view('s1').notes).toContain('node-unknown')
    store.sessions.set('s1', { mode: 'fixed', activeNode: '6666666666666666', updatedAt: 1 })
    expect(service.view('s1').notes).toContain('node-unknown')
    mock.setPeers([])
    store.sessions.set('s1', { mode: 'fixed', activeNode: MAC_ID, updatedAt: 1 })
    expect(service.view('s1').notes).toContain('node-unknown')
  })

  it('selects only known, compatible, online nodes and validates modes', async () => {
    const mock = mockEngine([
      peer(),
      peer({ nodeId: OFF_ID, displayName: 'Offline', online: false, sessionStatus: 'none' }),
      peer({ nodeId: '5555555555555555', displayName: 'Old', compatible: false }),
      peer({ nodeId: '6666666666666666', displayName: 'Trusted Off', trustState: 'disabled' }),
    ])
    const { service } = make({ shares: shares({ 'ws-win': 'dsh-lab' }), engine: mock.engine })
    await expect(service.setSelection('s1', { mode: 'bad' as never })).rejects.toMatchObject({
      code: 'invalid-request',
    })
    await expect(service.setSelection('s1', { mode: 'fixed' })).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'deadbeefdeadbeef' })).rejects.toMatchObject({
      code: 'node-unknown',
    })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: OFF_ID })).rejects.toMatchObject({
      code: 'node-offline',
    })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: '5555555555555555' })).rejects.toMatchObject({
      code: 'peer-incompatible',
    })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: '6666666666666666' })).rejects.toMatchObject({
      code: 'peer-untrusted',
    })
    const selected = await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    expect(selected).toMatchObject({ activeNode: MAC_ID, targetCwd: MAC_CWD, workspaceLinked: true })
    expect(service.workspaceFor('s1', MAC_ID)).toBe(MAC_CWD)
    expect(service.workspaceFor('s1', identity.nodeId)).toBe(WIN_CWD)
    expect(service.workspaceFor('s1', 'deadbeefdeadbeef')).toBeNull()
    await expect(service.setSelection('s1', { mode: 'auto', activeNode: MAC_ID })).resolves.toMatchObject({
      mode: 'auto',
      activeNode: MAC_ID,
    })
  })

  it('guards model-driven switching by mode and peer state', async () => {
    const mock = mockEngine([
      peer(),
      peer({ nodeId: OFF_ID, displayName: 'Offline', online: false, sessionStatus: 'none' }),
      peer({ nodeId: '5555555555555555', displayName: 'Old', compatible: false }),
    ])
    const { service } = make({ engine: mock.engine })
    await expect(service.switchByAgent('s1', MAC_ID)).rejects.toMatchObject({ code: 'fixed-node' })
    await service.setSelection('s1', { mode: 'auto' })
    await expect(service.switchByAgent('s1', 'deadbeefdeadbeef')).rejects.toMatchObject({ code: 'node-unknown' })
    await expect(service.switchByAgent('s1', OFF_ID)).rejects.toMatchObject({ code: 'node-offline' })
    await expect(service.switchByAgent('s1', '5555555555555555')).rejects.toMatchObject({
      code: 'peer-incompatible',
    })
    expect((await service.switchByAgent('s1', MAC_ID)).activeNode).toBe(MAC_ID)
    expect((await service.switchByAgent('s1', MAC_ID)).activeNode).toBe(MAC_ID)
    const disabled = make({ config: { enabled: false } }).service
    await expect(disabled.switchByAgent('s1', identity.nodeId)).rejects.toMatchObject({ code: 'disabled' })
  })

  it('exposes node descriptions and enforces the automatic-switch exclusion', async () => {
    const mock = mockEngine([peer({ presence: presence({ description: 'macOS laptop with Xcode' }) })])
    const pins = new Map<string, { autoSwitch: boolean }>([[MAC_ID, { autoSwitch: true }]])
    const store = memoryStore()
    Object.assign(store, { getTrustPin: (nodeId: string) => pins.get(nodeId) })
    Object.assign(mock.engine, {
      setTrustAutoSwitch: async (nodeId: string, autoSwitch: boolean) => {
        const current = pins.get(nodeId)
        if (current === undefined) throw new Error('peer-unknown')
        if (current.autoSwitch === autoSwitch) return false
        pins.set(nodeId, { autoSwitch })
        return true
      },
    })
    const { service } = make({
      config: { description: 'Workstation WSL with the dsh-lab repo' },
      engine: mock.engine,
      store,
    })
    const rows = service.nodes(undefined)
    expect(rows.find((node) => node.local)).toMatchObject({
      description: 'Workstation WSL with the dsh-lab repo',
      autoSwitch: true,
    })
    expect(rows.find((node) => node.id === MAC_ID)).toMatchObject({
      description: 'macOS laptop with Xcode',
      autoSwitch: true,
    })
    expect(service.diagnostics()).toMatchObject({ description: 'Workstation WSL with the dsh-lab repo' })
    expect(service.diagnostics().peers[0]).toMatchObject({
      description: 'macOS laptop with Xcode',
      autoSwitch: true,
    })

    await service.setTrustAutoSwitch(MAC_ID, false)
    expect(pins.get(MAC_ID)).toEqual({ autoSwitch: false })
    expect(service.nodes(undefined).find((node) => node.id === MAC_ID)?.autoSwitch).toBe(false)

    await service.setSelection('s1', { mode: 'auto' })
    await expect(service.switchByAgent('s1', MAC_ID)).rejects.toMatchObject({ code: 'node-excluded' })
    // A manual fixed choice belongs to the user and is not constrained by the preference.
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })).resolves.toMatchObject({
      activeNode: MAC_ID,
    })

    // A Session already running on a later-excluded node keeps working and says why.
    await service.setSelection('s1', { mode: 'auto', activeNode: MAC_ID })
    const staying = await service.switchByAgent('s1', MAC_ID)
    expect(staying.activeNode).toBe(MAC_ID)
    expect(staying.notes).toContain('node-excluded')
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    expect(service.view('s1').notes).not.toContain('node-excluded')

    await service.setTrustAutoSwitch(MAC_ID, true)
    await service.setSelection('s1', { mode: 'auto' })
    expect((await service.switchByAgent('s1', MAC_ID)).activeNode).toBe(MAC_ID)
    expect(service.view('s1').notes).not.toContain('node-excluded')
    await expect(service.setTrustAutoSwitch('9999999999999999', false)).rejects.toMatchObject({
      code: 'invalid-request',
    })
  })

  it('keeps trust, presence and compatibility errors ahead of the exclusion preference', async () => {
    const excluded = (nodeId: string) => [nodeId, { autoSwitch: false }] as const
    const pins = new Map<string, { autoSwitch: boolean }>([
      excluded(OFF_ID),
      excluded('5555555555555555'),
      excluded('6666666666666666'),
      excluded('7777777777777777'),
    ])
    const store = memoryStore()
    Object.assign(store, { getTrustPin: (nodeId: string) => pins.get(nodeId) })
    const mock = mockEngine([
      peer({ nodeId: OFF_ID, displayName: 'Offline', online: false, sessionStatus: 'none' }),
      peer({ nodeId: '5555555555555555', displayName: 'Old', compatible: false }),
      peer({ nodeId: '6666666666666666', displayName: 'Disabled', trustState: 'disabled' }),
    ])
    const { service } = make({ store, engine: mock.engine })
    await service.setSelection('s1', { mode: 'auto' })
    await expect(service.switchByAgent('s1', OFF_ID)).rejects.toMatchObject({ code: 'node-offline' })
    await expect(service.switchByAgent('s1', '5555555555555555')).rejects.toMatchObject({ code: 'peer-incompatible' })
    await expect(service.switchByAgent('s1', '6666666666666666')).rejects.toMatchObject({ code: 'peer-untrusted' })
    await expect(service.switchByAgent('s1', '7777777777777777')).rejects.toMatchObject({ code: 'node-unknown' })
    await service.setSelection('s1', { mode: 'fixed', activeNode: identity.nodeId })
    await expect(service.switchByAgent('s1', MAC_ID)).rejects.toMatchObject({ code: 'fixed-node' })
  })

  it('carries the description and switching preference on offline peer rows', () => {
    const pins = new Map<string, { autoSwitch: boolean }>([[OFF_ID, { autoSwitch: false }]])
    const store = memoryStore()
    Object.assign(store, { getTrustPin: (nodeId: string) => pins.get(nodeId) })
    const mock = mockEngine([
      peer({
        nodeId: OFF_ID,
        displayName: 'Offline',
        online: false,
        sessionStatus: 'none',
        presence: presence({ nodeId: OFF_ID, description: 'spare Linux box' }),
      }),
    ])
    const { service } = make({ config: { description: 'win box' }, store, engine: mock.engine })
    expect(service.nodes(undefined).find((node) => node.id === OFF_ID)).toMatchObject({
      description: 'spare Linux box',
      autoSwitch: false,
      status: 'offline',
    })
    expect(service.diagnostics().peers.find((item) => item.nodeId === OFF_ID)).toMatchObject({
      description: 'spare Linux box',
    })
  })

  it('resolves remote workspace only for shared compatible peers and attributes tool calls', async () => {
    const sharedStore = memoryStore()
    const mock = mockEngine([peer()])
    const { service } = make({
      store: sharedStore,
      engine: mock.engine,
      shares: shares({ 'ws-win': 'dsh-lab' }),
      now: () => 42,
    })
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    expect(service.workspaceFor('s1', MAC_ID)).toBe(MAC_CWD)
    const recorded = await service.attribute({
      callId: 'call-1',
      name: 'bash',
      agent: { session: { id: 's1' } },
    } as never)
    expect(recorded).toEqual({
      callId: 'call-1',
      sessionId: 's1',
      nodeId: MAC_ID,
      toolName: 'bash',
      cwd: MAC_CWD,
      at: 42,
    })
    expect(await service.attribute({ callId: 'c2', name: 'bash' } as never)).toBeUndefined()
    expect(
      await service.attribute({
        callId: 'c3',
        name: 'switch_machine',
        agent: { session: { id: 's1' } },
      } as never),
    ).toBeUndefined()
    expect(
      await service.attribute({
        callId: 'c4',
        name: 'dev_kit_node_call',
        agent: { session: { id: 's1' } },
      } as never),
    ).toBeUndefined()
    expect(service.attribution('s1')).toEqual([recorded])
    mock.setPeers([peer({ compatible: false })])
    expect(service.workspaceFor('s1', MAC_ID)).toBeNull()
    const noShares = make({ engine: mockEngine([peer()]).engine }).service
    expect(noShares.workspaceFor('missing', MAC_ID)).toBeNull()
    expect(noShares.sessionSharedId('s1')).toBeNull()
    expect(noShares.sharedWorkspaces()).toEqual([])
    expect(noShares.workspaceShares()).toEqual([])
  })
})

describe('NetworkService peer RPC, tool catalog and diagnostics', () => {
  it('answers health and directory with current handshake and shared workspaces', async () => {
    const mock = mockEngine([
      peer(),
      peer({ nodeId: OFF_ID, displayName: 'Offline', online: false }),
      peer({ nodeId: '5555555555555555', displayName: 'Old', compatible: false }),
      peer({ nodeId: '6666666666666666', displayName: 'Disabled', trustState: 'disabled' }),
    ])
    const { service } = make({ engine: mock.engine, shares: shares({ 'ws-win': 'dsh-lab' }) })
    expect(service.health()).toMatchObject({
      schemaVersion: 10,
      ok: true,
      nodeId: identity.nodeId,
      displayName: 'Workstation WSL',
      workspaces: [{ sharedId: 'dsh-lab', path: WIN_CWD, title: 'dsh-lab' }],
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      capabilities: [...NETWORK_CAPABILITIES],
    })
    expect(service.directory()).toMatchObject({
      schemaVersion: 10,
      nodeId: identity.nodeId,
      displayName: 'Workstation WSL',
      peers: [{ nodeId: MAC_ID, displayName: 'MacBook Pro', online: true, path: 'lan' }],
      protocolVersion: NETWORK_PROTOCOL_VERSION,
    })
    expect(service.linkedNodesFor('dsh-lab')).toEqual([{ id: MAC_ID, name: 'MacBook Pro' }])
    expect(service.linkedNodesFor('other')).toEqual([])
    expect(service.sharedIdOptions()).toEqual([{ sharedId: 'dsh-lab', nodes: ['MacBook Pro'] }])
    expect(service.execPeers()).toEqual([{ id: MAC_ID, name: 'MacBook Pro' }])
    mock.setPeers([peer({ sessionStatus: 'connecting', transport: 'none' })])
    expect(service.directory().peers[0]).toMatchObject({ nodeId: MAC_ID, path: 'none' })
    await expect(make().service.refreshHealth()).resolves.toBeDefined()
    const aborted = new AbortController()
    aborted.abort()
    await expect(make().service.refreshHealth(aborted.signal)).resolves.toHaveLength(1)
  })

  it('catalog classifies tools, excludes control tools and RPC handles catalog/versioning/execute', async () => {
    const ctx = context({
      tools: [
        { name: 'cua', description: 'computer use', parameters: { type: 'object' } },
        { name: 'bash', description: 'shell', parameters: { type: 'object' }, host: 'bound' },
        { name: 'bash', description: 'duplicate shell', parameters: { type: 'object' }, host: 'bound' },
        { name: 'switch_machine', description: 'control', parameters: {} },
        { name: 'fork_session', description: 'control', parameters: {} },
        { name: 'dev_kit_network_state', description: 'control', parameters: {} },
        { name: 'dev_kit_node_tools', description: 'control', parameters: {} },
        { name: 'dev_kit_model_usage', description: 'reserved dev kit namespace', parameters: {} },
      ],
    })
    const { service } = make({ ctx, now: () => 42 })
    const catalog = await service.toolCatalog()
    expect(catalog).toMatchObject({
      schemaVersion: 10,
      nodeId: identity.nodeId,
      scope: 'default',
      generatedAt: 42,
      entries: [
        { name: 'bash', description: 'shell', execution: 'bound', availability: 'ready', remoteCallable: false },
        { name: 'cua', description: 'computer use', execution: 'fork-required', availability: 'ready' },
      ],
      summary: {
        total: 2,
        byExecution: { bound: 1, proxy: 0, 'scoped-proxy': 0, gateway: 0, 'fork-required': 1 },
        byAvailability: { ready: 2, 'needs-auth': 0, 'needs-permission': 0, unavailable: 0 },
      },
    })
    expect(catalog.catalogVersion).toMatch(/^[0-9a-f]{64}$/)
    expect(await service.toolCatalog()).toBe(catalog)
    expect(service.cachedLocalCatalogSummary()).toMatchObject({
      version: catalog.catalogVersion,
      scope: 'default',
      toolCount: 2,
    })
    await expect(service.handleRpcRequest(null)).resolves.toEqual({ ok: false, error: 'invalid-request' })
    await expect(service.handleRpcRequest({ method: 'ping' })).resolves.toMatchObject({
      ok: true,
      result: { nodeId: identity.nodeId, schemaVersion: 10 },
    })
    await expect(service.handleRpcRequest({ method: 'tools.catalog' })).resolves.toEqual({
      ok: true,
      result: catalog,
    })
    await expect(
      service.handleRpcRequest({ method: 'tools.catalog', ifVersion: catalog.catalogVersion }),
    ).resolves.toEqual({
      ok: true,
      result: { unchanged: true, scope: 'default', catalogVersion: catalog.catalogVersion },
    })
    await expect(service.handleRpcRequest({ method: 'tools.catalog', scope: 'missing-preset' })).resolves.toEqual({
      ok: false,
      error: 'preset-unavailable',
    })
    await expect(service.handleRpcRequest({ method: 'tools.execute' })).resolves.toEqual({
      ok: false,
      error: 'invalid-request',
    })
    await expect(
      service.handleRpcRequest({
        method: 'tools.execute',
        callId: 'call-1',
        toolName: 'bash',
        arguments: {},
        cwd: null,
      }),
    ).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    await expect(service.handleRpcRequest({ method: 'unknown' })).resolves.toEqual({
      ok: false,
      error: 'invalid-request',
    })
  })

  it('resolves preset-scoped catalogs through a leased agentPresets scope', async () => {
    const dispose = vi.fn(async () => undefined)
    const acquireScope = vi.fn(async () => ({ key: { key: 'preset-key' }, [Symbol.asyncDispose]: dispose }))
    const ctx = context({
      tools: [{ name: 'bash', description: 'shell', parameters: {}, host: 'bound' }],
      scopedTools: [{ name: 'cua', description: 'computer use', parameters: {} }],
      presets: { acquireScope },
    })
    const { service } = make({ ctx })
    const catalog = await service.toolCatalog('desktop')
    expect(acquireScope).toHaveBeenCalledWith('desktop')
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(catalog.scope).toBe('desktop')
    expect(catalog.entries).toMatchObject([
      { name: 'cua', scope: 'desktop', execution: 'scoped-proxy', remoteCallable: true },
    ])
    expect(service.cachedLocalCatalogSummary()).toBeUndefined()
  })

  it('queries local and remote node catalogs with node/online/schema checks', async () => {
    const mock = mockEngine([peer()])
    const ctx = context({
      tools: [{ name: 'bash', description: 'shell', parameters: {}, host: 'bound' }],
    })
    const { service } = make({ ctx, engine: mock.engine })
    const local = await service.nodeTools('s1', identity.nodeId)
    expect(local.nodeId).toBe(identity.nodeId)
    expect(local.entries.map((entry) => entry.name)).toEqual(['bash'])

    const remoteCatalog = {
      schemaVersion: 10,
      nodeId: MAC_ID,
      scope: 'default',
      catalogVersion: 'c'.repeat(64),
      generatedAt: 50,
      entries: [
        {
          name: 'cua',
          description: 'computer use',
          parameters: { type: 'object' },
          source: 'preset',
          scope: 'default',
          execution: 'fork-required',
          remoteCallable: false,
          availability: 'ready',
        },
      ],
      summary: {
        total: 1,
        byExecution: { bound: 0, proxy: 0, 'scoped-proxy': 0, gateway: 0, 'fork-required': 1 },
        byAvailability: { ready: 1, 'needs-auth': 0, 'needs-permission': 0, unavailable: 0 },
        tags: [],
      },
    }
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: remoteCatalog })
    await expect(service.nodeTools('s1', MAC_ID)).resolves.toEqual(remoteCatalog)
    expect(mock.requestRpc).toHaveBeenCalledWith(MAC_ID, { method: 'tools.catalog', scope: 'default' }, 30000)

    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: remoteCatalog })
    await expect(service.nodeTools('s1')).resolves.toEqual(remoteCatalog)
    expect(mock.requestRpc).toHaveBeenLastCalledWith(MAC_ID, { method: 'tools.catalog', scope: 'default' }, 30000)

    await expect(service.nodeTools('s1', 'deadbeefdeadbeef')).rejects.toMatchObject({ code: 'node-unknown' })
    mock.setPeers([peer({ online: false })])
    await expect(service.nodeTools('s1', MAC_ID)).rejects.toMatchObject({ code: 'node-offline' })
    mock.setPeers([peer({ compatible: false })])
    await expect(service.nodeTools('s1', MAC_ID)).rejects.toMatchObject({ code: 'peer-incompatible' })
    mock.setPeers([peer({ trustState: 'disabled' })])
    await expect(service.nodeTools('s1', MAC_ID)).rejects.toMatchObject({ code: 'peer-untrusted' })
    mock.setPeers([peer()])
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: { ...remoteCatalog, nodeId: '9999999999999999' } })
    await expect(service.nodeTools('s1', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('caches remote catalogs per resolved preset scope, uses ifVersion and invalidates them when the peer drops', async () => {
    const DIGEST = 'a'.repeat(64)
    const mock = mockEngine([peer()])
    const defaultCatalog = remoteCatalog(
      [descriptor('echo', { execution: 'proxy', remoteCallable: true, approval: 'none' })],
      'd'.repeat(64),
    )
    const standardCatalog = remoteCatalog(
      [descriptor('cua', { scope: 'standard', execution: 'scoped-proxy', remoteCallable: true })],
      'e'.repeat(64),
      'standard',
    )
    const requests: Array<{ scope?: string; ifVersion?: string }> = []
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as { method?: string; scope?: string; ifVersion?: string }
      if (request.method !== 'tools.catalog') return { ok: true }
      requests.push(request)
      if (request.scope === 'standard' && request.ifVersion === standardCatalog.catalogVersion) {
        return {
          ok: true,
          result: { unchanged: true, scope: 'standard', catalogVersion: standardCatalog.catalogVersion },
        }
      }
      return { ok: true, result: request.scope === 'standard' ? standardCatalog : defaultCatalog }
    })
    const registrations: Array<{ text: string | (() => string) }> = []
    const agent = {
      ctx: {
        systemPrompt: {
          context: vi.fn((input: { text: string | (() => string) }) => {
            registrations.push(input)
            return () => undefined
          }),
        },
      },
    }
    const ctx = context({
      agents: new Map([['s1', agent]]),
      presets: {
        remoteExportList: async () => ({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST }],
        }),
      },
    })
    const { service } = make({ ctx, engine: mock.engine })
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    expect(requests).toEqual([{ method: 'tools.catalog', scope: 'default' }])
    expect(service.cachedNodeTools('s1', MAC_ID)?.catalogVersion).toBe(defaultCatalog.catalogVersion)
    const text = () =>
      typeof registrations[0]!.text === 'function' ? registrations[0]!.text() : registrations[0]!.text
    expect(text()).toContain(`catalogVersion: ${defaultCatalog.catalogVersion}`)
    expect(text()).toContain('preset: standard (missing')

    mock.setPeers([
      peer({
        presence: presence({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST }],
        }),
      }),
    ])
    service.notifyPeersChanged()
    await expect(service.nodeTools('s1', MAC_ID)).resolves.toEqual(standardCatalog)
    expect(requests.at(-1)).toEqual({ method: 'tools.catalog', scope: 'standard' })
    await expect(service.nodeTools('s1', MAC_ID)).resolves.toEqual(standardCatalog)
    expect(requests.at(-1)).toEqual({
      method: 'tools.catalog',
      scope: 'standard',
      ifVersion: standardCatalog.catalogVersion,
    })
    expect(service.cachedNodeTools('s1', MAC_ID)?.catalogVersion).toBe(standardCatalog.catalogVersion)
    expect(text()).toContain(`catalogVersion: ${standardCatalog.catalogVersion}`)
    expect(text()).toContain('scope: standard')
    expect(text()).toContain('preset: standard (matched)')

    mock.setPeers([peer({ online: false })])
    service.notifyPeersChanged()
    expect(service.cachedNodeTools('s1', MAC_ID)).toBeUndefined()
    expect(text()).toContain('status: offline')
    expect(text()).toContain('catalog: loading')
  })

  it('ignores a stale catalog response from an older concurrent switch', async () => {
    const SECOND_ID = '2222222222222222'
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const firstCatalog = { ...remoteCatalog([descriptor('cua')], '1'.repeat(64)), nodeId: MAC_ID }
    const secondCatalog = { ...remoteCatalog([descriptor('screen')], '2'.repeat(64)), nodeId: SECOND_ID }
    const mock = mockEngine([
      peer(),
      peer({
        nodeId: SECOND_ID,
        displayName: 'Second Mac',
        presence: presence({ nodeId: SECOND_ID, displayName: 'Second Mac' }),
        publicKeyHex: 'c'.repeat(64),
      }),
    ])
    mock.requestRpc.mockImplementation(async (nodeId: string, body: unknown) => {
      const request = body as { method?: string }
      if (request.method !== 'tools.catalog') return { ok: true }
      if (nodeId === MAC_ID) {
        await firstGate
        return { ok: true, result: firstCatalog }
      }
      return { ok: true, result: secondCatalog }
    })
    const { service } = make({ engine: mock.engine })
    await service.setSelection('s1', { mode: 'auto', activeNode: identity.nodeId })
    const first = service.switchByAgent('s1', MAC_ID)
    await vi.waitFor(() => expect(mock.requestRpc).toHaveBeenCalled())
    const second = service.switchByAgent('s1', SECOND_ID)
    await second
    releaseFirst?.()
    await first
    expect(service.view('s1').activeNode).toBe(SECOND_ID)
    expect(service.cachedNodeTools('s1', SECOND_ID)?.catalogVersion).toBe(secondCatalog.catalogVersion)
    expect(service.cachedNodeTools('s1', MAC_ID)).toBeUndefined()
  })

  it('injects a session-scoped capability context only while the active node is remote', async () => {
    const mock = mockEngine([peer()])
    const dispose = vi.fn()
    const registrations: Array<{ name: string; order: number; interpolate?: boolean; text: string | (() => string) }> =
      []
    const agent = {
      ctx: {
        systemPrompt: {
          context: vi.fn((input: (typeof registrations)[number]) => {
            registrations.push(input)
            return dispose
          }),
        },
      },
    }
    const agents = new Map<string, unknown>([['s1', agent]])
    const ctx = context({
      agents,
      tools: [{ name: 'bash', description: 'shell', parameters: {}, host: 'bound' }],
    })
    const { service } = make({ ctx, engine: mock.engine })

    ;(ctx as unknown as { __emit: (name: string, payload: unknown) => void }).__emit('agent/created', { agent })
    expect(registrations).toHaveLength(0)
    expect(mock.requestRpc).not.toHaveBeenCalled()

    const remoteCatalog = {
      schemaVersion: 10,
      nodeId: MAC_ID,
      scope: 'default',
      catalogVersion: 'd'.repeat(64),
      generatedAt: 50,
      entries: [
        {
          name: 'cua',
          description: 'computer use',
          parameters: { type: 'object' },
          source: 'preset',
          scope: 'default',
          execution: 'fork-required',
          remoteCallable: false,
          availability: 'ready',
        },
      ],
      summary: {
        total: 1,
        byExecution: { bound: 0, proxy: 0, 'scoped-proxy': 0, gateway: 0, 'fork-required': 1 },
        byAvailability: { ready: 1, 'needs-auth': 0, 'needs-permission': 0, unavailable: 0 },
        tags: [],
      },
    }
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: remoteCatalog })
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    expect(registrations).toHaveLength(1)
    expect(registrations[0]).toMatchObject({ name: 'dev-kit:node-capability', order: 205, interpolate: false })
    const text = typeof registrations[0]!.text === 'function' ? registrations[0]!.text() : registrations[0]!.text
    expect(text).toContain('activeNode: MacBook Pro')
    expect(text).toContain('forkRequired: cua')
    expect(text).toContain(`catalogVersion: ${'d'.repeat(64)}`)

    await service.setSelection('s1', { mode: 'fixed', activeNode: identity.nodeId })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(service.cachedLocalCatalogSummary()).toBeUndefined()
    expect(service.view('s1').nodes.find((node) => node.local)?.toolCatalog).toBeUndefined()
  })

  it('keeps a loading capability context when the first remote catalog fetch fails', async () => {
    const mock = mockEngine([peer()])
    const registrations: Array<{ text: string | (() => string) }> = []
    const agent = {
      ctx: {
        systemPrompt: {
          context: vi.fn((input: { text: string | (() => string) }) => {
            registrations.push(input)
            return () => undefined
          }),
        },
      },
    }
    const ctx = context({ agents: new Map([['s1', agent]]) })
    const { service } = make({ ctx, engine: mock.engine })
    mock.requestRpc.mockRejectedValueOnce(new Error('offline'))
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })).resolves.toMatchObject({
      activeNode: MAC_ID,
    })
    expect(registrations).toHaveLength(1)
    const text = typeof registrations[0]!.text === 'function' ? registrations[0]!.text() : registrations[0]!.text
    expect(text).toContain('catalog: loading')
  })

  it('handles peer RPC streams and writes safe error responses', async () => {
    const { service } = make()
    const ok = fakeStream(JSON.stringify({ method: 'ping' }))
    expect(service.handleRpcStream(MAC_ID, ok.stream)).toBe(true)
    await vi.waitFor(() => expect(ok.isEnded()).toBe(true))
    expect(decodeRpcFrame(ok.written).response).toMatchObject({ ok: true, result: { nodeId: identity.nodeId } })

    const badJson = fakeStream('{')
    service.handleRpcStream(MAC_ID, badJson.stream)
    await vi.waitFor(() => expect(badJson.isEnded()).toBe(true))
    expect(decodeRpcFrame(badJson.written).response).toEqual({ ok: false, error: 'invalid-request' })

    const failed = fakeStream(new Error('read-failed'))
    service.handleRpcStream(MAC_ID, failed.stream)
    await vi.waitFor(() => expect(failed.isEnded()).toBe(true))
    expect(decodeRpcFrame(failed.written).response).toEqual({ ok: false, error: 'unavailable' })

    const closed = fakeStream('{}', { closed: true })
    service.handleRpcStream(MAC_ID, closed.stream)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(closed.written).toEqual([])
    expect(closed.isEnded()).toBe(false)
  })

  it('opens peer exec streams with the same online/compatible/trust checks', async () => {
    const mock = mockEngine([peer()])
    const { service } = make({ engine: mock.engine })
    await expect(service.openExecStream(identity.nodeId)).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(service.openExecStream('deadbeefdeadbeef')).rejects.toMatchObject({ code: 'node-unknown' })
    const stream = await service.openExecStream(MAC_ID, 500)
    expect(mock.openExecStream).toHaveBeenCalledWith(MAC_ID, 500)
    expect(stream).toBeInstanceOf(PeerStream)
    mock.openExecStream.mockRejectedValueOnce(new Error('node-offline'))
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'node-offline' })
    mock.openExecStream.mockRejectedValueOnce(new Error('identity-mismatch'))
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'peer-untrusted' })
    mock.openExecStream.mockRejectedValueOnce(new Error('boom'))
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(
      make({ config: { enabled: false }, engine: mock.engine }).service.openExecStream(MAC_ID),
    ).rejects.toMatchObject({ code: 'disabled' })
    await expect(
      make({ engine: mockEngine([]).engine }).service.openExecStream('deadbeefdeadbeef'),
    ).rejects.toMatchObject({ code: 'node-unknown' })
    mock.setPeers([peer({ online: false })])
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'node-offline' })
    mock.setPeers([peer({ compatible: false })])
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'peer-incompatible' })
    mock.setPeers([peer({ trustState: 'disabled' })])
    await expect(service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'peer-untrusted' })
    await expect(make().service.openExecStream(MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('returns diagnostics with gateway, client, transport, exec host and peer rows', () => {
    const mock = mockEngine([peer()])
    mock.setGatewayState(true, 'stale')
    const { service } = make({ engine: mock.engine, now: () => 77 })
    service.setExecDiagnosticsProvider(() => ({
      available: true,
      registeredIds: [MAC_ID],
      lastError: null,
      retryScheduled: false,
    }))
    const diagnostics = service.diagnostics()
    expect(diagnostics).toMatchObject({
      schemaVersion: 10,
      generatedAt: 77,
      enabled: true,
      nodeId: identity.nodeId,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      networkId: 'a'.repeat(32),
      notes: [],
      gateway: {
        running: true,
        bindHost: '0.0.0.0',
        port: 39871,
        url: expect.any(String),
        invite: expect.stringContaining('dsh-net://'),
        lastError: 'stale',
        members: [{ nodeId: MAC_ID, state: 'authorized', online: true }],
      },
      client: { state: 'authorized', gatewayUrl: 'http://127.0.0.1:39871' },
      transport: { natType: 'cone', gatewayUdpPorts: [39871, 39872] },
      execHost: { available: true, registeredIds: [MAC_ID] },
      peers: [
        { nodeId: MAC_ID, execRegistered: true, protocolVersion: NETWORK_PROTOCOL_VERSION, compatible: true, rttMs: 7 },
      ],
    })
    service.setExecDiagnosticsProvider(() => {
      throw new Error('provider')
    })
    expect(service.diagnostics().execHost).toEqual({
      available: false,
      registeredIds: [],
      lastError: 'diagnostics-failed',
      retryScheduled: false,
    })
    service.setExecDiagnosticsProvider(undefined)
    expect(service.diagnostics().execHost).toBeUndefined()
    service.setEngine(undefined)
    expect(service.diagnostics()).toMatchObject({
      gateway: { running: false, url: null, invite: null, members: [] },
      client: { state: 'offline' },
      transport: { natType: 'unknown' },
    })
  })

  it('maps gateway actions and trust changes through the engine', async () => {
    const mock = mockEngine()
    const { service } = make({ engine: mock.engine })
    const notified = vi.fn()
    service.onPeersChanged(notified)
    const members = await service.gatewayAction('approve', MAC_ID)
    expect(mock.gatewayAction).toHaveBeenCalledWith('approve', MAC_ID)
    expect(members[0]).toMatchObject({ nodeId: MAC_ID, state: 'authorized' })
    expect(notified).toHaveBeenCalled()
    mock.gatewayAction.mockRejectedValueOnce(new Error('member-not-found'))
    await expect(service.gatewayAction('remove', MAC_ID)).rejects.toMatchObject({ code: 'invalid-request' })
    mock.gatewayAction.mockRejectedValueOnce(new Error('cannot-change-self'))
    await expect(service.gatewayAction('revoke', MAC_ID)).rejects.toMatchObject({ code: 'invalid-request' })
    mock.gatewayAction.mockRejectedValueOnce(new Error('boom'))
    await expect(service.gatewayAction('pause', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(make().service.gatewayAction('approve', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })

    await service.trustPeer('repin', MAC_ID)
    expect(mock.trustPeer).toHaveBeenCalledWith(MAC_ID, 'repin')
    mock.trustPeer.mockRejectedValueOnce(new Error('peer-unknown'))
    await expect(service.trustPeer('repin', MAC_ID)).rejects.toMatchObject({ code: 'invalid-request' })
    mock.trustPeer.mockRejectedValueOnce(new Error('identity-invalid'))
    await expect(service.trustPeer('repin', MAC_ID)).rejects.toMatchObject({ code: 'invalid-request' })
    mock.trustPeer.mockRejectedValueOnce(new Error('boom'))
    await expect(service.trustPeer('disable', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(make().service.trustPeer('enable', MAC_ID)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('exposes engine peer snapshots, fingerprints and tolerates source-listing failures', () => {
    const mock = mockEngine([peer()])
    const { service, store } = make({ engine: mock.engine })
    expect(service.enginePeerSnapshot(MAC_ID)?.nodeId).toBe(MAC_ID)
    expect(service.enginePeerSnapshot(OFF_ID)).toBeUndefined()
    expect(service.peerPublicKeyFingerprint(MAC_ID)).toMatch(/^[0-9a-f]{16}$/)
    expect(service.peerPublicKeyFingerprint(OFF_ID)).toBe('')
    expect(make().service.enginePeerSnapshot(MAC_ID)).toBeUndefined()
    expect(service.sourceForks('s1')).toEqual([])
    store.sources.push({
      sourceSession: 's1',
      targetNode: MAC_ID,
      targetSessionId: 'child',
      cwd: MAC_CWD,
      atSeq: 1,
      sharedId: 'dsh-lab',
      createdAt: 1,
    })
    expect(service.sourceForks('s1')).toHaveLength(1)
    Object.assign(service['options'].store, {
      listSourceForks: () => {
        throw new Error('bad')
      },
    })
    expect(service.sourceForks('s1')).toEqual([])
  })
})

function descriptor(name: string, overrides: Partial<NodeToolDescriptor> = {}): NodeToolDescriptor {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object' },
    source: 'host',
    scope: 'default',
    execution: 'fork-required',
    remoteCallable: false,
    availability: 'ready',
    ...overrides,
  }
}

function remoteCatalog(
  entries: NodeToolDescriptor[],
  catalogVersion = 'c'.repeat(64),
  scope = 'default',
): NodeToolCatalog {
  return {
    schemaVersion: NETWORK_SCHEMA_VERSION,
    nodeId: MAC_ID,
    scope,
    catalogVersion,
    generatedAt: 50,
    entries,
    summary: summarizeToolCatalog(entries),
  }
}

interface FakeExecuteInput {
  calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
  signal: AbortSignal
}

describe('NetworkService proxy tool execution', () => {
  it('classifies explicit remoteCallable tools as proxy only in the default scope', async () => {
    const ctx = context({
      tools: [
        { name: 'dev_kit_node_call', description: 'control', parameters: {} },
        { name: 'bash', description: 'shell', parameters: {}, host: 'bound' },
        { name: 'cua', description: 'computer use', parameters: {} },
        defineRemoteTool({ name: 'echo', description: 'echo', parameters: { type: 'object' } }, { tags: ['text'] }),
        {
          name: 'approval',
          description: 'needs approval',
          parameters: {},
          remoteCallable: true,
          approval: 'node-local',
        },
        { name: 'gateway_probe', description: 'gateway', parameters: {}, gateway: 'search' },
      ],
    })
    const { service } = make({ ctx })
    const catalog = await service.toolCatalog()
    expect(catalog.entries.map((entry) => entry.name)).toEqual(['approval', 'bash', 'cua', 'echo', 'gateway_probe'])
    expect(catalog.entries.find((entry) => entry.name === 'echo')).toMatchObject({
      execution: 'proxy',
      remoteCallable: true,
      approval: 'none',
      availability: 'ready',
      tags: ['text'],
    })
    expect(catalog.entries.find((entry) => entry.name === 'approval')).toMatchObject({
      execution: 'fork-required',
      remoteCallable: false,
    })
    expect(catalog.entries.find((entry) => entry.name === 'gateway_probe')).toMatchObject({
      execution: 'gateway',
      remoteCallable: false,
    })
    expect(catalog.summary.byExecution).toEqual({
      bound: 1,
      proxy: 1,
      'scoped-proxy': 0,
      gateway: 1,
      'fork-required': 2,
    })
    expect(service.health().capabilities).toContain('tools.proxy')

    const presetCtx = context({
      scopedTools: [defineRemoteTool({ name: 'echo', description: 'echo', parameters: {} })],
      presets: { acquireScope: async () => ({ key: { key: 'preset-key' } }) },
    })
    const presetService = make({ ctx: presetCtx }).service
    const presetCatalog = await presetService.toolCatalog('desktop')
    expect(presetCatalog.entries[0]).toMatchObject({
      name: 'echo',
      scope: 'desktop',
      execution: 'scoped-proxy',
      remoteCallable: true,
    })
  })

  it('executes proxy tools through ctx.tools.execute and rejects invalid requests', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => ({
      results: [
        {
          callId: input.calls[0]!.id,
          result: { isError: false, value: { echo: 'ok' }, content: [{ type: 'text', text: 'hello' }] },
        },
      ],
    }))
    const ctx = context({
      tools: [
        defineRemoteTool({ name: 'echo', description: 'echo', parameters: { type: 'object' } }),
        { name: 'bash', description: 'shell', parameters: {}, host: 'bound' },
        { name: 'cua', description: 'computer use', parameters: {} },
      ],
      toolsExecute,
    })
    const { service } = make({ ctx })
    await expect(
      service.handleRpcRequest({
        method: 'tools.execute',
        callId: 'call-1',
        toolName: 'echo',
        arguments: { text: 'hi' },
        cwd: null,
      }),
    ).resolves.toEqual({ ok: true, result: { isError: false, value: { echo: 'ok' }, text: 'hello' } })
    expect(toolsExecute).toHaveBeenCalledTimes(1)
    expect(toolsExecute.mock.calls[0]![0]).toMatchObject({
      calls: [{ type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{"text":"hi"}' }],
      signal: expect.any(AbortSignal),
    })

    const invalid: unknown[] = [
      { method: 'tools.execute' },
      { method: 'tools.execute', callId: '', toolName: 'echo', arguments: {} },
      { method: 'tools.execute', callId: 'c', toolName: '', arguments: {} },
      { method: 'tools.execute', callId: 'c', toolName: 'echo', arguments: { bad: undefined } },
      {
        method: 'tools.execute',
        callId: 'c',
        toolName: 'echo',
        arguments: { blob: 'x'.repeat(PROXY_ARGUMENTS_MAX_BYTES) },
      },
      { method: 'tools.execute', callId: 'c', toolName: 'echo', arguments: [] },
      { method: 'tools.execute', callId: 'c', toolName: 'echo', arguments: {}, timeoutMs: 50 },
      { method: 'tools.execute', callId: 'c', toolName: 'echo', arguments: {}, timeoutMs: 120_001 },
    ]
    for (const request of invalid) {
      await expect(service.handleRpcRequest(request)).resolves.toEqual({ ok: false, error: 'invalid-request' })
    }
    await expect(
      service.handleRpcRequest({ method: 'tools.execute', callId: 'c', toolName: 'missing', arguments: {}, cwd: null }),
    ).resolves.toEqual({ ok: false, error: 'tool-not-found' })
    await expect(
      service.handleRpcRequest({ method: 'tools.execute', callId: 'c', toolName: 'cua', arguments: {}, cwd: null }),
    ).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    await expect(
      service.handleRpcRequest({ method: 'tools.execute', callId: 'c', toolName: 'bash', arguments: {}, cwd: null }),
    ).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    expect(toolsExecute).toHaveBeenCalledTimes(1)
  })

  it('rejects node-side proxy and gateway calls outside default scope or with blocked availability', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => ({
      results: [
        {
          callId: input.calls[0]!.id,
          result: { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] },
        },
      ],
    }))
    const ctx = context({
      tools: [
        defineRemoteTool({ name: 'echo', description: 'echo', parameters: {} }),
        defineRemoteTool({
          name: 'auth',
          description: 'auth',
          parameters: {},
          availability: 'needs-auth',
        }),
        defineRemoteTool({
          name: 'perm',
          description: 'perm',
          parameters: {},
          availability: 'needs-permission',
        }),
        defineRemoteTool({ name: 'down', description: 'down', parameters: {}, availability: 'unavailable' }),
        { name: 'approved', description: 'approval', parameters: {}, remoteCallable: true, approval: 'node-local' },
        {
          name: 'gw_auth',
          description: 'gateway auth',
          parameters: {},
          gateway: 'desktop',
          gatewayAction: 'auth',
          remoteCallable: true,
          approval: 'none',
          availability: 'needs-auth',
        },
        {
          name: 'gw_approved',
          description: 'gateway approval',
          parameters: {},
          gateway: 'desktop',
          gatewayAction: 'approved',
          remoteCallable: true,
          approval: 'node-local',
        },
      ],
      toolsExecute,
    })
    const { service } = make({ ctx })
    const execute = (toolName: string, scope?: string) =>
      service.handleRpcRequest({
        method: 'tools.execute',
        callId: `call-${toolName}`,
        toolName,
        arguments: {},
        ...(scope === undefined ? {} : { scope }),
      })
    const gateway = (action: string, scope?: string) =>
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: `gw-${action}`,
        gateway: 'desktop',
        action,
        arguments: {},
        ...(scope === undefined ? {} : { scope }),
      })

    await expect(execute('echo', 'desktop')).resolves.toEqual({ ok: false, error: 'preset-mismatch' })
    await expect(execute('auth')).resolves.toEqual({ ok: false, error: 'needs-auth' })
    await expect(execute('perm')).resolves.toEqual({ ok: false, error: 'needs-permission' })
    await expect(execute('down')).resolves.toEqual({ ok: false, error: 'unavailable' })
    await expect(execute('approved')).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    await expect(gateway('auth')).resolves.toEqual({ ok: false, error: 'needs-auth' })
    await expect(gateway('approved')).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    await expect(gateway('auth', 'desktop')).resolves.toEqual({ ok: false, error: 'not-remote-callable' })
    expect(toolsExecute).not.toHaveBeenCalled()
  })

  it('maps tool failures, bounds results and hides internal errors', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => {
      const name = input.calls[0]!.name
      if (name === 'fail') {
        return {
          results: [
            {
              result: {
                isError: true,
                error: {
                  message: 'boom\n    at secret (/private/path.js:1:1)\n    at more',
                  info: { name: 'ToolError', code: 'E_BAD' },
                },
                content: [],
              },
            },
          ],
        }
      }
      if (name === 'bad_code') {
        return {
          results: [{ result: { isError: true, error: { message: 'nope', info: { code: 'bad code!' } } } }],
        }
      }
      if (name === 'throw') throw new Error('secret internal stack at /private/path')
      if (name === 'image') {
        return {
          results: [
            {
              result: {
                isError: false,
                value: null,
                content: [{ type: 'image', source: { mediaType: 'image/png', data: 'AAAA' } }],
              },
            },
          ],
        }
      }
      if (name === 'huge') {
        return {
          results: [
            {
              result: { isError: false, value: { blob: 'x'.repeat(PROXY_RESULT_MAX_BYTES) }, content: [] },
            },
          ],
        }
      }
      if (name === 'nonjson') {
        return {
          results: [{ result: { isError: false, value: { bad: undefined }, content: [] } }],
        }
      }
      return {
        results: [
          {
            result: {
              isError: false,
              value: { lines: 2 },
              content: [
                { type: 'text', text: 'line one' },
                { type: 'text', text: 'line two' },
              ],
            },
          },
        ],
      }
    })
    const remoteTool = (name: string): CatalogToolShape =>
      defineRemoteTool({ name, description: name, parameters: { type: 'object' } })
    const ctx = context({
      tools: ['fail', 'bad_code', 'throw', 'image', 'huge', 'nonjson', 'multi'].map(remoteTool),
      toolsExecute,
    })
    const { service } = make({ ctx })
    const call = (
      toolName: string,
      timeoutMs?: number,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
      service.handleRpcRequest(
        {
          method: 'tools.execute',
          callId: `call-${toolName}`,
          toolName,
          arguments: {},
          cwd: null,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        undefined,
        signal,
      )

    await expect(call('fail')).resolves.toEqual({
      ok: true,
      result: { isError: true, error: { code: 'tool-failed', message: 'boom' } },
    })
    await expect(call('bad_code')).resolves.toEqual({
      ok: true,
      result: { isError: true, error: { code: 'tool-failed', message: 'nope' } },
    })
    await expect(call('throw')).resolves.toEqual({ ok: false, error: 'unavailable' })
    await expect(call('image')).resolves.toEqual({ ok: false, error: 'result-unsupported' })
    await expect(call('nonjson')).resolves.toEqual({ ok: false, error: 'result-unsupported' })
    await expect(call('huge')).resolves.toEqual({ ok: false, error: 'result-too-large' })
    await expect(call('multi')).resolves.toEqual({
      ok: true,
      result: { isError: false, value: { lines: 2 }, text: 'line one\nline two' },
    })
  })

  it('returns timeout and cancelled without hanging, including peer stream disconnect', async () => {
    const toolsExecute = vi.fn(
      (input: FakeExecuteInput) =>
        new Promise<never>((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
    )
    const ctx = context({
      tools: [defineRemoteTool({ name: 'slow', description: 'slow', parameters: {} })],
      toolsExecute,
    })
    const { service } = make({ ctx })
    await expect(
      service.handleRpcRequest({
        method: 'tools.execute',
        callId: 'call-timeout',
        toolName: 'slow',
        arguments: {},
        cwd: null,
        timeoutMs: 100,
      }),
    ).resolves.toEqual({ ok: false, error: 'timeout' })

    const controller = new AbortController()
    const pending = service.handleRpcRequest(
      { method: 'tools.execute', callId: 'call-cancel', toolName: 'slow', arguments: {}, cwd: null },
      undefined,
      controller.signal,
    )
    await vi.waitFor(() => expect(toolsExecute).toHaveBeenCalledTimes(2))
    controller.abort()
    await expect(pending).resolves.toEqual({ ok: false, error: 'cancelled' })

    let onClose: (() => void) | undefined
    const written: Buffer[] = []
    let ended = false
    let closed = false
    const append = (chunk: string | Buffer): boolean => {
      written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      return true
    }
    const stream = {
      get isClosed() {
        return closed
      },
      collect: async () =>
        Buffer.from(
          JSON.stringify({
            method: 'tools.execute',
            callId: 'call-stream',
            toolName: 'slow',
            arguments: {},
            cwd: null,
          }),
        ),
      write: append,
      writeAsync: async (chunk: string | Buffer) => append(chunk),
      end: () => {
        ended = true
        return true
      },
      onClose: (listener: () => void) => {
        onClose = listener
      },
    }
    expect(service.handleRpcStream(MAC_ID, stream as unknown as PeerStream)).toBe(true)
    await vi.waitFor(() => expect(toolsExecute).toHaveBeenCalledTimes(3))
    closed = true
    onClose?.()
    await vi.waitFor(() => expect(ended).toBe(true))
    expect(decodeRpcFrame(written).response).toEqual({ ok: false, error: 'cancelled' })
  })

  it('calls remote proxy tools, records attribution and rejects non-callable tools', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([
      descriptor('echo', { execution: 'proxy', remoteCallable: true, approval: 'none' }),
      descriptor('fail', { execution: 'proxy', remoteCallable: true, approval: 'none' }),
      descriptor('cua'),
      descriptor('auth', {
        execution: 'proxy',
        remoteCallable: true,
        approval: 'none',
        availability: 'needs-auth',
      }),
      descriptor('perm', {
        execution: 'proxy',
        remoteCallable: true,
        approval: 'none',
        availability: 'needs-permission',
      }),
      descriptor('gone', {
        execution: 'proxy',
        remoteCallable: true,
        approval: 'none',
        availability: 'unavailable',
      }),
      descriptor('approved', { execution: 'proxy', remoteCallable: true, approval: 'node-local' }),
    ])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as { method?: string; toolName?: string }
      if (request.method === 'tools.catalog') return { ok: true, result: catalog }
      if (request.method === 'tools.execute' && request.toolName === 'echo') {
        return { ok: true, result: { isError: false, value: { echoed: true }, text: 'echoed' } }
      }
      if (request.method === 'tools.execute' && request.toolName === 'fail') {
        return { ok: true, result: { isError: true, error: { code: 'E_FAIL', message: 'failed remotely' } } }
      }
      return { ok: true, result: { isError: false, value: null, text: '' } }
    })
    const { service, store } = make({
      ctx: context({ tools: [{ name: 'bash', description: 'shell', parameters: {}, host: 'bound' }] }),
      engine: mock.engine,
      shares: shares({ 'ws-win': 'dsh-lab' }),
      now: () => 99,
    })

    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: { text: 'hi' }, callId: 'call-echo' }),
    ).resolves.toEqual({
      nodeId: MAC_ID,
      toolName: 'echo',
      execution: 'proxy',
      catalogVersion: 'c'.repeat(64),
      isError: false,
      value: { echoed: true },
      text: 'echoed',
    })
    expect(mock.requestRpc).toHaveBeenCalledTimes(2)
    expect(mock.requestRpc).toHaveBeenLastCalledWith(
      MAC_ID,
      {
        method: 'tools.execute',
        callId: 'call-echo',
        toolName: 'echo',
        arguments: { text: 'hi' },
        scope: 'default',
        timeoutMs: 30000,
      },
      32000,
    )
    expect(store.calls).toContainEqual({
      callId: 'call-echo',
      sessionId: 's1',
      nodeId: MAC_ID,
      toolName: 'echo',
      cwd: null,
      at: 99,
      catalogVersion: 'c'.repeat(64),
      execution: 'proxy',
      outcome: 'ok',
    })
    expect(
      await service.attribute({
        callId: 'call-echo',
        name: 'dev_kit_node_call',
        agent: { session: { id: 's1' } },
      } as never),
    ).toBeUndefined()
    expect(store.calls).toHaveLength(1)

    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'fail', arguments: {}, callId: 'call-fail' }),
    ).resolves.toMatchObject({ isError: true, error: { code: 'tool-failed', message: 'failed remotely' } })
    expect(store.calls.find((call) => call.callId === 'call-fail')).toMatchObject({ outcome: 'tool-error' })

    for (const [toolName, code] of [
      ['cua', 'not-remote-callable'],
      ['missing', 'tool-not-found'],
      ['auth', 'needs-auth'],
      ['perm', 'needs-permission'],
      ['gone', 'unavailable'],
      ['approved', 'needs-approval'],
    ] as const) {
      await expect(service.callNodeTool('s1', { nodeId: MAC_ID, toolName, arguments: {} })).rejects.toMatchObject({
        code,
      })
    }
    const executeCalls = mock.requestRpc.mock.calls.filter(
      ([, body]) => (body as { method?: string }).method === 'tools.execute',
    )
    expect(executeCalls).toHaveLength(2)

    await expect(service.callNodeTool('s1', { toolName: 'echo', arguments: {} })).rejects.toMatchObject({
      code: 'not-remote-callable',
    })
    await expect(service.callNodeTool('s1', { nodeId: MAC_ID, toolName: '', arguments: {} })).rejects.toMatchObject({
      code: 'invalid-request',
    })
    await expect(
      service.callNodeTool('s1', {
        nodeId: MAC_ID,
        toolName: 'echo',
        arguments: { blob: 'x'.repeat(PROXY_ARGUMENTS_MAX_BYTES) },
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, timeoutMs: 1 }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    mock.setPeers([peer({ online: false })])
    await expect(service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {} })).rejects.toMatchObject(
      { code: 'node-offline' },
    )
  })

  it('settles proxy attribution outcome for timeout, cancellation and malformed replies', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([descriptor('echo', { execution: 'proxy', remoteCallable: true, approval: 'none' })])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as { method?: string; callId?: string }
      if (request.method === 'tools.catalog') return { ok: true, result: catalog }
      switch (request.callId) {
        case 'o-timeout':
          return { ok: false, error: 'timeout' }
        case 'o-cancelled':
          return { ok: false, error: 'cancelled' }
        case 'o-malformed':
          return { ok: true, result: { isError: false } }
        case 'o-tool-error':
          return { ok: true, result: { isError: true, error: { code: 'timeout', message: 'slow' } } }
        default:
          return { ok: true, result: { isError: false, value: null, text: '' } }
      }
    })
    const { service, store } = make({ engine: mock.engine, ctx: context({ tools: [] }) })
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, callId: 'o-timeout' }),
    ).rejects.toMatchObject({ code: 'timeout' })
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, callId: 'o-cancelled' }),
    ).rejects.toMatchObject({ code: 'cancelled' })
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, callId: 'o-malformed' }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, callId: 'o-tool-error' }),
    ).resolves.toMatchObject({ isError: true, error: { code: 'timeout', message: 'slow' } })
    const outcomes = Object.fromEntries(store.calls.map((call) => [call.callId, call.outcome]))
    expect(outcomes).toEqual({
      'o-timeout': 'timeout',
      'o-cancelled': 'cancelled',
      'o-malformed': 'failed',
      'o-tool-error': 'tool-error',
    })
  })

  it('propagates remote proxy errors and cancellation', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([descriptor('echo', { execution: 'proxy', remoteCallable: true, approval: 'none' })])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      if ((body as { method?: string }).method === 'tools.catalog') return { ok: true, result: catalog }
      return { ok: true, result: { isError: false, value: null, text: '' } }
    })
    const { service } = make({ engine: mock.engine, ctx: context({ tools: [] }) })

    for (const [error, expected] of [
      ['needs-auth', 'needs-auth'],
      ['timeout', 'timeout'],
      ['cancelled', 'cancelled'],
      ['weird', 'unavailable'],
    ] as const) {
      const base = mock.requestRpc.getMockImplementation()
      mock.requestRpc.mockImplementationOnce(async () => ({ ok: true, result: catalog }))
      mock.requestRpc.mockImplementationOnce(async () => ({ ok: false, error }))
      await expect(
        service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {} }),
      ).rejects.toMatchObject({
        code: expected,
      })
      if (base !== undefined) mock.requestRpc.mockImplementation(base)
    }
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: catalog })
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: { invalid: true } })
    await expect(service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {} })).rejects.toMatchObject(
      {
        code: 'unavailable',
      },
    )

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      service.callNodeTool('s1', { nodeId: MAC_ID, toolName: 'echo', arguments: {}, signal: aborted.signal }),
    ).rejects.toMatchObject({ code: 'cancelled' })

    const controller = new AbortController()
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: catalog })
    let abortListener: (() => void) | undefined
    mock.requestRpc.mockImplementationOnce(
      (_nodeId: string, _body: unknown, _timeoutMs?: number, signal?: AbortSignal) =>
        new Promise<{ ok: boolean }>((_resolve, reject) => {
          abortListener = () => reject(new Error('cancelled'))
          signal?.addEventListener('abort', abortListener, { once: true })
        }),
    )
    const pending = service.callNodeTool('s1', {
      nodeId: MAC_ID,
      toolName: 'echo',
      arguments: {},
      signal: controller.signal,
    })
    await vi.waitFor(() => expect(abortListener).toBeDefined())
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  })
})

describe('NetworkService gateway execution', () => {
  it('exposes gateway families and executes declared actions through the tools pipeline', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => {
      const args = JSON.parse(input.calls[0]!.arguments) as { window?: number }
      return {
        results: [
          {
            callId: input.calls[0]!.id,
            result: {
              isError: false,
              value: { action: input.calls[0]!.name, window: args.window ?? null },
              content: [{ type: 'text', text: 'captured' }],
            },
          },
        ],
      }
    })
    const ctx = context({
      tools: [
        { name: 'dev_kit_node_gateway', description: 'control', parameters: {} },
        defineGatewayTool(
          { name: 'desktop_screen', description: 'screenshot', parameters: { type: 'object' } },
          { gateway: 'desktop', action: 'screenshot' },
        ),
        defineGatewayTool(
          { name: 'desktop_click', description: 'click', parameters: { type: 'object' } },
          { gateway: 'desktop', action: 'click' },
        ),
        { name: 'desktop_raw', description: 'raw', parameters: {}, gateway: 'desktop', gatewayAction: 'raw' },
        defineGatewayTool(
          { name: 'desktop_auth', description: 'auth', parameters: {} },
          { gateway: 'desktop', action: 'auth', availability: 'needs-auth' },
        ),
        defineGatewayTool({ name: 'dup_one', description: 'one', parameters: {} }, { gateway: 'dup', action: 'run' }),
        defineGatewayTool({ name: 'dup_two', description: 'two', parameters: {} }, { gateway: 'dup', action: 'run' }),
      ],
      toolsExecute,
    })
    const { service } = make({ ctx })
    expect(service.health().capabilities).toContain('tools.gateway')
    const catalog = await service.toolCatalog()
    expect(catalog.entries.find((entry) => entry.name === 'desktop_screen')).toMatchObject({
      execution: 'gateway',
      remoteCallable: true,
      gateway: 'desktop',
      gatewayAction: 'screenshot',
      approval: 'none',
    })
    expect(catalog.entries.find((entry) => entry.name === 'desktop_raw')).toMatchObject({
      execution: 'gateway',
      remoteCallable: false,
      gateway: 'desktop',
      gatewayAction: 'raw',
    })
    expect(catalog.summary.byExecution.gateway).toBe(6)

    await expect(
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: 'gw-1',
        gateway: 'desktop',
        action: 'screenshot',
        arguments: { window: 7 },
        cwd: null,
      }),
    ).resolves.toEqual({
      ok: true,
      result: { isError: false, value: { action: 'desktop_screen', window: 7 }, text: 'captured' },
    })
    expect(toolsExecute.mock.calls[0]![0]).toMatchObject({
      calls: [{ type: 'tool-call', id: 'gw-1', name: 'desktop_screen', arguments: '{"window":7}' }],
      signal: expect.any(AbortSignal),
    })

    const invalid: unknown[] = [
      { method: 'tools.gateway' },
      { method: 'tools.gateway', callId: '', gateway: 'desktop', action: 'screenshot', arguments: {} },
      { method: 'tools.gateway', callId: 'c', gateway: 'Desktop', action: 'screenshot', arguments: {} },
      { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'Screenshot', arguments: {} },
      { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'screenshot', arguments: { bad: undefined } },
      {
        method: 'tools.gateway',
        callId: 'c',
        gateway: 'desktop',
        action: 'screenshot',
        arguments: { blob: 'x'.repeat(PROXY_ARGUMENTS_MAX_BYTES) },
      },
      { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'screenshot', arguments: [] },
      { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'screenshot', arguments: {}, timeoutMs: 50 },
      { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'screenshot', arguments: {}, scope: '' },
    ]
    for (const request of invalid) {
      await expect(service.handleRpcRequest(request)).resolves.toEqual({ ok: false, error: 'invalid-request' })
    }
    const requests: Array<[unknown, string]> = [
      [
        { method: 'tools.gateway', callId: 'c', gateway: 'missing', action: 'run', arguments: {}, cwd: null },
        'gateway-unknown',
      ],
      [
        { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'missing', arguments: {}, cwd: null },
        'gateway-action-unknown',
      ],
      [
        { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'raw', arguments: {}, cwd: null },
        'not-remote-callable',
      ],
      [
        { method: 'tools.gateway', callId: 'c', gateway: 'desktop', action: 'auth', arguments: {}, cwd: null },
        'needs-auth',
      ],
      [
        { method: 'tools.gateway', callId: 'c', gateway: 'dup', action: 'run', arguments: {}, cwd: null },
        'gateway-ambiguous',
      ],
      [
        {
          method: 'tools.gateway',
          callId: 'c',
          gateway: 'desktop',
          action: 'screenshot',
          arguments: {},
          scope: 'preset',
          cwd: null,
        },
        'not-remote-callable',
      ],
    ]
    for (const [request, error] of requests) {
      await expect(service.handleRpcRequest(request)).resolves.toEqual({ ok: false, error })
    }
    expect(toolsExecute).toHaveBeenCalledTimes(1)
  })

  it('bounds gateway results and rejects non-text content', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => {
      const name = input.calls[0]!.name
      if (name === 'gw_huge') {
        return {
          results: [{ result: { isError: false, value: { blob: 'x'.repeat(PROXY_RESULT_MAX_BYTES) }, content: [] } }],
        }
      }
      if (name === 'gw_image') {
        return {
          results: [
            {
              result: {
                isError: false,
                value: null,
                content: [{ type: 'image', source: { mediaType: 'image/png', data: 'AAAA' } }],
              },
            },
          ],
        }
      }
      return { results: [{ result: { isError: false, value: null, content: [{ type: 'text', text: 'ok' }] } }] }
    })
    const ctx = context({
      tools: [
        defineGatewayTool(
          { name: 'gw_huge', description: 'huge', parameters: {} },
          { gateway: 'desktop', action: 'huge' },
        ),
        defineGatewayTool(
          { name: 'gw_image', description: 'image', parameters: {} },
          { gateway: 'desktop', action: 'image' },
        ),
      ],
      toolsExecute,
    })
    const { service } = make({ ctx })
    await expect(
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: 'gw-huge',
        gateway: 'desktop',
        action: 'huge',
        arguments: {},
      }),
    ).resolves.toEqual({ ok: false, error: 'result-too-large' })
    await expect(
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: 'gw-image',
        gateway: 'desktop',
        action: 'image',
        arguments: {},
      }),
    ).resolves.toEqual({ ok: false, error: 'result-unsupported' })
  })

  it('maps gateway action failures and aborts on timeout or cancellation', async () => {
    const toolsExecute = vi.fn(async (input: FakeExecuteInput) => {
      const name = input.calls[0]!.name
      if (name === 'desktop_fail') {
        return {
          results: [
            {
              result: {
                isError: true,
                error: { message: 'denied\n    at secret (/private/a.ts:1:1)', info: { code: 'E_DENIED' } },
              },
            },
          ],
        }
      }
      if (name === 'desktop_slow') {
        return new Promise<never>((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return { results: [{ result: { isError: false, value: null, content: [] } }] }
    })
    const ctx = context({
      tools: [
        defineGatewayTool(
          { name: 'desktop_fail', description: 'fail', parameters: {} },
          { gateway: 'desktop', action: 'fail' },
        ),
        defineGatewayTool(
          { name: 'desktop_slow', description: 'slow', parameters: {} },
          { gateway: 'desktop', action: 'slow' },
        ),
      ],
      toolsExecute,
    })
    const { service } = make({ ctx })
    await expect(
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: 'gw-fail',
        gateway: 'desktop',
        action: 'fail',
        arguments: {},
        cwd: null,
      }),
    ).resolves.toEqual({ ok: true, result: { isError: true, error: { code: 'tool-failed', message: 'denied' } } })
    await expect(
      service.handleRpcRequest({
        method: 'tools.gateway',
        callId: 'gw-timeout',
        gateway: 'desktop',
        action: 'slow',
        arguments: {},
        cwd: null,
        timeoutMs: 100,
      }),
    ).resolves.toEqual({ ok: false, error: 'timeout' })
    const controller = new AbortController()
    const pending = service.handleRpcRequest(
      { method: 'tools.gateway', callId: 'gw-cancel', gateway: 'desktop', action: 'slow', arguments: {}, cwd: null },
      undefined,
      controller.signal,
    )
    await vi.waitFor(() => expect(toolsExecute).toHaveBeenCalledTimes(3))
    controller.abort()
    await expect(pending).resolves.toEqual({ ok: false, error: 'cancelled' })
  })

  it('calls remote gateway actions, records attribution and rejects invalid targets', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([
      descriptor('desktop_screen', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        gateway: 'desktop',
        gatewayAction: 'screenshot',
      }),
      descriptor('desktop_fail', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        gateway: 'desktop',
        gatewayAction: 'fail',
      }),
      descriptor('desktop_raw', {
        execution: 'gateway',
        remoteCallable: false,
        gateway: 'desktop',
        gatewayAction: 'raw',
      }),
      descriptor('desktop_auth', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        availability: 'needs-auth',
        gateway: 'desktop',
        gatewayAction: 'auth',
      }),
      descriptor('desktop_approved', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'node-local',
        gateway: 'desktop',
        gatewayAction: 'approved',
      }),
      descriptor('dup_one', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        gateway: 'dup',
        gatewayAction: 'run',
      }),
      descriptor('dup_two', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        gateway: 'dup',
        gatewayAction: 'run',
      }),
    ])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as { method?: string; action?: string }
      if (request.method === 'tools.catalog') return { ok: true, result: catalog }
      if (request.method === 'tools.gateway' && request.action === 'screenshot') {
        return { ok: true, result: { isError: false, value: { captured: true }, text: 'captured' } }
      }
      if (request.method === 'tools.gateway' && request.action === 'fail') {
        return { ok: true, result: { isError: true, error: { code: 'E_FAIL', message: 'failed remotely' } } }
      }
      return { ok: true, result: { isError: false, value: null, text: '' } }
    })
    const { service, store } = make({
      ctx: context({ tools: [] }),
      engine: mock.engine,
      shares: shares({ 'ws-win': 'dsh-lab' }),
      now: () => 99,
    })

    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'screenshot',
        arguments: { window: 1 },
        callId: 'gw-echo',
      }),
    ).resolves.toEqual({
      nodeId: MAC_ID,
      toolName: 'desktop_screen',
      execution: 'gateway',
      gateway: 'desktop',
      action: 'screenshot',
      catalogVersion: 'c'.repeat(64),
      isError: false,
      value: { captured: true },
      text: 'captured',
    })
    expect(mock.requestRpc).toHaveBeenCalledTimes(2)
    expect(mock.requestRpc).toHaveBeenLastCalledWith(
      MAC_ID,
      {
        method: 'tools.gateway',
        callId: 'gw-echo',
        gateway: 'desktop',
        action: 'screenshot',
        arguments: { window: 1 },
        scope: 'default',
        timeoutMs: 30000,
      },
      32000,
    )
    expect(store.calls).toContainEqual({
      callId: 'gw-echo',
      sessionId: 's1',
      nodeId: MAC_ID,
      toolName: 'desktop_screen',
      cwd: null,
      at: 99,
      catalogVersion: 'c'.repeat(64),
      execution: 'gateway',
      gateway: 'desktop',
      gatewayAction: 'screenshot',
      outcome: 'ok',
    })
    expect(
      await service.attribute({
        callId: 'gw-echo',
        name: 'dev_kit_node_gateway',
        agent: { session: { id: 's1' } },
      } as never),
    ).toBeUndefined()
    expect(store.calls).toHaveLength(1)

    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'fail',
        arguments: {},
        callId: 'gw-fail',
      }),
    ).resolves.toMatchObject({ isError: true, error: { code: 'tool-failed', message: 'failed remotely' } })

    for (const [gateway, action, code] of [
      ['missing', 'run', 'gateway-unknown'],
      ['desktop', 'missing', 'gateway-action-unknown'],
      ['desktop', 'raw', 'not-remote-callable'],
      ['desktop', 'auth', 'needs-auth'],
      ['desktop', 'approved', 'needs-approval'],
      ['dup', 'run', 'gateway-ambiguous'],
    ] as const) {
      await expect(
        service.callNodeGateway('s1', { nodeId: MAC_ID, gateway, action, arguments: {} }),
      ).rejects.toMatchObject({ code })
    }
    const gatewayCalls = mock.requestRpc.mock.calls.filter(
      ([, body]) => (body as { method?: string }).method === 'tools.gateway',
    )
    expect(gatewayCalls).toHaveLength(2)

    await expect(
      service.callNodeGateway('s1', { gateway: 'desktop', action: 'screenshot', arguments: {} }),
    ).rejects.toMatchObject({ code: 'not-remote-callable' })
    await expect(
      service.callNodeGateway('s1', { nodeId: MAC_ID, gateway: 'Desktop', action: 'screenshot', arguments: {} }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'screenshot',
        arguments: {},
        scope: 'preset',
      }),
    ).rejects.toMatchObject({ code: 'not-remote-callable' })
    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'screenshot',
        arguments: { blob: 'x'.repeat(PROXY_ARGUMENTS_MAX_BYTES) },
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'screenshot',
        arguments: {},
        timeoutMs: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    mock.setPeers([peer({ online: false })])
    await expect(
      service.callNodeGateway('s1', { nodeId: MAC_ID, gateway: 'desktop', action: 'screenshot', arguments: {} }),
    ).rejects.toMatchObject({ code: 'node-offline' })
  })

  it('propagates remote gateway errors and cancellation', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([
      descriptor('desktop_screen', {
        execution: 'gateway',
        remoteCallable: true,
        approval: 'none',
        gateway: 'desktop',
        gatewayAction: 'screenshot',
      }),
    ])
    const { service } = make({ engine: mock.engine, ctx: context({ tools: [] }) })
    for (const [error, expected] of [
      ['gateway-action-unknown', 'gateway-action-unknown'],
      ['needs-auth', 'needs-auth'],
      ['timeout', 'timeout'],
      ['cancelled', 'cancelled'],
      ['weird', 'unavailable'],
    ] as const) {
      mock.requestRpc.mockResolvedValueOnce({ ok: true, result: catalog })
      mock.requestRpc.mockResolvedValueOnce({ ok: false, error })
      await expect(
        service.callNodeGateway('s1', { nodeId: MAC_ID, gateway: 'desktop', action: 'screenshot', arguments: {} }),
      ).rejects.toMatchObject({ code: expected })
    }
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: catalog })
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: { invalid: true } })
    await expect(
      service.callNodeGateway('s1', { nodeId: MAC_ID, gateway: 'desktop', action: 'screenshot', arguments: {} }),
    ).rejects.toMatchObject({ code: 'unavailable' })

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      service.callNodeGateway('s1', {
        nodeId: MAC_ID,
        gateway: 'desktop',
        action: 'screenshot',
        arguments: {},
        signal: aborted.signal,
      }),
    ).rejects.toMatchObject({ code: 'cancelled' })

    const controller = new AbortController()
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: catalog })
    let abortListener: (() => void) | undefined
    mock.requestRpc.mockImplementationOnce(
      (_nodeId: string, _body: unknown, _timeoutMs?: number, signal?: AbortSignal) =>
        new Promise<{ ok: boolean }>((_resolve, reject) => {
          abortListener = () => reject(new Error('cancelled'))
          signal?.addEventListener('abort', abortListener, { once: true })
        }),
    )
    const pending = service.callNodeGateway('s1', {
      nodeId: MAC_ID,
      gateway: 'desktop',
      action: 'screenshot',
      arguments: {},
      signal: controller.signal,
    })
    await vi.waitFor(() => expect(abortListener).toBeDefined())
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  })
})

// Keep an explicit reference so accidental edits cannot leave helpers unused.
void (null as unknown as NetworkSharedWorkspace | undefined)

interface ScopedFakeAgent {
  id: string
  preset?: string
  session: { id: string; header: Record<string, unknown> }
  disposed: number
}

function scopedRuntime(
  scopes: Record<string, TestTool[]>,
  options: {
    execute?: (input: {
      calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
      agent?: unknown
      signal: AbortSignal
    }) => Promise<unknown>
  } = {},
) {
  let seq = 0
  const created: ScopedFakeAgent[] = []
  const started: Array<{ agent: ScopedFakeAgent; call: { id: string; name: string; arguments: string } }> = []
  const presets = {
    mount: vi.fn(async (agentCtx: { fakeAgent?: ScopedFakeAgent }, id?: string) => {
      if (id === undefined || !(id in scopes)) throw new Error('preset missing')
      if (agentCtx?.fakeAgent !== undefined) agentCtx.fakeAgent.preset = id
      return { id }
    }),
  }
  const agentRuntime = {
    createFromData: vi.fn(async (data: any, creation: any) => {
      seq += 1
      const agent: ScopedFakeAgent = {
        id: `scoped-agent-${String(seq)}`,
        session: { id: String(data.header.id), header: data.header },
        disposed: 0,
      }
      created.push(agent)
      await creation.setup?.({ fakeAgent: agent })
      if (agent.preset === undefined) agent.preset = String(data.header.agentPreset ?? '')
      return {
        agent,
        dispose: async () => {
          agent.disposed += 1
        },
      }
    }),
    withInitiator: vi.fn(async (_agent: unknown, operation: () => Promise<unknown>) => await operation()),
  }
  const scopedToolsForAgent = (agent: { preset?: string }) => scopes[agent?.preset ?? ''] ?? []
  const toolsExecute = vi.fn(async (input: any) => {
    const call = input.calls[0] as { id: string; name: string; arguments: string }
    started.push({ agent: input.agent, call })
    if (options.execute !== undefined) return await options.execute(input)
    return {
      results: [
        {
          result: { isError: false, content: [{ type: 'text', text: `ran:${call.name}` }], value: { ran: call.name } },
        },
      ],
    }
  })
  return { presets, agentRuntime, scopedToolsForAgent, toolsExecute, created, started }
}

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)

describe('NetworkService preset correspondence and scoped execution', () => {
  it('builds scoped catalogs through ephemeral Agents and executes only with matching callerPresetId/workspace', async () => {
    const cuaTool = defineRemoteTool({
      name: 'cua_run_code',
      description: 'Run code in computer use',
      parameters: { type: 'object' },
    })
    const ptcTool = defineRemoteTool({ name: 'ptc_only', description: 'ptc tool', parameters: { type: 'object' } })
    const rt = scopedRuntime({ standard: [cuaTool], ptc: [ptcTool] })
    const ctx = context({
      tools: [defineRemoteTool({ name: 'echo', description: 'root echo', parameters: { type: 'object' } })],
      presets: rt.presets,
      agentRuntime: rt.agentRuntime,
      scopedToolsForAgent: rt.scopedToolsForAgent,
      toolsExecute: rt.toolsExecute,
    })
    const { service } = make({
      ctx,
      shares: shares({ 'ws-win': 'dsh-lab' }),
      engine: mockEngine([peer()]).engine,
    })

    const catalog = await service.toolCatalog('standard')
    expect(catalog.scope).toBe('standard')
    expect(catalog.entries).toEqual([
      expect.objectContaining({
        name: 'cua_run_code',
        execution: 'scoped-proxy',
        remoteCallable: true,
        scope: 'standard',
      }),
    ])
    expect(rt.created).toHaveLength(1)
    expect(rt.created[0]!.session.header).toMatchObject({ agentPreset: 'standard' })
    expect(rt.presets.mount).toHaveBeenCalledWith(expect.objectContaining({ fakeAgent: rt.created[0] }), 'standard')
    await expect(service.toolCatalog('missing')).rejects.toMatchObject({ code: 'preset-unavailable' })
    expect(rt.created).toHaveLength(2)

    const result = await service.handleRpcRequest(
      {
        method: 'tools.execute',
        callId: 'call-1',
        toolName: 'cua_run_code',
        arguments: { code: 'return 1' },
        scope: 'standard',
        callerSessionId: 'caller-s1',
        callerPresetId: 'standard',
        timeoutMs: 5_000,
      },
      MAC_ID,
    )
    expect(result).toEqual({
      ok: true,
      result: { isError: false, value: { ran: 'cua_run_code' }, text: 'ran:cua_run_code' },
    })
    expect(rt.created).toHaveLength(3)
    const executionAgent = rt.created[2]!
    expect(executionAgent.session.header).toMatchObject({ agentPreset: 'standard' })
    expect(executionAgent.session.header.cwd).toBeUndefined()
    expect(rt.toolsExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: executionAgent,
        calls: [expect.objectContaining({ id: 'call-1', name: 'cua_run_code', arguments: '{"code":"return 1"}' })],
      }),
    )

    const shared = await service.handleRpcRequest(
      {
        method: 'tools.execute',
        callId: 'call-2',
        toolName: 'cua_run_code',
        arguments: {},
        scope: 'standard',
        callerSessionId: 'caller-s1',
        callerPresetId: 'standard',
        sharedId: 'dsh-lab',
        timeoutMs: 5_000,
      },
      MAC_ID,
    )
    expect(shared.ok).toBe(true)
    expect(rt.created).toHaveLength(4)
    expect(rt.created[3]!.session.header).toMatchObject({ agentPreset: 'standard', cwd: WIN_CWD })

    const expectError = async (body: Record<string, unknown>, error: string) =>
      await expect(
        service.handleRpcRequest(
          {
            method: 'tools.execute',
            callId: 'c',
            toolName: 'cua_run_code',
            arguments: {},
            scope: 'standard',
            timeoutMs: 1_000,
            callerSessionId: 'caller-s1',
            callerPresetId: 'standard',
            ...body,
          },
          MAC_ID,
        ),
      ).resolves.toEqual({ ok: false, error })
    await expectError({ callerPresetId: 'ptc' }, 'preset-mismatch')
    await expectError({ callerPresetId: undefined }, 'preset-mismatch')
    await expectError({ scope: 'ptc' }, 'preset-mismatch')
    await expectError({ callerSessionId: '' }, 'invalid-request')
    await expectError({ callerSessionId: undefined }, 'invalid-request')
    await expectError({ sharedId: 'other-share' }, 'workspace-share-missing')
    await expectError({ sharedId: 'x'.repeat(65) }, 'invalid-request')
    await expectError({ toolName: 'missing-tool' }, 'tool-not-found')
  })

  it('keeps root proxy calls available with preset warnings for missing and drifted presets', async () => {
    const defaultCatalog = remoteCatalog(
      [
        descriptor('echo', { execution: 'proxy', remoteCallable: true, approval: 'none' }),
        descriptor('cua', { execution: 'fork-required', remoteCallable: false }),
      ],
      '1'.repeat(64),
    )
    const standardCatalog = remoteCatalog(
      [
        descriptor('cua_run_code', {
          scope: 'standard',
          execution: 'scoped-proxy',
          remoteCallable: true,
          approval: 'none',
        }),
      ],
      '2'.repeat(64),
      'standard',
    )
    const remoteCalls: Array<Record<string, unknown>> = []
    const mock = mockEngine([peer()])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      if (request.method === 'tools.catalog') {
        return { ok: true, result: request.scope === 'standard' ? standardCatalog : defaultCatalog }
      }
      if (request.method === 'tools.execute') {
        remoteCalls.push(request)
        return {
          ok: true,
          result: { isError: false, value: { echoed: true }, text: 'echo-ok' },
        }
      }
      return { ok: true }
    })
    const ctx = context({
      presets: {
        remoteExportList: async () => ({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      },
    })
    const { service } = make({ ctx, engine: mock.engine })
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })

    const missing = await service.nodeToolBrief('s1', MAC_ID)
    expect(missing.preset).toEqual({
      status: 'missing',
      localPresetId: 'standard',
      localDigest: DIGEST_A,
    })
    expect(missing.warnings).toBeUndefined()
    expect(missing.hint).toContain('preset-missing')
    expect(missing.hint).toContain('only root-scope tools')
    expect(missing.tools.map((entry) => entry.name)).toEqual(['echo', 'cua'])

    await expect(
      service.callNodeTool('s1', { toolName: 'cua_run_code', arguments: { code: 'x' }, nodeId: MAC_ID }),
    ).rejects.toMatchObject({ code: 'preset-unavailable' })

    const echoResult = await service.callNodeTool('s1', { toolName: 'echo', arguments: { text: 'hi' } })
    expect(echoResult).toMatchObject({ isError: false, execution: 'proxy', text: 'echo-ok' })
    expect(remoteCalls.at(-1)).not.toHaveProperty('callerPresetId')

    mock.setPeers([
      peer({
        presence: presence({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_B }],
        }),
      }),
    ])
    service.notifyPeersChanged()
    const drifted = await service.nodeToolBrief('s1', MAC_ID)
    expect(drifted.preset).toMatchObject({ status: 'drifted', warning: 'preset-drift' })
    expect(drifted.warnings).toEqual(['preset-drift'])
    expect(drifted.hint).toContain('preset-drift')
    expect(drifted.tools).toEqual([expect.objectContaining({ name: 'cua_run_code', execution: 'scoped-proxy' })])
    const scopedResult = await service.callNodeTool('s1', {
      toolName: 'cua_run_code',
      arguments: { code: 'x' },
      nodeId: MAC_ID,
    })
    expect(scopedResult).toMatchObject({
      isError: false,
      execution: 'scoped-proxy',
      scope: 'standard',
      presetStatus: 'drifted',
    })
    expect(remoteCalls.at(-1)).toMatchObject({
      method: 'tools.execute',
      scope: 'standard',
      callerSessionId: 's1',
      callerPresetId: 'standard',
    })
  })

  it('forwards caller-side approvals through the Session UI, records scoped attribution and fails closed without an answerer', async () => {
    const standardCatalog = remoteCatalog(
      [
        descriptor('cua_run_code', {
          scope: 'standard',
          execution: 'scoped-proxy',
          remoteCallable: true,
          approval: 'none',
        }),
      ],
      '3'.repeat(64),
      'standard',
    )
    const approvalQuestion = {
      id: 'q1',
      question: 'Allow control?',
      detail: 'needs system input',
      options: [{ label: 'Allow' }, { label: 'Reject' }],
      intent: { kind: 'approval', approve: 'Allow', reject: 'Reject' },
    }
    const userQuestions = { ask: vi.fn(async () => ({ answers: [{ id: 'q1', selected: ['Allow'] }] })) }
    const mock = mockEngine([
      peer({
        presence: presence({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      }),
    ])
    const interactionResponses: unknown[] = []
    let service!: NetworkService
    mock.requestRpc.mockImplementation(
      async (_nodeId: string, body: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
        const request = body as Record<string, unknown>
        if (request.method === 'tools.catalog') return { ok: true, result: standardCatalog }
        if (request.method === 'tools.execute') {
          const interaction = await service.handleRpcRequest(
            { method: 'interaction.ask', callId: request.callId, questions: [approvalQuestion] },
            MAC_ID,
          )
          interactionResponses.push(interaction)
          if (!interaction.ok) return { ok: false, error: interaction.error ?? 'needs-approval' }
          return {
            ok: true,
            result: { isError: false, value: interaction.result, text: 'approved' },
          }
        }
        return { ok: true }
      },
    )
    const store = memoryStore()
    const ctx = context({
      userQuestions,
      presets: {
        remoteExportList: async () => ({
          presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      },
    })
    service = make({ ctx, engine: mock.engine, store }).service
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    const callerAgent = { id: 'caller-agent', session: { id: 's1' } }
    const result = await service.callNodeTool('s1', {
      toolName: 'cua_run_code',
      arguments: { code: 'x' },
      agent: callerAgent,
    })
    expect(interactionResponses).toEqual([
      { ok: true, result: { answer: { answers: [{ id: 'q1', selected: ['Allow'] }] } } },
    ])
    expect(userQuestions.ask).toHaveBeenCalledWith({
      agent: callerAgent,
      questions: [expect.objectContaining({ id: 'q1', intent: approvalQuestion.intent })],
      signal: expect.any(AbortSignal),
    })
    expect(result).toMatchObject({
      isError: false,
      execution: 'scoped-proxy',
      scope: 'standard',
      presetStatus: 'matched',
      text: 'approved',
    })
    expect(store.calls.at(-1)).toMatchObject({
      callId: expect.any(String),
      toolName: 'cua_run_code',
      execution: 'scoped-proxy',
      scope: 'standard',
      presetStatus: 'matched',
      outcome: 'ok',
    })

    // Another call where the target asks via a different peer identity fails closed before UI.
    let wrongPeerResponse: unknown
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      if (request.method === 'tools.catalog') return { ok: true, result: standardCatalog }
      if (request.method === 'tools.execute') {
        wrongPeerResponse = await service.handleRpcRequest(
          { method: 'interaction.ask', callId: request.callId, questions: [approvalQuestion] },
          OFF_ID,
        )
        return { ok: false, error: 'needs-approval' }
      }
      return { ok: true }
    })
    await expect(
      service.callNodeTool('s1', { toolName: 'cua_run_code', arguments: {}, agent: callerAgent }),
    ).rejects.toMatchObject({ code: 'needs-approval' })
    expect(wrongPeerResponse).toEqual({ ok: false, error: 'needs-approval' })
    expect(userQuestions.ask).toHaveBeenCalledTimes(1)

    // Missing answerer also fails closed as needs-approval.
    const noUi = make({
      ctx: context({
        presets: {
          remoteExportList: async () => ({
            presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A }],
          }),
        },
      }),
      engine: mock.engine,
    }).service
    await noUi.refreshPresets(true)
    await noUi.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    mock.requestRpc.mockResolvedValueOnce({ ok: true, result: standardCatalog })
    mock.requestRpc.mockImplementationOnce(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      const interaction = await noUi.handleRpcRequest(
        { method: 'interaction.ask', callId: request.callId, questions: [approvalQuestion] },
        MAC_ID,
      )
      expect(interaction).toEqual({ ok: false, error: 'needs-approval' })
      return { ok: false, error: 'needs-approval' }
    })
    await expect(
      noUi.callNodeTool('s1', { toolName: 'cua_run_code', arguments: {}, agent: callerAgent }),
    ).rejects.toMatchObject({ code: 'needs-approval' })
  })

  it('forwards scoped Agent questions from the target service to the caller node RPC and maps denial errors', async () => {
    const cuaTool = defineRemoteTool({
      name: 'cua_run_code',
      description: 'CUA',
      parameters: { type: 'object' },
    })
    const approvalQuestion = {
      id: 'q1',
      question: 'Allow control?',
      detail: 'needs system input',
      options: [{ label: 'Allow' }, { label: 'Reject' }],
      intent: { kind: 'approval', approve: 'Allow', reject: 'Reject' },
    }
    let ctx!: Context
    const rt = scopedRuntime(
      { standard: [cuaTool] },
      {
        execute: async (input) => {
          const answer = await (
            ctx as unknown as { __askQuestion: (request: unknown) => Promise<unknown> }
          ).__askQuestion({
            agent: input.agent,
            questions: [approvalQuestion],
            signal: input.signal,
          })
          return {
            results: [
              { result: { isError: false, content: [{ type: 'text', text: JSON.stringify(answer) }], value: answer } },
            ],
          }
        },
      },
    )
    const mock = mockEngine([peer()])
    ctx = context({
      presets: rt.presets,
      agentRuntime: rt.agentRuntime,
      scopedToolsForAgent: rt.scopedToolsForAgent,
      toolsExecute: rt.toolsExecute,
    })
    const { service } = make({ ctx, engine: mock.engine })
    mock.requestRpc.mockResolvedValueOnce({
      ok: true,
      result: { answer: { answers: [{ id: 'q1', selected: ['Allow'] }] } },
    })
    const result = await service.handleRpcRequest(
      {
        method: 'tools.execute',
        callId: 'call-ask',
        toolName: 'cua_run_code',
        arguments: {},
        scope: 'standard',
        callerSessionId: 'caller-s1',
        callerPresetId: 'standard',
        timeoutMs: 5_000,
      },
      MAC_ID,
    )
    expect(result).toEqual({
      ok: true,
      result: {
        isError: false,
        value: { answers: [{ id: 'q1', selected: ['Allow'] }] },
        text: '{"answers":[{"id":"q1","selected":["Allow"]}]}',
      },
    })
    expect(mock.requestRpc).toHaveBeenCalledWith(
      MAC_ID,
      { method: 'interaction.ask', callId: 'call-ask', questions: [expect.objectContaining({ id: 'q1' })] },
      10 * 60_000,
      expect.any(AbortSignal),
    )

    mock.requestRpc.mockResolvedValueOnce({ ok: false, error: 'needs-approval' })
    const denied = await service.handleRpcRequest(
      {
        method: 'tools.execute',
        callId: 'call-deny',
        toolName: 'cua_run_code',
        arguments: {},
        scope: 'standard',
        callerSessionId: 'caller-s1',
        callerPresetId: 'standard',
        timeoutMs: 5_000,
      },
      MAC_ID,
    )
    expect(denied).toEqual({ ok: false, error: 'needs-approval' })
  })

  it('routes inherited root proxy entries in a matched preset catalog to default scope', async () => {
    const standardCatalog = remoteCatalog(
      [
        descriptor('echo', { scope: 'standard', execution: 'proxy', remoteCallable: true, approval: 'none' }),
        descriptor('cua_run_code', {
          scope: 'standard',
          execution: 'scoped-proxy',
          remoteCallable: true,
          approval: 'none',
        }),
      ],
      '4'.repeat(64),
      'standard',
    )
    const executeRequests: Array<Record<string, unknown>> = []
    const mock = mockEngine([
      peer({
        presence: presence({
          presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      }),
    ])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      if (request.method === 'tools.catalog') return { ok: true, result: standardCatalog }
      if (request.method === 'tools.execute') {
        executeRequests.push(request)
        return { ok: true, result: { isError: false, value: { echoed: true }, text: 'echo-ok' } }
      }
      return { ok: true }
    })
    const { service } = make({
      ctx: context({
        presets: {
          remoteExportList: async () => ({
            presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_A }],
          }),
        },
      }),
      engine: mock.engine,
    })
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    const result = await service.callNodeTool('s1', { toolName: 'echo', arguments: { text: 'hi' } })
    expect(result).toMatchObject({ execution: 'proxy', isError: false, text: 'echo-ok' })
    expect(result).not.toHaveProperty('scope')
    expect(executeRequests.at(-1)).toMatchObject({ method: 'tools.execute', scope: 'default' })
    expect(executeRequests.at(-1)).not.toHaveProperty('callerPresetId')
    expect(executeRequests.at(-1)).not.toHaveProperty('callerSessionId')
  })

  it('validates target preset roster and strict mount before listing or executing scoped tools', async () => {
    const rt = scopedRuntime({ standard: [] })
    ;(rt.presets as unknown as { compositionInventory: () => Promise<unknown[]> }).compositionInventory = vi.fn(
      async () => [
        { id: 'standard', isDefault: true, rows: [{ moduleName: 'x', enabled: true }] },
        { id: 'broken', isDefault: false, broken: 'bad module', rows: [] },
      ],
    )
    const ctx = context({
      presets: rt.presets,
      agentRuntime: rt.agentRuntime,
      scopedToolsForAgent: rt.scopedToolsForAgent,
      toolsExecute: rt.toolsExecute,
    })
    const { service } = make({ ctx, engine: mockEngine([peer()]).engine })
    await expect(service.handleRpcRequest({ method: 'tools.catalog', scope: 'missing' }, MAC_ID)).resolves.toEqual({
      ok: false,
      error: 'preset-unavailable',
    })
    await expect(service.handleRpcRequest({ method: 'tools.catalog', scope: 'broken' }, MAC_ID)).resolves.toEqual({
      ok: false,
      error: 'preset-unavailable',
    })
    expect(rt.created).toHaveLength(0)
    const ok = await service.handleRpcRequest({ method: 'tools.catalog', scope: 'standard' }, MAC_ID)
    expect(ok.ok).toBe(true)
    expect(rt.created).toHaveLength(1)

    const badMount = scopedRuntime({ standard: [] })
    badMount.presets.mount.mockResolvedValueOnce(undefined as never)
    const badCtx = context({
      presets: badMount.presets,
      agentRuntime: badMount.agentRuntime,
      scopedToolsForAgent: badMount.scopedToolsForAgent,
      toolsExecute: badMount.toolsExecute,
    })
    const badService = make({ ctx: badCtx, engine: mockEngine([peer()]).engine }).service
    await expect(badService.handleRpcRequest({ method: 'tools.catalog', scope: 'standard' }, MAC_ID)).resolves.toEqual({
      ok: false,
      error: 'preset-unavailable',
    })
  })

  it('invalidates cached remote catalogs when an online peer preset or local preset roster changes', async () => {
    const standardCatalog = remoteCatalog(
      [
        descriptor('cua_run_code', {
          scope: 'standard',
          execution: 'scoped-proxy',
          remoteCallable: true,
          approval: 'none',
        }),
      ],
      'e'.repeat(64),
      'standard',
    )
    const catalogRequests: Array<Record<string, unknown>> = []
    const mock = mockEngine([
      peer({
        presence: presence({
          presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      }),
    ])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      if (request.method === 'tools.catalog') {
        catalogRequests.push(request)
        return { ok: true, result: standardCatalog }
      }
      return { ok: true }
    })
    let localDigest = DIGEST_A
    const { service } = make({
      ctx: context({
        presets: {
          remoteExportList: async () => ({
            presets: [{ id: 'standard', isDefault: true, definitionDigest: localDigest }],
          }),
        },
      }),
      engine: mock.engine,
    })
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    await service.nodeTools('s1', MAC_ID)
    await vi.waitFor(() => expect(service.cachedNodeTools('s1', MAC_ID)).toBeDefined())
    const baseline = catalogRequests.length

    mock.setPeers([
      peer({
        presence: presence({
          presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_B }],
        }),
      }),
    ])
    service.notifyPeersChanged()
    expect(service.cachedNodeTools('s1', MAC_ID)).toBeUndefined()
    await vi.waitFor(() => expect(catalogRequests.length).toBeGreaterThan(baseline))
    expect(catalogRequests.at(-1)).not.toHaveProperty('ifVersion')
    await vi.waitFor(() => expect(service.cachedNodeTools('s1', MAC_ID)).toBeDefined())

    const afterPeer = catalogRequests.length
    localDigest = DIGEST_B
    await service.refreshPresets(true)
    expect(service.cachedNodeTools('s1', MAC_ID)).toBeUndefined()
    await vi.waitFor(() => expect(catalogRequests.length).toBeGreaterThan(afterPeer))
  })

  it('rejects duplicate pending target+callId calls and keeps interaction attached to the first caller agent', async () => {
    const standardCatalog = remoteCatalog(
      [
        descriptor('cua_run_code', {
          scope: 'standard',
          execution: 'scoped-proxy',
          remoteCallable: true,
          approval: 'none',
        }),
      ],
      'f'.repeat(64),
      'standard',
    )
    const userQuestions = { ask: vi.fn(async () => ({ answers: [{ id: 'q1', selected: ['Allow'] }] })) }
    const firstAgent = { id: 'first-agent' }
    const secondAgent = { id: 'second-agent' }
    const mock = mockEngine([
      peer({
        presence: presence({
          presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      }),
    ])
    let service!: NetworkService
    let duplicateCode: unknown
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      const request = body as Record<string, unknown>
      if (request.method === 'tools.catalog') return { ok: true, result: standardCatalog }
      if (request.method === 'tools.execute') {
        duplicateCode = await service
          .callNodeTool('s1', {
            toolName: 'cua_run_code',
            arguments: {},
            callId: String(request.callId),
            agent: secondAgent,
          })
          .then(
            () => 'ok',
            (error: { code?: unknown }) => error.code,
          )
        const interaction = await service.handleRpcRequest(
          {
            method: 'interaction.ask',
            callId: request.callId,
            questions: [{ id: 'q1', question: 'Allow?', options: [{ label: 'Allow' }] }],
          },
          MAC_ID,
        )
        if (!interaction.ok) return { ok: false, error: interaction.error ?? 'interaction-failed' }
        return { ok: true, result: { isError: false, value: interaction.result, text: 'approved' } }
      }
      return { ok: true }
    })
    const { service: created } = make({
      ctx: context({
        userQuestions,
        presets: {
          remoteExportList: async () => ({
            presets: [{ id: 'standard', isDefault: true, definitionDigest: DIGEST_A }],
          }),
        },
      }),
      engine: mock.engine,
    })
    service = created
    await service.refreshPresets(true)
    await service.setSelection('s1', { mode: 'fixed', activeNode: MAC_ID })
    const result = await service.callNodeTool('s1', {
      toolName: 'cua_run_code',
      arguments: {},
      callId: 'dup-call',
      agent: firstAgent,
    })
    expect(result.isError).toBe(false)
    expect(duplicateCode).toBe('invalid-request')
    expect(userQuestions.ask).toHaveBeenCalledWith({
      agent: firstAgent,
      questions: [expect.objectContaining({ id: 'q1' })],
      signal: expect.any(AbortSignal),
    })
  })
})

describe('NetworkService remote content blocks', () => {
  it('packs image and file tool results on the target node from its attachment store', async () => {
    const image = {
      attachmentId: 'remote-img',
      mediaType: 'image/png',
      bytes: 3,
      width: 1,
      height: 1,
      name: 'shot.png',
    }
    const file = { attachmentId: 'remote-file', name: 'report.txt', bytes: 4 }
    const attachments = {
      readImage: vi.fn(async (ref: unknown) => ({ ref, data: new Uint8Array([1, 2, 3]) })),
      readFileStream: vi.fn(async function* () {
        yield new Uint8Array([4, 5])
        yield new Uint8Array([6, 7])
      }),
    }
    const toolsExecute = vi.fn(async () => ({
      results: [
        {
          result: {
            isError: false,
            value: { ok: true },
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image', attachment: image },
              { type: 'file', attachment: file },
            ],
          },
        },
      ],
    }))
    const ctx = context({
      tools: [defineRemoteTool({ name: 'capture', description: 'capture', parameters: {} })],
      toolsExecute,
      attachments,
    })
    const { service } = make({ ctx })
    await expect(
      service.handleRpcRequest({
        method: 'tools.execute',
        callId: 'call-capture',
        toolName: 'capture',
        arguments: {},
      }),
    ).resolves.toEqual({
      ok: true,
      binary: [
        { bytes: 3, sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' },
        { bytes: 4, sha256: 'c6d44cf418f610e3fe9e1d9294ff43def81c6cdcad6cbb1820cff48d3aa4355d' },
      ],
      result: {
        isError: false,
        value: { ok: true },
        text: 'captured',
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
          { type: 'file', name: 'report.txt', blobIndex: 1 },
        ],
      },
    })
  })

  it('admits remote image and file blocks into the caller attachment store', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([
      descriptor('capture', { execution: 'proxy', remoteCallable: true, approval: 'none' }),
    ])
    const attachments = {
      saveImages: vi.fn(async (inputs: readonly { data: Uint8Array; mediaType: string; name?: string }[]) =>
        inputs.map((input, index) => ({
          attachmentId: `caller-image-${String(index)}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 2,
          height: 2,
          ...(input.name === undefined ? {} : { name: input.name }),
        })),
      ),
      saveFile: vi.fn(async (input: { data: Uint8Array; name?: string }) => ({
        attachmentId: 'caller-file',
        name: input.name ?? 'file',
        bytes: input.data.byteLength,
      })),
    }
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      if ((body as { method?: string }).method === 'tools.catalog') return { ok: true, result: catalog }
      return {
        response: {
          ok: true,
          binary: [
            { bytes: 3, sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' },
            { bytes: 4, sha256: 'c6d44cf418f610e3fe9e1d9294ff43def81c6cdcad6cbb1820cff48d3aa4355d' },
          ],
          result: {
            isError: false,
            value: { ok: true },
            text: 'captured',
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
              { type: 'file', name: 'report.txt', blobIndex: 1 },
            ],
          },
        },
        blobs: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])],
      }
    })
    const { service } = make({ engine: mock.engine, ctx: context({ tools: [], attachments }) })
    const result = await service.callNodeTool('s1', {
      nodeId: MAC_ID,
      toolName: 'capture',
      arguments: {},
      callId: 'call-capture',
    })
    expect(result).toMatchObject({
      nodeId: MAC_ID,
      toolName: 'capture',
      execution: 'proxy',
      isError: false,
      text: 'captured',
      value: { ok: true },
      content: [
        { type: 'text', text: 'captured' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'caller-image-0',
            mediaType: 'image/png',
            bytes: 3,
            width: 2,
            height: 2,
            name: 'shot.png',
          },
        },
        { type: 'file', attachment: { attachmentId: 'caller-file', name: 'report.txt', bytes: 4 } },
      ],
    })
    expect(attachments.saveImages).toHaveBeenCalledWith([
      { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', name: 'shot.png' },
    ])
    expect(attachments.saveFile).toHaveBeenCalledWith({
      data: new Uint8Array([4, 5, 6, 7]),
      name: 'report.txt',
    })
    expect(JSON.stringify(result)).not.toContain('remote-img')
  })

  it('fails binary outcomes when the caller has no attachment store', async () => {
    const mock = mockEngine([peer()])
    const catalog = remoteCatalog([
      descriptor('capture', { execution: 'proxy', remoteCallable: true, approval: 'none' }),
    ])
    mock.requestRpc.mockImplementation(async (_nodeId: string, body: unknown) => {
      if ((body as { method?: string }).method === 'tools.catalog') return { ok: true, result: catalog }
      return {
        response: {
          ok: true,
          binary: [{ bytes: 3, sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' }],
          result: {
            isError: false,
            value: null,
            text: '',
            content: [{ type: 'image', mediaType: 'image/png', blobIndex: 0 }],
          },
        },
        blobs: [new Uint8Array([1, 2, 3])],
      }
    })
    const { service, store } = make({ engine: mock.engine, ctx: context({ tools: [] }) })
    await expect(
      service.callNodeTool('s1', {
        nodeId: MAC_ID,
        toolName: 'capture',
        arguments: {},
        callId: 'call-capture',
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    expect(store.calls.find((call) => call.callId === 'call-capture')).toMatchObject({ outcome: 'failed' })
  })
})

// Keep an explicit reference so accidental edits cannot leave helpers unused.
void (null as unknown as NetworkSharedWorkspace | undefined)
