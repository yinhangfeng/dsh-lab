import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { DirectoryActivityService } from '../../src/directory-activity/service.ts'
import type { SourceEvent } from '../../src/types.ts'

/**
 * Rebuilds are coalesced so a burst of tool calls does not rebuild the directory view
 * once per event. These tests pin both halves of that trade: the burst really does
 * collapse to one build, and every path that needs a current view (flush, persistence)
 * still gets one instead of a stale one.
 */
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function memory(): KvUnit & { only: () => Record<string, unknown> | undefined; size: () => number } {
  const rows: Record<string, unknown> = {}
  return {
    loadAll: async () => ({ tables: { sessions: structuredClone(rows) }, global: null }),
    putRecord: vi.fn(async (_t: string, k: string, v: unknown) => {
      rows[k] = structuredClone(v)
    }),
    deleteRecord: vi.fn(async () => {}),
    deleteRecords: async () => {},
    setGlobal: async () => {},
    close: async () => {},
    /** @returns the single stored record, keyed by a digest the test cannot guess. */
    only: () => Object.values(rows)[0] as Record<string, unknown> | undefined,
    size: () => Object.keys(rows).length,
  }
}

interface Fixture {
  service: DirectoryActivityService
  saved: ReturnType<typeof memory>
  emit: (type: string, data: unknown) => void
  bucket: () => {
    viewVersion: number
    dirty: boolean
    materializedThroughSeq: number
    materializeAt?: unknown
    view: { coverage: { throughSeq: number } }
    collector: { state: { throughSeq: number } }
  }
}

async function fixture(writeDelayMs = 1000): Promise<Fixture> {
  const ctx = new Context()
  contexts.push(ctx)
  const saved = memory()
  const events: SourceEvent[] = []
  const session = {
    id: 'root',
    header: { id: 'root', cwd: '/repo', createdAt: 1 },
    get seq() {
      return events.length
    },
    inheritedEventCount: 0,
  } as unknown as Session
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
  ctx.set('sessionQuery', {
    observeSession: async () => ({
      header: session.header,
      cursor: events.length - 1,
      inheritedEventCount: 0,
      events: [...events],
      [Symbol.dispose]() {},
    }),
  })
  ctx.set('sessionPersistence', {
    identity: Symbol('source'),
    stat: async () => ({ header: session.header, revision: 'e:' + events.length, eventCount: events.length }),
  })
  const service = new DirectoryActivityService(
    ctx,
    { storageBackend: 'memory', maxIntervals: 10_000, maxSessions: 256 },
    { now: () => 0, probeBudget: { startsPerSecond: 10_000, burst: 10_000 }, writeDelayMs },
  )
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
  const bucket = () =>
    (
      service as unknown as {
        buckets: Map<string, Fixture extends never ? never : Record<string, never>>
      }
    ).buckets.get('root') as unknown as ReturnType<Fixture['bucket']>
  return { service, saved, emit, bucket }
}

/** One fact-changing event: a tool call that becomes a directory fact once resolved. */
function toolCall(emit: Fixture['emit'], n: number): void {
  emit('tool/call', {
    callId: `c${n}`,
    name: 'read',
    arguments: JSON.stringify({ file_path: `/repo/dir${n}/file` }),
  })
  emit('tool/result', { message: { toolCallId: `c${n}` }, meta: { path: `/repo/dir${n}/file` } })
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('coalesced directory rebuilds', () => {
  it('collapses a burst of changes into a single rebuild', async () => {
    const f = await fixture()
    await f.service.flush('root')
    const before = f.bucket().viewVersion
    // Tool calls arriving a few tens of milliseconds apart is the case that matters:
    // the index task for each one completes before the next arrives, so without
    // coalescing every one of them would rebuild the whole view.
    for (let i = 0; i < 8; i++) {
      toolCall(f.emit, i)
      await settle(25)
    }
    // Let the coalescing window elapse so the last scheduled build runs.
    await settle(400)
    const built = f.bucket().viewVersion - before
    expect(built).toBeGreaterThan(0)
    // Eight changes spread over ~200 ms must not mean eight rebuilds. The bound stays
    // loose on purpose: a stalled event loop on a loaded runner can push one gap past the
    // 250 ms coalescing window, and an extra rebuild is then correct behaviour — what this
    // pins is that the burst does not rebuild once per change.
    expect(built).toBeLessThan(8)
  })

  it('serves a current view once the window elapses', async () => {
    const f = await fixture()
    toolCall(f.emit, 1)
    await settle(500)
    const bucket = f.bucket()
    expect(bucket.dirty).toBe(false)
    // The built view covers the same cut as the state it was built from. Reads report
    // `index-pending` separately while resolutions are outstanding, so compare the view.
    expect(bucket.view.coverage.throughSeq).toBe(bucket.collector.state.throughSeq)
  })

  it('builds immediately on flush instead of waiting for the window', async () => {
    const f = await fixture()
    toolCall(f.emit, 2)
    // No wait: flush is the explicit "give me the current answer" call.
    const before = f.bucket().viewVersion
    await f.service.flush('root')
    const bucket = f.bucket()
    // Built without waiting out the window, so the caller never sees the pre-event view.
    expect(bucket.viewVersion).toBeGreaterThan(before)
    expect(bucket.dirty).toBe(false)
    expect(bucket.view.coverage.throughSeq).toBe(bucket.collector.state.throughSeq)
  })

  it('persists a view that already contains the state stored beside it', async () => {
    // The writer fires well inside the coalescing window, so the scheduled rebuild has
    // not run yet: only the forced build in persistence can keep the two in step.
    const f = await fixture(50)
    toolCall(f.emit, 3)
    await settle(120)
    expect(f.saved.size()).toBe(1)
    const stored = f.saved.only() as
      | {
          materializedThroughSeq?: number
          state?: { throughSeq?: number }
          view?: { coverage?: { throughSeq?: number } }
        }
      | undefined
    expect(stored).toBeDefined()
    expect(stored?.view?.coverage?.throughSeq).toBe(stored?.state?.throughSeq)
  })

  it('leaves no scheduled rebuild behind once one has run', async () => {
    const f = await fixture(1000)
    toolCall(f.emit, 5)
    await settle(80)
    // The index task scheduled a rebuild for later.
    expect(f.bucket().materializeAt).toBeDefined()
    await f.service.flush('root')
    // Persistence built the view now, so the scheduled one must not linger.
    expect(f.bucket().materializeAt).toBeUndefined()
  })

  it('never rebuilds a bucket after the service is disposed', async () => {
    const f = await fixture()
    toolCall(f.emit, 4)
    // Wait for the index task to schedule the rebuild, but stop short of the window so
    // the timer is still outstanding when teardown runs.
    await settle(80)
    expect(f.bucket().materializeAt).toBeDefined()
    const versionBefore = f.bucket().viewVersion
    const ctx = contexts[0]!
    await ctx.fiber.dispose()
    contexts.splice(0)
    // Wait past the window: an outstanding timer must not touch the disposed bucket.
    await settle(300)
    expect(f.bucket().viewVersion).toBe(versionBefore)
  })
})
