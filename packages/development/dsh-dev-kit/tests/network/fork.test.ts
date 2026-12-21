import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import type { NetworkConfig, NetworkSessionState, ToolAttribution } from '../../src/network/types.js'

const config: NetworkConfig = {
  enabled: true,
  nodeId: 'win11',
  displayName: 'Win11 WSL',
  token: '0123456789abcdef0123456789abcdef',
  advertiseUrl: '',
  hubUrl: '',
  bindHost: '0.0.0.0',
  port: 39871,
  peers: [{ url: 'http://192.168.1.3:3080' }],
}

function store() {
  const sessions = new Map<string, NetworkSessionState>()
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

function context(options: {
  cwd?: string
  workspaces?: WorkspaceRegistryEntry[]
  getWorkspace?: (id: string) => WorkspaceRegistryEntry | undefined
  agents?: unknown
  sessionQuery?: unknown
}) {
  const workspaces = options.workspaces ?? []
  const registry = {
    list: () => workspaces,
    ...(options.getWorkspace === undefined ? {} : { get: options.getWorkspace }),
  }
  const listeners = new Map<string, (payload: unknown) => void>()
  const ctx = {
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd ?? '/home/yinhf/work/dsh-lab' } }) },
    sessionQuery: options.sessionQuery,
    agents: options.agents,
    on: (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  return Object.assign(ctx as unknown as Context, {
    emit: (event: string, payload: unknown) => listeners.get(event)?.(payload),
  })
}

