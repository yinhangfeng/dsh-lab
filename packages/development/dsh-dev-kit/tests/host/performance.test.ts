import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { CHECKOUT_STATUS_TTL_MS } from '../../src/directory-activity/git-status.js'
import { ActivityInitializing, DirectoryActivityService } from '../../src/directory-activity/service.ts'
import { ActivityStore } from '../../src/directory-activity/store.ts'
import { initialActivity } from '../../src/directory-activity/activity.ts'
import type { SourceEvent } from '../../src/types.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})
function memory(): KvUnit {
  const rows: Record<string, unknown> = {}
  return {
    loadAll: async () => ({ tables: { sessions: structuredClone(rows) }, global: null }),
    putRecord: vi.fn(async (_t, k, v) => {
      rows[k] = structuredClone(v)
    }),
    deleteRecord: vi.fn(async (_t, k) => {
      delete rows[k]
    }),
    deleteRecords: async () => {},
    setGlobal: async () => {},
    close: async () => {},
  }
}
const readEvents = (path: string): SourceEvent[] => [
  {
    seq: 0,
    time: 0,
    type: 'tool/call',
    data: { callId: 'read', name: 'read', arguments: JSON.stringify({ file_path: path }) },
  },
  { seq: 1, time: 1, type: 'tool/result', data: { message: { toolCallId: 'read' }, meta: { path } } },
]
async function fixture(events: SourceEvent[] = readEvents('/tmp/dsh-spill-dead/body.txt'), saved = memory()) {
  const ctx = new Context()
  contexts.push(ctx)
  let now = 0,
    live = true,
    exists = true,
    failStat = false,
    epoch = 'one'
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
  const stat = vi.fn(async () => {
    if (failStat) throw Error('private')
    return exists
      ? { header: session.header, revision: epoch + ':' + events.length, eventCount: events.length }
      : undefined
  })
  const probes = vi.fn(),
    sourceIdentity = Symbol('source')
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
  ctx.set('sessions', { get: () => (live && exists ? session : undefined) })
  ctx.set('tools', {})
  ctx.set('workingDirectory', { get: () => '/repo' })
  ctx.set('fs', {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
    processPath: (t: { targetKey: string }) => t.targetKey,
    stat: async (t: { targetKey: string }) =>
      t.targetKey.startsWith('/tmp/dsh-spill-dead') ||
      (t.targetKey.startsWith('/repo/') && t.targetKey.endsWith('/.git'))
        ? undefined
        : { type: t.targetKey === '/repo' || !t.targetKey.includes('/file') ? 'directory' : 'file', version: epoch },
  })
  ctx.set('subprocess', {
    resolveExecutable: async () => '/FAKE/git',
    spawn: ({ argv, cwd }: { argv: string[]; cwd: string }) => {
      probes(argv, cwd)
      const missing = cwd === '/tmp',
        flag = argv.at(-1)
      const text = argv.includes('status')
        ? `# branch.oid ${'a'.repeat(40)}\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +0 -0\0`
        : argv.includes('--is-inside-work-tree') && argv.includes('--show-toplevel')
          ? 'true\n/repo\n/repo/.git\n/repo/.git'
          : argv.includes('--show-toplevel') && argv.includes('--git-common-dir')
            ? '/repo\n/repo/.git\n/repo/.git'
            : flag === '--is-inside-work-tree'
              ? 'true'
              : flag === '--show-toplevel'
                ? '/repo'
                : flag === '--git-common-dir' || flag === '--absolute-git-dir'
                  ? '/repo/.git'
                  : flag === 'HEAD'
                    ? 'main'
                    : ''
      return {
        done: Promise.resolve({ exitCode: missing ? 128 : 0, signal: null }),
        collected: { stdout: { readFrom: () => ({ text: missing ? '' : text, lossy: false }) } },
        terminate() {},
        waitForExit: async () => true,
      }
    },
  })
  ctx.set('storage', { backend: { get: () => ({ kv: { open: async () => saved } }) } })
  ctx.set('sessionQuery', { observeSession: observe })
  ctx.set('sessionPersistence', { identity: sourceIdentity, stat })
  const service = new DirectoryActivityService(
    ctx,
    { storageBackend: 'memory', maxIntervals: 10000, maxSessions: 256 },
    { now: () => now, probeBudget: { startsPerSecond: 10000, burst: 10000 } },
  )
  await service.start()
  const emit = (type: string, data: unknown) => {
    const event = { seq: events.length, time: events.length, type, data }
    events.push(event)
    ctx.emit('session/event', session, event as never)
  }
  const result = (callId: string, value: unknown, meta?: unknown) =>
    ctx.emit(
      'tools/result',
      {
        agent: { session },
        callId,
        rootCallId: callId,
        name: 'edit',
        arguments: { file_path: '/repo/file' },
      } as unknown as ToolExecution,
      { isError: false, value, content: [], meta } as ToolExecutionResult,
    )
  return {
    ctx,
    service,
    events,
    session,
    saved,
    observe,
    stat,
    probes,
    emit,
    result,
    advance: (ms: number) => {
      now += ms
    },
    cold: () => {
      live = false
    },
    attach: () => {
      live = true
    },
    missing: () => {
      exists = false
    },
    failure: (v: boolean) => {
      failStat = v
    },
    replace: () => {
      epoch = 'two'
    },
  }
}

