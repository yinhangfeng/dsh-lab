import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NetworkError, NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import type { NetworkConfig, NetworkSessionState, ToolAttribution } from '../../src/network/types.js'

const MAC_URL = 'http://192.168.1.3:3080'
const WIN_CWD = '/home/yinhf/work/dsh-lab'
const MAC_CWD = '/Users/yinhf/work/dsh-lab'
const CAPS = ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'diagnostics', 'events']

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'win11',
    displayName: 'Win11 WSL',
    token: 'secret',
    advertiseUrl: 'http://192.168.1.10:3080',
    hubUrl: '',
    execPort: 39871,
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
      schemaVersion: 1,
      ok: true,
      nodeId: 'mac',
      displayName: 'MacBook Pro',
      workspaces: [{ sharedId: 'dsh-lab', path: MAC_CWD, title: 'dsh-lab' }],
      protocolVersion: 2,
      pluginVersion: '0.4.3',
      capabilities: ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'diagnostics', 'events'],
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
            schemaVersion: 1,
            nodeId: 'stale-hub-id',
            displayName: 'Stale Name',
            advertiseUrl: hub,
            protocolVersion: 2,
            pluginVersion: '0.4.3',
            capabilities: ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'diagnostics', 'events'],
            peers: [{ url: MAC_URL }, { url: linux }, { url: 'http://192.168.1.10:3080' }],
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
    expect(service.execPeers()).toEqual([{ id: 'mac', name: 'MacBook Pro', url: MAC_URL }])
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

  it('advertises only shared workspaces on /health and lists peer URLs on /directory', () => {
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
      },
    )
    expect(service.health().workspaces).toEqual([
      { sharedId: 'dsh-lab', path: '/home/yinhf/work/shared', title: 'Shared' },
    ])
    expect(service.directory().peers).toEqual([{ url: MAC_URL }])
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
            schemaVersion: 1,
            nodeId: 'hub',
            displayName: 'Hub Node',
            advertiseUrl: hub,
            protocolVersion: 2,
            pluginVersion: '0.4.3',
            capabilities: ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'diagnostics', 'events'],
            peers: [{ url: MAC_URL }],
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
      protocolVersion: 2,
      pluginVersion: '0.4.3',
      capabilities: CAPS,
    })
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')).toMatchObject({
      compatible: true,
      protocolVersion: 2,
      pluginVersion: '0.4.3',
      capabilities: CAPS,
    })
    expect(service.health()).toMatchObject({ protocolVersion: 2, capabilities: CAPS })
    expect(service.directory()).toMatchObject({ protocolVersion: 2, pluginVersion: expect.any(String) })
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
        capabilities: CAPS,
      })
      await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })).rejects.toMatchObject({
        code: 'peer-incompatible',
      })
    }
    expect(service.view('s1').notes).toContain('peer-incompatible')
    expect(service.diagnostics().peers[0]).toMatchObject({
      protocolVersion: 99,
      pluginVersion: '9.9.9',
      capabilities: CAPS,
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
