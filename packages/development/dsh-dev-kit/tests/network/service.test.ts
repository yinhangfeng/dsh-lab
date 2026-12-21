import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NetworkError, NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import type { RelayHub, RelayMemberInfo } from '../../src/network/relay-hub.js'
import type { RelayClient } from '../../src/network/relay-client.js'
import type { RelayForwarderLike } from '../../src/network/relay-forwarder.js'
import { currentHandshake } from '../../src/network/handshake.js'
import type { NetworkConfig, NetworkSessionState, ToolAttribution } from '../../src/network/types.js'

const MAC_URL = 'http://192.168.1.3:3080'
const WIN_CWD = '/home/yinhf/work/dsh-lab'
const MAC_CWD = '/Users/yinhf/work/dsh-lab'
const CAPS = [
  'health',
  'directory',
  'rpc.ping',
  'tools.catalog',
  'fork.import',
  'exec.upgrade',
  'relay.control',
  'relay.data',
  'relay.forward',
]

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'win11',
    displayName: 'Win11 WSL',
    token: '0123456789abcdef0123456789abcdef',
    advertiseUrl: 'http://192.168.1.10:3080',
    hubUrl: '',
    bindHost: '0.0.0.0',
    port: 39871,
    peers: [{ url: MAC_URL }],
    ...overrides,
  }
}

function store(initial?: Record<string, NetworkSessionState>) {
  const sessions = new Map(Object.entries(initial ?? {}))
  const calls: ToolAttribution[] = []
  return {
    getSession: (sessionId: string) => sessions.get(sessionId),
    setSession: async (sessionId: string, state: NetworkSessionState) => {
      sessions.set(sessionId, state)
      return state
    },
    recordCall: async (entry: ToolAttribution) => {
      calls.push(entry)
      return entry
    },
    listCalls: (sessionId: string) => calls.filter((call) => call.sessionId === sessionId),
    getForkImport: () => undefined,
    recordForkImport: async (record: unknown) => record,
    removeForkImport: async () => {},
    listSourceForks: () => [],
    recordSourceFork: async (record: unknown) => record,
  }
}

function shares(entries: Record<string, string>): WorkspaceShareProvider {
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
    subscribe: () => () => {},
  }
}