describe('cache-only directory reads and raw checkpoint boundaries', () => {
  it('returns initializing quickly and warms once asynchronously, never waits for Git in GET', async () => {
    const f = await fixture()
    await expect(f.service.snapshot('root')).rejects.toBeInstanceOf(ActivityInitializing)
    await f.service.prepare('root')
    expect(await f.service.snapshot('root')).toBeDefined()
    expect(f.observe).toHaveBeenCalledTimes(1)
  })
  it('five idle reads/summary and equivalent304 inputs cause no Git/history/KV after warmup', async () => {
    const f = await fixture(readEvents('/repo/file'))
    await f.service.prepare('root', { enrichNew: true, refreshGit: true })
    await f.service.flush('root')
    const initial = await f.service.snapshot('root'),
      encoded = f.service.encode(initial)
    f.probes.mockClear()
    f.observe.mockClear()
    vi.mocked(f.saved.putRecord).mockClear()
    for (let i = 0; i < 5; i++) {
      const snapshot = await f.service.snapshot('root')
      expect(snapshot).toBe(initial)
      expect(f.service.encode(snapshot)).toBe(encoded)
      await f.service.summary('root')
    }
    expect(f.probes).not.toHaveBeenCalled()
    expect(f.observe).not.toHaveBeenCalled()
    expect(f.saved.putRecord).not.toHaveBeenCalled()
  })
  it('cached nonresident sessions use cheap revision metadata instead of re-observing unchanged logs', async () => {
    const f = await fixture()
    f.cold()
    await f.service.prepare('root', { enrichNew: true })
    await f.service.flush('root')
    f.observe.mockClear()
    f.probes.mockClear()
    f.advance(6000)
    await f.service.prepare('root', { summaryOnly: true })
    for (let i = 0; i < 3; i++) await f.service.snapshot('root')
    expect(f.observe).not.toHaveBeenCalled()
    expect(f.probes).not.toHaveBeenCalled()
  })
  it('refreshes checkout status every pass but re-resolves identity only on its slow gate', async () => {
    // Identity costs three Git calls against one `git status`, and it only changes when the
    // checkout is replaced or moved, so a steady-state refresh must not pay for it again.
    // The default fixture resolves a checkout, which is what the identity branch needs.
    const f = await fixture(readEvents('/repo/file'))
    await f.service.prepare('root', { enrichNew: true, refreshGit: true })
    expect((await f.service.snapshot('root')).agents[0]?.directories.length).toBeGreaterThan(0)
    // First pass resolves identity; the next one is the steady state.
    f.advance(6000)
    await f.service.snapshot('root', { refreshGit: true })
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    f.probes.mockClear()
    // A renewal only re-probes once the reading is older than the renew threshold.
    f.advance(CHECKOUT_STATUS_TTL_MS / 3 + 1_000)
    await f.service.snapshot('root', { refreshGit: true })
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    const calls = f.probes.mock.calls.map(([argv]) => (argv as string[]).join(' '))
    const status = calls.filter((line) => line.includes('status'))
    const identity = calls.filter((line) => !line.includes('status'))
    expect(status.length).toBeGreaterThan(0)
    expect(identity).toEqual([])
  })
  it('Git freshness expiry marks the reading stale and never starts a read-side probe', async () => {
    const f = await fixture([])
    await f.service.prepare('root', { refreshGit: true })
    const before = await f.service.snapshot('root')
    expect(before.gitStatus?.['/repo']?.state).toBe('clean')
    expect(before.gitStatus?.['/repo']?.stale).toBeUndefined()
    f.advance(CHECKOUT_STATUS_TTL_MS + 1_000)
    f.probes.mockClear()
    const after = await f.service.snapshot('root')
    // The reading survives so the badge never blanks, but it now says it is earlier.
    expect(after.gitStatus?.['/repo']?.state).toBe('clean')
    expect(after.gitStatus?.['/repo']?.stale).toBe(true)
    expect(after.revision).not.toBe(before.revision)
    expect(f.probes).not.toHaveBeenCalled()
  })
  it('a thousand generic source events cause no identity work and explicit flush saves only the latest raw cut', async () => {
    const f = await fixture([])
    await f.service.prepare('root')
    await f.service.flush('root')
    f.probes.mockClear()
    vi.mocked(f.saved.putRecord).mockClear()
    for (let i = 0; i < 1000; i++) f.emit('assistant/message', { private: 'not indexed' })
    const snapshot = await f.service.snapshot('root')
    expect(snapshot.agents[0]?.lastActivityTime).toBe(999)
    expect(f.saved.putRecord).not.toHaveBeenCalled()
    expect(f.probes).not.toHaveBeenCalled()
    await f.service.flush('root')
    expect(f.saved.putRecord).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(await f.saved.loadAll())).not.toContain('not indexed')
  })
  it('source IO failure and recovery invalidate ready/error without rewriting the directory identity', async () => {
    const f = await fixture()
    f.cold()
    await f.service.prepare('root')
    const before = await f.service.summary('root')
    f.failure(true)
    f.advance(6000)
    await f.service.prepare('root', { summaryOnly: true })
    const failed = await f.service.summary('root')
    expect(failed.state).toBe('unavailable')
    expect(failed.revision).not.toBe(before.revision)
    f.failure(false)
    f.advance(6000)
    await f.service.prepare('root', { summaryOnly: true })
    expect((await f.service.summary('root')).state).toBe('ready')
  })
  it('rejects a shorter/replaced source instead of merging its events with old written facts', async () => {
    const f = await fixture()
    await f.service.prepare('root')
    await f.service.flush('root')
    f.cold()
    f.events.splice(0)
    f.replace()
    f.advance(6000)
    await expect(f.service.prepare('root')).rejects.toThrow('Source identity changed')
    await expect(f.service.snapshot('root')).rejects.toThrow('Source identity conflict')
    expect(f.saved.deleteRecord).not.toHaveBeenCalled()
  })
  it('missing stat that races a live reattachment cannot delete the newly live index', async () => {
    const f = await fixture()
    f.cold()
    await f.service.prepare('root')
    f.advance(6000)
    let done!: (value: undefined) => void
    f.stat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve as typeof done
        }),
    )
    const prepare = f.service.prepare('root')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    f.attach()
    f.emit('assistant/message', {})
    done(undefined)
    await prepare
    expect(f.saved.deleteRecord).not.toHaveBeenCalled()
    expect(await f.service.snapshot('root')).toBeDefined()
  })
  it('live callbacks and cached hydration reject a same-id replaced header before mixing facts', async () => {
    const f = await fixture()
    await f.service.prepare('root')
    await f.service.flush('root')
    Object.assign(f.session.header, { createdAt: 999 })
    f.emit('assistant/message', { private: 'must not be merged' })
    await expect(f.service.prepare('root')).rejects.toThrow('Source identity conflict')
    await expect(f.service.snapshot('root')).rejects.toThrow('Source identity conflict')
    expect(JSON.stringify(await f.saved.loadAll())).not.toContain('must not be merged')
  })
  it('cold children refresh independently of the lightweight summary freshness clock', async () => {
    const f = await fixture([
      {
        seq: 0,
        time: 0,
        type: 'subagent/catalog',
        data: { version: 3, mode: 'continuable', childId: 'child', label: 'child' },
      },
    ])
    const childEvents: SourceEvent[] = [{ seq: 0, time: 1, type: 'assistant/message', data: {} }]
    const childHeader = { id: 'child', cwd: '/repo', createdAt: 2 }
    f.ctx.set('sessions', { get: (id: string) => (id === 'root' ? f.session : undefined) })
    f.ctx.set('sessionPersistence', {
      identity: Symbol('family'),
      stat: async (id: string) =>
        id === 'child'
          ? { header: childHeader, revision: 'child:' + childEvents.length, eventCount: childEvents.length }
          : await f.stat(),
    })
    f.observe.mockImplementation(async (id?: unknown) =>
      id === 'child'
        ? {
            header: childHeader as typeof f.session.header,
            cursor: childEvents.length - 1,
            inheritedEventCount: 0,
            events: [...childEvents],
            [Symbol.dispose]() {},
          }
        : {
            header: f.session.header,
            cursor: f.events.length - 1,
            inheritedEventCount: 0,
            events: [...f.events],
            [Symbol.dispose]() {},
          },
    )
    await f.service.prepare('root')
    const before = await f.service.snapshot('root')
    childEvents.push({ seq: 1, time: 999, type: 'assistant/message', data: {} })
    f.advance(6000)
    await f.service.prepare('root', { summaryOnly: true })
    await f.service.snapshot('root', { refreshGit: true })
    await f.service.prepare('root')
    const after = await f.service.snapshot('root')
    expect(after.agents.find((agent) => agent.sessionId === 'child')?.lastActivityTime).toBe(999)
    expect(after.revision).not.toBe(before.revision)
  })
  it('restored raw cut ahead of saved view is rebuilt from saved bindings without new Git', async () => {
    const f = await fixture(readEvents('/repo/file'))
    await f.service.prepare('root', { enrichNew: true })
    await f.service.flush('root')
    const loaded = await f.saved.loadAll(),
      record = structuredClone(
        Object.values(loaded.tables.sessions!)[0],
      ) as import('../../src/directory-activity/store.ts').StoredActivity
    record.state.throughSeq = 2
    record.state.sourceThroughSeq = 2
    record.state.facts.push({
      key: 'call:extra',
      sourceSeq: 2,
      time: 2,
      status: 'confirmed',
      incompleteShell: false,
      paths: [{ path: '/repo/extra/file', inputPath: '/repo/extra/file', evidence: 'file-path' }],
    })
    record.state.resolutions ??= {}
    record.state.resolutions[JSON.stringify(['call:extra', '/repo/extra/file'])] = {
      path: '/repo/extra/file',
      inputPath: '/repo/extra/file',
      resolved: true,
      presence: 'present',
      checkout: {
        id: 'extra',
        repositoryId: 'extra-git',
        repo: 'extra',
        branch: 'main',
        kind: 'worktree',
        path: '/repo/extra',
        presence: 'present',
      },
    }
    record.materializedThroughSeq = 1
    await f.saved.putRecord('sessions', 'legacy', record)
    f.events.push({ seq: 2, time: 2, type: 'assistant/message', data: {} })
    const restored = await fixture(f.events, f.saved)
    await restored.service.prepare('root')
    const snapshot = await restored.service.snapshot('root')
    expect(snapshot.agents[0]?.directories.some((dir) => dir.path === '/repo/extra')).toBe(true)
    expect(snapshot.agents[0]?.coverage.throughSeq).toBe(2)
    expect(restored.probes).not.toHaveBeenCalled()
  })
  it('raw write before identity confirmation survives a crash as unknown, not a write in a replacement repo', async () => {
    const saved = memory(),
      store = new ActivityStore(saved)
    await store.load()
    const state = initialActivity({
      sessionId: 'root',
      workspaceRoot: '/repo',
      inheritedEventCount: 0,
      sourceThroughSeq: 1,
      events: [],
    })
    state.throughSeq = 1
    state.facts.push({
      key: 'call:old-write',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed',
      incompleteShell: false,
      paths: [{ path: '/repo/file', inputPath: '/repo/file', evidence: 'file-path', written: true, writtenAt: 1000 }],
    })
    await store.put({ schemaVersion: 1, state, materializedThroughSeq: -1 })
    const f = await fixture(
      [
        {
          seq: 0,
          time: 0,
          type: 'tool/call',
          data: { callId: 'old-write', name: 'write', arguments: '{"file_path":"/repo/file"}' },
        },
        {
          seq: 1,
          time: 1000,
          type: 'tool/result',
          data: { message: { toolCallId: 'old-write' }, meta: { path: '/repo/file', operation: 'create' } },
        },
      ],
      saved,
    )
    f.replace()
    await f.service.prepare('root', { enrichNew: true })
    expect((await f.service.snapshot('root')).agents[0]?.directories.some((dir) => dir.written)).toBe(false)
    const persisted = JSON.stringify(await saved.loadAll())
    expect(persisted).toContain('writtenAt')
    expect(persisted).toContain('1000')
  })
  it('failed raw durability does not publish a newer stored checkpoint', async () => {
    const f = await fixture([])
    await f.service.prepare('root')
    await f.service.flush('root')
    const old = await f.saved.loadAll()
    vi.mocked(f.saved.putRecord).mockRejectedValueOnce(Error('medium failure'))
    f.emit('assistant/message', {})
    await expect(f.service.flush('root')).rejects.toThrow('Derived history')
    expect(await f.saved.loadAll()).toEqual(old)
    await f.service.flush('root')
    expect(await f.saved.loadAll()).not.toEqual(old)
  })
})
