import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { ActivityUnavailable, DirectoryActivityService } from '../../src/directory-activity/service.ts'
import { resolutionKey } from '../../src/directory-activity/history.ts'
import type { ActivityCollector, ActivityFact } from '../../src/directory-activity/activity.ts'
import type { ExecutionReceipt, SourceEvent } from '../../src/types.ts'
import { ActivityStore } from '../../src/directory-activity/store.ts'

// The coverage step runs the whole suite instrumented and in parallel; on a shared CI runner the
// heaviest files outlive the global bound. This file declares its own budget instead.
vi.setConfig({ testTimeout: 120_000 })

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function memory(): KvUnit {
  const rows: Record<string, unknown> = {}
  return {
    loadAll: async () => ({ tables: { sessions: structuredClone(rows) }, global: null }),
    putRecord: vi.fn(async (_t: string, k: string, v: unknown) => {
      rows[k] = structuredClone(v)
    }),
    deleteRecord: vi.fn(async (_t: string, k: string) => {
      delete rows[k]
    }),
    deleteRecords: async () => {},
    setGlobal: async () => {},
    close: async () => {},
  }
}

interface CollectedState {
  facts: ActivityFact[]
  receipts: ExecutionReceipt[]
  retainedFacts?: ActivityFact[]
  resolutions?: Record<string, unknown>
}

interface Fixture {
  ctx: Context
  service: DirectoryActivityService
  events: SourceEvent[]
  saved: KvUnit
  probes: ReturnType<typeof vi.fn>
  observe: ReturnType<typeof vi.fn>
  emit: (type: string, data: unknown) => void
  result: (callId: string, name: string, value: unknown, meta?: unknown) => void
  state: () => CollectedState
}

