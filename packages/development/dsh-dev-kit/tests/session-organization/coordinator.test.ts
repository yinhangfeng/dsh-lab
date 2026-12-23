import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { prepareSession } from './session-fixture.ts'
import {
  isAgentLoopRequest,
  markAgentLoopRequest,
  type ConfigureCall,
  type GenerateOptions,
  type LlmCallConfig,
  type PreparedLlmCall,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type {
  SessionTitleProvider,
  SessionTitleProviderRequest,
  SessionTitleSnapshot,
  SessionTitleUserMessage,
} from '@deepseek-ai/dsh-session-title'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOrganizationCoordinator,
  OrganizationCoordinatorError,
  type OrganizationCoordinatorConfig,
  type OrganizationCoordinatorOptions,
} from '../../src/session-organization/coordinator.js'
import { OrganizationStore } from '../../src/session-organization/store.js'
import type { OrganizationAcceptanceAuditRecord } from '../../src/session-organization/automatic.js'
import type {
  OrganizationPreparedRequestAudit,
  OrganizationRequestTerminalAudit,
} from '../../src/session-organization/execution.js'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
const flushMicrotasks = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}
const human = (text: string, id = 'message'): UserMessage => ({
  id: id as UserMessage['id'],
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})
function memory(): KvUnit {
  const rows = new Map<string, unknown>()
  return {
    loadAll: vi.fn(async () => ({ tables: { workspaces: Object.fromEntries(rows) }, global: null })),
    putRecord: vi.fn(async (_table, key, value) => {
      rows.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (_table, key) => {
      rows.delete(key)
    }),
    deleteRecords: vi.fn(async (_table, keys) => {
      for (const key of keys) rows.delete(key)
    }),
    setGlobal: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

/** Fake Native caller only: real Context/SessionStore own the actual append feed. */
class FakeNativeTitleService {
  readonly requests: SessionTitleProviderRequest[] = []
  readonly failures: unknown[] = []
  readonly active = new Set<Promise<unknown>>()
  readonly titles = new WeakMap<Session, SessionTitleSnapshot>()
  readonly messages = new WeakMap<Session, SessionTitleUserMessage[]>()
  readonly pending = new WeakSet<Session>()
  readonly waits = new WeakMap<Session, AbortController>()
  provider: SessionTitleProvider | undefined
  readonly register = vi.fn((provider: SessionTitleProvider) => {
    this.provider = provider
  })
  readonly get = vi.fn((session: Session) => this.titles.get(session))
  constructor(
    readonly ctx: Context,
    readonly sessions: SessionStore,
  ) {
    ctx.on('session/event', (session, event) => {
      if ((event.type as string) === 'session/title') {
        const value = event.data as SessionTitleSnapshot
        this.titles.set(session, { ...value, eventSeq: event.seq, updatedAt: event.time })
      }
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        const text = event.data.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n')
        if (!text.trim()) return
        const messages = this.messages.get(session) ?? []
        messages.push({ seq: event.seq, text })
        this.messages.set(session, messages)
        if (this.get(session)?.source.kind === 'user') return
        this.waits.get(session)?.abort()
        this.pending.add(session)
        queueMicrotask(() => {
          if (this.get(session) === undefined)
            session.append('session/title', {
              title: text.slice(0, 30),
              messageSeqs: [event.seq],
              source: { kind: 'fallback' },
            })
        })
      }
      if (event.type === 'request/header' && this.pending.has(session)) this.schedule(session)
    })
    ctx.on('llm/stream', (options, next) => {
      if (options.sessionId && isAgentLoopRequest(options)) {
        const session = sessions.get(options.sessionId)
        if (session && this.pending.has(session)) this.schedule(session)
      }
      return next()
    })
  }
  pin(session: Session, title = 'User pinned title'): void {
    session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
    this.waits.get(session)?.abort()
    this.pending.delete(session)
  }
  private schedule(session: Session): void {
    this.pending.delete(session)
    queueMicrotask(() => {
      const controller = new AbortController()
      this.waits.set(session, controller)
      const config = session.requestHeader()?.config
      const currentTitle = this.get(session)
      if (!this.provider || currentTitle?.source.kind === 'user') return
      const request: SessionTitleProviderRequest = {
        session,
        messages: [...(this.messages.get(session) ?? [])],
        signal: controller.signal,
        ...(config ? { route: { provider: config.provider, model: config.model } } : {}),
        ...(currentTitle ? { currentTitle } : {}),
      }
      this.requests.push(request)
      const work = this.provider
        .generate(request)
        .then((result) => {
          const route = session.requestHeader()?.config
          if (
            controller.signal.aborted ||
            this.sessions.get(session.id) !== session ||
            this.get(session)?.source.kind === 'user' ||
            route?.provider !== config?.provider ||
            route?.model !== config?.model
          )
            return
          session.append('session/title', {
            title: result.title,
            messageSeqs: [...result.messageSeqs],
            source: { kind: 'provider', provider: this.provider!.id, ...(result.model ? { model: result.model } : {}) },
          })
        })
        .catch((error) => {
          this.failures.push(error)
        })
      this.active.add(work)
      void work.then(() => this.active.delete(work))
    })
  }
  async drain(): Promise<void> {
    await flushMicrotasks()
    while (this.active.size) await Promise.all(this.active)
  }
}
interface FakeCall {
  readonly options: GenerateOptions
  readonly reply: ReturnType<typeof deferred<string>>
}
async function fixture(
  changes: Partial<OrganizationCoordinatorConfig> = {},
  withRoute = true,
  register = true,
  options: Partial<OrganizationCoordinatorOptions> = {},
) {
  const ctx = new Context()
  // The store and the projection registry both build on `sessionData`; without that provider the
  // Sessions are detached from the ctx event bus and nothing observes their appends.
  await ctx.plugin(PersistedSessionDataService)
  const sessions = new SessionStore(ctx)
  const prepared: OrganizationPreparedRequestAudit[] = [],
    terminals: OrganizationRequestTerminalAudit[] = []
  const outcomes: OrganizationAcceptanceAuditRecord[] = [],
    calls: FakeCall[] = []
  const waiters: Array<{ count: number; resolve: () => void }> = []
  const callAt = async (count = 1): Promise<FakeCall> => {
    if (calls.length < count)
      await new Promise<void>((resolve) => {
        waiters.push({ count, resolve })
      })
    return calls[count - 1]!
  }
  const stream = vi.fn((options: GenerateOptions) => {
    // This is not a model call: the entire output is explicitly supplied by each test.
    expect(isAgentLoopRequest(options)).toBe(false)
    const call = { options, reply: deferred<string>() }
    calls.push(call)
    for (const waiter of waiters) if (waiter.count <= calls.length) waiter.resolve()
    return (async function* (): AsyncIterable<StreamChunk> {
      const output = await call.reply.promise
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })
  const prepareCall = vi.fn(
    async (config: LlmCallConfig, _signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall> => ({
      config: { ...config, ...configure?.(config, { provider: config.provider, id: config.model, name: 'Fake' }) },
      adapterDefaults: {},
      retryPolicy: {
        mode: 'normal',
        maxRetries: 0,
        retryableCodes: [],
        initialDelayMs: 1,
        maxDelayMs: 1,
        jitterRatio: 0,
      },
      stream,
    }),
  )
  const unit = memory()
  let mint = 0
  const store = new OrganizationStore(unit, { mintId: () => `id-${++mint}`, now: () => 100 })
  await store.load()
  await store.mutate({
    action: 'create',
    requestId: 'create',
    workspaceId: 'ws',
    draft: { name: 'Task set', description: 'Workspace task, spanning repositories' },
    expectedRosterRevision: 0,
  })
  const group = store.snapshot('ws').taskSets[0]!
  const native = new FakeNativeTitleService(ctx, sessions)
  let sessionIds: readonly SessionId[] = []
  const workspace = {
    id: 'ws',
    get sessionIds() {
      return sessionIds
    },
  }
  let archivedSessionIds: readonly SessionId[] = []
  const workspaceRegistry = {
    get: vi.fn((id: string) => (id === 'ws' ? workspace : undefined)),
    list: vi.fn(() => [workspace]),
    get archivedSessionIds() {
      return archivedSessionIds
    },
  }
  let config: OrganizationCoordinatorConfig = {
    enabled: true,
    allowCreate: false,
    titleMaxLength: 80,
    maxInputBytes: 32768,
    maxOutputBytes: 16384,
    maxOutputTokens: 300,
    timeoutMs: 10000,
    ...changes,
  }
  const audit = {
    persistPreparedRequest: vi.fn(async (value: OrganizationPreparedRequestAudit) => {
      prepared.push(value)
    }),
    persistTerminal: vi.fn(async (value: OrganizationRequestTerminalAudit) => {
      terminals.push(value)
    }),
    persistOutcome: vi.fn(async (value: OrganizationAcceptanceAuditRecord) => {
      outcomes.push(value)
    }),
  }
  const report = vi.fn()
  const deps = {
    sessions,
    sessionTitle: native,
    llm: { prepareCall },
    store,
    workspaceRegistry: workspaceRegistry as unknown as Context['workspaceRegistry'],
    executionAudit: audit,
    acceptanceAudit: audit,
  }
  const coordinator = createOrganizationCoordinator(deps, {
    config: () => config,
    on: ctx.on.bind(ctx),
    // Mirror the Host: a registered provider schedules ordinary prompts itself.
    nativeScheduling: () => native.provider !== undefined,
    report,
    ...options,
  })
  coordinator.start()
  expect(native.register).not.toHaveBeenCalled()
  if (register) native.register(coordinator.provider) // Parent composition, never the coordinator itself.
  const session = prepareSession(sessions, ctx.sessionData, 's', { cwd: '/workspace/repo-one' }, [], false)
  const detach = sessions.enter(session)
  sessions.announce(session)
  sessionIds = [session.id]
  const route = (provider = 'main', model = 'large', owner = session) =>
    owner.append('request/header', {
      reason: 'initial',
      header: { config: { provider, model } },
    })
  if (withRoute) route()
  const send = (text = 'Implement Workspace task', owner = session) =>
    owner.append('user/message', human(text), { surfaceOp: 'append' })
  const primary = (owner = session) => {
    const options = markAgentLoopRequest({ provider: 'main', model: 'large', sessionId: owner.id, messages: [] })
    const original = (async function* (): AsyncIterable<StreamChunk> {})()
    const next = vi.fn(() => original)
    const result = ctx.waterfall('llm/stream', options, next)
    expect(result).toBe(original)
    expect(next).toHaveBeenCalledTimes(1)
  }
  const output = (title: unknown = 'Unified title', classification: unknown = { kind: 'existing', id: group.id }) =>
    JSON.stringify({ title, classification, reason: 'Same Workspace task' })
  cleanups.push(async () => {
    for (const call of calls) call.reply.resolve(output())
    await coordinator.dispose()
    await native.drain()
    await store.close()
    detach()
    await ctx.fiber.dispose()
  })
  return {
    ctx,
    sessions,
    session,
    native,
    store,
    unit,
    group,
    coordinator,
    audit,
    report,
    calls,
    callAt,
    prepared,
    terminals,
    outcomes,
    workspaceRegistry,
    deps,
    stream,
    prepareCall,
    send,
    route,
    primary,
    output,
    detach,
    changeConfig: (value: Partial<OrganizationCoordinatorConfig>) => {
      config = { ...config, ...value }
    },
    membership: (ids: readonly SessionId[]) => {
      sessionIds = ids
    },
    archivedSessions: (ids: readonly SessionId[]) => {
      archivedSessionIds = ids
    },
  }
}

async function generate(
  f: Awaited<ReturnType<typeof fixture>>,
  owner = f.session,
  extra: Partial<SessionTitleProviderRequest> = {},
) {
  const request: SessionTitleProviderRequest = {
    session: owner,
    messages: f.native.messages.get(owner) ?? [],
    currentTitle: f.native.get(owner)!,
    route: { provider: 'main', model: 'large' },
    signal: new AbortController().signal,
    ...extra,
  }
  return f.coordinator.provider.generate(request)
}

describe('workspace classification off and independent Native titles', () => {
  const toggle = (f: Awaited<ReturnType<typeof fixture>>, enabled: boolean, requestId = enabled ? 'on' : 'off') =>
    f.store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId,
      enabled,
      expectedRevision: f.store.snapshot('ws').revision,
    })

  it('runs one title-only request while off, then classifies once re-enabled', async () => {
    const f = await fixture({ allowCreate: true })
    await toggle(f, false)
    const puts = vi.mocked(f.unit.putRecord).mock.calls.length
    const ensure = vi.spyOn(f.store, 'ensureTaskSet'),
      assign = vi.spyOn(f.store, 'assignAutomatic')
    f.send()
    f.primary()
    const call = await f.callAt()
    const input = JSON.parse((call.options.messages[0]!.content[0] as { text: string }).text)
    expect(input).not.toHaveProperty('taxonomy')
    expect(input).not.toHaveProperty('currentAssignment')
    expect(call.options.system).not.toContain('"classification":')
    call.reply.resolve('{"title":"Native title without classification"}')
    await f.native.drain()
    expect(f.native.get(f.session)).toMatchObject({
      title: 'Native title without classification',
      source: { kind: 'provider' },
    })
    expect(ensure).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
    expect(f.outcomes).toHaveLength(0)
    expect(f.store.snapshot('ws').taskSets).toEqual([f.group])
    expect(f.unit.putRecord).toHaveBeenCalledTimes(puts)
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(await f.coordinator.classifySession(f.session)).toEqual({ status: 'skipped', reason: 'stale' })
    await toggle(f, true)
    const reclassify = f.coordinator.classifySession(f.session)
    const second = await f.callAt(2)
    second.reply.resolve(f.output())
    expect(await reclassify).toMatchObject({ status: 'applied' })
    expect(f.stream).toHaveBeenCalledTimes(2)
  })

  it('files a fork under the category its numbered title points at, without a model call', async () => {
    const f = await fixture()
    await f.store.mutate({
      action: 'move',
      requestId: 'parent-category',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    f.session.append('session/title', {
      title: 'Workspace task',
      messageSeqs: [SessionSeq(1)],
      source: { kind: 'user' },
    })
    // A seeded Session needs an explicit seed; the fork lookup only reads the header.
    const child = prepareSession(
      f.sessions,
      f.ctx.sessionData,
      'fork',
      { cwd: '/workspace/repo-one', isSeeded: true },
      [],
    )
    f.membership([f.session.id, child.id])
    child.append('session/title', {
      title: 'Workspace task (1)',
      messageSeqs: [SessionSeq(1)],
      source: { kind: 'user' },
    })
    await flushMicrotasks()
    // The fork inherits the source's category and is settled, so nothing asks the model.
    expect(f.store.assignment('ws', 'fork')).toMatchObject({ taskSetId: f.group.id })
    expect(f.stream).not.toHaveBeenCalled()
  })

  it('leaves an archived Session out of automatic grouping and out of an explicit reclassify', async () => {
    const f = await fixture()
    f.archivedSessions([f.session.id])
    f.send()
    f.primary()
    const call = await f.callAt()
    const input = JSON.parse((call.options.messages[0]!.content[0] as { text: string }).text)
    expect(input).not.toHaveProperty('taxonomy')
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'skipped' })
    expect(f.store.assignment('ws', 's')).toBeUndefined()
  })

  it('ignores side conversations for automatic grouping and explicit reclassify', async () => {
    const f = await fixture()
    const side = prepareSession(
      f.sessions,
      f.ctx.sessionData,
      'side',
      { cwd: '/workspace/repo-one', origin: 'side', parentSession: f.session.id },
      [],
      false,
    )
    const detachSide = f.sessions.enter(side)
    f.sessions.announce(side)
    f.membership([f.session.id, side.id])
    try {
      f.route('main', 'large', side)
      f.send('side question', side)
      f.primary(side)
      const call = await f.callAt()
      const input = JSON.parse((call.options.messages[0]!.content[0] as { text: string }).text)
      expect(input).not.toHaveProperty('taxonomy')
      expect(input).not.toHaveProperty('currentAssignment')
      call.reply.resolve(f.output('Side title'))
      await f.native.drain()
      expect(f.store.assignment('ws', 'side')).toBeUndefined()
      expect(await f.coordinator.classifySession(side)).toEqual({ status: 'skipped', reason: 'keep' })
      expect(f.store.assignment('ws', 'side')).toBeUndefined()
    } finally {
      detachSide()
    }
  })

  it('pinned title plus workspace off does no auxiliary model work and preserves the pin', async () => {
    const f = await fixture({ allowCreate: true })
    await toggle(f, false)
    f.native.pin(f.session)
    f.send()
    f.primary()
    await flushMicrotasks()
    expect(f.prepareCall).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.native.requests).toHaveLength(0)
    expect(await f.coordinator.classifySession(f.session)).toEqual({ status: 'skipped', reason: 'stale' })
    await expect(generate(f)).rejects.toMatchObject({ code: 'disabled' })
    expect(f.prepareCall).not.toHaveBeenCalled()
    expect(f.native.get(f.session)).toMatchObject({ title: 'User pinned title', source: { kind: 'user' } })
  })

  it('workspace off fences an already dispatched create outcome without cancelling the shared Native title', async () => {
    const f = await fixture({ allowCreate: true })
    f.send()
    f.primary()
    const call = await f.callAt()
    const group = f.coordinator.classifySession(f.session)
    await toggle(f, false)
    const puts = vi.mocked(f.unit.putRecord).mock.calls.length
    expect(call.options.signal?.aborted).toBe(false)
    call.reply.resolve(f.output('Accepted late title', { kind: 'create', name: 'No new group', description: '' }))
    await f.native.drain()
    expect(await group).toEqual({ status: 'skipped', reason: 'stale' })
    expect(f.native.get(f.session)).toMatchObject({ title: 'Accepted late title', source: { kind: 'provider' } })
    expect(f.store.snapshot('ws').taskSets).toEqual([f.group])
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(f.unit.putRecord).toHaveBeenCalledTimes(puts)
  })
})

describe('Unified live coordinator, real MemoryStore and Context append feed; no model consumption', () => {
  it('exports one exact provider; ordinary human + primary request starts one executor with independent title/group', async () => {
    const f = await fixture()
    expect(f.coordinator.provider).toMatchObject({ id: 'dev-kit-session-organization', automatic: 'all-prompts' })
    f.send()
    expect(f.prepareCall).not.toHaveBeenCalled() // no synchronous/reentrant dispatch from postcommit listener
    f.primary()
    const call = await f.callAt()
    const groupWait = f.coordinator.classifySession(f.session)
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(await groupWait).toMatchObject({ status: 'applied', assignment: { taskSetId: f.group.id } })
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.native.requests).toHaveLength(1)
    expect(f.native.get(f.session)).toMatchObject({
      title: 'Unified title',
      source: {
        kind: 'provider',
        provider: 'dev-kit-session-organization',
        model: { provider: 'main', model: 'large' },
      },
    })
    expect(f.store.assignment('ws', 's')).toMatchObject({ source: 'automatic', inputSeq: 1 })
    expect(f.prepared).toHaveLength(1)
    expect(f.terminals).toHaveLength(1)
    expect(f.outcomes).toHaveLength(1)
  })

  it('user pin aborts only the Native waiter while the same group consumer finishes', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    const call = await f.callAt()
    const nativeSignal = f.native.requests[0]!.signal
    f.native.pin(f.session)
    expect(nativeSignal.aborted).toBe(true)
    expect(call.options.signal?.aborted).toBe(false)
    await flushMicrotasks()
    expect(f.stream).toHaveBeenCalledTimes(1)
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.native.get(f.session)).toMatchObject({ title: 'User pinned title', source: { kind: 'user' } })
    expect(f.store.assignment('ws', 's')?.taskSetId).toBe(f.group.id)
  })

  it('pinned title + new eligible human still groups, never invokes a Native title request or overwrites the pin', async () => {
    const f = await fixture()
    f.native.pin(f.session)
    f.send('Work in repo two on the same task')
    expect(f.stream).not.toHaveBeenCalled()
    const call = await f.callAt()
    expect(f.native.requests).toHaveLength(0)
    expect(
      JSON.parse(
        f.prepared[0]!.messages[0]!.content[0]!.type === 'text'
          ? (f.prepared[0]!.messages[0]!.content[0] as { text: string }).text
          : '{}',
      ).titleWanted,
    ).toBe(true)
    call.reply.resolve(f.output())
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.native.get(f.session)?.title).toBe('User pinned title')
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('a category-created manual placement allows naming but never automatic regrouping', async () => {
    const f = await fixture({ allowCreate: true })
    await f.store.mutate({
      action: 'move',
      requestId: 'category-create',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    const ensure = vi.spyOn(f.store, 'ensureTaskSet')
    const assign = vi.spyOn(f.store, 'assignAutomatic')
    f.send('The first message may describe a completely different task')
    f.primary()
    const call = await f.callAt()
    const input = JSON.parse((call.options.messages[0]!.content[0] as { text: string }).text)
    expect(input).not.toHaveProperty('taxonomy')
    expect(input).not.toHaveProperty('currentAssignment')
    expect(call.options.system).not.toContain('"classification":')
    call.reply.resolve('{"title":"Named without regrouping"}')
    await f.native.drain()
    expect(ensure).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
    expect(f.store.assignment('ws', 's')).toMatchObject({ taskSetId: f.group.id, source: 'manual', revision: 1 })
    f.native.pin(f.session)
    f.send('Another unrelated prompt')
    await flushMicrotasks()
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('a manual category choice wins over a model result already in flight', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    const call = await f.callAt()
    await f.store.mutate({
      action: 'move',
      requestId: 'category-reuse',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    call.reply.resolve(f.output('Keep naming', { kind: 'unclassified' }))
    await f.native.drain()
    expect(f.store.assignment('ws', 's')).toMatchObject({ taskSetId: f.group.id, source: 'manual', revision: 1 })
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'skipped', reason: 'stale' })
  })

  it('a manual Uncategorized placement still groups automatically without blocking a valid Native title', async () => {
    const f = await fixture()
    await f.store.mutate({
      action: 'move',
      requestId: 'manual-null',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    f.send()
    f.primary()
    const call = await f.callAt()
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(f.native.get(f.session)?.title).toBe('Unified title')
    // An unclassified Session stays a candidate; only a named task set settles it.
    expect(f.store.assignment('ws', 's')).toMatchObject({ taskSetId: f.group.id, source: 'automatic' })
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    f.native.pin(f.session)
    f.send('another human')
    await flushMicrotasks()
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('queued manual intent invalidates a stale group even when the manual durable write fails; title remains valid', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    const call = await f.callAt()
    vi.mocked(f.unit.putRecord).mockRejectedValueOnce(new Error('private failure must not escape'))
    await expect(
      f.store.mutate({
        action: 'move',
        requestId: 'failed-null',
        workspaceId: 'ws',
        sessionId: 's',
        taskSetId: null,
        expectedAssignmentRevision: 0,
      }),
    ).rejects.toHaveProperty('code', 'unavailable')
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(f.native.get(f.session)?.title).toBe('Unified title')
  })

  it('roster modification in flight rejects group acceptance but preserves its independently valid title', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    const call = await f.callAt()
    await f.store.mutate({
      action: 'update',
      requestId: 'edit-roster',
      workspaceId: 'ws',
      taskSetId: f.group.id,
      draft: { name: 'User edited taxonomy', description: 'Do not overwrite' },
      expectedRosterRevision: 1,
    })
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(f.native.get(f.session)?.title).toBe('Unified title')
  })

  it('valid title survives invalid classification, and valid classification survives invalid title', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    ;(await f.callAt()).reply.resolve(f.output('Only valid title', { kind: 'existing', id: 'unknown' }))
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({
      status: 'skipped',
      reason: 'invalid-decision',
    })
    expect(f.native.get(f.session)?.title).toBe('Only valid title')
    f.send('Second human topic')
    f.primary()
    ;(await f.callAt(2)).reply.resolve(f.output(null))
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.native.get(f.session)?.title).toBe('Only valid title')
    expect(f.native.failures.at(-1)).toMatchObject({ code: 'invalid-title' })
  })

  it('acceptance-audit failure exposes mayHaveCommitted but cannot hide the valid Native title', async () => {
    const f = await fixture()
    f.audit.persistOutcome.mockRejectedValueOnce(new Error('secret exception'))
    f.send()
    f.primary()
    ;(await f.callAt()).reply.resolve(f.output())
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({
      status: 'failed',
      code: 'audit-failed',
      assignmentMayHaveCommitted: true,
    })
    expect(f.native.get(f.session)?.title).toBe('Unified title')
    expect(f.store.assignment('ws', 's')?.taskSetId).toBe(f.group.id)
  })

  it('off invalidates immediately, drains Interrupted audits, preserves groups and never touches Agent actions', async () => {
    const f = await fixture()
    f.send()
    f.primary()
    const call = await f.callAt()
    const agentActions = { stop: vi.fn(), reset: vi.fn(), append: vi.fn() }
    f.ctx.provide('agents')
    f.ctx.set('agents', agentActions)
    f.changeConfig({ enabled: false })
    let drained = false
    const changing = f.coordinator.changedConfig().then(() => {
      drained = true
    })
    expect(call.options.signal?.aborted).toBe(true)
    await flushMicrotasks()
    expect(drained).toBe(false) // fake adapter ignores abort until its controlled reply is released
    call.reply.resolve(f.output())
    await changing
    expect(f.terminals[0]).toMatchObject({ status: 'cancelled' })
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(f.store.snapshot('ws').taskSets).toHaveLength(1)
    for (const action of Object.values(agentActions)) expect(action).not.toHaveBeenCalled()
    await expect(generate(f)).rejects.toMatchObject({ code: 'disabled' })
    f.send()
    await flushMicrotasks()
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('irrelevant event callbacks preserve state identity and perform zero workspace/header/history reads', async () => {
    const f = await fixture()
    const history = vi.spyOn(f.session, 'snapshotEvents').mockImplementation(() => {
      throw new Error('history read')
    })
    const header = vi.spyOn(f.session, 'requestHeader').mockImplementation(() => {
      throw new Error('header read')
    })
    const initial = f.coordinator.inputFor(f.session)
    const scans = f.workspaceRegistry.list.mock.calls.length
    for (let index = 0; index < 200; index++) f.session.append('step/start', { turn: 1, step: index })
    expect(f.coordinator.inputFor(f.session)).toBe(initial)
    f.session.append(
      'user/message',
      { ...human('not a real human'), source: { kind: 'model', provider: 'x', model: 'x' } },
      { surfaceOp: 'append' },
    )
    expect(f.coordinator.inputFor(f.session)).toBe(initial)
    expect(f.workspaceRegistry.list).toHaveBeenCalledTimes(scans)
    expect(history).not.toHaveBeenCalled()
    expect(header).not.toHaveBeenCalled()
    history.mockRestore()
    header.mockRestore()
  })

  it('canonical Native input reads only first + last six slots and never recasts old context as own human', async () => {
    const f = await fixture({}, true, false)
    // Existing live Session at enable has no owned observer history.
    const owner = prepareSession(f.sessions, f.ctx.sessionData, 'old', { cwd: '/workspace/repo-two' })
    f.membership([f.session.id, owner.id])
    const detached = createOrganizationCoordinator(f.deps, {
      config: () => ({
        enabled: true,
        allowCreate: false,
        titleMaxLength: 80,
        maxInputBytes: 32768,
        maxOutputBytes: 16384,
        maxOutputTokens: 300,
        timeoutMs: 10000,
      }),
    })
    detached.start()
    cleanups.unshift(() => detached.dispose())
    const reads: number[] = []
    const canonical = new Proxy(
      Array.from({ length: 10000 }, (_, index) => ({ seq: SessionSeq(index), text: `old ${index}` })),
      {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads.push(Number(property))
          return Reflect.get(target, property, receiver)
        },
      },
    )
    const generating = detached.provider.generate({
      session: owner,
      messages: canonical,
      currentTitle: {
        title: 'Fallback',
        messageSeqs: [],
        source: { kind: 'fallback' },
        eventSeq: SessionSeq(0),
        updatedAt: 1,
      },
      route: { provider: 'main', model: 'large' },
      signal: new AbortController().signal,
    })
    ;(await f.callAt()).reply.resolve(f.output())
    await generating
    expect(reads).toEqual([0, 9994, 9995, 9996, 9997, 9998, 9999])
    expect(detached.inputFor(owner)?.ownHumanWatermark).toBeNull()
    expect(detached.inputFor(owner)?.truncated).toBe(true)
    expect(f.outcomes).toHaveLength(0)
    expect(f.store.assignment('ws', owner.id)).toBeUndefined()
  })

  it.each(['route', 'config', 'membership', 'dispose'] as const)(
    'a %s lifetime change fences a late response',
    async (kind) => {
      const f = await fixture()
      f.send()
      f.primary()
      const call = await f.callAt()
      let draining: Promise<void> | undefined
      if (kind === 'route') f.route('new-main', 'new-model')
      if (kind === 'config') {
        f.changeConfig({ provider: 'aux', model: 'small' })
        draining = f.coordinator.changedConfig()
      }
      if (kind === 'membership') f.membership([])
      if (kind === 'dispose') f.detach()
      call.reply.resolve(f.output())
      await f.native.drain()
      if (draining) await draining
      expect(f.store.assignment('ws', 's')).toBeUndefined()
      expect(f.native.get(f.session)?.source.kind).not.toBe('provider')
    },
  )

  it('a changed primary route has its own logical-input epoch even when an explicit auxiliary pair is unchanged', async () => {
    const f = await fixture({ provider: 'aux', model: 'small' })
    f.native.pin(f.session)
    f.send()
    const first = await f.callAt()
    f.route('new-primary', 'new-main-model')
    const current = f.coordinator.classifySession(f.session)
    const second = await f.callAt(2)
    expect(first.options.signal?.aborted).toBe(true)
    expect(second.options).toMatchObject({ provider: 'aux', model: 'small' })
    first.reply.resolve(f.output('Old epoch'))
    second.reply.resolve(f.output('Current epoch'))
    expect(await current).toMatchObject({ status: 'applied' })
    expect(f.terminals.some((record) => record.status === 'cancelled')).toBe(true)
    expect(f.outcomes).toHaveLength(1)
    expect(f.native.get(f.session)?.source.kind).toBe('user')
  })

  it('a delayed Native canonical revision cannot dispatch old input under a newer observed watermark', async () => {
    const f = await fixture()
    const first = f.send('First old text')
    await flushMicrotasks()
    const latest = f.send('Latest human text')
    await expect(
      generate(f, f.session, { messages: [{ seq: first.seq, text: 'First old text' }] }),
    ).rejects.toMatchObject({ code: 'stale' })
    expect(f.prepareCall).not.toHaveBeenCalled()
    f.primary()
    ;(await f.callAt()).reply.resolve(f.output())
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.store.assignment('ws', 's')?.inputSeq).toBe(latest.seq)
  })

  it('source replacement + new human supersedes late first reply and only latest input commits', async () => {
    const f = await fixture()
    const old = f.send('First task')
    f.primary()
    const first = await f.callAt()
    const newer = f.session.append('user/message', human('Replacement: second task'), {
      surfaceOp: { op: 'replace', startSeq: old.seq, endSeq: old.seq },
      sourceEventSeqs: [old.seq],
    })
    f.primary()
    const second = await f.callAt(2)
    first.reply.resolve(f.output('Late first'))
    second.reply.resolve(f.output('Current second'))
    await f.native.drain()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.store.assignment('ws', 's')?.inputSeq).toBe(newer.seq)
    expect(f.native.get(f.session)?.title).toBe('Current second')
    expect(f.prepared[1]?.sourceSeqs).toEqual([newer.seq])
    expect(f.terminals[0]?.status).toBe('cancelled')
  })

  it('no logged route fails safely; exact explicit provider+model pair is the only fallback', async () => {
    const missing = await fixture({}, false)
    missing.native.pin(missing.session)
    missing.send()
    await flushMicrotasks()
    expect(await missing.coordinator.classifySession(missing.session)).toEqual({
      status: 'unavailable',
      reason: 'no-route',
    })
    expect(missing.prepareCall).not.toHaveBeenCalled()
    const explicit = await fixture({ provider: 'explicit', model: 'exact' }, false)
    explicit.native.pin(explicit.session)
    explicit.send()
    const call = await explicit.callAt()
    expect(call.options).toMatchObject({ provider: 'explicit', model: 'exact' })
    call.reply.resolve(explicit.output())
    expect(await explicit.coordinator.classifySession(explicit.session)).toMatchObject({ status: 'applied' })
    const partial = await fixture({ provider: 'not-a-pair' }, false)
    partial.native.pin(partial.session)
    partial.send()
    await flushMicrotasks()
    expect((await partial.coordinator.classifySession(partial.session)).status).toBe('unavailable')
    expect(partial.prepareCall).not.toHaveBeenCalled()
  })

  it('creation retains original intent through ensure; title acceptance does not wait for that group write', async () => {
    const f = await fixture({ allowCreate: true })
    f.send()
    f.primary()
    const call = await f.callAt()
    const gate = deferred(),
      entered = deferred()
    const originalPut = vi.mocked(f.unit.putRecord).getMockImplementation()!
    vi.mocked(f.unit.putRecord).mockImplementationOnce(async (...args) => {
      entered.resolve()
      await gate.promise
      await originalPut(...args)
    })
    call.reply.resolve(f.output('Title before group IO', { kind: 'create', name: 'New task', description: '' }))
    await entered.promise
    await f.native.drain()
    expect(f.native.get(f.session)?.title).toBe('Title before group IO')
    const manual = f.store
      .mutate({
        action: 'move',
        requestId: 'manual-during-ensure',
        workspaceId: 'ws',
        sessionId: 's',
        taskSetId: null,
        expectedAssignmentRevision: 0,
      })
      .catch((error) => error)
    vi.mocked(f.unit.putRecord).mockRejectedValueOnce(new Error('manual persistence failed'))
    gate.resolve()
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(await manual).toHaveProperty('code', 'unavailable')
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(f.store.snapshot('ws').taskSets.map((set) => set.name)).toEqual(['Task set', 'New task'])
  })

  it('postcommit callback never appends or dispatches reentrantly, and a bounded queue localizes capacity failures', async () => {
    const f = await fixture({}, true, true, { maxQueuedSessions: 1 })
    const other = prepareSession(f.sessions, f.ctx.sessionData, 'other', { cwd: '/workspace/repo-two' })
    f.membership([f.session.id, other.id])
    f.native.pin(f.session)
    f.native.pin(other)
    let insideAppendFeed = false
    f.ctx.on('session/event', () => {
      insideAppendFeed = true
      expect(f.stream).not.toHaveBeenCalled()
      insideAppendFeed = false
    })
    const write = vi.mocked(f.audit.persistPreparedRequest)
    write.mockImplementationOnce(async (record) => {
      expect(insideAppendFeed).toBe(false)
      f.prepared.push(record)
    })
    f.send('First repo')
    f.send('Second repo', other)
    expect(f.stream).not.toHaveBeenCalled()
    ;(await f.callAt()).reply.resolve(f.output())
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.report).toHaveBeenCalledWith('capacity')
    expect(f.store.assignment('ws', other.id)).toBeUndefined()
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('missing workspace or unknown Native title ownership never invents scope or overwrites a title', async () => {
    const f = await fixture({}, true, false, { nativeScheduling: () => true })
    f.send()
    await flushMicrotasks()
    f.membership([])
    await expect(generate(f)).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.prepareCall).not.toHaveBeenCalled()
    f.membership([f.session.id])
    f.native.titles.delete(f.session)
    const generating = generate(f, f.session, {
      currentTitle: undefined,
    } as unknown as Partial<SessionTitleProviderRequest>)
    ;(await f.callAt()).reply.resolve(f.output())
    await expect(generating).rejects.toMatchObject({ code: 'invalid-title' })
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.native.get(f.session)).toBeUndefined()
  })

  it('config changes between microtasks cancel the old queue without dropping a new eligible generation', async () => {
    const f = await fixture()
    f.native.pin(f.session)
    f.send('Old queued human')
    f.changeConfig({ provider: 'new-config', model: 'exact' })
    const changed = f.coordinator.changedConfig()
    f.send('Fresh human after config')
    await changed
    const call = await f.callAt()
    expect(call.options).toMatchObject({ provider: 'new-config', model: 'exact' })
    call.reply.resolve(f.output())
    expect(await f.coordinator.classifySession(f.session)).toMatchObject({ status: 'applied' })
    expect(f.stream).toHaveBeenCalledTimes(1)
  })

  it('dispose aborts and drains owned execution/waits only, remains idempotent, and leaves title pins intact', async () => {
    const f = await fixture()
    f.native.pin(f.session)
    f.send()
    const call = await f.callAt()
    let finished = false
    const closing = f.coordinator.dispose()
    expect(f.coordinator.dispose()).toBe(closing)
    void closing.then(() => {
      finished = true
    })
    expect(call.options.signal?.aborted).toBe(true)
    await flushMicrotasks()
    expect(finished).toBe(false)
    call.reply.resolve(f.output())
    await closing
    expect(f.native.get(f.session)?.source.kind).toBe('user')
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    f.send('after disposal')
    await flushMicrotasks()
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.terminals[0]?.status).toBe('cancelled')
  })

  it('cancels a published pre-execution job with one undispatched terminal audit, then drains', async () => {
    const f = await fixture({}, true, false, { nativeScheduling: () => true })
    f.send()
    await flushMicrotasks()
    const generating = generate(f)
    f.changeConfig({ enabled: false })
    const changing = f.coordinator.changedConfig()
    await expect(generating).rejects.toMatchObject({ code: 'stale' })
    await changing
    expect(f.prepareCall).not.toHaveBeenCalled()
    expect(f.prepared).toHaveLength(0)
    expect(f.terminals).toHaveLength(1)
    expect(f.terminals[0]).toMatchObject({ status: 'cancelled', stage: 'input', preparedAcknowledged: false })
  })

  it('withdrawn model preparation is a safe item failure, not a process error or a fabricated route', async () => {
    const f = await fixture()
    f.prepareCall.mockRejectedValueOnce(new Error('private provider detail'))
    f.send()
    f.primary()
    await f.native.drain()
    expect(f.native.failures[0]).toMatchObject({ code: 'request-failed' })
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.terminals[0]).toMatchObject({ status: 'failed', stage: 'prepare', preparedAcknowledged: false })
    expect(f.store.assignment('ws', 's')).toBeUndefined()
    expect(String(f.native.failures[0])).not.toContain('private')
  })

  it('prepared audit failure makes no dispatch and remains a safe item-local Native error', async () => {
    const f = await fixture()
    f.audit.persistPreparedRequest.mockRejectedValueOnce(new Error('private audit failure'))
    f.send()
    f.primary()
    await f.native.drain()
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.native.failures[0]).toBeInstanceOf(OrganizationCoordinatorError)
    expect(String(f.native.failures[0])).not.toContain('private')
    expect(f.terminals[0]).toMatchObject({ status: 'failed', stage: 'audit', preparedAcknowledged: false })
  })

  it("missing audit ports fail closed, and same-id different Session objects never accept each other's result", async () => {
    const f = await fixture()
    expect(() =>
      createOrganizationCoordinator(
        { ...f.deps, executionAudit: undefined as never },
        { config: () => ({ enabled: true }) as OrganizationCoordinatorConfig },
      ),
    ).toThrow('unavailable')
    f.send()
    f.primary()
    const call = await f.callAt()
    const replacement = { ...f.session, id: f.session.id } as Session
    vi.spyOn(f.sessions, 'get').mockReturnValue(replacement)
    call.reply.resolve(f.output())
    await f.native.drain()
    expect(f.store.assignment('ws', 's')).toBeUndefined()
  })

  it('self-schedules an eligible Session when another provider owns the title slot', async () => {
    // The slot is taken, so nothing else will call this module: it must dispatch.
    const f = await fixture({}, true, false, { nativeScheduling: () => false })
    f.send('Classify me without the title slot')
    f.primary()
    const call = await f.callAt()
    expect(call.options).toMatchObject({ provider: 'main', model: 'large' })
  })

  it('leaves ordinary scheduling to the native provider while it owns the slot', async () => {
    const f = await fixture({}, true, false, { nativeScheduling: () => true })
    f.send('Native provider will schedule this')
    await flushMicrotasks()
    expect(f.prepareCall).not.toHaveBeenCalled()
  })
})
