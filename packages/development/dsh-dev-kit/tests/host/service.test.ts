import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { CHECKOUT_STATUS_TTL_MS } from '../../src/directory-activity/git-status.js'
import { GitResolver } from '../../src/directory-activity/git.js'
import { DirectoryActivityService, ActivityNotFound } from '../../src/directory-activity/service.js'
import { ActivityStore } from '../../src/directory-activity/store.js'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.js'
import type { SourceEvent } from '../../src/types.js'
import { Config, name } from '../../src/index.js'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})
function unit(): KvUnit {
  const rows: Record<string, unknown> = {}
  return {
    loadAll: async () => ({ tables: { sessions: rows }, global: null }),
    putRecord: vi.fn(async (_table, key, value) => {
      rows[key] = structuredClone(value)
    }),
    deleteRecord: vi.fn(async (_table, key) => {
      delete rows[key]
    }),
    deleteRecords: async () => {},
    setGlobal: async () => {},
    close: vi.fn(async () => {}),
  }
}
async function setup(
  events: SourceEvent[],
  savedUnit = unit(),
  inheritedEventCount = 0,
  runtime: { gitEnabled?: () => boolean; observing?: boolean } = {},
) {
  const ctx = new Context()
  contexts.push(ctx)
  const session = {
    id: 's',
    header: { id: 's', cwd: '/workspace' },
    get seq() {
      return events.length
    },
    inheritedEventCount,
  } as unknown as Session
  let exists = true,
    statError = false,
    gitDirty = false,
    trackingAhead = 0
  const statusCalls = vi.fn()
  const pathStates = new Map<string, 'removed' | 'inaccessible'>()
  const observe = vi.fn(async () => ({
    header: session.header,
    inheritedEventCount,
    cursor: events.length - 1,
    events: [...events],
    [Symbol.dispose]() {},
  }))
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
  ctx.set('sessions', { get: () => (exists ? session : undefined) })
  ctx.set('tools', {})
  ctx.set('workingDirectory', { get: () => '/repo/restored' })
  ctx.set('fs', {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
    processPath: (target: { targetKey: string }) => target.targetKey,
    stat: async (target: { targetKey: string }) => {
      const path = target.targetKey
      if (pathStates.get(path) === 'removed') return undefined
      if (pathStates.get(path) === 'inaccessible') throw new Error('metadata inaccessible')
      if (path.endsWith('/.git') && path.startsWith('/repo/') && path.split('/').length > 4) return undefined
      return {
        type: path.startsWith('/repo/') && path.split('/').length > 4 && !path.endsWith('/.git') ? 'file' : 'directory',
        version: 'stable',
      }
    },
  })
  ctx.set('subprocess', {
    resolveExecutable: async () => '/git',
    spawn: ({ argv, cwd }: { argv: string[]; cwd: string }) => {
      const flag = argv.at(-1)
      const root = cwd.startsWith('/repo/') ? cwd.split('/').slice(0, 3).join('/') : cwd
      if (argv.includes('status')) statusCalls(cwd)
      const text = argv.includes('status')
        ? `# branch.oid ${'a'.repeat(40)}\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +${trackingAhead} -0\0${gitDirty ? '? PRIVATE_FILENAME\0' : ''}`
        : argv.includes('--is-inside-work-tree') && argv.includes('--show-toplevel')
          ? `true\n${root}\n${root}/.git\n${root}/.git`
          : argv.includes('--show-toplevel') && argv.includes('--git-common-dir')
            ? `${root}\n${root}/.git\n${root}/.git`
            : flag === '--is-inside-work-tree'
              ? 'true'
              : flag === '--show-toplevel'
                ? root
                : flag === '--git-common-dir' || flag === '--absolute-git-dir'
                  ? root + '/.git'
                  : flag === 'HEAD'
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
  ctx.set('storage', {
    backend: {
      get: () => ({
        kv: {
          open: async (descriptor: { name: string }) => {
            expect(descriptor.name).toBe('dev_kit')
            return savedUnit
          },
        },
      }),
    },
  })
  ctx.set('sessionQuery', { observeSession: observe })
  ctx.set('sessionPersistence', {
    stat: async () => {
      if (statError) throw new Error('private')
      return exists ? { header: session.header } : undefined
    },
  })
  const service = new DirectoryActivityService(
    ctx,
    { storageBackend: 'json', maxIntervals: 10000, maxSessions: 256 },
    { probeBudget: { startsPerSecond: 10000, burst: 10000 }, ...runtime },
  )
  await service.start()
  function emit(event: Omit<SourceEvent, 'seq' | 'time'>) {
    const full = { ...event, seq: events.length, time: events.length }
    events.push(full)
    ctx.emit('session/event', session, full as never)
  }
  function result(callId: string, path: string, name = 'read', mutation?: { before: string; after: string }) {
    ctx.emit(
      'tools/result',
      {
        agent: { session } as Agent,
        callId,
        rootCallId: callId,
        name,
        arguments: { file_path: path },
      } as unknown as ToolExecution,
      Object.freeze({ isError: false as const, value: Object.freeze({ path, ...mutation }), content: [] }),
    )
  }
  return {
    ctx,
    events,
    service,
    // The public GET is cache-only. Tests needing a fresh durable projection use
    // an explicit preparation/flush barrier, not the reader's request path.
    read: async (id = 's') => {
      await service.prepare(id, { enrichNew: true, refreshGit: true })
      await service.flush(id)
      return service.snapshot(id)
    },
    observe,
    savedUnit,
    emit,
    result,
    statusCalls,
    pathState: (path: string, state: 'removed' | 'inaccessible' | undefined) => {
      if (state) pathStates.set(path, state)
      else pathStates.delete(path)
    },
    savedPut: () => (savedUnit.putRecord as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
    dirty: () => {
      gitDirty = true
    },
    ahead: (n: number) => {
      trackingAhead = n
    },
    absent: () => {
      exists = false
    },
    failStat: () => {
      statError = true
    },
  }
}

describe('public Host service integration', () => {
  it('starts with correct config namespace and limits', () => {
    expect(name).toBe('dev-kit')
    expect(Config({})).toMatchObject({ enabled: true, storageBackend: 'json', maxIntervals: 10000, maxSessions: 256 })
    expect(() => Config({ maxSessions: 999 })).toThrow()
  })
  it('reports latest own Session event time, including non-directory activity, after live events and reload', async () => {
    const events: SourceEvent[] = [
      { seq: 0, time: 99999, type: 'user/message', data: {} },
      { seq: 1, time: 10, type: 'working-directory/change', data: { cwd: '/repo/a' } },
      { seq: 2, time: 100, type: 'assistant/message', data: {} },
    ]
    const f = await setup(events, unit(), 1)
    const first = await f.read('s')
    expect(first.agents[0]?.lastActivityTime).toBe(100)
    f.emit({ type: 'assistant/message', data: {} })
    const live = await f.read('s')
    expect(live.agents[0]?.lastActivityTime).toBe(100)
    events.push({ seq: 4, time: 200, type: 'assistant/message', data: {} })
    f.ctx.emit('session/event', { id: 's' } as Session, events[4] as never)
    const next = await f.read('s')
    expect(next.agents[0]?.lastActivityTime).toBe(200)
    expect(next.revision).not.toBe(first.revision)
    const second = await setup(events, f.savedUnit, 1)
    expect((await second.read('s')).agents[0]?.lastActivityTime).toBe(200)
  })
  it('publishes and persists actual Agent writes independently of dirty state and revision order', async () => {
    const events: SourceEvent[] = [{ seq: 0, time: 0, type: 'working-directory/change', data: { cwd: '/repo/a' } }]
    const f = await setup(events)
    const before = await f.read('s')
    expect(before.agents[0]?.directories[0]?.written).toBeUndefined()
    f.emit({
      type: 'tool/call',
      data: { callId: 'edit', name: 'edit', arguments: JSON.stringify({ file_path: '/repo/a/file' }) },
    })
    f.result('edit', '/repo/a/file', 'edit', { before: 'private original', after: 'private changed' })
    f.emit({ type: 'tool/result', data: { message: { toolCallId: 'edit' }, meta: { path: '/repo/a/file' } } })
    const next = await f.read('s')
    expect(next.agents[0]?.directories.find((directory) => directory.path === '/repo/a')?.written).toBe(true)
    expect(next.revision).not.toBe(before.revision)
    expect(next.agents[0]?.directories.find((directory) => directory.path === '/repo/a')?.lastWrittenAt).toBe(2)
    const stored = JSON.stringify(await f.savedUnit.loadAll())
    expect(stored).not.toContain('private original')
    expect(stored).not.toContain('private changed')
    const restored = await setup(events, f.savedUnit)
    const recovered = await restored.read('s')
    expect(recovered.agents[0]?.directories.some((directory) => directory.written)).toBe(true)
    expect(recovered.agents[0]?.directories.find((directory) => directory.path === '/repo/a')?.lastWrittenAt).toBe(2)
  })
  it('keeps confirmed roots and exact MRU through inaccessible new paths, persisted reload, and later identified reads', async () => {
    const events: SourceEvent[] = [
      { seq: 0, time: 10, type: 'working-directory/change', data: { cwd: '/repo/a' } },
      { seq: 1, time: 20, type: 'working-directory/change', data: { cwd: '/repo/b' } },
    ]
    const f = await setup(events)
    const first = await f.read()
    f.pathState('/repo/a/nested/new.ts', 'inaccessible')
    f.emit({
      type: 'tool/call',
      data: { callId: 'unknown', name: 'edit', arguments: '{"file_path":"/repo/a/nested/new.ts"}' },
    })
    f.result('unknown', '/repo/a/nested/new.ts', 'edit', { before: 'one', after: 'two' })
    f.emit({
      type: 'tool/result',
      data: { message: { toolCallId: 'unknown' }, meta: { path: '/repo/a/nested/new.ts' } },
    })
    const next = await f.read()
    expect(next.agents[0]!.directories).toEqual(first.agents[0]!.directories)
    expect(next.agents[0]!.latestDirectoryId).toBe(first.agents[0]!.latestDirectoryId)
    expect(next.agents[0]!.unresolvedPaths).toEqual([expect.objectContaining({ path: '/repo/a/nested/new.ts' })])
    await f.service.flush('s')
    await f.ctx.fiber.dispose()
    const restored = await setup(events, f.savedUnit)
    expect((await restored.read()).agents[0]!.directories).toEqual(next.agents[0]!.directories)
    // A newly observed, successfully identified read updates use. The failed write
    // remains unbound after restart; later discovery is never retroactive authority.
    restored.emit({
      type: 'tool/call',
      data: { callId: 'later', name: 'read', arguments: '{"file_path":"/repo/a/nested/new.ts"}' },
    })
    restored.result('later', '/repo/a/nested/new.ts')
    restored.emit({
      type: 'tool/result',
      data: { message: { toolCallId: 'later' }, meta: { path: '/repo/a/nested/new.ts' } },
    })
    const enriched = await restored.read()
    expect(enriched.agents[0]!.directories.find((row) => row.path === '/repo/a')!.lastSourceSeq).toBeGreaterThan(1)
    expect(enriched.agents[0]!.directories.every((row) => !row.written)).toBe(true)
  })
  it('does not apply a delayed root stat to a view rebuilt while that stat was pending', async () => {
    const f = await setup([{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }])
    const first = await f.read()
    let release!: (presence: 'present' | 'inaccessible') => void
    let signalStarted!: () => void
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve
    })
    const stat = vi.spyOn(GitResolver.prototype, 'presence').mockImplementationOnce((path) => {
      expect(path).toBe('/repo/a')
      signalStarted()
      return new Promise((resolve) => {
        release = resolve
      })
    })
    const pending = f.service.prepare('s', { refreshGit: true })
    try {
      await started
      f.emit({ type: 'working-directory/change', data: { cwd: '/repo/a' } })
      await f.service.prepare('s', { enrichNew: true })
      const rebuilt = await f.service.snapshot('s')
      expect(rebuilt).not.toBe(first)
      expect(rebuilt.agents[0]!.directories[0]!.presence).toBe('present')
      release('inaccessible')
      await pending
      const settled = await f.service.snapshot('s')
      expect(settled.agents[0]!.directories[0]!.presence).toBe('present')
      expect(rebuilt.agents[0]!.directories[0]!.presence).toBe('present')
    } finally {
      release?.('present')
      await pending
      stat.mockRestore()
    }
  })
  it.each(['removed', 'inaccessible'] as const)(
    'publishes immutable root %s metadata and retains it through cached-fact rebuild and reload',
    async (presence) => {
      vi.useFakeTimers()
      try {
        const f = await setup([{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }])
        const first = await f.read()
        const encoded = f.service.encode(first)
        f.pathState('/repo/a', presence)
        vi.advanceTimersByTime(CHECKOUT_STATUS_TTL_MS + 1)
        const next = await f.read()
        expect(first.agents[0]!.directories[0]!.presence).toBe('present')
        expect(f.service.encode(first)).toBe(encoded)
        expect(next.agents[0]!.directories[0]!.presence).toBe(presence)
        expect(next.agents[0]!.directories).toHaveLength(1)
        f.emit({ type: 'assistant/message', data: {} })
        const rebuilt = await f.read()
        expect(rebuilt.agents[0]!.directories[0]!.presence).toBe(presence)
        await f.ctx.fiber.dispose()
        const restored = await setup(f.events, f.savedUnit)
        // Cache-only rehydration retains root observation without pretending a live FS row.
        await restored.service.prepare('s')
        expect((await restored.service.snapshot('s')).agents[0]!.directories[0]!.presence).toBe(presence)
      } finally {
        vi.useRealTimers()
      }
    },
  )
  it('backfills activity time from old persisted watermarks without replaying inherited activity', async () => {
    const events: SourceEvent[] = [
      { seq: 0, time: 9999, type: 'user/message', data: {} },
      { seq: 1, time: 55, type: 'assistant/message', data: {} },
    ]
    const u = unit(),
      collector = new ActivityCollector(
        initialActivity({
          sessionId: 's',
          workspaceRoot: '/workspace',
          inheritedEventCount: 1,
          sourceThroughSeq: 1,
          events: [],
        }),
      )
    events.forEach((e) => collector.accept(e))
    delete collector.state.lastActivityTime
    const store = new ActivityStore(u)
    await store.load()
    await store.put({ schemaVersion: 1, state: collector.state })
    const f = await setup(events, u, 1)
    expect((await f.read('s')).agents[0]?.lastActivityTime).toBe(55)
  })
  it('suspends observation entirely while the directory module is off', async () => {
    const events: SourceEvent[] = [{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }]
    const f = await setup(events, unit(), 0, { observing: false })
    expect(f.service.isObserving).toBe(false)
    // Session events are ignored, so nothing is folded or persisted.
    f.emit({ type: 'working-directory/change', data: { cwd: '/repo/b' } })
    await expect(f.service.snapshot('s')).rejects.toBeInstanceOf(ActivityNotFound)
    expect(f.savedPut()).toBe(0)
    // Re-enabling resumes from the persisted index and the Session log.
    f.service.setObserving(true)
    expect(f.service.isObserving).toBe(true)
    expect((await f.read()).agents[0]?.currentCwd).toBe('/repo/b')
  })
  it('skips every Git status probe while the Git module is off', async () => {
    const events: SourceEvent[] = [{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }]
    const f = await setup(events, unit(), 0, { gitEnabled: () => false })
    const view = await f.read()
    expect(f.statusCalls).not.toHaveBeenCalled()
    expect(view.gitStatus?.['/repo/a']?.state).toBe('unknown')
  })
  it('adds memory-only checkout state without exposing filenames or persisting cleanliness', async () => {
    const f = await setup([{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }])
    f.dirty()
    const view = await f.read('s')
    expect(view.gitStatus?.['/repo/a']?.state).toBe('dirty')
    expect(JSON.stringify(view)).not.toContain('PRIVATE_FILENAME')
    expect(JSON.stringify(await f.savedUnit.loadAll())).not.toContain('gitStatus')
    await f.read('s')
    expect(f.statusCalls.mock.calls.filter(([path]) => path === '/repo/a')).toHaveLength(1)
  })
  it('changes revision for upstream counts, but not only measurement timestamps', async () => {
    vi.useFakeTimers()
    try {
      const f = await setup([{ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: '/repo/a' } }])
      const first = await f.read('s')
      expect(first.gitStatus?.['/repo/a']?.tracking?.state).toBe('synced')
      // A re-probe only happens once the cached observation expires, so step past the TTL.
      vi.advanceTimersByTime(CHECKOUT_STATUS_TTL_MS + 1)
      expect((await f.read('s')).revision).toBe(first.revision)
      f.ahead(2)
      vi.advanceTimersByTime(CHECKOUT_STATUS_TTL_MS + 1)
      const next = await f.read('s')
      expect(next.gitStatus?.['/repo/a']?.tracking).toEqual({ state: 'ahead', ahead: 2, behind: 0 })
      expect(next.revision).not.toBe(first.revision)
    } finally {
      vi.useRealTimers()
    }
  })
  it('backfills a >2048 burst once and processes exact live events without repeated log reads', async () => {
    const events: SourceEvent[] = Array.from({ length: 3000 }, (_, seq) => ({
      seq,
      time: seq,
      type: 'user/message',
      data: {},
    }))
    const f = await setup(events)
    await f.read('s')
    expect(f.observe).toHaveBeenCalledTimes(1)
    f.emit({ type: 'tool/call', data: { callId: 'tail', name: 'read', arguments: '{"file_path":"/repo/a"}' } })
    f.result('tail', '/repo/a')
    f.emit({
      type: 'tool/result',
      data: { message: { toolCallId: 'tail', isError: false }, meta: { path: '/repo/a' } },
    })
    const view = await f.read('s')
    expect(f.observe).toHaveBeenCalledTimes(1)
    expect(view.agents[0]?.directories.map((item) => item.path)).toEqual(['/repo/a'])
    expect(view.agents[0]?.history[0]?.sourceSeq).toBe(3000)
    expect(view.agents[0]?.currentCwd).toBe('/workspace')
  })
  it('buffers synchronous final receipts while first hydration is in flight and orders reverse results', async () => {
    const f = await setup([])
    f.emit({ type: 'tool/call', data: { callId: 'a', name: 'read', arguments: '{"file_path":"/repo/a"}' } })
    f.emit({ type: 'tool/call', data: { callId: 'b', name: 'read', arguments: '{"file_path":"/repo/b"}' } })
    f.result('b', '/repo/b')
    f.result('a', '/repo/a')
    const view = await f.read('s')
    expect(view.agents[0]?.history.map((item) => item.directoryIds[0])).toHaveLength(2)
    expect(view.agents[0]?.directories.map((item) => item.path)).toEqual(['/repo/a', '/repo/b'])
    expect(f.observe).toHaveBeenCalledTimes(1)
  })
  it('persists confirmed minimal receipts across plugin restart and never deletes on detach', async () => {
    const f = await setup([])
    f.emit({
      type: 'tool/call',
      data: { callId: 'a', name: 'read', arguments: '{"file_path":"/repo/a","secret":"private"}' },
    })
    f.result('a', '/repo/a')
    await f.read('s')
    await f.service.flush('s')
    ctxDisposed(f.ctx)
    const stored = await f.savedUnit.loadAll()
    expect(JSON.stringify(stored)).not.toContain('private')
    const second = await setup(f.events, f.savedUnit)
    const view = await second.read('s')
    expect(view.agents[0]?.directories[0]?.path).toBe('/repo/a')
  })
  it('reconstructs a pending call and historical cwd after HMR watermark persisted its call', async () => {
    const events: SourceEvent[] = [
      { seq: 0, time: 0, type: 'working-directory/change', data: { cwd: '/repo/a' } },
      { seq: 1, time: 1, type: 'tool/call', data: { callId: 'pending', name: 'glob', arguments: '{"pattern":"*"}' } },
      { seq: 2, time: 2, type: 'working-directory/change', data: { cwd: '/repo/b' } },
    ]
    const savedUnit = unit(),
      store = new ActivityStore(savedUnit)
    await store.load()
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: '/workspace',
        inheritedEventCount: 0,
        sourceThroughSeq: 2,
        events: [],
      }),
    )
    events.forEach((event) => collector.accept(event))
    await store.put({ schemaVersion: 1, state: collector.state })
    events.push({
      seq: 3,
      time: 3,
      type: 'tool/result',
      data: { message: { toolCallId: 'pending' }, meta: { shape: 'paths', paths: [], total: 0 } },
    })
    const f = await setup(events, savedUnit)
    const view = await f.read('s')
    expect(
      view.agents[0]?.history.map(
        (item) => view.agents[0]?.directories.find((dir) => dir.id === item.directoryId)?.path,
      ),
    ).toEqual(['/repo/a', '/repo/b'])
    expect(view.agents[0]?.coverage.unknownExecutions).toBe(0)
  })
  it('keeps transiently inaccessible source indexes but removes truly purged source indexes', async () => {
    const savedUnit = unit(),
      store = new ActivityStore(savedUnit)
    await store.load()
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: '/w',
        inheritedEventCount: 0,
        sourceThroughSeq: -1,
        events: [],
      }),
    )
    await store.put({ schemaVersion: 1, state: collector.state })
    const f = await setup([], savedUnit)
    f.absent()
    f.failStat()
    await expect(f.read('s')).resolves.toBeDefined()
    const deleted = await setup([], savedUnit)
    deleted.absent()
    await expect(deleted.read('s')).rejects.toBeInstanceOf(ActivityNotFound)
    expect(savedUnit.deleteRecord).toHaveBeenCalled()
  })
  it('uses restored committed cwd for relative tool paths and skips nontracking tools', async () => {
    const f = await setup([])
    f.emit({ type: 'tool/call', data: { callId: 'g', name: 'glob', arguments: '{"pattern":"*"}' } })
    f.ctx.emit(
      'tools/result',
      {
        agent: { session: { id: 's' } },
        callId: 'g',
        rootCallId: 'g',
        name: 'glob',
        arguments: { pattern: '*' },
      } as unknown as ToolExecution,
      { isError: false, value: { root: '.', paths: [] }, content: [] },
    )
    f.emit({ type: 'tool/call', data: { callId: 'cd', name: 'working_directory', arguments: '{"cd":"/repo/b"}' } })
    f.emit({ type: 'tool/result', data: { message: { toolCallId: 'cd' }, meta: {} } })
    const view = await f.read('s')
    expect(view.agents[0]?.directories[0]?.path).toBe('/repo/restored')
    expect(view.agents[0]?.coverage.unknownExecutions).toBe(0)
  })
  it('provides external startup-only checkout without claiming current cwd or inherited usage', async () => {
    const f = await setup([])
    f.emit({ type: 'subagent/catalog', data: { version: 2, mode: 'external', childId: 'external', label: 'external' } })
    f.emit({
      type: 'tool/call',
      data: { callId: 'spawn', name: 'subagent_codex', arguments: '{"cwd":"/repo/external"}' },
    })
    f.ctx.emit(
      'tools/result',
      {
        agent: { session: { id: 's' } },
        callId: 'spawn',
        rootCallId: 'spawn',
        name: 'subagent_codex',
        arguments: { cwd: '/repo/external' },
      } as unknown as ToolExecution,
      { isError: false, value: { kind: 'activation', subagentId: 'external' }, content: [] },
    )
    const view = await f.read('s')
    expect(view.agents[1]?.coverage.status).toBe('start-only')
    expect(view.agents[1]?.currentCwd).toBe(null)
    expect(view.agents[1]?.startCwd).toBe('/repo/external')
    expect(view.agents[1]?.directories[0]?.path).toBe('/repo/external')
    expect(view.agents[0]?.coverage.unknownExecutions).toBe(0)
  })
  it('aggregates rc.5 v3 durable and external catalogs under their proven parent', async () => {
    const f = await setup([])
    f.emit({
      type: 'subagent/catalog',
      data: { version: 3, mode: 'continuable', childId: 'helper', name: 'review-helper', label: 'Review helper' },
    })
    f.emit({
      type: 'subagent/catalog',
      data: { version: 3, mode: 'external', childId: 'remote', name: 'remote-helper', label: 'Remote helper' },
    })
    const view = await f.read('s')
    expect(view.agents.map((agent) => [agent.sessionId, agent.relation, agent.label])).toEqual([
      ['s', 'seat', 's'],
      ['helper', 'subagent', 'Review helper'],
      ['remote', 'subagent', 'Remote helper'],
    ])
    expect(view.agents[2]?.currentCwd).toBeNull()
    expect(view.agents[2]?.coverage.status).toBe('start-only')
  })
  it('excludes inherited own usage and only includes proven team members, not unrelated fork headers', async () => {
    const events: SourceEvent[] = [
      { seq: 0, time: 0, type: 'working-directory/change', data: { cwd: '/repo/parent' } },
      { seq: 1, time: 1, type: 'working-directory/change', data: { cwd: '/repo/child' } },
    ]
    const f = await setup(events, unit(), 1)
    const view = await f.read('s')
    expect(view.agents).toHaveLength(1)
    expect(view.agents[0]?.directories.map((item) => item.path)).toEqual(['/repo/child'])
  })
})
function ctxDisposed(ctx: Context) {
  ctx.emit('session/disposed', {} as Session)
}

describe('summary recent checkouts', () => {
  it('lists observed checkouts newest first and never the workspace root', async () => {
    const f = await setup([])
    await f.read('s')
    const touch = (callId: string, path: string): void => {
      f.emit({ type: 'tool/call', data: { callId, name: 'read', arguments: JSON.stringify({ file_path: path }) } })
      f.result(callId, path)
      f.emit({ type: 'tool/result', data: { message: { toolCallId: callId }, meta: { path } } })
    }
    touch('a', '/repo/a/x')
    touch('root', '/workspace')
    touch('b', '/repo/b/y')
    await f.read('s')
    const summary = await f.service.summary('s')
    expect(summary.recent?.map((row) => row.path)).toEqual(['/repo/b', '/repo/a'])
    expect(summary.recent?.some((row) => row.path === '/workspace')).toBe(false)
    // The tracked cwd comes from the working-directory service, not from this list.
    expect(summary.currentCwd).toBe('/repo/restored')
  })
})