function health(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      schemaVersion: 3,
      ok: true,
      nodeId: 'mac',
      displayName: 'MacBook Pro',
      workspaces: [{ sharedId: 'dsh-lab', path: MAC_CWD, title: 'dsh-lab' }],
      protocolVersion: 4,
      pluginVersion: '0.4.3',
      capabilities: [...CAPS],
      ...overrides,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function context(
  options: {
    cwd?: string
    tools?: Array<{ name: string; description: string; parameters: unknown }>
    workspaces?: WorkspaceRegistryEntry[]
  } = {},
) {
  const workspaces = options.workspaces ?? [{ id: 'ws-win', path: WIN_CWD, title: 'dsh-lab', sessionIds: ['s1'] }]
  const registry = { list: () => workspaces }
  return {
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: {
      get: (id: string) => (id === 's1' ? { header: { cwd: options.cwd ?? WIN_CWD } } : undefined),
    },
    tools: { getAll: () => options.tools ?? [] },
  } as unknown as Context
}

const tempRoots: string[] = []
afterEach(async () => {
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('NetworkService routing', () => {
  it('defaults to the local fixed node and renders shared workspace state', () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
    })
    const view = service.view('s1')
    expect(view).toMatchObject({
      enabled: true,
      mode: 'fixed',
      activeNode: 'win11',
      localNode: 'win11',
      localCwd: WIN_CWD,
      localWorkspaceId: 'ws-win',
      sharedId: 'dsh-lab',
      targetCwd: WIN_CWD,
      workspaceLinked: true,
      notes: [],
    })
    expect(view.nodes.map((node) => [node.id, node.status, node.workspace, node.sharedId])).toEqual([
      ['win11', 'self', WIN_CWD, 'dsh-lab'],
      [MAC_URL, 'offline', null, null],
    ])
  })

  it('discovers a peer id and display name from /health and resolves its shared workspace', async () => {
    const fetch = async (url: string) => {
      if (url === `${MAC_URL}/dev-kit/api/network/health`) return health()
      return new Response('no', { status: 404 })
    }
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: fetch as never,
    })
    const nodes = await service.refreshHealth()
    expect(nodes.map((node) => [node.id, node.name, node.status])).toEqual([
      ['win11', 'Win11 WSL', 'self'],
      ['mac', 'MacBook Pro', 'online'],
    ])
    const sessionNodes = service.view('s1').nodes
    expect(sessionNodes.map((node) => [node.id, node.workspace, node.sharedId])).toEqual([
      ['win11', WIN_CWD, 'dsh-lab'],
      ['mac', MAC_CWD, 'dsh-lab'],
    ])
  })

  it('ignores invalid or self-reported local identities and reports duplicate ids', async () => {
    const badUrl = 'http://192.168.1.4:3080'
    const selfUrl = 'http://192.168.1.6:3080'
    const fetch = async (url: string) => {
      // A second URL claiming mac collides with the first self-reported identity.
      if (url.startsWith(MAC_URL) || url.startsWith('http://192.168.1.5:3080')) return health()
      if (url.startsWith(selfUrl)) return health({ nodeId: 'win11' })
      return new Response('no', { status: 404 })
    }
    const service = new NetworkService(context(), {
      readConfig: () =>
        config({
          peers: [{ url: MAC_URL }, { url: 'http://192.168.1.5:3080' }, { url: selfUrl }, { url: badUrl }],
        }),
      store: store() as never,
      fetch: fetch as never,
    })
    const nodes = await service.refreshHealth()
    expect(nodes.find((node) => node.id === 'mac')?.status).toBe('online')
    expect(nodes.filter((node) => node.id === 'win11')).toHaveLength(1)
    expect(nodes.find((node) => node.id === badUrl)?.status).toBe('offline')
    expect(service.view('s1').notes).toContain('peer-invalid')
  })

  it('switches node in automatic mode and resolves workspace by shared id', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: (async () => health()) as never,
    })
    await service.setSelection('s1', { mode: 'auto' })
    await expect(service.switchByAgent('s1', 'mac')).rejects.toMatchObject({ code: 'node-unknown' })
    await service.refreshHealth()
    const view = await service.switchByAgent('s1', 'mac')
    expect(view).toMatchObject({
      activeNode: 'mac',
      targetCwd: MAC_CWD,
      workspaceLinked: true,
      sharedId: 'dsh-lab',
    })
    await expect(service.switchByAgent('s1', 'mac')).resolves.toMatchObject({ activeNode: 'mac' })
    expect(service.workspaceFor('s1', 'mac')).toBe(MAC_CWD)
  })

  it('reports missing shared workspace without blocking non-workspace use', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({}),
      fetch: (async () => health()) as never,
    })
    await service.refreshHealth()
    const view = await service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })
    expect(view.targetCwd).toBeNull()
    expect(view.workspaceLinked).toBe(false)
    expect(view.sharedId).toBeNull()
    expect(service.workspaceFor('s1', 'mac')).toBeNull()
    await expect(service.switchByAgent('s1', 'win11')).rejects.toMatchObject({ code: 'fixed-node' })
    await expect(service.switchByAgent('s1', 'mac')).rejects.toMatchObject({ code: 'fixed-node' })
  })

  it('keeps control-plane tools local and attributes tool calls to the active node', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      now: () => 42,
      fetch: (async () => health()) as never,
    })
    await service.refreshHealth()
    await service.setSelection('s1', { mode: 'auto' })
    await service.switchByAgent('s1', 'mac')
    const calls = [
      await service.attribute({ callId: 'call-1', name: 'computer_use', agent: { session: { id: 's1' } } } as never),
    ]
    expect(calls).toEqual([
      {
        callId: 'call-1',
        sessionId: 's1',
        nodeId: 'mac',
        toolName: 'computer_use',
        cwd: MAC_CWD,
        at: 42,
      },
    ])
    expect(service.attribution('s1')).toEqual(calls)
  })

  it('discovers peers through an optional ordinary hub node by URL, without trusting directory identity', async () => {
    const hub = 'http://192.168.1.20:3080'
    const linux = 'http://192.168.1.30:3080'
    const fetch = async (url: string) => {
      if (url === `${hub}/dev-kit/api/network/directory`) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            nodeId: 'stale-hub-id',
            displayName: 'Stale Name',
            advertiseUrl: hub,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [...CAPS],
            peers: [
              { nodeId: 'mac', displayName: 'Directory Mac', url: MAC_URL, relay: false },
              { nodeId: 'linux', displayName: 'Linux Box', url: linux, relay: false },
              { nodeId: 'win11', displayName: 'Self', url: 'http://192.168.1.10:3080', relay: false },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.startsWith(hub)) return health({ nodeId: 'hub', displayName: 'Hub Node', workspaces: [] })
      if (url.startsWith(linux)) return health({ nodeId: 'linux', displayName: 'Linux Box', workspaces: [] })
      return health()
    }
    let changes = 0
    const service = new NetworkService(context(), {
      readConfig: () => config({ hubUrl: hub }),
      store: store() as never,
      fetch: fetch as never,
    })
    service.onPeersChanged(() => {
      changes += 1
    })
    const nodes = await service.refreshHealth()
    expect(
      service
        .peerList()
        .map((peer) => peer.url)
        .sort(),
    ).toEqual([hub, linux, MAC_URL].sort())
    expect(nodes.find((node) => node.id === 'hub')?.name).toBe('Hub Node')
    expect(nodes.find((node) => node.id === 'linux')?.status).toBe('online')
    expect(nodes.find((node) => node.id === 'mac')?.name).toBe('MacBook Pro')
    expect(nodes.find((node) => node.id === 'win11')?.local).toBe(true)
    expect(changes).toBe(1)
    expect(await service.setSelection('s1', { mode: 'fixed', activeNode: 'linux' })).toMatchObject({
      activeNode: 'linux',
      targetCwd: null,
      workspaceLinked: false,
    })
  })

  it('refuses switching while the network is disabled', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config({ enabled: false }),
      store: store() as never,
    })
    expect(service.view('s1').notes).toContain('disabled')
    await expect(service.switchByAgent('s1', 'mac')).rejects.toBeInstanceOf(NetworkError)
  })

  it('falls back to local when the stored node was removed from configuration', () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store({ s1: { mode: 'auto', activeNode: 'gone', updatedAt: 1 } }) as never,
    })
    const view = service.view('s1')
    expect(view).toMatchObject({ mode: 'auto', activeNode: 'win11' })
    expect(view.notes).toContain('node-unknown')
  })

  it('registers exec peers only while online, forgets stale snapshots after repeated failures and logs transitions', async () => {
    let online = true
    const logs: string[] = []
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      log: (message) => logs.push(message),
      fetch: (async () => (online ? health() : new Response('down', { status: 503 }))) as never,
    })
    let changes = 0
    service.onPeersChanged(() => {
      changes += 1
    })
    await service.refreshHealth()
    expect(service.execPeers()).toEqual([{ id: 'mac', name: 'MacBook Pro', origin: MAC_URL }])
    expect(changes).toBe(1)

    online = false
    await service.refreshHealth()
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')?.status).toBe('offline')
    expect(service.execPeers()).toEqual([])
    // Status transitions are visible to the exec bridge even though the identity is unchanged.
    expect(changes).toBe(2)
    await service.refreshHealth()
    // Snapshot (name, workspaces) survives a short outage for display.
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')?.name).toBe('MacBook Pro')
    await service.refreshHealth()
    // After the threshold the stale identity/workspace snapshot is discarded.
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')).toBeUndefined()
    expect(logs.filter((line) => line === `network peer probe failed: ${MAC_URL}`)).toHaveLength(1)

    online = true
    await service.refreshHealth()
    expect(service.execPeers()).toHaveLength(1)
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')?.status).toBe('online')
  })

  it('coalesces overlapping refreshHealth rounds instead of double-probing a slow peer', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      fetch: (async () => {
        calls += 1
        if (calls === 1) await gate
        return health()
      }) as never,
    })
    const first = service.refreshHealth()
    const second = service.refreshHealth()
    for (let index = 0; index < 20 && calls === 0; index += 1) await Promise.resolve()
    expect(calls).toBe(1)
    release?.()
    await Promise.all([first, second])
    await service.refreshHealth()
    expect(calls).toBe(2)
  })

  it('keeps fork_session alongside other control tools out of the peer catalog', () => {
    const service = new NetworkService(
      context({
        tools: [
          { name: 'fork_session', description: 'fork', parameters: {} },
          { name: 'switch_machine', description: 'switch', parameters: {} },
          { name: 'dev_kit_network_state', description: 'state', parameters: {} },
          { name: 'bash', description: 'run', parameters: { type: 'object' } },
        ],
      }),
      { readConfig: () => config(), store: store() as never },
    )
    expect(service.toolCatalog().map((tool) => tool.name)).toEqual(['bash'])
  })

  it('advertises only shared workspaces on /health and lists discovered peer identities on /directory', async () => {
    const service = new NetworkService(
      context({
        workspaces: [
          { id: 'ws-shared', path: '/home/yinhf/work/shared/', title: 'Shared' },
          { id: 'ws-private', path: '/home/yinhf/work/private', title: 'Private' },
        ],
      }),
      {
        readConfig: () => config(),
        store: store() as never,
        workspaceShares: shares({ 'ws-shared': 'dsh-lab' }),
        fetch: (async () => health()) as never,
      },
    )
    await service.refreshHealth()
    expect(service.health().workspaces).toEqual([
      { sharedId: 'dsh-lab', path: '/home/yinhf/work/shared', title: 'Shared' },
    ])
    expect(service.directory().peers).toEqual([
      { nodeId: 'mac', displayName: 'MacBook Pro', url: MAC_URL, relay: false },
    ])
  })
  it('records probe errors and expires the hub directory snapshot after its TTL', async () => {
    const hub = 'http://192.168.1.20:3080'
    let now = 1000
    let hubOnline = true
    let macOnline = true
    const fetch = async (url: string) => {
      if (url === `${hub}/dev-kit/api/network/directory`) {
        if (!hubOnline) return new Response('down', { status: 503 })
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            nodeId: 'hub',
            displayName: 'Hub Node',
            advertiseUrl: hub,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [...CAPS],
            peers: [{ nodeId: 'mac', displayName: 'MacBook Pro', url: MAC_URL, relay: false }],
          }),
          { status: 200 },
        )
      }
      if (url.startsWith(hub)) return health({ nodeId: 'hub', displayName: 'Hub Node', workspaces: [] })
      if (url.startsWith(MAC_URL)) return macOnline ? health() : new Response('down', { status: 503 })
      return new Response('missing', { status: 404 })
    }
    const service = new NetworkService(context(), {
      readConfig: () => config({ hubUrl: hub, peers: [] }),
      store: store() as never,
      fetch: fetch as never,
      now: () => now,
      hubTtlMs: 100,
    })
    await service.refreshHealth()
    let diagnostics = service.diagnostics()
    expect(diagnostics.hub).toMatchObject({
      url: hub,
      ttlMs: 100,
      lastError: null,
      discoveredCount: 2,
      snapshotExpiresAt: 1100,
    })
    expect(diagnostics.peers.find((peer) => peer.url === MAC_URL)).toMatchObject({
      source: 'hub',
      nodeId: 'mac',
      name: 'MacBook Pro',
      status: 'online',
      known: true,
      lastError: null,
      lastSuccessAt: 1000,
      consecutiveFailures: 0,
    })

    // Hub and peer both fail before the TTL: the cached snapshot remains for a short outage
    // and the diagnostics record the concrete probe error.
    now = 1050
    hubOnline = false
    macOnline = false
    await service.refreshHealth()
    diagnostics = service.diagnostics()
    expect(diagnostics.hub).toMatchObject({ lastError: 'HTTP 503', discoveredCount: 2, snapshotExpiresAt: 1100 })
    expect(service.peerList().map((peer) => peer.url)).toContain(MAC_URL)
    expect(diagnostics.peers.find((peer) => peer.url === MAC_URL)).toMatchObject({
      status: 'offline',
      lastError: 'HTTP 503',
      consecutiveFailures: 1,
      known: true,
    })

    // Once the TTL passes without a successful hub refresh, stale discovered peers are dropped.
    now = 1101
    await service.refreshHealth()
    diagnostics = service.diagnostics()
    expect(diagnostics.hub).toMatchObject({
      lastError: 'HTTP 503',
      discoveredCount: 0,
      snapshotExpiresAt: null,
      lastSuccessAt: 1000,
    })
    expect(service.peerList()).toEqual([])
    expect(diagnostics.peers).toEqual([])
  })

  it('matches workspace paths through lexical variants and symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devkit-path-'))
    tempRoots.push(root)
    const real = join(root, 'real')
    await mkdir(real)
    const link = join(root, 'link')
    await symlink(real, link)
    const workspacePath = `${real}/nested/../`
    const service = new NetworkService(context({ cwd: link, workspaces: [{ id: 'ws-path', path: workspacePath }] }), {
      readConfig: () => config(),
      store: store() as never,
      workspaceShares: shares({ 'ws-path': 'dsh-lab' }),
    })
    expect(service.localWorkspace('s1')?.id).toBe('ws-path')
    expect(service.view('s1')).toMatchObject({
      localWorkspaceId: 'ws-path',
      sharedId: 'dsh-lab',
      localCwd: link,
    })
  })

  it('requires the exact current protocol and complete required capabilities', async () => {
    let response = health()
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store({ s1: { mode: 'fixed', activeNode: 'mac', updatedAt: 1 } }) as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: (async () => response.clone()) as never,
    })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({
      id: 'mac',
      compatible: true,
      protocolVersion: 4,
      pluginVersion: '0.4.3',
      capabilities: [...CAPS],
    })
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')).toMatchObject({
      compatible: true,
      protocolVersion: 4,
      pluginVersion: '0.4.3',
      capabilities: [...CAPS],
    })
    expect(service.health()).toMatchObject({ protocolVersion: 4, capabilities: CAPS })
    expect(service.directory()).toMatchObject({ protocolVersion: 4, pluginVersion: expect.any(String) })
    expect(service.sharedIdOptions()).toEqual([{ sharedId: 'dsh-lab', nodes: ['MacBook Pro'] }])

    // Old/unpublished peers without the full handshake are not accepted at all.
    response = health({ protocolVersion: undefined, pluginVersion: undefined, capabilities: undefined })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({
      status: 'online',
      compatible: false,
      incompatibleReason: 'handshake-missing',
      protocolVersion: 0,
      pluginVersion: 'unknown',
      capabilities: [],
    })
    expect(service.execPeers()).toEqual([])
    expect(service.linkedNodesFor('dsh-lab')).toEqual([])
    expect(service.sharedIdOptions()).toEqual([])
    expect(service.workspaceFor('s1', 'mac')).toBeNull()
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })).rejects.toMatchObject({
      code: 'peer-incompatible',
    })
    await expect(service.forkToNode('s1', 'mac')).rejects.toMatchObject({ code: 'peer-incompatible' })

    // Any protocol version other than the exact current one is incompatible.
    for (const protocolVersion of [1, 99]) {
      response = health({ protocolVersion, pluginVersion: '9.9.9', capabilities: CAPS })
      await service.refreshHealth()
      expect(service.runtimePeers()[0]).toMatchObject({
        status: 'online',
        compatible: false,
        incompatibleReason: 'protocol-mismatch',
        protocolVersion,
        pluginVersion: '9.9.9',
        capabilities: [...CAPS],
      })
      await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })).rejects.toMatchObject({
        code: 'peer-incompatible',
      })
    }
    expect(service.view('s1').notes).toContain('peer-incompatible')
    expect(service.diagnostics().peers[0]).toMatchObject({
      protocolVersion: 99,
      pluginVersion: '9.9.9',
      capabilities: [...CAPS],
      compatible: false,
      incompatibleReason: 'protocol-mismatch',
    })

    // Malformed handshake fields are incompatible rather than silently repaired.
    response = health({ protocolVersion: 'two', capabilities: CAPS })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({ compatible: false, incompatibleReason: 'protocol-invalid' })
    response = health({ pluginVersion: '' })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({ compatible: false, incompatibleReason: 'plugin-version-invalid' })
    response = health({ capabilities: 'health' })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({ compatible: false, incompatibleReason: 'capabilities-invalid' })
    response = health({ capabilities: ['health', 'rpc.ping'] })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({
      compatible: false,
      incompatibleReason: 'capabilities-mismatch',
      capabilities: ['health', 'rpc.ping'],
    })
    await expect(service.forkToNode('s1', 'mac')).rejects.toMatchObject({ code: 'peer-incompatible' })

    // Extra capabilities are fine once the protocol and all required capabilities match.
    response = health({ capabilities: [...CAPS, 'future-cap'] })
    await service.refreshHealth()
    expect(service.runtimePeers()[0]).toMatchObject({ compatible: true, capabilities: [...CAPS, 'future-cap'] })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })).resolves.toMatchObject({
      activeNode: 'mac',
      targetCwd: MAC_CWD,
    })
  })
})

