// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNetworkStore } from '../../src/client/network-store.ts'
import { saveWorkspaceShare } from '../../src/client/organization/workspace-share.ts'
import type { NetworkStateResponse } from '../../src/network/types.js'

function stateView(overrides: Partial<NetworkStateResponse> = {}): NetworkStateResponse {
  return {
    schemaVersion: 3,
    enabled: true,
    sessionId: 's1',
    mode: 'fixed',
    activeNode: 'win11',
    localNode: 'win11',
    localCwd: '/home/yinhf/work/dsh-lab',
    localWorkspaceId: 'ws-local',
    sharedId: 'dsh-lab',
    targetCwd: '/Users/yinhf/work/dsh-lab',
    workspaceLinked: true,
    nodes: [
      {
        id: 'win11',
        name: 'Win11 WSL',
        url: null,
        local: true,
        status: 'self',
        transport: 'local',
        workspace: '/home/yinhf/work/dsh-lab',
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
        compatible: true,
      },
      {
        id: 'mac',
        name: 'MacBook',
        url: 'http://192.168.1.3:3080',
        local: false,
        status: 'online',
        transport: 'direct',
        workspace: '/Users/yinhf/work/dsh-lab',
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
        compatible: true,
      },
    ],
    notes: [],
    calls: [],
    forks: [],
    ...overrides,
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function diagnosticsView() {
  return {
    schemaVersion: 3,
    generatedAt: 100,
    enabled: true,
    nodeId: 'win11',
    displayName: 'Win11 WSL',
    advertiseUrl: 'http://192.0.2.20:39871',
    notes: [],
    peers: [],
    hub: {
      url: null,
      ttlMs: 30000,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      discoveredCount: 0,
      snapshotExpiresAt: null,
    },
    listener: {
      listening: true,
      bindHost: '0.0.0.0',
      port: 39871,
      advertiseUrl: 'http://192.0.2.20:39871',
      advertiseSource: 'manual',
      advertiseCandidates: ['http://192.0.2.20:39871'],
      lastError: null,
    },
    relayMembers: [],
    relayClient: {
      connected: false,
      hubUrl: null,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

class FakeEventSource {
  closed = false
  listeners = new Map<string, Array<(event: { data?: unknown }) => void>>()
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }
  close(): void {
    this.closed = true
  }
  emit(type: string, event: { data?: unknown } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

describe('shared client network store', () => {
  it('prefers Server-Sent Events, pushes state updates, and falls back to an HTTP probe on error', async () => {
    const sources: FakeEventSource[] = []
    const fetch = vi.fn(async () => json(stateView()))
    const store = createNetworkStore({
      fetch,
      pollMs: 60_000,
      createEventSource: (url) => {
        const source = new FakeEventSource(url)
        sources.push(source)
        return source
      },
    })
    const lease = store.retain('s1')
    expect(fetch).not.toHaveBeenCalled()
    expect(sources).toHaveLength(1)
    expect(sources[0]!.url).toContain('/dev-kit/api/network/events?sessionId=s1')

    sources[0]!.emit('state', { data: JSON.stringify(stateView({ activeNode: 'mac', mode: 'auto' })) })
    expect(store.getSnapshot('s1')).toMatchObject({ status: 'ready', view: { activeNode: 'mac', mode: 'auto' } })

    // A ready stream does not probe on transient reconnect errors.
    sources[0]!.emit('error')
    expect(fetch).not.toHaveBeenCalled()

    // A second Session with no state yet probes once over HTTP when its stream errors.
    const other = store.retain('s2')
    expect(fetch).not.toHaveBeenCalled()
    sources[1]!.emit('error')
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(store.getSnapshot('s2').status).toBe('ready'))
    sources[1]!.emit('error')
    expect(fetch).toHaveBeenCalledTimes(1)

    lease.dispose()
    expect(sources[0]!.closed).toBe(true)
    other.dispose()
    expect(sources[1]!.closed).toBe(true)
    store.dispose()
  })

  it('polls once per lease, shares the snapshot and stops when the last seat is released', async () => {
    let release: ((response: Response) => void) | undefined
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    const seen: string[] = []
    const unsubscribe = store.subscribe('s1', () => seen.push(store.getSnapshot('s1').status))
    expect(store.getSnapshot('s1')).toEqual({ status: 'loading' })

    const leaseA = store.retain('s1')
    const leaseB = store.retain('s1')
    expect(fetch).toHaveBeenCalledTimes(1)
    release?.(json(stateView()))
    await vi.waitFor(() => expect(store.getSnapshot('s1').status).toBe('ready'))
    expect(store.getSnapshot('s1').view?.activeNode).toBe('win11')
    expect(seen).toContain('ready')

    leaseA.dispose()
    // Second seat keeps the poll loop alive and the snapshot shared.
    expect(store.size()).toBe(1)
    leaseB.dispose()
    unsubscribe()
    expect(store.getSnapshot('s1').status).toBe('ready')
    store.dispose()
    expect(store.size()).toBe(0)
  })

  it('drops a stale response after the last reader left and re-retained', async () => {
    const pending: Array<(response: Response) => void> = []
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve)
        }),
    )
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    const first = store.retain('s1')
    first.dispose()
    const second = store.retain('s1')
    expect(fetch).toHaveBeenCalledTimes(2)

    // The newer request resolves first with the fresh node.
    pending[1]!(json(stateView({ activeNode: 'mac', mode: 'auto' })))
    await vi.waitFor(() => expect(store.getSnapshot('s1').view?.activeNode).toBe('mac'))
    // The stale response from the previous generation is ignored.
    pending[0]!(json(stateView({ activeNode: 'win11' })))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(store.getSnapshot('s1').view?.activeNode).toBe('mac')
    second.dispose()
    store.dispose()
  })

  it('coalesces an invalidation that arrives while a poll is in flight and publishes selections immediately', async () => {
    const pending: Array<(response: Response) => void> = []
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(json(stateView({ activeNode: 'mac', mode: 'fixed' })))
      }
      return new Promise<Response>((resolve) => {
        pending.push(resolve)
      })
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    const lease = store.retain('s1')
    // An explicit invalidation during the first (pending) GET must not fire a second request
    // until the first settles.
    store.invalidateAll()
    expect(pending).toHaveLength(1)
    pending[0]!(json(stateView()))
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!(json(stateView()))
    await vi.waitFor(() => expect(store.getSnapshot('s1').status).toBe('ready'))

    const result = await store.select('s1', { mode: 'fixed', activeNode: 'mac' })
    expect(result.ok).toBe(true)
    expect(result.view?.activeNode).toBe('mac')
    expect(store.getSnapshot('s1').view?.activeNode).toBe('mac')

    const failed = createNetworkStore({
      fetch: async () => json({ error: 'node-offline' }, 409),
      pollMs: 60_000,
    })
    await expect(failed.select('s1', { mode: 'fixed', activeNode: 'mac' })).resolves.toEqual({
      ok: false,
      error: 'node-offline',
    })
    const forkFail = createNetworkStore({
      fetch: async () => json({ error: 'workspace-share-missing' }, 409),
      pollMs: 60_000,
    })
    await expect(forkFail.fork('s1', 'mac')).resolves.toEqual({ ok: false, error: 'workspace-share-missing' })
    lease.dispose()
    store.dispose()
    failed.dispose()
    forkFail.dispose()
  })

  it('hides on 404, keeps the last view on a transient failure and backs off while disabled', async () => {
    vi.useFakeTimers()
    let response = json({ error: 'not-found' }, 404)
    const fetch = vi.fn(async () => response)
    const store = createNetworkStore({ fetch, pollMs: 1000, disabledPollMs: 5000 })
    const lease = store.retain('s1')
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot('s1')).toEqual({ status: 'hidden', view: undefined })

    response = json(stateView({ enabled: false }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(store.getSnapshot('s1')).toMatchObject({ status: 'ready', view: { enabled: false } })
    const calls = fetch.mock.calls.length

    // Disabled networks poll at the slower cadence.
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch).toHaveBeenCalledTimes(calls)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(calls + 1)

    response = json({ error: 'boom' }, 503)
    await vi.advanceTimersByTimeAsync(5000)
    expect(store.getSnapshot('s1').status).toBe('failed')
    expect(store.getSnapshot('s1').view?.enabled).toBe(false)
    lease.dispose()
    store.dispose()
  })

  it('polls owner diagnostics every 3s only while visible and a polling seat remains', async () => {
    vi.useFakeTimers()
    let visibilityState: 'visible' | 'hidden' = 'visible'
    const listeners = new Set<() => void>()
    const document = {
      get visibilityState() {
        return visibilityState
      },
      addEventListener(type: string, listener: () => void) {
        if (type === 'visibilitychange') listeners.add(listener)
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'visibilitychange') listeners.delete(listener)
      },
    } as unknown as Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
    const fetch = vi.fn(async (url: string) =>
      String(url).includes('/dev-kit/api/network/diagnostics') ? json(diagnosticsView()) : json(stateView()),
    )
    const store = createNetworkStore({ fetch, document })
    const passive = store.retainDiagnostics(false)
    expect(fetch).not.toHaveBeenCalled()

    const polling = store.retainDiagnostics(true)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getDiagnosticsSnapshot()).toMatchObject({
      status: 'ready',
      diagnostics: { nodeId: 'win11', listener: { port: 39871 } },
    })

    await vi.advanceTimersByTimeAsync(2999)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(0)

    // Hiding the page stops the timer without dropping the last snapshot.
    visibilityState = 'hidden'
    for (const listener of listeners) listener()
    await vi.advanceTimersByTimeAsync(9000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.getDiagnosticsSnapshot().status).toBe('ready')

    // Becoming visible again resumes immediately.
    visibilityState = 'visible'
    for (const listener of listeners) listener()
    expect(fetch).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(0)

    // Releasing the polling seat stops the timer even while a passive reader remains.
    polling.dispose()
    await vi.advanceTimersByTimeAsync(9000)
    expect(fetch).toHaveBeenCalledTimes(3)
    passive.dispose()
    store.dispose()
    expect(listeners.size).toBe(0)
  })

  it('refreshes active readers immediately after a workspace share is saved', async () => {
    const urls: string[] = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/networks') || url.includes('/workspaces')) {
        return json({
          schemaVersion: 1,
          networkEnabled: true,
          workspaces: [{ workspaceId: 'ws-1', sharedId: 'dsh-lab', linkedNodes: [] }],
          sharedIdOptions: [],
        })
      }
      return json(stateView())
    })
    vi.stubGlobal('fetch', fetch)
    const { sharedNetworkStore } = await import('../../src/client/network-store.ts')
    const shared = sharedNetworkStore()
    const lease = shared.retain('s1')
    await vi.waitFor(() => expect(urls.some((line) => line.startsWith('GET') && line.includes('/network'))).toBe(true))
    const before = urls.filter((line) => line.startsWith('GET')).length
    const saved = await saveWorkspaceShare({ workspaceId: 'ws-1', shared: true, sharedId: 'dsh-lab' })
    expect(saved.ok).toBe(true)
    await vi.waitFor(() => expect(urls.filter((line) => line.startsWith('GET')).length).toBeGreaterThan(before))
    lease.dispose()
  })
})
