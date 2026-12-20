import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NetworkError, NetworkService } from '../../src/network/service.js'
import type { NetworkConfig, NetworkSessionState, ToolAttribution } from '../../src/network/types.js'

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'win11',
    displayName: 'Win11 WSL',
    token: 'secret',
    advertiseUrl: 'http://192.168.1.10:3080',
    hubUrl: '',
    peers: [{ id: 'mac', name: 'MacBook', url: 'http://192.168.1.3:3080' }],
    mappings: [{ node: 'mac', local: '/home/yinhf/work/dsh-lab', remote: '/Users/yinhf/work/dsh-lab' }],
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
  }
}

const onlineFetch = (async () =>
  new Response(JSON.stringify({ schemaVersion: 1, ok: true, nodeId: 'mac', displayName: 'MacBook' }), {
    status: 200,
  })) as typeof globalThis.fetch

function context(
  options: { cwd?: string; tools?: Array<{ name: string; description: string; parameters: unknown }> } = {},
) {
  return {
    sessions: {
      get: (id: string) => (id === 's1' ? { header: { cwd: options.cwd ?? '/home/yinhf/work/dsh-lab' } } : undefined),
    },
    tools: { getAll: () => options.tools ?? [] },
  } as unknown as Context
}

describe('NetworkService routing', () => {
  it('defaults to the local fixed node and renders mapped nodes for a Session', () => {
    const service = new NetworkService(context(), { readConfig: () => config(), store: store() as never })
    const view = service.view('s1')
    expect(view).toMatchObject({
      enabled: true,
      mode: 'fixed',
      activeNode: 'win11',
      localNode: 'win11',
      localCwd: '/home/yinhf/work/dsh-lab',
      targetCwd: '/home/yinhf/work/dsh-lab',
      mappingConfigured: true,
      notes: [],
    })
    expect(view.nodes.map((node) => [node.id, node.status, node.workspace])).toEqual([
      ['win11', 'self', '/home/yinhf/work/dsh-lab'],
      ['mac', 'offline', '/Users/yinhf/work/dsh-lab'],
    ])
  })

  it('probes peers and only marks a peer online when its identity matches', async () => {
    const fetch = async (url: string) => {
      if (url.startsWith('http://192.168.1.3:3080')) {
        return new Response(JSON.stringify({ schemaVersion: 1, ok: true, nodeId: 'mac', displayName: 'MacBook' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      fetch: fetch as typeof globalThis.fetch,
    })
    const nodes = await service.refreshHealth()
    expect(nodes.find((node) => node.id === 'mac')?.status).toBe('online')
    expect(service.view('s1').nodes.find((node) => node.id === 'mac')?.status).toBe('online')

    const wrong = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      fetch: (async () =>
        new Response(JSON.stringify({ schemaVersion: 1, ok: true, nodeId: 'other', displayName: 'Other' }), {
          status: 200,
        })) as typeof globalThis.fetch,
    })
    expect((await wrong.refreshHealth()).find((node) => node.id === 'mac')?.status).toBe('offline')
  })

  it('switches node in automatic mode and resolves the mapped workspace', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      fetch: onlineFetch,
    })
    await service.setSelection('s1', { mode: 'auto' })
    await expect(service.switchByAgent('s1', 'mac')).rejects.toMatchObject({ code: 'node-offline' })
    await service.refreshHealth()
    const view = await service.switchByAgent('s1', 'mac')
    expect(view).toMatchObject({
      mode: 'auto',
      activeNode: 'mac',
      targetCwd: '/Users/yinhf/work/dsh-lab',
      mappingConfigured: true,
    })
  })

  it('locks fixed node against the model switch and rejects unknown nodes', async () => {
    const service = new NetworkService(context(), {
      readConfig: () => config(),
      store: store() as never,
      fetch: onlineFetch,
    })
    await service.refreshHealth()
    await expect(service.switchByAgent('s1', 'mac')).rejects.toMatchObject({ code: 'fixed-node' })
    await expect(service.setSelection('s1', { mode: 'fixed', activeNode: 'nope' })).rejects.toMatchObject({
      code: 'node-unknown',
    })
    const fixed = await service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })
    expect(fixed).toMatchObject({ mode: 'fixed', activeNode: 'mac' })
  })

  it('reports missing mapping without blocking non-workspace use', async () => {
    const service = new NetworkService(context({ cwd: '/tmp/unmapped' }), {
      readConfig: () => config(),
      store: store() as never,
      fetch: onlineFetch,
    })
    await service.refreshHealth()
    const view = await service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })
    expect(view.targetCwd).toBeNull()
    expect(view.mappingConfigured).toBe(false)
    expect(service.workspaceFor('s1', 'mac')).toBeNull()
  })

  it('keeps control-plane tools local and attributes tool calls to the active node', async () => {
    const calls: ToolAttribution[] = []
    const s = {
      ...store(),
      recordCall: async (entry: ToolAttribution) => {
        calls.push(entry)
        return entry
      },
    }
    const service = new NetworkService(
      context({
        tools: [
          { name: 'bash', description: 'shell', parameters: { type: 'object' } },
          { name: 'switch_machine', description: 'control', parameters: { type: 'object' } },
          { name: 'computer_use', description: 'cua', parameters: { type: 'object' } },
        ],
      }),
      { readConfig: () => config(), store: s as never, now: () => 42, fetch: onlineFetch },
    )
    expect(service.toolCatalog().map((tool) => tool.name)).toEqual(['bash', 'computer_use'])
    await service.refreshHealth()
    await service.setSelection('s1', { mode: 'fixed', activeNode: 'mac' })
    await service.attribute({
      callId: 'call-1',
      name: 'computer_use',
      agent: { session: { id: 's1' } },
    } as never)
    expect(calls).toEqual([
      {
        callId: 'call-1',
        sessionId: 's1',
        nodeId: 'mac',
        toolName: 'computer_use',
        cwd: '/Users/yinhf/work/dsh-lab',
        at: 42,
      },
    ])
  })

  it('discovers peers through an optional ordinary hub node without replacing manual peers', async () => {
    const hub = 'http://192.168.1.20:3080'
    const linux = 'http://192.168.1.30:3080'
    const fetch = async (url: string) => {
      if (url === `${hub}/dev-kit/api/network/directory`) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            nodeId: 'hub',
            displayName: 'Hub Node',
            advertiseUrl: hub,
            peers: [
              { id: 'mac', name: 'MacBook', url: 'http://192.168.1.3:3080' },
              { id: 'linux', name: 'Linux', url: linux },
              { id: 'win11', name: 'Self', url: 'http://192.168.1.10:3080' },
            ],
          }),
          { status: 200 },
        )
      }
      const id = url.startsWith(hub) ? 'hub' : url.startsWith(linux) ? 'linux' : 'mac'
      return new Response(JSON.stringify({ schemaVersion: 1, ok: true, nodeId: id, displayName: id }), { status: 200 })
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
        .map((peer) => peer.id)
        .sort(),
    ).toEqual(['hub', 'linux', 'mac'])
    expect(nodes.find((node) => node.id === 'linux')?.status).toBe('online')
    expect(nodes.find((node) => node.id === 'win11')?.local).toBe(true)
    expect(changes).toBe(1)
    expect(await service.setSelection('s1', { mode: 'fixed', activeNode: 'linux' })).toMatchObject({
      activeNode: 'linux',
      targetCwd: null,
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
})