const events = [
  { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
  { seq: 1, type: 'turn/end', time: 2, data: { turn: 1 } },
] as never[]

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('cross-node fork', () => {
  it('derives the latest completed turn and posts sharedId with a native seeded-fork payload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init! })
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            ok: true,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [
              'health',
              'directory',
              'rpc.ping',
              'tools.catalog',
              'fork.import',
              'exec.upgrade',
              'relay.control',
              'relay.data',
              'relay.forward',
              'relay.forward',
            ],
            nodeId: 'mac',
            displayName: 'MacBook Pro',
            workspaces: [{ sharedId: 'dsh-lab', path: '/Users/yinhf/work/dsh-lab' }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ ok: true, result: { nodeId: 'mac', sessionId: 'child-1', cwd: '/Users/yinhf/work/dsh-lab' } }),
        { status: 200 },
      )
    })
    const ctx = context({
      workspaces: [{ id: 'ws-win', path: '/home/yinhf/work/dsh-lab', title: 'dsh-lab', sessionIds: ['s1'] }],
      sessionQuery: { readSession: async () => ({ events, session: { agentPreset: 'coding' } }) },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: fetch as unknown as typeof globalThis.fetch,
    })
    await service.refreshHealth()
    const result = await service.forkToNode('s1', 'mac')
    expect(result).toEqual({
      targetNode: 'mac',
      targetSessionId: 'child-1',
      cwd: '/Users/yinhf/work/dsh-lab',
      atSeq: 1,
    })
    const rpc = calls.find((call) => call.url.endsWith('/dev-kit/api/network/rpc'))!
    expect(JSON.parse(String(rpc.init.body))).toMatchObject({
      method: 'fork.import',
      payload: {
        schemaVersion: 3,
        atSeq: 1,
        inheritedEventCount: 2,
        sourceNode: 'win11',
        sourceSession: 's1',
        sharedId: 'dsh-lab',
        agentPreset: 'coding',
      },
    })
    const payload = JSON.parse(String(rpc.init.body)).payload
    expect(payload).not.toHaveProperty('targetCwd')
    expect(payload.seed.map((event: { seq: number }) => event.seq)).toEqual([0, 1, 2])
  })

  it('requires the local workspace to be shared before contacting the peer', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            ok: true,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [
              'health',
              'directory',
              'rpc.ping',
              'tools.catalog',
              'fork.import',
              'exec.upgrade',
              'relay.control',
              'relay.data',
              'relay.forward',
              'relay.forward',
            ],
            nodeId: 'mac',
            displayName: 'MacBook Pro',
            workspaces: [{ sharedId: 'dsh-lab', path: '/Users/yinhf/work/dsh-lab' }],
          }),
          { status: 200 },
        )
      }
      throw new Error('unexpected rpc')
    })
    const ctx = context({
      workspaces: [{ id: 'ws-win', path: '/home/yinhf/work/dsh-lab', sessionIds: ['s1'] }],
      sessionQuery: { readSession: async () => ({ events }) },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({}),
      fetch: fetch as unknown as typeof globalThis.fetch,
    })
    await service.refreshHealth()
    await expect(service.forkToNode('s1', 'mac')).rejects.toMatchObject({ code: 'workspace-share-missing' })
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/rpc'), expect.anything())
  })

  it('refuses when the target node does not advertise the same shared id', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            ok: true,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [
              'health',
              'directory',
              'rpc.ping',
              'tools.catalog',
              'fork.import',
              'exec.upgrade',
              'relay.control',
              'relay.data',
              'relay.forward',
              'relay.forward',
            ],
            nodeId: 'mac',
            displayName: 'MacBook Pro',
            workspaces: [{ sharedId: 'other-workspace', path: '/Users/yinhf/work/other' }],
          }),
          { status: 200 },
        )
      }
      throw new Error('unexpected rpc')
    })
    const ctx = context({
      workspaces: [{ id: 'ws-win', path: '/home/yinhf/work/dsh-lab', sessionIds: ['s1'] }],
      sessionQuery: { readSession: async () => ({ events }) },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: fetch as unknown as typeof globalThis.fetch,
    })
    await service.refreshHealth()
    await expect(service.forkToNode('s1', 'mac')).rejects.toMatchObject({ code: 'workspace-share-missing' })
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/rpc'), expect.anything())
  })

  it('imports a fork by resolving sharedId to the local workspace and disposes it on unload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-network-fork-'))
    roots.push(root)
    const created: unknown[] = []
    const dispose = vi.fn(async () => {})
    const ctx = context({
      workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab' }],
      agents: {
        create: vi.fn(async (options: unknown) => {
          created.push(options)
          return { agent: { session: { id: 'child-session' } }, dispose }
        }),
      },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-target': 'dsh-lab' }),
    })
    const payload = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      agentPreset: 'coding',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: { inherited: true } }],
    }
    const result = await service.importFork(payload)
    expect(result).toMatchObject({ nodeId: 'win11', sessionId: 'child-session', cwd: root })
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      meta: { cwd: root, isSeeded: true, agentPreset: 'coding' },
      inheritedEventCount: 2,
    })
    // Retrying the same fork boundary returns the existing Session instead of duplicating it.
    await expect(service.importFork(payload)).resolves.toEqual(result)
    expect(created).toHaveLength(1)
    await service.releaseForkSession('child-session')
    expect(dispose).toHaveBeenCalledOnce()
    // Once the imported Session is gone, the same boundary can be imported again.
    await service.importFork(payload)
    expect(created).toHaveLength(2)
    await service.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent imports for the same boundary and attaches the Session to its workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-network-fork-'))
    roots.push(root)
    const dispose = vi.fn(async () => {})
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const create = vi.fn(async () => {
      await gate
      return { agent: { session: { id: 'child-concurrent' } }, dispose }
    })
    const attachSession = vi.fn(async () => {})
    const workspace: WorkspaceRegistryEntry = {
      id: 'ws-target',
      path: root,
      title: 'dsh-lab',
      attachSession,
    }
    const ctx = context({
      workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab' }],
      getWorkspace: (id) => (id === 'ws-target' ? workspace : undefined),
      agents: { create },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-target': 'dsh-lab' }),
    })
    const payload = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: {} }],
    }
    const first = service.importFork(payload)
    const second = service.importFork(payload)
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ nodeId: 'win11', sessionId: 'child-concurrent', cwd: root })
    expect(create).toHaveBeenCalledOnce()
    expect(attachSession).toHaveBeenCalledOnce()
    expect(attachSession).toHaveBeenCalledWith('child-concurrent')
    // Later retries still resolve the recorded import rather than creating another Session.
    await expect(service.importFork(payload)).resolves.toEqual(a)
    expect(create).toHaveBeenCalledOnce()
    await service.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('disposes the created Session and stays retryable when workspace attach fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-network-fork-'))
    roots.push(root)
    const dispose = vi.fn(async () => {})
    let failAttach = true
    const create = vi.fn(async () => ({ agent: { session: { id: 'child-attach' } }, dispose }))
    const attachSession = vi.fn(async () => {
      if (failAttach) throw new Error('attach failed')
    })
    const workspace: WorkspaceRegistryEntry = {
      id: 'ws-target',
      path: root,
      title: 'dsh-lab',
      attachSession,
    }
    const ctx = context({
      workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab' }],
      getWorkspace: (id) => (id === 'ws-target' ? workspace : undefined),
      agents: { create },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-target': 'dsh-lab' }),
    })
    const payload = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: {} }],
    }
    await expect(service.importFork(payload)).rejects.toMatchObject({ code: 'unavailable' })
    expect(dispose).toHaveBeenCalledOnce()
    expect(attachSession).toHaveBeenCalledOnce()
    failAttach = false
    const result = await service.importFork(payload)
    expect(result).toMatchObject({ nodeId: 'win11', sessionId: 'child-attach', cwd: root })
    expect(create).toHaveBeenCalledTimes(2)
    expect(attachSession).toHaveBeenCalledTimes(2)
    await service.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('releases an imported fork when the Host disposes its Session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-network-fork-'))
    roots.push(root)
    const dispose = vi.fn(async () => {})
    const create = vi.fn(async () => ({ agent: { session: { id: 'child-session' } }, dispose }))
    const ctx = context({
      workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab' }],
      agents: { create },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-target': 'dsh-lab' }),
    })
    const payload = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: {} }],
    }
    await service.importFork(payload)
    ;(ctx as unknown as { emit: (event: string, payload: unknown) => void }).emit('session/disposed', {
      id: 'child-session',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dispose).toHaveBeenCalledOnce()
    await service.importFork(payload)
    expect(create).toHaveBeenCalledTimes(2)
    await service.dispose()
  })

  it('rejects malformed seeds and missing or nonexistent shared workspaces', async () => {
    const ctx = context({
      workspaces: [{ id: 'ws-missing', path: '/does/not/exist/dev-kit-fork' }],
      agents: { create: vi.fn() },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: store() as never,
      workspaceShares: shares({ 'ws-missing': 'dsh-lab' }),
    })
    const base = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: {} }],
    }
    await expect(
      service.importFork({
        ...base,
        seed: [
          { seq: 0, type: 'turn/start' },
          { seq: 2, type: 'turn/end' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(service.importFork({ ...base, sharedId: 'unknown' })).rejects.toMatchObject({
      code: 'workspace-share-missing',
    })
    await expect(service.importFork(base)).rejects.toMatchObject({ code: 'workspace-share-missing' })
  })
  it('reuses a persisted fork import after a Host restart and drops stale records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-network-fork-'))
    roots.push(root)
    const imports = new Map<string, Record<string, unknown>>()
    const sources: Record<string, unknown>[] = []
    const enriched = {
      ...store(),
      getForkImport: (key: string) => imports.get(key) as never,
      recordForkImport: async (record: Record<string, unknown>) => {
        imports.set(`${record.sourceNode}\u0000${record.sourceSession}\u0000${record.atSeq}`, record)
        return record
      },
      removeForkImport: async (key: string) => {
        imports.delete(key)
      },
      listSourceForks: (sessionId?: string) =>
        sources.filter((record) => sessionId === undefined || record.sourceSession === sessionId),
      recordSourceFork: async (record: Record<string, unknown>) => {
        sources.push(record)
        return record
      },
    }
    const payload = {
      schemaVersion: 3,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: { inherited: true } }],
    }
    const createFirst = vi.fn(async () => ({
      agent: { session: { id: 'child-durable' } },
      dispose: vi.fn(async () => {}),
    }))
    const first = new NetworkService(
      context({
        workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab' }],
        agents: { create: createFirst },
      }),
      { readConfig: () => config, store: enriched as never, workspaceShares: shares({ 'ws-target': 'dsh-lab' }) },
    )
    const imported = await first.importFork(payload)
    expect(imported).toMatchObject({ nodeId: 'win11', sessionId: 'child-durable', cwd: root })
    expect(imports.size).toBe(1)
    await first.dispose()
    // Graceful unload keeps the durable idempotency record.
    expect(imports.size).toBe(1)

    const createSecond = vi.fn(async () => ({
      agent: { session: { id: 'child-duplicate' } },
      dispose: vi.fn(async () => {}),
    }))
    const second = new NetworkService(
      context({
        workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab', sessionIds: ['s1', 'child-durable'] }],
        agents: { create: createSecond },
      }),
      { readConfig: () => config, store: enriched as never, workspaceShares: shares({ 'ws-target': 'dsh-lab' }) },
    )
    await expect(second.importFork(payload)).resolves.toEqual(imported)
    expect(createSecond).not.toHaveBeenCalled()

    // When the workspace no longer lists the imported Session, the stale record is removed
    // and the fork is created again instead of returning a dead id.
    const createThird = vi.fn(async () => ({
      agent: { session: { id: 'child-fresh' } },
      dispose: vi.fn(async () => {}),
    }))
    const third = new NetworkService(
      context({
        workspaces: [{ id: 'ws-target', path: root, title: 'dsh-lab', sessionIds: ['s1'] }],
        agents: { create: createThird },
      }),
      { readConfig: () => config, store: enriched as never, workspaceShares: shares({ 'ws-target': 'dsh-lab' }) },
    )
    await expect(third.importFork(payload)).resolves.toMatchObject({ sessionId: 'child-fresh' })
    expect(createThird).toHaveBeenCalledOnce()
    expect(imports.get('win11\u0000s1\u00001')).toMatchObject({ sessionId: 'child-fresh' })
  })

  it('persists a source-side fork record and exposes it on the Session state', async () => {
    const saved: Record<string, unknown>[] = []
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            ok: true,
            protocolVersion: 4,
            pluginVersion: '0.4.3',
            capabilities: [
              'health',
              'directory',
              'rpc.ping',
              'tools.catalog',
              'fork.import',
              'exec.upgrade',
              'relay.control',
              'relay.data',
              'relay.forward',
              'relay.forward',
            ],
            nodeId: 'mac',
            displayName: 'MacBook Pro',
            workspaces: [{ sharedId: 'dsh-lab', path: '/Users/yinhf/work/dsh-lab' }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ ok: true, result: { nodeId: 'mac', sessionId: 'child-1', cwd: '/Users/yinhf/work/dsh-lab' } }),
        { status: 200 },
      )
    })
    const ctx = context({
      workspaces: [{ id: 'ws-win', path: '/home/yinhf/work/dsh-lab', title: 'dsh-lab', sessionIds: ['s1'] }],
      sessionQuery: { readSession: async () => ({ events }) },
    })
    const service = new NetworkService(ctx, {
      readConfig: () => config,
      store: {
        ...store(),
        listSourceForks: (sessionId?: string) =>
          saved.filter((record) => sessionId === undefined || record.sourceSession === sessionId),
        recordSourceFork: async (record: Record<string, unknown>) => {
          saved.push(record)
          return record
        },
      } as never,
      workspaceShares: shares({ 'ws-win': 'dsh-lab' }),
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => 500,
    })
    await service.refreshHealth()
    await service.forkToNode('s1', 'mac')
    expect(saved).toEqual([
      {
        sourceSession: 's1',
        targetNode: 'mac',
        targetSessionId: 'child-1',
        cwd: '/Users/yinhf/work/dsh-lab',
        atSeq: 1,
        sharedId: 'dsh-lab',
        createdAt: 500,
      },
    ])
    expect(service.sourceForks('s1')).toHaveLength(1)
    expect(service.sourceForks('s2')).toEqual([])
  })
})