function relayMember(overrides: Partial<RelayMemberInfo> = {}): RelayMemberInfo {
  const nodeId = overrides.nodeId ?? 'phone'
  return {
    nodeId,
    displayName: overrides.displayName ?? 'Phone',
    advertiseUrl: overrides.advertiseUrl ?? 'http://192.0.2.99:39871',
    port: 39871,
    relayOrigin: overrides.relayOrigin ?? 'http://127.0.0.1:41001',
    relayPort: overrides.relayPort ?? 41001,
    lastSeen: 1,
    workspaces: [],
    handshake: currentHandshake('0.4.4-next.0'),
    ...overrides,
  }
}

function fakeRelayHub(members: RelayMemberInfo[]): RelayHub {
  return {
    membersInfo: () => members,
    memberDiagnostics: () =>
      members.map((member) => ({
        nodeId: member.nodeId,
        displayName: member.displayName,
        advertiseUrl: member.advertiseUrl,
        lastSeen: member.lastSeen,
        relayPort: member.relayPort,
      })),
  } as unknown as RelayHub
}

function advertiseDeps() {
  return {
    networkInterfaces: () =>
      ({
        eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }],
      }) as never,
    probeUdpSource: async () => '192.0.2.33',
  }
}

describe('NetworkService relay routing', () => {
  it('includes relay members in runtime peers, exec peers and diagnostics without exposing relay origins in directory', async () => {
    const member = relayMember({
      workspaces: [{ sharedId: 'dsh-lab', path: '/work/phone', title: 'dsh-lab' }],
    })
    const hub = fakeRelayHub([member])
    const calls: Array<{ url: string; authorization: string }> = []
    const relayClient = {
      update: () => {},
      diagnostics: () => ({
        connected: true,
        hubUrl: 'http://192.0.2.5:39871',
        lastError: null,
        lastConnectedAt: 123,
        reconnectAttempt: 0,
      }),
    } as unknown as RelayClient
    const service = new NetworkService(context(), {
      readConfig: () => config({ peers: [], hubUrl: '' }),
      store: store() as never,
      advertiseDeps: advertiseDeps(),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          authorization: String((init.headers as Record<string, string>).Authorization ?? ''),
        })
        if (url.startsWith(member.relayOrigin)) {
          return health({
            nodeId: 'phone',
            displayName: 'Phone',
            workspaces: [{ sharedId: 'dsh-lab', path: '/work/phone', title: 'dsh-lab' }],
          })
        }
        return new Response('missing', { status: 404 })
      }) as never,
    })
    service.setRelayHub(hub)
    service.setRelayClient(relayClient)
    // Keep the local workspace mapping so the remote shared workspace is linkable.
    await service.refreshHealth()

    expect(calls).toEqual([
      {
        url: `${member.advertiseUrl}/dev-kit/api/network/health`,
        authorization: `Bearer ${config().token}`,
      },
      {
        url: `${member.relayOrigin}/dev-kit/api/network/health`,
        authorization: `Bearer ${config().token}`,
      },
    ])
    expect(service.runtimePeers()).toEqual([
      expect.objectContaining({
        key: 'relay:phone',
        url: 'http://192.0.2.99:39871',
        endpointOrigin: member.relayOrigin,
        transport: 'relay',
        id: 'phone',
        name: 'Phone',
        status: 'online',
        known: true,
        compatible: true,
      }),
    ])
    expect(service.execPeers()).toEqual([{ id: 'phone', name: 'Phone', origin: member.relayOrigin }])
    expect(service.directory().peers).toEqual([
      { nodeId: 'phone', displayName: 'Phone', url: 'http://192.0.2.99:39871', relay: true },
    ])
    const directoryText = JSON.stringify(service.directory())
    expect(directoryText).not.toContain('127.0.0.1')
    expect(directoryText).not.toContain('41001')

    const diagnostics = service.diagnostics()
    expect(diagnostics.listener).toMatchObject({
      listening: false,
      advertiseUrl: 'http://192.168.1.10:3080',
      advertiseSource: 'manual',
      advertiseCandidates: ['192.0.2.10'],
      lastError: null,
    })
    expect(diagnostics.peers).toEqual([
      expect.objectContaining({
        key: 'relay:phone',
        url: 'http://192.0.2.99:39871',
        source: 'relay',
        transport: 'relay',
        nodeId: 'phone',
        name: 'Phone',
        status: 'online',
        known: true,
        lastError: null,
        compatible: true,
        protocolVersion: 4,
        capabilities: [...CAPS],
      }),
    ])
    expect(diagnostics.relayMembers).toEqual([
      {
        nodeId: 'phone',
        displayName: 'Phone',
        advertiseUrl: 'http://192.0.2.99:39871',
        lastSeen: 1,
        relayPort: 41001,
      },
    ])
    expect(diagnostics.relayClient).toEqual({
      connected: true,
      hubUrl: 'http://192.0.2.5:39871',
      lastError: null,
      lastConnectedAt: 123,
      reconnectAttempt: 0,
    })
  })

  it('keeps probe state isolated per key even when relay members share a display URL', async () => {
    const a = relayMember({
      nodeId: 'node-a',
      displayName: 'Node A',
      advertiseUrl: 'http://192.0.2.40:39871',
      relayOrigin: 'http://127.0.0.1:41001',
      relayPort: 41001,
    })
    const b = relayMember({
      nodeId: 'node-b',
      displayName: 'Node B',
      advertiseUrl: 'http://192.0.2.40:39871',
      relayOrigin: 'http://127.0.0.1:41002',
      relayPort: 41002,
    })
    const service = new NetworkService(context(), {
      readConfig: () => config({ peers: [] }),
      store: store() as never,
      fetch: (async (url: string) => {
        if (url.startsWith(a.relayOrigin)) {
          return health({ nodeId: 'node-a', displayName: 'Node A', workspaces: [] })
        }
        if (url.startsWith(b.relayOrigin)) return new Response('down', { status: 503 })
        return new Response('missing', { status: 404 })
      }) as never,
    })
    service.setRelayHub(fakeRelayHub([a, b]))
    await service.refreshHealth()
    const diagnostics = service.diagnostics()
    const rowA = diagnostics.peers.find((peer) => peer.key === 'relay:node-a')
    const rowB = diagnostics.peers.find((peer) => peer.key === 'relay:node-b')
    expect(rowA).toMatchObject({
      url: 'http://192.0.2.40:39871',
      nodeId: 'node-a',
      status: 'online',
      lastError: null,
      consecutiveFailures: 0,
      known: true,
    })
    expect(rowB).toMatchObject({
      url: 'http://192.0.2.40:39871',
      nodeId: 'node-b',
      status: 'offline',
      lastError: 'HTTP 503',
      consecutiveFailures: 1,
      known: true,
    })
    const peers = service.runtimePeers()
    expect(peers.find((peer) => peer.id === 'node-a')?.status).toBe('online')
    expect(peers.find((peer) => peer.id === 'node-b')?.status).toBe('offline')
  })

  it('prefers direct when reachable, falls back to relay, dedupes by nodeId and excludes the local node', async () => {
    const phone = relayMember({ nodeId: 'phone', displayName: 'Phone', advertiseUrl: 'http://192.0.2.99:39871' })
    const localRelay = relayMember({
      nodeId: 'win11',
      displayName: 'Self Relay',
      advertiseUrl: 'http://192.0.2.77:39871',
      relayOrigin: 'http://127.0.0.1:41003',
      relayPort: 41003,
    })
    let phoneDirectOnline = true
    const fetched: string[] = []
    const service = new NetworkService(context(), {
      readConfig: () =>
        config({
          advertiseUrl: 'http://192.0.2.10:39871',
          peers: [{ url: 'http://192.0.2.10:39871' }, { url: 'http://192.0.2.99:39871' }],
        }),
      store: store() as never,
      fetch: (async (url: string) => {
        fetched.push(url)
        if (url.startsWith('http://192.0.2.99:39871')) {
          return phoneDirectOnline
            ? health({ nodeId: 'phone', displayName: 'Phone', workspaces: [] })
            : new Response('down', { status: 503 })
        }
        if (url.startsWith(phone.relayOrigin)) {
          return health({ nodeId: 'phone', displayName: 'Phone', workspaces: [] })
        }
        if (url.startsWith(localRelay.relayOrigin)) {
          return health({ nodeId: 'win11', displayName: 'Self Relay', workspaces: [] })
        }
        return new Response('missing', { status: 404 })
      }) as never,
    })
    service.setRelayHub(fakeRelayHub([localRelay, phone]))
    await service.refreshHealth()
    // Direct is preferred; the relay origin is not touched when direct works.
    expect(fetched.some((url) => url.startsWith(localRelay.relayOrigin))).toBe(false)
    expect(fetched.some((url) => url.startsWith('http://192.0.2.10:39871'))).toBe(false)
    expect(fetched.some((url) => url.startsWith(phone.relayOrigin))).toBe(false)
    const directPeers = service.runtimePeers()
    expect(directPeers.filter((peer) => peer.id === 'phone')).toEqual([
      expect.objectContaining({
        key: 'direct:http://192.0.2.99:39871',
        transport: 'direct',
        endpointOrigin: 'http://192.0.2.99:39871',
      }),
    ])
    expect(directPeers.some((peer) => peer.id === 'win11')).toBe(false)
    expect(service.execPeers()).toEqual([{ id: 'phone', name: 'Phone', origin: 'http://192.0.2.99:39871' }])
    expect(service.peerList().map((peer) => peer.url)).toEqual(['http://192.0.2.99:39871'])
    expect(service.diagnostics().peers.map((peer) => peer.key)).toEqual(['direct:http://192.0.2.99:39871'])

    // Once direct fails, only then is the Hub relay tried and selected.
    fetched.length = 0
    phoneDirectOnline = false
    await service.refreshHealth()
    expect(fetched).toEqual([
      'http://192.0.2.99:39871/dev-kit/api/network/health',
      `${phone.relayOrigin}/dev-kit/api/network/health`,
    ])
    const relayedPeers = service.runtimePeers()
    expect(relayedPeers.filter((peer) => peer.id === 'phone')).toEqual([
      expect.objectContaining({
        key: 'relay:phone',
        transport: 'relay',
        endpointOrigin: phone.relayOrigin,
      }),
    ])
    expect(service.execPeers()).toEqual([{ id: 'phone', name: 'Phone', origin: phone.relayOrigin }])
    expect(service.diagnostics().peers.map((peer) => peer.key)).toEqual(['relay:phone'])
    expect(service.view('s1').notes).toContain('peer-invalid')
  })

  it('uses config.hubUrl as the direct endpoint for the hub while keeping its advertise URL for display', async () => {
    const hubUrl = 'http://192.0.2.20:39871'
    const hubAdvertise = 'http://192.0.2.200:39871'
    const fetched: string[] = []
    const service = new NetworkService(context(), {
      readConfig: () =>
        config({
          advertiseUrl: 'http://192.0.2.10:39871',
          hubUrl,
          peers: [],
        }),
      store: store() as never,
      fetch: (async (url: string) => {
        fetched.push(url)
        if (url === `${hubUrl}/dev-kit/api/network/directory`) {
          return new Response(
            JSON.stringify({
              schemaVersion: 3,
              nodeId: 'hub',
              displayName: 'Hub Node',
              advertiseUrl: hubAdvertise,
              ...currentHandshake('0.4.4-next.0'),
              peers: [],
            }),
            { status: 200 },
          )
        }
        if (url === `${hubUrl}/dev-kit/api/network/health`) {
          return health({ nodeId: 'hub', displayName: 'Hub Node', workspaces: [] })
        }
        return new Response('missing', { status: 404 })
      }) as never,
    })
    await service.refreshHealth()
    expect(fetched.filter((url) => url.endsWith('/health'))).toEqual([`${hubUrl}/dev-kit/api/network/health`])
    expect(fetched.some((url) => url.startsWith(hubAdvertise))).toBe(false)
    expect(service.runtimePeers()).toEqual([
      expect.objectContaining({
        key: `direct:${hubUrl}`,
        url: hubAdvertise,
        endpointOrigin: hubUrl,
        transport: 'direct',
        id: 'hub',
        status: 'online',
      }),
    ])
    expect(service.diagnostics().peers).toEqual([
      expect.objectContaining({
        key: `direct:${hubUrl}`,
        url: hubAdvertise,
        source: 'hub',
        transport: 'direct',
        nodeId: 'hub',
        status: 'online',
      }),
    ])
    expect(service.diagnostics().relayClient).toEqual({
      connected: false,
      hubUrl,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    })
  })

  it('applies a relay-specific probe timeout instead of the direct probe timeout', async () => {
    const member = relayMember({ workspaces: [] })
    let aborted = 0
    const service = new NetworkService(context(), {
      readConfig: () => config({ peers: [], hubUrl: '' }),
      store: store() as never,
      probeTimeoutMs: 5_000,
      relayTimeoutMs: 30,
      fetch: ((url: string, init: RequestInit) => {
        if (!url.startsWith(member.relayOrigin)) {
          return Promise.resolve(new Response('down', { status: 503 }))
        }
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted += 1
            reject(new Error('aborted'))
          })
        })
      }) as never,
    })
    service.setRelayHub(fakeRelayHub([member]))
    const started = Date.now()
    await service.refreshHealth()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(aborted).toBe(1)
    expect(service.diagnostics().peers[0]).toMatchObject({
      key: 'relay:phone',
      status: 'offline',
      lastError: 'timeout',
      consecutiveFailures: 1,
    })
  })

  it('refreshes auto advertise through the hub route and pushes updates to the relay client', async () => {
    let updates = 0
    const relayClient = {
      update: () => {
        updates += 1
      },
      diagnostics: () => ({
        connected: false,
        hubUrl: 'http://192.0.2.20:39871',
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      }),
    } as unknown as RelayClient
    const service = new NetworkService(context(), {
      readConfig: () =>
        config({
          advertiseUrl: '',
          hubUrl: 'http://192.0.2.20:39871',
          peers: [],
        }),
      store: store() as never,
      advertiseDeps: advertiseDeps(),
    })
    service.setRelayClient(relayClient)
    expect(service.advertiseInfo()).toMatchObject({
      url: 'http://127.0.0.1:39871',
      source: 'loopback',
      candidates: ['192.0.2.10'],
    })
    const info = await service.refreshAdvertise()
    expect(info).toEqual({
      url: 'http://192.0.2.33:39871',
      host: '192.0.2.33',
      source: 'hub-route',
      candidates: ['192.0.2.10'],
    })
    expect(updates).toBe(1)
    expect(service.diagnostics().listener).toMatchObject({
      advertiseUrl: 'http://192.0.2.33:39871',
      advertiseSource: 'hub-route',
      advertiseCandidates: ['192.0.2.10'],
    })
  })

  it('recreates leaf relay forwarders when the hub transport config changes', async () => {
    const hubUrl = 'http://127.0.0.1:39871'
    const nextToken = 'fedcba9876543210fedcba9876543210'
    let current = config({ peers: [], hubUrl })
    const ensureCalls: Array<{ target: string; hubUrl: string; token: string }> = []
    const prunes: string[][] = []
    let nextPort = 41010
    const forwarder: RelayForwarderLike = {
      ensure: async (target, url, token) => {
        ensureCalls.push({ target, hubUrl: url, token })
        return `http://127.0.0.1:${nextPort++}`
      },
      prune: async (active) => {
        prunes.push([...active].sort())
      },
      close: async () => {},
    }
    const fetched: string[] = []
    const service = new NetworkService(context(), {
      readConfig: () => current,
      store: store() as never,
      relayForwarder: forwarder,
      fetch: (async (url: string) => {
        fetched.push(url)
        if (url === `${hubUrl}/dev-kit/api/network/directory`) {
          return new Response(
            JSON.stringify({
              schemaVersion: 3,
              nodeId: 'hub',
              displayName: 'Hub Node',
              advertiseUrl: 'http://192.0.2.20:39871',
              ...currentHandshake('0.4.4-next.0'),
              peers: [{ nodeId: 'leaf-b', displayName: 'Leaf B', url: 'http://192.0.2.102:39871', relay: true }],
            }),
            { status: 200 },
          )
        }
        if (url === `${hubUrl}/dev-kit/api/network/health`) {
          return health({ nodeId: 'hub', displayName: 'Hub Node', workspaces: [] })
        }
        if (url.startsWith('http://192.0.2.102:39871')) return new Response('down', { status: 503 })
        if (url.startsWith('http://127.0.0.1:410')) {
          return health({ nodeId: 'leaf-b', displayName: 'Leaf B', workspaces: [] })
        }
        return new Response('missing', { status: 404 })
      }) as never,
    })

    await service.refreshHealth()
    expect(ensureCalls).toEqual([{ target: 'leaf-b', hubUrl, token: current.token }])
    expect(service.runtimePeers().find((peer) => peer.id === 'leaf-b')).toMatchObject({
      key: 'relay:leaf-b',
      transport: 'relay',
      endpointOrigin: 'http://127.0.0.1:41010',
      status: 'online',
    })

    current = { ...current, token: nextToken }
    fetched.length = 0
    await service.refreshHealth()
    expect(ensureCalls).toEqual([
      { target: 'leaf-b', hubUrl, token: config().token },
      { target: 'leaf-b', hubUrl, token: nextToken },
    ])
    expect(prunes.at(-1)).toEqual(['leaf-b'])
    expect(service.runtimePeers().find((peer) => peer.id === 'leaf-b')).toMatchObject({
      key: 'relay:leaf-b',
      transport: 'relay',
      endpointOrigin: 'http://127.0.0.1:41011',
      status: 'online',
    })
    expect(fetched).toContain('http://127.0.0.1:41011/dev-kit/api/network/health')
    expect(fetched.some((url) => url.startsWith('http://127.0.0.1:41010'))).toBe(false)
  })
})
