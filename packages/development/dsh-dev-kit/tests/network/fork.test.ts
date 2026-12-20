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
  token: 'secret',
  advertiseUrl: '',
  hubUrl: '',
  execPort: 39871,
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
  }
}

function shares(entries: Record<string, string>): WorkspaceShareProvider {
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
  }
}

function context(options: {
  cwd?: string
  workspaces?: WorkspaceRegistryEntry[]
  agents?: unknown
  sessionQuery?: unknown
}) {
  const workspaces = options.workspaces ?? []
  const registry = { list: () => workspaces }
  return {
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd ?? '/home/yinhf/work/dsh-lab' } }) },
    sessionQuery: options.sessionQuery,
    agents: options.agents,
  } as unknown as Context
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
            schemaVersion: 1,
            ok: true,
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
        schemaVersion: 1,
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
            schemaVersion: 1,
            ok: true,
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
            schemaVersion: 1,
            ok: true,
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
    const result = await service.importFork({
      schemaVersion: 1,
      atSeq: 1,
      inheritedEventCount: 2,
      sourceNode: 'win11',
      sourceSession: 's1',
      sharedId: 'dsh-lab',
      agentPreset: 'coding',
      seed: [...events, { seq: 2, type: 'session/end-seed', time: 2, data: { inherited: true } }],
    })
    expect(result).toMatchObject({ nodeId: 'win11', sessionId: 'child-session', cwd: root })
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      meta: { cwd: root, isSeeded: true, agentPreset: 'coding' },
      inheritedEventCount: 2,
    })
    await service.dispose()
    expect(dispose).toHaveBeenCalledOnce()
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
      schemaVersion: 1,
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
})