async function fixture(
  saved: KvUnit = memory(),
  options: { initialEvents?: SourceEvent[]; fastResolver?: boolean } = {},
): Promise<Fixture> {
  const ctx = new Context()
  contexts.push(ctx)
  const events: SourceEvent[] = [...(options.initialEvents ?? [])]
  const session = {
    id: 'root',
    header: { id: 'root', cwd: '/repo', createdAt: 1 },
    get seq() {
      return events.length
    },
    inheritedEventCount: 0,
  } as unknown as Session
  const observe = vi.fn(async () => ({
    header: session.header,
    cursor: events.length - 1,
    inheritedEventCount: 0,
    events: [...events],
    [Symbol.dispose]() {},
  }))
  const stat = vi.fn(async () => ({
    header: session.header,
    revision: 'e:' + events.length,
    eventCount: events.length,
  }))
  const probes = vi.fn()
  for (const key of [
    'sessions',
    'tools',
    'fs',
    'subprocess',
    'storage',
    'sessionQuery',
    'sessionPersistence',
    'workingDirectory',
  ])
    ctx.provide(key)
  ctx.set('sessions', { get: () => session })
  ctx.set('tools', {})
  ctx.set('workingDirectory', { get: () => '/repo' })
  ctx.set('fs', {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
    processPath: (t: { targetKey: string }) => t.targetKey,
    stat: async (t: { targetKey: string }) => ({
      type: t.targetKey.includes('/file') ? 'file' : 'directory',
      version: 'e',
    }),
  })
  ctx.set('subprocess', {
    resolveExecutable: async () => '/FAKE/git',
    spawn: ({ argv }: { argv: string[] }) => {
      probes()
      const text = argv.includes('status')
        ? `# branch.oid ${'a'.repeat(40)}\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +0 -0\0`
        : argv.includes('--is-inside-work-tree') && argv.includes('--show-toplevel')
          ? 'true\n/repo\n/repo/.git\n/repo/.git'
          : argv.includes('--show-toplevel') && argv.includes('--git-common-dir')
            ? '/repo\n/repo/.git\n/repo/.git'
            : argv.includes('--is-inside-work-tree')
              ? 'true'
              : argv.includes('--show-toplevel')
                ? '/repo'
                : argv.includes('--git-common-dir') || argv.includes('--absolute-git-dir')
                  ? '/repo/.git'
                  : argv.includes('HEAD')
                    ? 'main'
                    : ''
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: { readFrom: () => ({ text, lossy: false }) } },
        terminate() {},
        waitForExit: async () => true,
      }
    },
  })
  ctx.set('storage', { backend: { get: () => ({ kv: { open: async () => saved } }) } })
  ctx.set('sessionQuery', { observeSession: observe })
  ctx.set('sessionPersistence', { identity: Symbol('source'), stat })
  const service = new DirectoryActivityService(
    ctx,
    { storageBackend: 'memory', maxIntervals: 10_000, maxSessions: 256 },
    { now: () => 0, probeBudget: { startsPerSecond: 10_000, burst: 10_000 } },
  )
  if (options.fastResolver) {
    const resolver = (
      service as unknown as {
        resolver: { resolveFresh: (use: { path: string; inputPath: string }) => Promise<unknown> }
      }
    ).resolver
    resolver.resolveFresh = vi.fn(async (use) => ({
      path: use.path,
      inputPath: use.inputPath,
      presence: 'present',
      resolved: true,
      checkout: {
        id: 'checkout',
        repositoryId: 'repo',
        path: '/repo',
        repo: 'repo',
        branch: 'main',
        kind: 'primary',
        presence: 'present',
      },
    }))
  }
  await service.start()
  for (let attempt = 0; attempt < 400; attempt++) {
    try {
      await service.prepare('root')
      break
    } catch (error) {
      if ((error as { constructor?: { name?: string } })?.constructor?.name !== 'ActivityInitializing') throw error
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const emit = (type: string, data: unknown) => {
    const event = { seq: events.length, time: events.length, type, data }
    events.push(event)
    ctx.emit('session/event', session, event as never)
  }
  const result = (callId: string, name: string, value: unknown, meta?: unknown) =>
    ctx.emit(
      'tools/result',
      {
        agent: { session },
        callId,
        rootCallId: callId,
        name,
        arguments: { file_path: '/repo/file' },
      } as unknown as ToolExecution,
      { isError: false, value, content: [], ...(meta === undefined ? {} : { meta }) } as ToolExecutionResult,
    )
  const state = (): CollectedState =>
    (
      service as unknown as {
        buckets: Map<string, { collector: { state: CollectedState } }>
      }
    ).buckets.get('root')!.collector.state
  return { ctx, service, events, saved, probes, observe, emit, result, state }
}

/** Settle the asynchronous index/materialize pipeline without asserting on timing. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 10))
}

/** Every fact path the state holds must have a resolution entry; a missed mark shows up here. */
function missingResolutions(state: ReturnType<Fixture['state']>): string[] {
  const missing: string[] = []
  for (const fact of [...(state.retainedFacts ?? []), ...state.facts]) {
    if (fact.status !== 'confirmed') continue
    for (const use of fact.paths) if (!state.resolutions?.[resolutionKey(fact, use.path)]) missing.push(use.path)
  }
  return missing
}

describe('incremental directory collection', () => {
  it('finishes a cold first scan beyond the pending budget without new activity', async () => {
    const events: SourceEvent[] = Array.from({ length: 700 }, (_, seq) => ({
      seq,
      time: seq,
      type: 'working-directory/change',
      data: { cwd: `/repo/dir${seq}` },
    }))
    const f = await fixture(memory(), { initialEvents: events, fastResolver: true })
    await vi.waitFor(() => expect(missingResolutions(f.state())).toEqual([]), { timeout: 2_000 })
    expect(f.state().resolutions?.['["cwd:699","/repo/dir699"]']).toBeDefined()
    const snapshot = await f.service.snapshot('root')
    expect(snapshot.coverage.notes).not.toContain('index-budget-exceeded')
    expect((await f.service.summary('root')).state).not.toBe('unavailable')
  })

  it('wakes other Sessions when the global pending budget frees slots', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      bucket: (id: string, source: unknown) => { collector: ActivityCollector }
      collectWork: (bucket: unknown, live: boolean) => void
      pendingCount: number
    }
    const buckets = Array.from({ length: 9 }, (_, owner) => {
      const id = `child${owner}`
      const bucket = internal.bucket(id, {
        sessionId: id,
        workspaceRoot: '/repo',
        inheritedEventCount: 0,
        sourceThroughSeq: -1,
        events: [],
      })
      for (let seq = 0; seq < 513; seq++)
        bucket.collector.accept({
          seq,
          time: seq,
          type: 'working-directory/change',
          data: { cwd: `/repo/${id}/dir${seq}` },
        })
      internal.collectWork(bucket, false)
      return bucket
    })
    expect(internal.pendingCount).toBe(4096)
    await vi.waitFor(
      () => {
        expect(internal.pendingCount).toBe(0)
        for (const bucket of buckets) expect(missingResolutions(bucket.collector.state)).toEqual([])
      },
      { timeout: 5_000, interval: 10 },
    )
  })

  it('does not let an old suspended index block the same Session after resume', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      resolver: { resolveFresh: (use: { path: string; inputPath: string }) => Promise<unknown> }
      pendingCount: number
      indexes: Map<string, Promise<void>>
    }
    const real = internal.resolver.resolveFresh
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    internal.resolver.resolveFresh = async (use) => {
      if (!entered) {
        entered = true
        await gate
      }
      return real(use)
    }
    f.emit('working-directory/change', { cwd: '/repo/old' })
    f.emit('working-directory/change', { cwd: '/repo/must-not-start-after-disable' })
    expect(entered).toBe(true)
    try {
      f.service.setObserving(false)
      expect(internal.pendingCount).toBe(0)
      f.service.setObserving(true)
      await f.service.prepare('root')
      // The old resolver is still blocked: the resumed owner must progress independently.
      await vi.waitFor(
        () => {
          expect(internal.pendingCount).toBe(0)
          expect(missingResolutions(f.state())).toEqual([])
        },
        { timeout: 2_000 },
      )
    } finally {
      release()
    }
    await vi.waitFor(
      () => {
        expect(internal.pendingCount).toBe(0)
        expect(missingResolutions(f.state())).toEqual([])
      },
      { timeout: 2_000 },
    )
  })

  it('retires an old source observation without blocking or failing a resumed Session', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      hydrate: (id: string, force: boolean) => Promise<unknown>
      background: (id: string, action: () => Promise<unknown>) => void
      retiredTasks: Set<Promise<unknown>>
    }
    const observe = f.observe.getMockImplementation()! as (...args: unknown[]) => Promise<unknown>
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    f.observe.mockImplementationOnce(async (...args) => {
      entered = true
      await gate
      return observe(...args)
    })
    internal.background('root', () => internal.hydrate('root', true))
    await vi.waitFor(() => expect(entered).toBe(true))
    try {
      f.service.setObserving(false)
      f.service.setObserving(true)
      await f.service.prepare('root')
      expect((await f.service.summary('root')).state).not.toBe('unavailable')
    } finally {
      release()
    }
    await vi.waitFor(() => expect(internal.retiredTasks.size).toBe(0))
    expect((await f.service.summary('root')).state).not.toBe('unavailable')
  })

  it('does not let a retired cold-source stat delete the resumed owner or its proof', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    f.emit('working-directory/change', { cwd: '/repo/kept' })
    await vi.waitFor(() => expect(missingResolutions(f.state())).toEqual([]))
    await f.service.flush('root')
    const internal = f.service as unknown as {
      sourceStat: (id: string, bucket: unknown) => Promise<boolean>
      buckets: Map<string, unknown>
      removed: Set<string>
    }
    const persistence = f.ctx.sessionPersistence
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    f.ctx.set('sessions', { get: () => undefined })
    f.ctx.set('sessionPersistence', {
      identity: persistence.identity,
      stat: vi
        .fn()
        .mockImplementationOnce(async () => {
          await gate
          return undefined
        })
        .mockImplementation(persistence.stat),
    })
    const old = internal.sourceStat('root', internal.buckets.get('root')).catch((error: unknown) => error)
    try {
      f.service.setObserving(false)
      f.service.setObserving(true)
      await f.service.prepare('root')
      const resumed = internal.buckets.get('root')
      expect(f.state().resolutions?.['["cwd:0","/repo/kept"]']).toBeDefined()
      release()
      expect(await old).toBeInstanceOf(ActivityUnavailable)
      expect(internal.buckets.get('root')).toBe(resumed)
      expect(internal.removed.has('root')).toBe(false)
      expect(f.saved.deleteRecord).not.toHaveBeenCalled()
      const reloaded = new ActivityStore(f.saved, 256)
      await reloaded.load()
      expect(reloaded.get('root')).toBeDefined()
    } finally {
      release()
      await old
    }
  })

  it('preserves the resumed durable cut when an old source deletion is already in flight', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    f.emit('working-directory/change', { cwd: '/repo/kept' })
    await vi.waitFor(() => expect(missingResolutions(f.state())).toEqual([]))
    await f.service.flush('root')
    const internal = f.service as unknown as {
      sourceStat: (id: string, bucket: unknown) => Promise<boolean>
      buckets: Map<string, unknown>
      removed: Set<string>
    }
    const persistence = f.ctx.sessionPersistence
    f.ctx.set('sessions', { get: () => undefined })
    f.ctx.set('sessionPersistence', {
      identity: persistence.identity,
      stat: vi.fn().mockResolvedValueOnce(undefined).mockImplementation(persistence.stat),
    })
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const remove = f.saved.deleteRecord
    f.saved.deleteRecord = vi.fn(async (...args: Parameters<KvUnit['deleteRecord']>) => {
      entered = true
      await gate
      await remove(...args)
    })
    const old = internal.sourceStat('root', internal.buckets.get('root')).catch((error: unknown) => error)
    await vi.waitFor(() => expect(entered).toBe(true))
    try {
      f.service.setObserving(false)
      f.service.setObserving(true)
      await f.service.prepare('root')
      const resumed = internal.buckets.get('root')
      f.emit('working-directory/change', { cwd: '/repo/new-cut' })
      const flush = f.service.flush('root')
      release()
      expect(await old).toBeInstanceOf(ActivityUnavailable)
      await flush
      expect(internal.buckets.get('root')).toBe(resumed)
      expect(internal.removed.has('root')).toBe(false)
      const restored = new ActivityStore(f.saved, 256)
      await restored.load()
      expect(restored.get('root')?.state.currentCwd).toBe('/repo/new-cut')
      expect(restored.get('root')?.state.resolutions?.['["cwd:0","/repo/kept"]']?.checkout).toBeDefined()
    } finally {
      release()
      await old
    }
  })

  it('bounds continuous live facts at write checkpoints without rehydrating the Session', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      resolver: { resolveFresh: (use: { path: string; inputPath: string }) => Promise<any> }
      pendingCount: number
      buckets: Map<string, { collector: { compact: () => void } }>
    }
    const real = internal.resolver.resolveFresh
    internal.resolver.resolveFresh = async (use) => {
      const value = await real(use)
      const root = Number(use.path.match(/dir(\d+)/)?.[1] ?? 0) % 2
      return { ...value, checkout: { ...value.checkout, id: `checkout${root}`, path: `/repo${root}` } }
    }
    const compact = vi.spyOn(internal.buckets.get('root')!.collector, 'compact')
    f.observe.mockClear()
    for (let start = 0; start < 21_000; start += 1_000) {
      for (let seq = start; seq < start + 1_000; seq++) f.emit('working-directory/change', { cwd: `/repo/dir${seq}` })
      await vi.waitFor(() => expect(internal.pendingCount).toBe(0), { timeout: 2_000, interval: 5 })
      await f.service.flush('root')
    }
    expect(f.observe).not.toHaveBeenCalled()
    expect(f.state().facts.length).toBeLessThanOrEqual(20_000)
    expect(f.state().retainedFacts?.length ?? 0).toBeLessThanOrEqual(4096)
    expect(Object.keys(f.state().resolutions ?? {}).length).toBeLessThanOrEqual(24_096)
    expect(missingResolutions(f.state())).toEqual([])
    // Full compaction is batched, never once per live event.
    expect(compact.mock.calls.length).toBeGreaterThan(0)
    expect(compact.mock.calls.length).toBeLessThan(100)
    const restored = new ActivityStore(f.saved, 256)
    await restored.load()
    expect(restored.get('root')).toBeDefined()
    // 21 batches of 1,000 live events: a loaded CI runner needs more than the 30s
    // default, and the budget is declared here instead of raising it for every file.
  }, 120_000)

  it('retains deferred carriers through a capacity checkpoint while the first probe is blocked', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      resolver: { resolveFresh: (use: { path: string; inputPath: string }) => Promise<unknown> }
      pendingCount: number
    }
    const resolve = internal.resolver.resolveFresh
    let release!: () => void
    let first = true
    const gate = new Promise<void>((done) => {
      release = done
    })
    internal.resolver.resolveFresh = async (use) => {
      if (first) {
        first = false
        await gate
      }
      return resolve(use)
    }
    try {
      for (let seq = 0; seq < 21_000; seq++) f.emit('working-directory/change', { cwd: `/repo/dir${seq}` })
      await f.service.flush('root')
      expect(f.state().facts.length).toBeLessThanOrEqual(20_000)
      expect(internal.pendingCount).toBe(512)
      expect(f.state().facts.length + (f.state().retainedFacts?.length ?? 0)).toBe(21_000)
    } finally {
      release()
    }
    await vi.waitFor(
      () => {
        expect(internal.pendingCount).toBe(0)
        expect(missingResolutions(f.state())).toEqual([])
      },
      { timeout: 10_000, interval: 20 },
    )
    await f.service.flush('root')
    expect((await f.service.snapshot('root')).agents[0]?.directories[0]?.uses).toBe(21_000)
  }, 120_000)

  it('refuses new over-budget identities without evicting frozen proof or probing them after reload', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as {
      buckets: Map<string, { collector: ActivityCollector }>
      collectWork: (bucket: unknown, live: boolean) => void
      pendingCount: number
    }
    const bucket = internal.buckets.get('root')!
    /** Drive this bucket's bounded outbox until it reports nothing deferred. */
    const drive = async () => {
      for (let pass = 0; pass < 8; pass++) {
        internal.collectWork(bucket, false)
        await vi.waitFor(() => expect(internal.pendingCount).toBe(0), { timeout: 5_000, interval: 5 })
        if (!(internal.buckets.get('root') as { deferredIndex?: boolean }).deferredIndex) return
      }
      throw new Error('directory collection did not settle')
    }
    const accept = (callId: string, paths: readonly string[]) =>
      bucket.collector.acceptReceipt({
        callId,
        rootCallId: callId,
        tool: 'read',
        sourceSeq: 0,
        time: 0,
        status: 'confirmed',
        incompleteShell: false,
        paths: paths.map((path) => ({ path, inputPath: path, evidence: 'file-path' })),
      })

    // Resolve one real fact first: this proof has to survive the refusal below.
    accept('multi0', ['/repo/file0-0', '/repo/file0-1'])
    await drive()
    expect(f.state().resolutions?.['["call:multi0","/repo/file0-0"]']).toBeDefined()

    // Fill the cache to the cap directly instead of driving 24k real resolutions through the
    // bounded outbox. The cap is a cache size, but the previous version reached it with 25
    // driven facts and then asserted an exact total, so the result tracked how many drain
    // passes a worker happened to complete: 1568 on one CI worker, 8192 on another, always
    // 24096 locally. Seeding keeps the same subject — a cache already at the cap — without
    // making the assertion depend on scheduling.
    const cache = (f.state().resolutions ??= {})
    const seeded = Object.keys(cache).length
    for (let index = seeded; index < 24_096; index++) {
      const path = `/repo/seed${index}`
      cache[JSON.stringify([`seed${index}`, path])] = { path, inputPath: path, presence: 'present', resolved: true }
    }
    expect(Object.keys(cache)).toHaveLength(24_096)
    // `saveResolution` compares against this counter, which the collector read at construction.
    ;(bucket.collector as unknown as { resolutionCount: number }).resolutionCount = 24_096

    accept('multi1', ['/repo/over-budget-0', '/repo/over-budget-1'])
    await drive()

    const refused = bucket.collector.factByKey('call:multi1')!.paths.at(-1)!
    expect(Object.keys(f.state().resolutions ?? {})).toHaveLength(24_096)
    expect(refused.identityOmitted).toBe(true)
    expect(f.state().resolutions?.['["call:multi0","/repo/file0-0"]']).toBeDefined()
    await f.service.flush('root')
    const restored = new ActivityStore(f.saved, 256)
    await restored.load()
    const saved = restored.get('root')!
    expect(saved).toBeDefined()
    expect(saved.state.facts.some((fact) => fact.paths.some((use) => use.identityOmitted))).toBe(true)
    const rehydrated = await fixture(f.saved, { fastResolver: true })
    await rehydrated.service.prepare('root')
    const after = rehydrated
      .state()
      .facts.flatMap((fact) => fact.paths)
      .filter((use) => use.identityOmitted)
    expect(after.length).toBeGreaterThan(0)
    expect(
      after.every((use) => !Object.keys(rehydrated.state().resolutions ?? {}).some((key) => key.includes(use.path))),
    ).toBe(true)
  }, 120_000)

  it('caps receipts and compresses resolved live read bursts at flush without changing uses', async () => {
    const f = await fixture(memory(), { fastResolver: true })
    const internal = f.service as unknown as { pendingCount: number }
    f.observe.mockClear()
    for (let seq = 0; seq < 700; seq++) {
      f.emit('tool/call', { callId: `r${seq}`, name: 'read', arguments: JSON.stringify({ file_path: '/repo/file' }) })
      f.result(`r${seq}`, 'read', { path: '/repo/file' })
    }
    await vi.waitFor(() => expect(internal.pendingCount).toBe(0), { timeout: 2_000, interval: 5 })
    await f.service.flush('root')
    expect(f.observe).not.toHaveBeenCalled()
    expect(f.state().receipts.length).toBeLessThanOrEqual(512)
    expect(f.state().facts).toHaveLength(1)
    expect(f.state().facts[0]?.count).toBe(700)
    const snapshot = await f.service.snapshot('root')
    expect(snapshot.agents[0]?.directories[0]?.uses).toBe(700)
  })

  it('resolves every fact path produced by reads, writes and cwd changes', async () => {
    const f = await fixture()
    f.emit('working-directory/change', { cwd: '/repo/sub' })
    f.emit('tool/call', { callId: 'r1', name: 'read', arguments: JSON.stringify({ file_path: '/repo/a/file' }) })
    f.result('r1', 'read', { path: '/repo/a/file' })
    f.emit('tool/call', { callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: '/repo/b/file' }) })
    f.result('w1', 'write', { path: '/repo/b/file' }, { path: '/repo/b/file', operation: 'create' })
    await settle()
    expect(missingResolutions(f.state())).toEqual([])
  })

  it('keeps a fact resolvable when a later result appends a path to it', async () => {
    const f = await fixture()
    f.emit('tool/call', { callId: 'x1', name: 'read', arguments: JSON.stringify({ file_path: '/repo/one/file' }) })
    await settle()
    // A second result for the same call adds a path without a new sourceSeq.
    f.result('x1', 'read', { path: '/repo/one/file' }, { path: '/repo/one/file' })
    f.emit('tool/call', { callId: 'x2', name: 'read', arguments: JSON.stringify({ file_path: '/repo/two/file' }) })
    f.result('x2', 'read', { path: '/repo/two/file' })
    await settle()
    expect(missingResolutions(f.state())).toEqual([])
  })

  it('resolves paths that arrive after the first scan instead of freezing the initial set', async () => {
    const f = await fixture()
    f.emit('tool/call', { callId: 'a', name: 'read', arguments: JSON.stringify({ file_path: '/repo/first/file' }) })
    f.result('a', 'read', { path: '/repo/first/file' })
    await settle()
    expect(f.state().resolutions && Object.keys(f.state().resolutions!).length).toBeGreaterThan(0)
    // Every later path must still be picked up by the delta.
    for (let i = 0; i < 5; i++) {
      f.emit('tool/call', {
        callId: `late${i}`,
        name: 'read',
        arguments: JSON.stringify({ file_path: `/repo/late${i}/file` }),
      })
      f.result(`late${i}`, 'read', { path: `/repo/late${i}/file` })
    }
    await settle()
    expect(missingResolutions(f.state())).toEqual([])
  })

  // 700 receipts against a 512-entry pending budget is real work, not a unit-test-sized loop:
  // 4.1s here, past 10s on the CI image under coverage instrumentation. Same trade-off as the
  // activity eviction test — keep the overflow it exercises and give it its own budget.
  it('does not lose a fact when the bounded batch is full and the delta stops repeating it', async () => {
    const f = await fixture()
    // One burst larger than the 512-entry pending budget: most paths cannot be queued at once.
    // Each call must be finalized for a fact to exist, so this overflows with real work.
    for (let i = 0; i < 700; i++) {
      f.emit('tool/call', {
        callId: `burst${i}`,
        name: 'read',
        arguments: JSON.stringify({ file_path: `/repo/burst${i}/file` }),
      })
      f.result(`burst${i}`, 'read', { path: `/repo/burst${i}/file` })
    }
    // No further events or prepare calls: queue completion itself must resume the delta.
    await vi.waitFor(() => expect(missingResolutions(f.state())).toEqual([]), { timeout: 15_000, interval: 20 })
  }, 120_000)
})
