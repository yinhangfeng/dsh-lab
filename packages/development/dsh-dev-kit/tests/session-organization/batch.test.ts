import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeSession, makeSessionData } from './session-fixture.ts'
import type { ConfigureCall, GenerateOptions, LlmCallConfig, PreparedLlmCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import type { SessionObservation, SessionObservationOptions } from '@deepseek-ai/dsh-session-query'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import {
  createOrganizationBatchRunner,
  ORGANIZATION_BATCH_READ_METADATA,
  type OrganizationBatchRunnerConfig,
  type OrganizationBatchRunnerDependencies,
} from '../../src/session-organization/batch.js'
import {
  OrganizationAuditStore,
  organizationAuditRecordKey,
  type OrganizationBatchJobRecord,
} from '../../src/session-organization/audit-store.js'
import {
  captureOrganizationBatchPolicy,
  type OrganizationBatchJobDTO,
  type OrganizationBatchModelChoice,
  type OrganizationBatchStartRequest,
} from '../../src/session-organization/batch-types.js'
import { OrganizationStore } from '../../src/session-organization/store.js'

// The coverage step runs the whole suite instrumented and in parallel; on a shared CI runner the
// heaviest files outlive the global bound. This file declares its own budget instead.
vi.setConfig({ testTimeout: 120_000 })

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  vi.restoreAllMocks()
  vi.useRealTimers()
})
function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function medium(tables: readonly string[]) {
  const data = Object.fromEntries(tables.map((table) => [table, new Map<string, unknown>()]))
  const unit = {
    loadAll: vi.fn(async () => ({
      tables: Object.fromEntries(tables.map((table) => [table, Object.fromEntries(data[table]!)])),
      global: null,
    })),
    putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
      data[table]!.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (table: string, key: string) => {
      data[table]!.delete(key)
    }),
    deleteRecords: vi.fn(async () => {}),
    setGlobal: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } satisfies KvUnit
  return { data, unit }
}
function event(type: string, seq: number, data: unknown, extra: Record<string, unknown> = {}): SessionEvent {
  return { type, seq, time: seq, data, ...extra } as SessionEvent
}
function human(seq: number, text = 'Repair authentication', source = 'user'): SessionEvent {
  return event(
    'user/message',
    seq,
    { role: 'user', id: `message-${seq}`, source: { kind: source }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  )
}
function header(sessionId: string, cwd = `/repo/${sessionId}`, isSeeded = false): SessionHeader {
  return { id: SessionId(sessionId), version: 4, createdAt: 1, isSeeded, cwd }
}
function log(provider = 'provider', model = 'model'): SessionEvent[] {
  return [event('request/header', 0, { header: { config: { provider, model } }, reason: 'initial' }), human(1)]
}
const start = (requestId = 'start', allowCreate = false): OrganizationBatchStartRequest => ({
  action: 'batch-start',
  requestId,
  workspaceId: 'ws',
  allowCreate,
})
const baseConfig: OrganizationBatchRunnerConfig = {
  enabled: true,
  allowCreate: false,
  maxInputBytes: 32768,
  maxOutputBytes: 16384,
  maxOutputTokens: 1000,
  timeoutMs: 10000,
}
interface Source {
  header: SessionHeader
  events: SessionEvent[]
  revision?: string
  inherited?: number
  live?: boolean
  broken?: boolean
}
interface SetupOptions {
  readonly ids?: readonly string[]
  readonly config?: Partial<OrganizationBatchRunnerConfig>
  readonly workerConcurrency?: number
  readonly now?: () => number
}
async function setup(options: SetupOptions = {}) {
  const ids = [...(options.ids ?? ['a', 'b'])]
  const organization = medium(['workspaces']),
    storage = medium(['requests', 'jobs'])
  const store = new OrganizationStore(organization.unit)
  await store.load()
  await store.mutate({
    action: 'create',
    requestId: 'group',
    workspaceId: 'ws',
    draft: { name: 'Auth', description: 'Login and authorization work' },
    expectedRosterRevision: 0,
  })
  const group = store.snapshot('ws').taskSets[0]!
  const waiting = new Map<string, Array<(job: OrganizationBatchJobDTO) => void>>()
  const audit = new OrganizationAuditStore(storage.unit, {
    onChange: (change) => {
      if (change.kind === 'job' && change.job.state !== 'running') {
        for (const resolve of waiting.get(change.job.jobId) ?? []) resolve(change.job)
        waiting.delete(change.job.jobId)
      }
    },
  })
  await audit.load()
  const sources = new Map<string, Source>(
    ids.map((id) => [id, { header: header(id), events: log(), revision: `revision-${id}` }]),
  )
  const live = new Map<string, Session>(),
    listeners = new Map<string, Array<(session: Session) => void>>()
  const members = new Map([
    ['ws', ids],
    ['other', ['outside']],
  ])
  const workspaceRegistry = {
    get: vi.fn((id: string) => (members.has(id) ? { sessionIds: members.get(id)! } : undefined)),
  }
  const leases: Array<{ id: string; disposed: ReturnType<typeof vi.fn>; retained: ReturnType<typeof vi.fn> }> = []
  let readHook: ((id: string, options: SessionObservationOptions) => Promise<void>) | undefined
  const query = {
    observeSession: vi.fn(
      async (id: string, readOptions: SessionObservationOptions = {}): Promise<SessionObservation> => {
        await readHook?.(id, readOptions)
        const source = sources.get(id)
        if (!source) throw new Error('private missing log path')
        const disposed = vi.fn(),
          retained = vi.fn((): SessionObservation => {
            throw new Error('must not retain')
          })
        const lease = { id, disposed, retained }
        leases.push(lease)
        const events = [...source.events]
        return {
          source: source.live ? 'live' : 'prepared',
          header: { ...source.header },
          inheritedEventCount: SessionLogOffset(source.inherited ?? 0),
          cursor: events.length ? SessionSeq(events.at(-1)!.seq) : -1,
          ...(source.revision === undefined ? {} : { revision: source.revision as SessionPersistenceRevision }),
          get events() {
            if (source.broken) throw new Error('private corrupt history')
            return events
          },
          data: makeSessionData(id, events, source.header, source.inherited),
          [Symbol.dispose]: disposed,
          retain: retained,
        }
      },
    ),
  }
  const calls: GenerateOptions[] = [],
    preparedSelections: LlmCallConfig[] = []
  let modelHook: ((call: GenerateOptions) => Promise<void>) | undefined
  let output = () =>
    JSON.stringify({
      title: 'ignored native rename',
      classification: { kind: 'existing', id: group.id },
      reason: 'Authentication work',
    })
  const stream = vi.fn((call: GenerateOptions) =>
    (async function* (): AsyncIterable<StreamChunk> {
      calls.push(call)
      expect(
        audit.get(call.sessionId ? audit.listSafeRequests().find((row) => row.sessionId === call.sessionId)!.id : '')!
          .prepared,
      ).toBeDefined()
      const reserved = audit
        .listSafeJobs()
        .flatMap((dto) => audit.getJob(dto.jobId)!.items)
        .find((item) => item.sessionId === call.sessionId && item.status === 'dispatching')
      expect(reserved?.attempt).toBe(1)
      expect(reserved?.inputBytes).toBe(Buffer.byteLength((call.messages[0]!.content[0] as { text: string }).text))
      await modelHook?.(call)
      yield { type: 'text-delta', index: 0, text: output() }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  )
  const llm = {
    prepareCall: vi.fn(
      async (selection: LlmCallConfig, _signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall> => {
        preparedSelections.push(selection)
        return {
          config: {
            ...selection,
            ...configure?.(selection, { provider: selection.provider, id: selection.model, name: 'Fake' }),
          },
          retryPolicy: {
            mode: 'normal',
            maxRetries: 0,
            retryableCodes: [],
            initialDelayMs: 1,
            maxDelayMs: 1,
            jitterRatio: 0,
          },
          adapterDefaults: {},
          stream,
        }
      },
    ),
  }
  let config: OrganizationBatchRunnerConfig = { ...baseConfig, ...options.config }
  const dependencies = {
    query,
    sessions: { get: vi.fn((id: string) => live.get(id)) },
    workspaceRegistry,
    store,
    audit,
    execution: { llm, audit, ...(options.now === undefined ? {} : { now: options.now }) },
    acceptanceAudit: audit,
  }
  const on = ((name: string, listener: (session: Session) => void) => {
    const rows = listeners.get(name) ?? []
    rows.push(listener)
    listeners.set(name, rows)
    return () => {
      listeners.set(
        name,
        rows.filter((row) => row !== listener),
      )
    }
  }) as NonNullable<Parameters<typeof createOrganizationBatchRunner>[1]['on']>
  const runner = createOrganizationBatchRunner(dependencies as unknown as OrganizationBatchRunnerDependencies, {
    config: () => config,
    on,
    ...(options.workerConcurrency === undefined ? {} : { workerConcurrency: options.workerConcurrency }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  cleanup.push(async () => {
    await runner.dispose()
    await audit.dispose()
    await store.close()
  })
  const terminal = async (jobId: string): Promise<OrganizationBatchJobDTO> => {
    const job = runner.status(jobId)!
    if (job.state !== 'running') return job
    return new Promise((resolve) => {
      const rows = waiting.get(jobId) ?? []
      rows.push(resolve)
      waiting.set(jobId, rows)
    })
  }
  return {
    runner,
    dependencies,
    store,
    group,
    organization,
    storage,
    audit,
    members,
    sources,
    query,
    leases,
    calls,
    stream,
    llm,
    live,
    preparedSelections,
    terminal,
    setConfig: (changes: Partial<OrganizationBatchRunnerConfig>) => {
      config = { ...config, ...changes }
    },
    setRead: (hook: typeof readHook) => {
      readHook = hook
    },
    setModel: (hook: typeof modelHook) => {
      modelHook = hook
    },
    setOutput: (value: typeof output) => {
      output = value
    },
    emit: (name: string, session: Session) => {
      for (const listener of listeners.get(name) ?? []) listener(session)
    },
  }
}
const assertDisposed = (leases: Awaited<ReturnType<typeof setup>>['leases']) => {
  for (const lease of leases) {
    expect(lease.disposed).toHaveBeenCalledTimes(1)
    expect(lease.retained).not.toHaveBeenCalled()
  }
}

describe('unlimited preview organization end to end', () => {
  const preview = (ids: readonly string[], requestId = 'preview'): OrganizationBatchStartRequest => ({
    action: 'batch-start',
    requestId,
    workspaceId: 'ws',
    preview: true,
    sessionIds: ids,
  })
  const apply = (job: OrganizationBatchJobDTO, requestId = 'apply') => ({
    action: 'batch-apply' as const,
    requestId,
    workspaceId: 'ws',
    jobId: job.jobId,
    expectedRevision: job.revision,
  })
  const cancel = (job: OrganizationBatchJobDTO) => ({
    action: 'batch-cancel' as const,
    requestId: 'discard',
    workspaceId: 'ws',
    jobId: job.jobId,
    expectedRevision: job.revision,
  })
  const noCategories = async (f: Awaited<ReturnType<typeof setup>>) => {
    await f.store.mutate({
      action: 'delete',
      requestId: 'remove-category',
      workspaceId: 'ws',
      taskSetId: f.group.id,
      expectedRosterRevision: f.store.snapshot('ws').rosterRevision,
    })
    f.setOutput(() =>
      JSON.stringify({
        classification: { kind: 'create', name: 'Authentication', description: 'Login work' },
        reason: 'Authentication task',
      }),
    )
  }

  it('previews all 350 rows beyond old total input, attempt and time limits without writing categories', async () => {
    let time = 0
    const ids = Array.from({ length: 350 }, (_, i) => `root-${i}`)
    const f = await setup({
      ids,
      now: () => time,
      config: {
        budget: {
          maxAttempts: 1,
          maxTotalInputBytes: 1,
          maxOutputTokens: 1,
          timeoutMs: 1,
        },
      },
    })
    f.setModel(async () => {
      time += 500
    })
    const before = f.store.snapshot('ws')
    const final = await f.terminal((await f.runner.start(preview(ids))).jobId)
    expect(final.items).toHaveLength(350)
    expect(final).toMatchObject({ preview: true, phase: 'preview', proposalCount: 350 })
    expect(final.counts).toMatchObject({ total: 350, applied: 0, failed: 0, active: 0, pending: 0 })
    expect(f.calls).toHaveLength(350)
    expect(time).toBeGreaterThan(120000)
    expect(f.audit.getJob(final.jobId)!.usage.inputBytes).toBeGreaterThan(128 * 1024)
    expect(f.store.snapshot('ws')).toBe(before)
    assertDisposed(f.leases)
  }, 60_000)

  it('inherits creation permission, previews on an empty taxonomy, and applies one real category atomically', async () => {
    const f = await setup({ config: { allowCreate: true } })
    await noCategories(f)
    const before = f.store.snapshot('ws')
    const final = await f.terminal((await f.runner.start(preview(['a', 'b']))).jobId)
    expect(final).toMatchObject({ allowCreate: true, proposalCount: 2, phase: 'preview' })
    expect(final.items.every((item) => item.status === 'proposed' && item.taskSetName === 'Authentication')).toBe(true)
    expect(f.store.snapshot('ws')).toBe(before)
    expect(before.taskSets).toHaveLength(0)
    expect(before.assignments).toHaveLength(0)
    const writes = f.organization.unit.putRecord.mock.calls.length
    const applied = await f.runner.apply(apply(final))
    expect(applied).toMatchObject({ phase: 'applied', proposalCount: 0 })
    expect(applied.counts.applied).toBe(2)
    expect(f.store.snapshot('ws').taskSets).toHaveLength(1)
    expect(f.store.snapshot('ws').assignments.every((item) => item.taskSetId !== null)).toBe(true)
    expect(new Set(f.store.snapshot('ws').assignments.map((item) => item.taskSetId)).size).toBe(1)
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes + 1)
    expect((await f.runner.apply(apply(final, 'double-click'))).counts.applied).toBe(2)
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes + 1)
    expect(f.calls).toHaveLength(2)
  })

  it('discards completed suggestions without writing any category or assignment', async () => {
    const f = await setup({ config: { allowCreate: true } })
    await noCategories(f)
    const before = f.store.snapshot('ws')
    const writes = f.organization.unit.putRecord.mock.calls.length
    const final = await f.terminal((await f.runner.start(preview(['a', 'b']))).jobId)
    expect(final.proposalCount).toBe(2)
    expect((await f.runner.cancel(cancel(final))).state).toBe('cancelled')
    expect(f.store.snapshot('ws')).toBe(before)
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes)
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'conflict' })
  })

  it.each([undefined, ['a', 'child', 'blank', 'lineage', 'liveblank', 'archived']])(
    'filters cold/live children and blanks before public preview counts: %s',
    async (selection) => {
      const ids = ['a', 'child', 'blank', 'lineage', 'liveblank', 'archived']
      const f = await setup({ ids })
      f.sources.get('child')!.header = {
        ...f.sources.get('child')!.header,
        origin: 'subagent',
        parentSession: SessionId('a'),
      }
      f.sources.get('lineage')!.header = { ...f.sources.get('lineage')!.header, parentSession: SessionId('a') }
      f.sources.get('blank')!.events = []
      f.sources.get('liveblank')!.events = []
      f.live.set('liveblank', makeSession('liveblank', [], header('liveblank')))
      const snapshots = ids
        .filter((id) => id !== 'liveblank')
        .map((id) => ({
          header: f.sources.get(id)!.header,
          revision: f.sources.get(id)!.revision as SessionPersistenceRevision,
          eventCount: f.sources.get(id)!.events.length,
        }))
      const list = vi.fn(async () => snapshots)
      Object.assign(f.dependencies, {
        sessionPersistence: {
          identity: Symbol('metadata'),
          list,
          stat: vi.fn(async (id: string) => snapshots.find((row) => row.header.id === id)),
        },
      })
      Object.assign(f.dependencies.workspaceRegistry, { archivedSessionIds: [SessionId('archived')] })
      const request: OrganizationBatchStartRequest = {
        action: 'batch-start',
        requestId: 'metadata-roots',
        workspaceId: 'ws',
        preview: true,
        ...(selection ? { sessionIds: selection } : {}),
      }
      const job = await f.runner.start(request)
      expect(job.items.map((item) => item.sessionId)).toEqual(['a', 'lineage'])
      expect(list).toHaveBeenCalledTimes(1)
      const done = await f.terminal(job.jobId)
      expect(done).toMatchObject({ proposalCount: 2 })
      expect(done.counts).toMatchObject({ total: 2, failed: 0 })
      expect(f.calls).toHaveLength(2)
      expect(f.query.observeSession.mock.calls.every(([id]) => id === 'a' || id === 'lineage')).toBe(true)
    },
  )

  it('does not call null assignments categorized, and only sends the selected visible roots', async () => {
    const f = await setup({ ids: Array.from({ length: 150 }, (_, i) => `root-${i}`) })
    f.setOutput(() => JSON.stringify({ classification: { kind: 'unclassified' }, reason: 'No grouping needed' }))
    const before = f.store.snapshot('ws')
    const final = await f.terminal((await f.runner.start(preview(['root-1', 'root-2']))).jobId)
    expect(final.counts).toMatchObject({ total: 2, unchanged: 2, applied: 0, failed: 0 })
    expect(final.proposalCount).toBe(0)
    expect(f.calls).toHaveLength(2)
    expect(f.store.snapshot('ws')).toBe(before)
  })

  it('refuses stale input before applying and does not overwrite a later manual classification', async () => {
    const f = await setup()
    const final = await f.terminal((await f.runner.start(preview(['a']))).jobId)
    const before = f.store.snapshot('ws')
    f.sources.get('a')!.events.push(human(2, 'Completely different task'))
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'conflict' })
    expect(f.store.snapshot('ws')).toBe(before)
    await f.store.mutate({
      action: 'move',
      requestId: 'manual',
      workspaceId: 'ws',
      sessionId: 'a',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    await expect(f.runner.apply(apply(final, 'after-manual'))).rejects.toMatchObject({ code: 'conflict' })
    expect(f.store.assignment('ws', 'a')).toMatchObject({ source: 'manual', locked: false })
  })

  it('recovers a committed apply after an audit failure even when the Session later receives new input', async () => {
    const f = await setup()
    const final = await f.terminal((await f.runner.start(preview(['a']))).jobId)
    const original = f.audit.updateJob.bind(f.audit)
    let fail = true
    vi.spyOn(f.audit, 'updateJob').mockImplementation((value) => {
      if (value.phase === 'applied' && fail) {
        fail = false
        return Promise.reject(new Error('lost audit write'))
      }
      return original(value)
    })
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.store.assignment('ws', 'a')?.taskSetId).toBe(f.group.id)
    const writes = f.organization.unit.putRecord.mock.calls.length
    const reads = f.query.observeSession.mock.calls.length
    f.sources.get('a')!.events.push(human(2, 'Later task'))
    const recovered = await f.runner.apply(apply(final, 'recover'))
    expect(recovered).toMatchObject({ phase: 'applied', proposalCount: 0 })
    expect(recovered.counts.applied).toBe(1)
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes)
    expect(f.query.observeSession).toHaveBeenCalledTimes(reads)
    expect(f.calls).toHaveLength(1)
  })

  it('does not label an already committed Store apply cancelled when its audit write failed', async () => {
    const f = await setup()
    const final = await f.terminal((await f.runner.start(preview(['a']))).jobId)
    const original = f.audit.updateJob.bind(f.audit)
    let fail = true
    vi.spyOn(f.audit, 'updateJob').mockImplementation((value) => {
      if (value.phase === 'applied' && fail) {
        fail = false
        return Promise.reject(new Error('lost audit write'))
      }
      return original(value)
    })
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'unavailable' })
    const writes = f.organization.unit.putRecord.mock.calls.length
    await expect(f.runner.cancel(cancel(final))).rejects.toMatchObject({ code: 'conflict' })
    expect(f.runner.status(final.jobId)).toMatchObject({ phase: 'applied', state: 'completed' })
    expect(f.store.assignment('ws', 'a')?.taskSetId).toBe(f.group.id)
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes)
  })

  it('fences new Apply and Retry while cancellation is awaiting its durable audit write', async () => {
    const f = await setup()
    f.setModel(async (call) => {
      if (call.sessionId === 'b') throw new Error('retryable')
    })
    const final = await f.terminal((await f.runner.start(preview(['a', 'b']))).jobId)
    const gate = deferred(),
      entered = deferred()
    const original = f.audit.cancelJob.bind(f.audit)
    vi.spyOn(f.audit, 'cancelJob').mockImplementation(async (request, current) => {
      entered.resolve()
      await gate.promise
      return original(request, current)
    })
    const writes = f.organization.unit.putRecord.mock.calls.length
    const cancelling = f.runner.cancel(cancel(final))
    await entered.promise
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      f.runner.retry({
        action: 'batch-retry',
        requestId: 'cancel-race',
        workspaceId: 'ws',
        jobId: final.jobId,
        expectedRevision: final.revision,
        sessionIds: ['b'],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    gate.resolve()
    expect((await cancelling).state).toBe('cancelled')
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes)
  })

  it('keeps accepted cancellation monotonic even if its audit write fails', async () => {
    const f = await setup()
    const final = await f.terminal((await f.runner.start(preview(['a']))).jobId)
    vi.spyOn(f.audit, 'cancelJob').mockRejectedValueOnce(new Error('audit unavailable'))
    await expect(f.runner.cancel(cancel(final))).rejects.toMatchObject({ code: 'unavailable' })
    await expect(f.runner.apply(apply(final))).rejects.toMatchObject({ code: 'conflict' })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
  })

  it('does not derive a retry child after a parent apply has entered its atomic Store write', async () => {
    const f = await setup()
    f.setModel(async (call) => {
      if (call.sessionId === 'b') throw new Error('retryable')
    })
    const final = await f.terminal((await f.runner.start(preview(['a', 'b']))).jobId)
    const gate = deferred(),
      entered = deferred()
    f.organization.unit.putRecord.mockImplementationOnce(async (table, key, value) => {
      entered.resolve()
      await gate.promise
      f.organization.data[table]!.set(key, structuredClone(value))
    })
    const applying = f.runner.apply(apply(final))
    await entered.promise
    await expect(
      f.runner.retry({
        action: 'batch-retry',
        requestId: 'concurrent-retry',
        workspaceId: 'ws',
        jobId: final.jobId,
        expectedRevision: final.revision,
        sessionIds: ['b'],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    gate.resolve()
    expect((await applying).counts.applied).toBe(1)
    expect(f.audit.listSafeJobs('ws')).toHaveLength(1)
  })

  it('fences the parent synchronously while a complete-copy retry child is being saved', async () => {
    const f = await setup()
    f.setModel(async (call) => {
      if (call.sessionId === 'b') throw new Error('retryable')
    })
    const first = await f.terminal((await f.runner.start(preview(['a', 'b']))).jobId)
    f.setModel(undefined)
    const gate = deferred(),
      entered = deferred()
    const original = f.audit.retryJob.bind(f.audit)
    vi.spyOn(f.audit, 'retryJob').mockImplementation(async (request, current) => {
      entered.resolve()
      await gate.promise
      return original(request, current)
    })
    const retrying = f.runner.retry({
      action: 'batch-retry',
      requestId: 'child',
      workspaceId: 'ws',
      jobId: first.jobId,
      expectedRevision: first.revision,
      sessionIds: ['b'],
    })
    await entered.promise
    await expect(f.runner.apply(apply(first))).rejects.toMatchObject({ code: 'conflict' })
    gate.resolve()
    const second = await f.terminal((await retrying).jobId)
    await expect(f.runner.apply(apply(first, 'old-parent'))).rejects.toMatchObject({ code: 'conflict' })
    expect((await f.runner.apply(apply(second, 'child-apply'))).counts.applied).toBe(2)
    expect(f.calls).toHaveLength(3)
  })

  it('retries only failures while retaining all successful suggestions, with exact request lookup', async () => {
    const f = await setup({ ids: ['a', 'b', 'c'] })
    f.setModel(async (call) => {
      if (call.sessionId === 'b') throw new Error('provider unavailable')
    })
    const first = await f.terminal((await f.runner.start(preview(['a', 'b', 'c']))).jobId)
    expect(first).toMatchObject({ proposalCount: 2 })
    expect(first.counts.failed).toBe(1)
    expect((await f.runner.byRequest('ws', 'preview'))?.jobId).toBe(first.jobId)
    expect(await f.runner.byRequest('other', 'preview')).toBeUndefined()
    f.setModel(undefined)
    const second = await f.runner.retry({
      action: 'batch-retry',
      requestId: 'retry-one',
      workspaceId: 'ws',
      jobId: first.jobId,
      expectedRevision: first.revision,
      sessionIds: ['b'],
    })
    expect((await f.runner.byRequest('ws', 'retry-one'))?.jobId).toBe(second.jobId)
    const ready = await f.terminal(second.jobId)
    expect(ready.items).toHaveLength(3)
    expect(ready).toMatchObject({ proposalCount: 3 })
    expect(ready.counts.failed).toBe(0)
    expect(f.calls).toHaveLength(4)
    expect((await f.runner.apply(apply(ready))).counts.applied).toBe(3)
  })
})

describe('workspace classification policy for batch ownership', () => {
  const disable = (f: Awaited<ReturnType<typeof setup>>) =>
    f.store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'workspace-off',
      enabled: false,
      expectedRevision: f.store.snapshot('ws').revision,
    })

  it('rejects new jobs while off before any history read, model preparation or audit write', async () => {
    const f = await setup()
    await disable(f)
    const writes = f.storage.unit.putRecord.mock.calls.length
    await expect(f.runner.start(start())).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.query.observeSession).not.toHaveBeenCalled()
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.runner.list('ws')).toEqual([])
    expect(f.storage.unit.putRecord).toHaveBeenCalledTimes(writes)
  })

  it('preserves saved job reads and cancel while off, with no redispatch', async () => {
    const f = await setup({ ids: ['a'] })
    const saved = await f.audit.startJob({
      requestId: 'saved',
      workspaceId: 'ws',
      sessionIds: ['a'],
      policy: captureOrganizationBatchPolicy({ allowCreate: false }),
      model: { route: 'session' },
      isCurrent: () => true,
    })
    await disable(f)
    expect(f.runner.status(saved.jobId)).toEqual(saved)
    expect(f.runner.list('ws')).toEqual([saved])
    const cancelled = await f.runner.cancel({
      action: 'batch-cancel',
      requestId: 'cancel-saved',
      workspaceId: 'ws',
      jobId: saved.jobId,
      expectedRevision: saved.revision,
    })
    expect(cancelled.state).toBe('cancelled')
    expect(f.runner.status(saved.jobId)).toEqual(cancelled)
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
    expect(f.query.observeSession).not.toHaveBeenCalled()
  })

  it('rejects retry of an existing retryable job while off without losing its saved record', async () => {
    const f = await setup({ ids: ['a'] })
    f.setModel(async () => {
      throw new Error('fake provider failure')
    })
    const failed = await f.terminal((await f.runner.start(start())).jobId)
    expect(failed.items[0]).toMatchObject({ status: 'failed', retryable: true })
    await disable(f)
    await expect(
      f.runner.retry({
        action: 'batch-retry',
        requestId: 'retry-off',
        workspaceId: 'ws',
        jobId: failed.jobId,
        expectedRevision: failed.revision,
        sessionIds: ['a'],
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.runner.status(failed.jobId)).toEqual(failed)
    expect(f.calls).toHaveLength(1)
  })

  it('rechecks policy after an in-flight history read and never prepares or dispatches a model', async () => {
    const f = await setup({ ids: ['a'] })
    const entered = deferred(),
      gate = deferred()
    f.setRead(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    await disable(f)
    gate.resolve()
    const done = await f.terminal(job.jobId)
    expect(done.items[0]).toMatchObject({ status: 'skipped', code: 'stale', retryable: false })
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
    assertDisposed(f.leases)
  })

  it('rechecks policy at the prepared audit barrier before actual stream dispatch', async () => {
    const f = await setup({ ids: ['a'] })
    const entered = deferred(),
      gate = deferred()
    const persist = f.audit.persistPreparedRequest.bind(f.audit)
    vi.spyOn(f.audit, 'persistPreparedRequest').mockImplementation(async (record) => {
      entered.resolve()
      await gate.promise
      await persist(record)
    })
    const job = await f.runner.start(start())
    await entered.promise
    await disable(f)
    gate.resolve()
    const done = await f.terminal(job.jobId)
    expect(f.llm.prepareCall).toHaveBeenCalledOnce()
    expect(f.stream).not.toHaveBeenCalled()
    expect(done.items[0]).toMatchObject({ status: 'skipped', code: 'stale', retryable: false })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
  })

  it('fences already dispatched results and queued candidates without claiming provider cancellation', async () => {
    const f = await setup({ ids: ['a', 'b'], workerConcurrency: 1, config: { allowCreate: true } })
    const entered = deferred(),
      gate = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    f.setOutput(() =>
      JSON.stringify({
        title: null,
        classification: { kind: 'create', name: 'Forbidden taxonomy', description: '' },
        reason: 'No',
      }),
    )
    const job = await f.runner.start(start('running', true))
    await entered.promise
    await disable(f)
    const writes = f.organization.unit.putRecord.mock.calls.length
    gate.resolve()
    const done = await f.terminal(job.jobId)
    expect(done.counts.applied).toBe(0)
    expect(f.calls).toHaveLength(1)
    expect(f.store.snapshot('ws').taskSets).toEqual([f.group])
    expect(f.store.snapshot('ws').assignments).toEqual([])
    expect(f.organization.unit.putRecord).toHaveBeenCalledTimes(writes)
  })
})

describe('cold Workspace history batch classifier', () => {
  it.each([
    { config: {}, model: { route: 'session' as const }, pair: { provider: 'provider', model: 'model' } },
    {
      config: { provider: 'global', model: 'global-model' },
      model: { route: 'explicit' as const, provider: 'global', model: 'global-model' },
      pair: { provider: 'global', model: 'global-model' },
    },
  ])(
    'records the actual default auxiliary policy without changing main Session history: $model.route',
    async ({ config, model, pair }) => {
      const f = await setup({ ids: ['a'], config })
      const originalLog = structuredClone(f.sources.get('a')!.events)
      const job = await f.runner.start(start())
      const done = await f.terminal(job.jobId)
      expect(job.model).toEqual(model)
      expect(done.model).toEqual(model)
      expect(f.audit.getJob(job.jobId)!.model).toEqual(model)
      expect(Object.isFrozen(job)).toBe(true)
      expect(Object.isFrozen(job.model)).toBe(true)
      expect(job.model).not.toBe(f.audit.getJob(job.jobId)!.model)
      expect(f.preparedSelections).toHaveLength(1)
      expect(f.preparedSelections[0]).toMatchObject(pair)
      expect(f.sources.get('a')!.events).toEqual(originalLog)
      expect(done.counts.applied).toBe(1)
    },
  )
  it.each([
    {
      choice: { route: 'explicit' as const, provider: 'batch', model: 'batch-model' },
      pair: { provider: 'batch', model: 'batch-model' },
    },
    { choice: { route: 'session' as const }, pair: { provider: 'provider', model: 'model' } },
  ])(
    'overrides only the batch auxiliary route, including removal of a global explicit pair: $choice.route',
    async ({ choice, pair }) => {
      const config = {
        provider: 'global',
        model: 'global-model',
        maxInputBytes: 4096,
        maxOutputBytes: 1024,
        maxOutputTokens: 100,
        timeoutMs: 5000,
        budget: { maxAttempts: 1, maxTotalInputBytes: 4096, maxOutputTokens: 80, timeoutMs: 6000 },
      }
      const f = await setup({ ids: ['a'], config })
      const job = await f.runner.start({ ...start(), model: choice })
      const done = await f.terminal(job.jobId)
      expect(done.model).toEqual(choice)
      expect(done.budget).toEqual(config.budget)
      expect(f.preparedSelections).toHaveLength(1)
      expect(f.preparedSelections[0]).toMatchObject({ ...pair, maxTokens: config.maxOutputTokens })
      expect(f.calls[0]).toMatchObject({ ...pair, maxTokens: config.maxOutputTokens })
      expect(done.counts.applied).toBe(1)
      // The temporary choice is not written back to the global configuration.
      const defaults = await f.runner.start(start('default-after-override'))
      expect(defaults.model).toEqual({ route: 'explicit', provider: 'global', model: 'global-model' })
      await f.terminal(defaults.jobId)
    },
  )
  it('detaches the start choice before awaits and never rewrites a captured DTO after caller/global mutations', async () => {
    const budget = { maxAttempts: 2, maxTotalInputBytes: 4096, maxOutputTokens: 90, timeoutMs: 6000 }
    const f = await setup({ ids: ['a'], config: { provider: 'global', model: 'global-model', budget } })
    const gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const model = { route: 'explicit' as const, provider: 'batch', model: 'original-model' }
    const request = { ...start(), model }
    const starting = f.runner.start(request)
    model.provider = 'mutated-before-await'
    model.model = 'mutated-model'
    request.allowCreate = true
    const job = await starting
    await entered.promise
    budget.maxAttempts = 1
    budget.maxOutputTokens = 80
    f.setConfig({ provider: 'new-global', model: 'new-model' })
    expect(job.model).toEqual({ route: 'explicit', provider: 'batch', model: 'original-model' })
    expect(job.budget.maxAttempts).toBe(2)
    expect(job.budget.maxOutputTokens).toBe(90)
    expect(job.allowCreate).toBe(false)
    expect(f.calls[0]).toMatchObject({
      provider: 'batch',
      model: 'original-model',
      maxTokens: baseConfig.maxOutputTokens,
    })
    gate.resolve()
    const done = await f.terminal(job.jobId)
    expect(done.model).toEqual(job.model)
    expect(done.budget).toEqual(job.budget)
    // Preserve the existing global-generation fence: a policy change prevents late acceptance.
    expect(done.items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
  })
  it.each<OrganizationBatchModelChoice>([
    { route: 'explicit', provider: 'batch', model: 'fixed-model' },
    { route: 'session' },
  ])(
    'retries with the original captured batch selection ($route), not the current global explicit pair',
    async (model) => {
      const f = await setup({ ids: ['a'], config: { provider: 'global', model: 'global-model' } })
      f.setModel(async () => {
        throw new Error('fake provider failure')
      })
      const first = await f.terminal((await f.runner.start({ ...start(), model })).jobId)
      expect(first.items[0]).toMatchObject({ status: 'failed', retryable: true })
      f.setModel(undefined)
      const retried = await f.runner.retry({
        action: 'batch-retry',
        requestId: 'retry',
        workspaceId: 'ws',
        jobId: first.jobId,
        expectedRevision: first.revision,
        sessionIds: ['a'],
      })
      expect(retried.model).toEqual(first.model)
      expect(retried.model).not.toBe(first.model)
      expect(f.audit.getJob(retried.jobId)!.model).toEqual(first.model)
      expect((await f.terminal(retried.jobId)).counts.applied).toBe(1)
      const pair =
        model.route === 'session'
          ? { provider: 'provider', model: 'model' }
          : { provider: model.provider, model: model.model }
      expect(f.preparedSelections).toHaveLength(2)
      expect(
        f.preparedSelections.every(
          (selection) => selection.provider === pair.provider && selection.model === pair.model,
        ),
      ).toBe(true)
    },
  )
  it('keeps a default global explicit capture on retry and refuses to recapture changed global policy', async () => {
    const f = await setup({ ids: ['a'], config: { provider: 'original-global', model: 'original-model' } })
    f.setModel(async () => {
      throw new Error('fake failure')
    })
    const first = await f.terminal((await f.runner.start(start())).jobId)
    const model = { route: 'explicit', provider: 'original-global', model: 'original-model' }
    expect(first.model).toEqual(model)
    f.setConfig({ provider: 'changed-global', model: 'changed-model' })
    const retry = {
      action: 'batch-retry' as const,
      requestId: 'changed-policy-retry',
      workspaceId: 'ws',
      jobId: first.jobId,
      expectedRevision: first.revision,
      sessionIds: ['a'],
    }
    await expect(f.runner.retry(retry)).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.preparedSelections).toHaveLength(1)
    expect(f.runner.status(first.jobId)!.model).toEqual(model)
    f.setConfig({ provider: 'original-global', model: 'original-model' })
    f.setModel(undefined)
    const next = await f.runner.retry({ ...retry, requestId: 'original-policy-retry' })
    expect(next.model).toEqual(model)
    expect((await f.terminal(next.jobId)).counts.applied).toBe(1)
    expect(f.preparedSelections.at(-1)).toMatchObject({ provider: 'original-global', model: 'original-model' })
  })
  it('rejects invalid choices and extra controls before any history read, model preparation or dispatch', async () => {
    const f = await setup({ ids: ['a'] })
    const invalids = [
      undefined,
      null,
      {},
      'model',
      [],
      { route: 'unknown' },
      { route: 'session', provider: 'p', model: 'm' },
      { route: 'explicit', provider: 'p' },
      { route: 'explicit', model: 'm' },
      { route: 'explicit', provider: '', model: 'm' },
      { route: 'explicit', provider: 'p', model: 'm', budget: {} },
      { route: 'explicit', provider: 'p', model: 'm', reasoningEffort: 'high' },
    ]
    for (const model of invalids)
      await expect(f.runner.start({ ...start(), model } as never)).rejects.toMatchObject({ code: 'invalid-request' })
    for (const extra of [{ budget: {} }, { effort: 'high' }, { provider: 'p' }])
      await expect(f.runner.start({ ...start(), ...extra } as never)).rejects.toMatchObject({ code: 'invalid-request' })
    expect(f.query.observeSession).not.toHaveBeenCalled()
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.audit.listSafeJobs()).toEqual([])
  })
  it('leaves exact-model routability validation to the executor prepareCall without a generative preflight', async () => {
    const f = await setup({ ids: ['a'] })
    f.llm.prepareCall.mockRejectedValueOnce(new Error('unknown fake metadata route'))
    const model: OrganizationBatchModelChoice = { route: 'explicit', provider: 'unknown', model: 'missing' }
    const done = await f.terminal((await f.runner.start({ ...start(), model })).jobId)
    expect(done.model).toEqual(model)
    expect(done.items[0]).toMatchObject({ status: 'failed', code: 'prepare-failed', stage: 'prepare' })
    expect(f.llm.prepareCall).toHaveBeenCalledOnce()
    expect(f.stream).not.toHaveBeenCalled()
  })
  it('binds request-id fingerprints to the optional model choice, not just its effective default route', async () => {
    const f = await setup({ ids: [] })
    const explicit = { ...start(), model: { route: 'explicit' as const, provider: 'p', model: 'm' } }
    const first = f.runner.start(explicit)
    expect(f.runner.start(explicit)).toBe(first)
    await expect(
      f.runner.start({ ...explicit, model: { ...explicit.model, model: 'different' } }),
    ).rejects.toMatchObject({ code: 'conflict' })
    const saved = await first
    expect((await f.runner.start(explicit)).jobId).toBe(saved.jobId)
    const defaultJob = await f.runner.start(start('default'))
    expect(defaultJob.model).toEqual({ route: 'session' })
    await expect(f.runner.start({ ...start('default'), model: { route: 'session' } })).rejects.toMatchObject({
      code: 'conflict',
    })
    // Rejoin also checks the durable fingerprint after the in-memory operation table is gone.
    const fresh = createOrganizationBatchRunner(f.dependencies as unknown as OrganizationBatchRunnerDependencies, {
      config: () => baseConfig,
    })
    cleanup.push(() => fresh.dispose())
    expect((await fresh.start(explicit)).jobId).toBe(saved.jobId)
    await expect(fresh.start({ ...explicit, model: { route: 'session' } })).rejects.toMatchObject({ code: 'conflict' })
    expect((await fresh.start(start('default'))).jobId).toBe(defaultJob.jobId)
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
  })
  it('accepts a filed Session only when the request names it for reclassification', async () => {
    const f = await setup({ ids: ['a', 'filed'] })
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      requestId: 'file-it',
      sessionId: 'filed',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    const request = (requestId: string, sessionIds: string[]) => ({
      action: 'batch-start' as const,
      requestId,
      workspaceId: 'ws',
      preview: true as const,
      sessionIds,
    })
    const plain = await f.runner.start(request('plain', ['a', 'filed']))
    expect(plain.items.map((item) => item.sessionId)).toEqual(['a'])
    const reclassify = await f.runner.start({ ...request('reclassify', ['filed']), reclassify: true as const })
    expect(reclassify.items.map((item) => item.sessionId)).toEqual(['filed'])
    const final = await f.terminal(reclassify.jobId)
    expect(final.items[0]).toMatchObject({ status: 'proposed' })
    expect(f.calls.every((call) => call.purpose === 'dev-kit-session-organization')).toBe(true)
    assertDisposed(f.leases)
  })

  it('selects only current unclassified native members across repository cwd, in deduplicated native order', async () => {
    const f = await setup({ ids: ['b', 'a', 'b', 'locked', 'classified'] })
    f.sources.set('outside', { header: header('outside', '/repo/a'), events: log(), revision: 'outside' })
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      requestId: 'lock',
      sessionId: 'locked',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      requestId: 'classified',
      sessionId: 'classified',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
    })
    await f.store.mutate({
      action: 'unlock',
      workspaceId: 'ws',
      requestId: 'unlock',
      sessionId: 'classified',
      expectedAssignmentRevision: 1,
    })
    const job = await f.runner.start(start())
    // A manual null placement stays eligible; only a named task set settles a Session.
    expect(job.items.map((item) => item.sessionId)).toEqual(['b', 'a', 'locked'])
    const final = await f.terminal(job.jobId)
    expect(final.counts).toMatchObject({ total: 3, applied: 3, active: 0, pending: 0 })
    expect(f.query.observeSession.mock.calls.every(([id]) => id === 'a' || id === 'b' || id === 'locked')).toBe(true)
    expect(f.members.get('ws')).toEqual(['b', 'a', 'b', 'locked', 'classified'])
    expect(f.calls.every((call) => call.purpose === 'dev-kit-session-organization')).toBe(true)
    assertDisposed(f.leases)
  })
  it('publishes all 250 candidates without truncation and keeps one shared pool of two', async () => {
    const f = await setup({ ids: Array.from({ length: 250 }, (_, i) => `session-${i}`) })
    const gate = deferred(),
      two = deferred()
    let active = 0,
      maximum = 0
    f.setModel(async () => {
      maximum = Math.max(maximum, ++active)
      if (active === 2) two.resolve()
      await gate.promise
      active--
    })
    const job = await f.runner.start(start())
    expect(f.storage.data.jobs!.has(organizationAuditRecordKey(job.jobId))).toBe(true)
    expect(job.items).toHaveLength(250)
    await two.promise
    expect(maximum).toBe(2)
    expect(f.calls).toHaveLength(2)
    const cancelling = f.runner.cancel({
      action: 'batch-cancel',
      requestId: 'cancel',
      workspaceId: 'ws',
      jobId: job.jobId,
      expectedRevision: f.runner.status(job.jobId)!.revision,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.calls.every((call) => call.signal!.aborted)).toBe(true)
    gate.resolve()
    const final = await cancelling
    expect(f.calls).toHaveLength(2)
    expect(final.state).toBe('cancelled')
    expect(final.counts).toMatchObject({ total: 250, cancelled: 250, pending: 0, active: 0, applied: 0 })
    assertDisposed(f.leases)
  })
  it('bounds concurrent cold reads and waits for ignore-abort read leases to dispose before cancellation settles', async () => {
    const f = await setup({ ids: ['a', 'b', 'c'] })
    const gate = deferred(),
      two = deferred()
    let reads = 0
    f.setRead(async () => {
      if (++reads === 2) two.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await two.promise
    expect(reads).toBe(2)
    const cancel = f.runner.cancel({
      action: 'batch-cancel',
      requestId: 'cancel',
      workspaceId: 'ws',
      jobId: job.jobId,
      expectedRevision: f.runner.status(job.jobId)!.revision,
    })
    let settled = false
    void cancel.then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    gate.resolve()
    expect((await cancel).counts.cancelled).toBe(3)
    expect(reads).toBe(2)
    expect(f.stream).not.toHaveBeenCalled()
    assertDisposed(f.leases)
  })
  it('isolates missing routes and derives each item only from newest logged main route or an explicit paired override', async () => {
    const f = await setup({ ids: ['a', 'b', 'missing'] })
    f.sources.get('a')!.events = [
      ...log('old', 'old-model'),
      event('request/header', 2, { header: { config: { provider: 'new-a', model: 'small-a' } }, reason: 'change' }),
    ]
    f.sources.get('b')!.events = log('other-b', 'model-b')
    f.sources.get('missing')!.events = [human(0)]
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(f.preparedSelections.map(({ provider, model }) => ({ provider, model }))).toEqual([
      { provider: 'new-a', model: 'small-a' },
      { provider: 'other-b', model: 'model-b' },
    ])
    expect(final.items.find((item) => item.sessionId === 'missing')).toMatchObject({
      status: 'failed',
      stage: 'input',
      code: 'no-route',
      retryable: true,
    })
    expect(final.counts.applied).toBe(2)
    f.setConfig({ provider: 'aux', model: 'paired' })
    const retry = await f.runner.start(start('explicit-new'))
    await f.terminal(retry.jobId)
    expect(f.preparedSelections.at(-1)).toMatchObject({ provider: 'aux', model: 'paired' })
    assertDisposed(f.leases)
  })
  it('discloses full-log cold IO while folding bounded genuine user input with exact inherited cut and ignoring native titles', async () => {
    const f = await setup({ ids: ['a'], workerConcurrency: 1 })
    f.sources.get('a')!.header = header('a', '/different/repo', true)
    f.sources.get('a')!.inherited = 2
    f.sources.get('a')!.events = [
      event('request/header', 0, { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' }),
      human(1, 'inherited human'),
    ]
    for (let i = 2; i < 1000; i++) f.sources.get('a')!.events.push(human(i, `human-${i}`))
    f.sources.get('a')!.events.push(human(1000, 'scheduled injected prompt', 'schedule'))
    f.sources.get('a')!.events.push(human(1001, 'tool injected prompt', 'tool'))
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(ORGANIZATION_BATCH_READ_METADATA).toEqual({
      fullLogRead: true,
      boundedPhysicalIO: false,
      projectionMode: 'none',
      titleWanted: false,
    })
    const input = JSON.parse((f.calls[0]!.messages[0]!.content[0] as { text: string }).text)
    expect(input).toMatchObject({
      titleWanted: false,
      currentProviderTitle: null,
      humanWatermark: 999,
      inputTruncated: true,
    })
    expect(input.humanMessages).toHaveLength(7)
    expect(input.humanMessages[0]).toMatchObject({ seq: 1, inherited: true })
    expect(input.humanMessages.at(-1)).toMatchObject({ seq: 999, inherited: false })
    expect(JSON.stringify(input)).not.toContain('injected prompt')
    expect(final.counts.applied).toBe(1)
    expect(f.store.assignment('ws', 'a')!.inputSeq).toBe(999)
    expect(f.sources.get('a')!.events).toHaveLength(1002)
    for (const [, opts] of f.query.observeSession.mock.calls) expect(opts).toMatchObject({ projectionMode: 'none' })
    assertDisposed(f.leases)
  })
  it('always disposes observations when history getters fail and isolates those failures from other items', async () => {
    const f = await setup()
    f.sources.get('a')!.broken = true
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(final.counts).toMatchObject({ failed: 1, applied: 1 })
    expect(JSON.stringify(final)).not.toContain('private')
    assertDisposed(f.leases)
  })
  it('isolates transient read failures as explicitly retryable without automatically consuming another model request', async () => {
    const f = await setup({ ids: ['a', 'b'] })
    let failed = false
    f.setRead(async (id) => {
      if (id === 'a' && !failed) {
        failed = true
        throw new Error('private transient IO')
      }
    })
    const first = await f.terminal((await f.runner.start(start())).jobId)
    expect(first.items[0]).toMatchObject({ status: 'failed', stage: 'input', code: 'unavailable', retryable: true })
    expect(first.counts).toMatchObject({ failed: 1, applied: 1 })
    expect(f.calls).toHaveLength(1)
    const next = await f.runner.retry({
      action: 'batch-retry',
      requestId: 'read-retry',
      workspaceId: 'ws',
      jobId: first.jobId,
      expectedRevision: first.revision,
      sessionIds: ['a'],
    })
    expect((await f.terminal(next.jobId)).counts.applied).toBe(1)
    expect(f.calls).toHaveLength(2)
    assertDisposed(f.leases)
  })
  it('requires both explicit UI policy and config capability to create; false strictly rejects model create rather than silently accepting it', async () => {
    const f = await setup({ ids: ['a'] })
    await expect(f.runner.start(start('denied', true))).rejects.toMatchObject({ code: 'conflict' })
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
    f.setConfig({ allowCreate: true })
    f.setOutput(() =>
      JSON.stringify({
        title: 'ignored',
        classification: { kind: 'create', name: 'New', description: 'Must not be created' },
        reason: 'Reason',
      }),
    )
    const rejected = await f.terminal((await f.runner.start(start('false', false))).jobId)
    expect(rejected.items[0]).toMatchObject({ status: 'failed', code: 'invalid-output' })
    expect(f.store.snapshot('ws').taskSets).toHaveLength(1)
    const created = await f.terminal((await f.runner.start(start('true', true))).jobId)
    expect(created.counts.applied).toBe(1)
    expect(f.store.snapshot('ws').taskSets).toHaveLength(2)
  })
  it('coalesces same request id before awaits and joins the original durable job despite later roster/config changes', async () => {
    const f = await setup({ ids: ['a'] }),
      gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const first = f.runner.start(start()),
      second = f.runner.start(start())
    expect(first).toBe(second)
    const job = await first
    expect((await second).jobId).toBe(job.jobId)
    await entered.promise
    f.members.set('ws', ['b'])
    f.setConfig({ maxOutputTokens: 500 })
    expect((await f.runner.start(start())).jobId).toBe(job.jobId)
    await expect(f.runner.start(start('start', true))).rejects.toMatchObject({ code: 'conflict' })
    gate.resolve()
    await f.terminal(job.jobId)
    expect(f.calls).toHaveLength(1)
  })
  it('keeps a manual-null placement eligible and rejects a late manual move as stale', async () => {
    const f = await setup({ ids: ['a', 'locked'] }),
      gate = deferred(),
      entered = deferred()
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      sessionId: 'locked',
      taskSetId: null,
      expectedAssignmentRevision: 0,
      requestId: 'lock-null',
    })
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    expect(job.items.map((item) => item.sessionId)).toEqual(['a', 'locked'])
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      sessionId: 'a',
      taskSetId: null,
      expectedAssignmentRevision: 0,
      requestId: 'late-null',
    })
    gate.resolve()
    expect((await f.terminal(job.jobId)).items[0]).toMatchObject({
      status: 'skipped',
      code: 'stale',
      retryable: false,
    })
    expect(f.store.assignment('ws', 'a')).toMatchObject({ source: 'manual', taskSetId: null, locked: false })
  })
  it('retains original queued intent even when a late manual write fails', async () => {
    const f = await setup({ ids: ['a'] }),
      gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    f.organization.unit.putRecord.mockRejectedValueOnce(new Error('ordinary failure'))
    await expect(
      f.store.mutate({
        action: 'move',
        workspaceId: 'ws',
        sessionId: 'a',
        taskSetId: null,
        expectedAssignmentRevision: 0,
        requestId: 'failed-manual',
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    gate.resolve()
    expect((await f.terminal(job.jobId)).items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
  })
  it('rejects taxonomy edits but does not invalidate taxonomy for another Session drag', async () => {
    const f = await setup({ ids: ['a'] }),
      gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      sessionId: 'unrelated',
      taskSetId: null,
      expectedAssignmentRevision: 0,
      requestId: 'other',
    })
    gate.resolve()
    expect((await f.terminal(job.jobId)).counts.applied).toBe(1)
    const g = await setup({ ids: ['a'] }),
      editGate = deferred(),
      editEntered = deferred()
    g.setModel(async () => {
      editEntered.resolve()
      await editGate.promise
    })
    const edited = await g.runner.start(start())
    await editEntered.promise
    await g.store.mutate({
      action: 'update',
      workspaceId: 'ws',
      requestId: 'roster-edit',
      taskSetId: g.group.id,
      draft: { name: 'Renamed', description: 'Changed definition' },
      expectedRosterRevision: g.store.snapshot('ws').rosterRevision,
    })
    editGate.resolve()
    expect((await g.terminal(edited.jobId)).items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
  })
  it('skips changed input revisions/cursors or removed native members without automatic fresh model consumption', async () => {
    for (const change of ['revision', 'cursor', 'membership'] as const) {
      const f = await setup({ ids: ['a'] }),
        gate = deferred(),
        entered = deferred()
      f.setModel(async () => {
        entered.resolve()
        await gate.promise
      })
      const job = await f.runner.start(start())
      await entered.promise
      if (change === 'revision') f.sources.get('a')!.revision = 'new-revision'
      if (change === 'cursor') f.sources.get('a')!.events.push(human(2, 'new task'))
      if (change === 'membership') f.members.set('ws', [])
      gate.resolve()
      expect((await f.terminal(job.jobId)).items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
      expect(f.calls).toHaveLength(1)
      expect(f.store.assignment('ws', 'a')).toBeUndefined()
      assertDisposed(f.leases)
    }
  })
  it('permits genuinely unattached cold Sessions but rejects attachment/lifecycle changes in the acceptance queue', async () => {
    const f = await setup({ ids: ['a'] }),
      gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    const attached = makeSession('a', [], header('a'))
    f.live.set('a', attached)
    gate.resolve()
    expect((await f.terminal(job.jobId)).items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
    expect(f.dependencies.sessions.get).toHaveBeenCalled()
  })
  it('records usage but never stops new jobs at legacy aggregate budget limits', async () => {
    const f = await setup({
      ids: ['a', 'b', 'c'],
      workerConcurrency: 1,
      config: { budget: { maxAttempts: 1, maxTotalInputBytes: 1, maxOutputTokens: 100, timeoutMs: 1 } },
    })
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(final.counts).toMatchObject({ applied: 3, failed: 0, active: 0, pending: 0 })
    expect(f.calls).toHaveLength(3)
    expect(f.calls[0]!.maxTokens).toBe(baseConfig.maxOutputTokens)
    const saved = f.audit.getJob(final.jobId)!
    expect(saved.policy.unlimited).toBe(true)
    expect(saved.usage.attempts).toBe(3)
    expect(saved.usage.inputBytes).toBe(saved.items.reduce((bytes, item) => bytes + item.inputBytes!, 0))
  })
  it('does not impose a total job deadline while each normal model call stays bounded', async () => {
    let time = 0
    const f = await setup({
      ids: ['a', 'b', 'c'],
      workerConcurrency: 1,
      now: () => time,
      config: { budget: { maxAttempts: 256, maxTotalInputBytes: 131072, maxOutputTokens: 1000, timeoutMs: 100 } },
    })
    const gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      entered.resolve()
      await gate.promise
    })
    const job = await f.runner.start(start())
    await entered.promise
    time = 101
    gate.resolve()
    const final = await f.terminal(job.jobId)
    expect(final.counts).toMatchObject({ applied: 3, failed: 0 })
    expect(f.calls).toHaveLength(3)
  })
  it('does not treat slow initial durable publication as an exhausted job deadline', async () => {
    let time = 0
    const f = await setup({
      ids: ['a'],
      now: () => time,
      config: { budget: { maxAttempts: 256, maxTotalInputBytes: 131072, maxOutputTokens: 1000, timeoutMs: 100 } },
    })
    const gate = deferred(),
      entered = deferred()
    f.storage.unit.putRecord.mockImplementationOnce(async (table, key, value) => {
      entered.resolve()
      await gate.promise
      f.storage.data[table]!.set(key, structuredClone(value))
    })
    const starting = f.runner.start(start())
    await entered.promise
    time = 101
    gate.resolve()
    const job = await starting,
      final = await f.terminal(job.jobId)
    expect(final.items[0]).toMatchObject({ status: 'applied', retryable: false })
    expect(f.calls).toHaveLength(1)
    expect(f.query.observeSession).toHaveBeenCalled()
  })
  it('counts post-commit cancellation exactly without rollback claims or losing already accepted assignments', async () => {
    const f = await setup({ ids: ['a', 'b'], workerConcurrency: 1 })
    const gate = deferred(),
      entered = deferred()
    f.organization.unit.putRecord.mockImplementationOnce(async (table, key, value) => {
      entered.resolve()
      await gate.promise
      f.organization.data[table]!.set(key, structuredClone(value))
    })
    const job = await f.runner.start(start())
    await entered.promise
    const cancelling = f.runner.cancel({
      action: 'batch-cancel',
      requestId: 'cancel',
      workspaceId: 'ws',
      jobId: job.jobId,
      expectedRevision: f.runner.status(job.jobId)!.revision,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    gate.resolve()
    const final = await cancelling
    expect(final.state).toBe('cancelled')
    expect(final.counts).toMatchObject({ applied: 1, cancelled: 1, total: 2 })
    expect(f.store.assignment('ws', 'a')!.taskSetId).toBe(f.group.id)
    expect(f.store.assignment('ws', 'b')).toBeUndefined()
    expect(f.calls).toHaveLength(1)
    const persisted = f.storage.data.jobs!.get(organizationAuditRecordKey(job.jobId)) as OrganizationBatchJobRecord
    expect(persisted.items.map((item) => item.status)).toEqual(['applied', 'cancelled'])
  })
  it('explicit retry creates a new job and request id only for selected failed/retryable items, never automatic consumption', async () => {
    const f = await setup({ ids: ['a', 'b', 'c'] })
    f.setModel(async (call) => {
      if (call.sessionId !== 'b') throw new Error('private provider failure')
    })
    const first = await f.terminal((await f.runner.start(start())).jobId)
    expect(first.counts).toMatchObject({ failed: 2, applied: 1 })
    expect(f.calls).toHaveLength(3)
    const firstRequests = f.audit.getJob(first.jobId)!.items.map((item) => item.requestId)
    f.setModel(undefined)
    const retry = await f.runner.retry({
      action: 'batch-retry',
      requestId: 'retry',
      workspaceId: 'ws',
      jobId: first.jobId,
      expectedRevision: first.revision,
      sessionIds: ['c'],
    })
    expect(retry.jobId).not.toBe(first.jobId)
    expect(retry.items.map((item) => item.sessionId)).toEqual(['c'])
    expect((await f.terminal(retry.jobId)).counts.applied).toBe(1)
    expect(f.audit.getJob(retry.jobId)!.items[0]!.requestId).not.toBe(firstRequests[2])
    expect(f.calls).toHaveLength(4)
    await expect(
      f.runner.retry({
        action: 'batch-retry',
        requestId: 'bad-retry',
        workspaceId: 'ws',
        jobId: first.jobId,
        expectedRevision: first.revision,
        sessionIds: ['b'],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
  })
  it('does not recapture manual intent or retry policy after explicit failed selection changes', async () => {
    const f = await setup({ ids: ['a'] })
    f.setModel(async () => {
      throw new Error('provider failure')
    })
    const first = await f.terminal((await f.runner.start(start())).jobId)
    // A named task set is what settles a Session now, so this is the manual intent
    // that has to fence the retry.
    await f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      sessionId: 'a',
      taskSetId: f.group.id,
      expectedAssignmentRevision: 0,
      requestId: 'manual-after-failure',
    })
    await expect(
      f.runner.retry({
        action: 'batch-retry',
        requestId: 'retry',
        workspaceId: 'ws',
        jobId: first.jobId,
        expectedRevision: first.revision,
        sessionIds: ['a'],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(f.calls).toHaveLength(1)
  })
  it('never replays recovered running jobs or unknown-dispatch consumption on fresh mount', async () => {
    const f = await setup({ ids: ['a'] })
    const dto = await f.audit.startJob({
      requestId: 'old-start',
      workspaceId: 'ws',
      sessionIds: ['a'],
      policy: captureOrganizationBatchPolicy(),
      isCurrent: () => true,
    })
    await f.audit.dispose()
    const recovered = new OrganizationAuditStore(f.storage.unit)
    await recovered.load()
    const runner = createOrganizationBatchRunner(
      {
        ...f.dependencies,
        audit: recovered,
        execution: { llm: f.llm, audit: recovered },
        acceptanceAudit: recovered,
      } as unknown as OrganizationBatchRunnerDependencies,
      { config: () => baseConfig },
    )
    cleanup.push(async () => {
      await runner.dispose()
      await recovered.dispose()
    })
    const job = runner.status(dto.jobId)!
    expect(job.state).toBe('interrupted')
    expect(job.items[0]).toMatchObject({ status: 'interrupted', code: 'unknown-dispatch', retryable: false })
    expect((await runner.start(start('old-start'))).jobId).toBe(dto.jobId)
    await expect(
      runner.retry({
        action: 'batch-retry',
        requestId: 'retry-unknown',
        workspaceId: 'ws',
        jobId: dto.jobId,
        expectedRevision: job.revision,
        sessionIds: ['a'],
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.llm.prepareCall).not.toHaveBeenCalled()
  })
  it('disposal immediately aborts and blocks new jobs, drains providers ignoring abort, and never closes parent storage or stops Session Agents', async () => {
    const f = await setup({ ids: ['a', 'b', 'c'] }),
      gate = deferred(),
      entered = deferred()
    f.setModel(async () => {
      if (f.calls.length === 2) entered.resolve()
      await gate.promise
    })
    await f.runner.start(start())
    await entered.promise
    const disposed = f.runner.dispose()
    let settled = false
    void disposed.then(() => {
      settled = true
    })
    expect(f.calls.every((call) => call.signal!.aborted)).toBe(true)
    await expect(f.runner.start(start('new'))).rejects.toMatchObject({ code: 'unavailable' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    gate.resolve()
    await disposed
    expect(f.calls).toHaveLength(2)
    expect(f.storage.unit.close).not.toHaveBeenCalled()
    assertDisposed(f.leases)
  })
  it('shares a hard pool of four across simultaneous jobs instead of multiplying per-job concurrency', async () => {
    const f = await setup({
      ids: ['a', 'b', 'c', 'd'],
      workerConcurrency: 4,
      config: { readConcurrency: 4, modelConcurrency: 4 },
    })
    const gate = deferred(),
      four = deferred()
    let active = 0,
      maximum = 0
    f.setModel(async () => {
      maximum = Math.max(maximum, ++active)
      if (active === 4) four.resolve()
      await gate.promise
      active--
    })
    const first = await f.runner.start(start('first')),
      second = await f.runner.start(start('second'))
    await four.promise
    expect(maximum).toBe(4)
    expect(f.calls).toHaveLength(4)
    gate.resolve()
    await f.terminal(first.jobId)
    await f.terminal(second.jobId)
    expect(maximum).toBe(4)
    expect(f.calls).toHaveLength(4) // Second queued candidates became classified; no hidden second model call.
  })
  it('rechecks single-Host native attachment and original intent inside the queued acceptance slot', async () => {
    const f = await setup({ ids: ['a'] }),
      block = deferred(),
      blocked = deferred(),
      queued = deferred()
    f.organization.unit.putRecord.mockImplementationOnce(async (table, key, value) => {
      blocked.resolve()
      await block.promise
      f.organization.data[table]!.set(key, structuredClone(value))
    })
    const blocker = f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      requestId: 'unrelated-blocker',
      sessionId: 'other',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    await blocked.promise
    const assign = f.store.assignAutomatic.bind(f.store)
    vi.spyOn(f.store, 'assignAutomatic').mockImplementation((input) => {
      queued.resolve()
      return assign(input)
    })
    const job = await f.runner.start(start())
    await queued.promise
    const attached = makeSession('a', [], header('a'))
    f.live.set('a', attached)
    block.resolve()
    await blocker
    const final = await f.terminal(job.jobId)
    expect(final.items[0]).toMatchObject({ status: 'skipped', retryable: false })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
    expect(f.calls).toHaveLength(1)
  })
  it('uses optional public persistence stat as a last read-only preflight, never as a cross-medium CAS', async () => {
    const f = await setup({ ids: ['a'] })
    const persistence = {
      identity: Symbol('persistence'),
      stat: vi.fn(async () => ({ header: header('a'), revision: 'changed' as SessionPersistenceRevision })),
    }
    const runner = createOrganizationBatchRunner(
      { ...f.dependencies, sessionPersistence: persistence } as unknown as OrganizationBatchRunnerDependencies,
      { config: () => baseConfig },
    )
    cleanup.push(() => runner.dispose())
    const job = await runner.start(start())
    const final = await f.terminal(job.jobId)
    expect(persistence.stat).toHaveBeenCalledWith('a', { signal: expect.any(AbortSignal) })
    expect(final.items[0]).toMatchObject({ status: 'skipped', code: 'stale' })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
    assertDisposed(f.leases)
  })
  it('fails closed for unavailable source freshness instead of inventing a live cold Session', async () => {
    const f = await setup({ ids: ['a'] })
    delete f.sources.get('a')!.revision
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(final.items[0]).toMatchObject({ status: 'skipped', code: 'stale', retryable: false })
    expect(f.calls).toHaveLength(1)
    expect(f.live.size).toBe(0)
    assertDisposed(f.leases)
  })
  it('does not blindly recapture another item taxonomy fence after this job creates a group', async () => {
    const f = await setup({ ids: ['a', 'b'], config: { allowCreate: true } })
    f.setOutput(() =>
      JSON.stringify({
        title: null,
        classification: { kind: 'create', name: 'New taxonomy', description: 'New category' },
        reason: 'Distinct task',
      }),
    )
    const final = await f.terminal((await f.runner.start(start('create', true))).jobId)
    expect(final.counts).toMatchObject({ applied: 1, skipped: 1 })
    expect(final.items.filter((item) => item.status === 'skipped')[0]).toMatchObject({ code: 'stale' })
    expect(f.store.snapshot('ws').taskSets).toHaveLength(2)
    expect(f.calls).toHaveLength(2) // No automatic recapture/retry against the newly changed roster.
  })
  it('honestly retains a created empty group when late manual intent blocks its assignment', async () => {
    const f = await setup({ ids: ['a'], config: { allowCreate: true } }),
      gate = deferred(),
      entered = deferred()
    f.setOutput(() =>
      JSON.stringify({
        title: null,
        classification: { kind: 'create', name: 'New group', description: '' },
        reason: 'Reason',
      }),
    )
    f.organization.unit.putRecord.mockImplementationOnce(async (table, key, value) => {
      entered.resolve()
      await gate.promise
      f.organization.data[table]!.set(key, structuredClone(value))
    })
    const job = await f.runner.start(start('create', true))
    await entered.promise
    const manual = f.store.mutate({
      action: 'move',
      workspaceId: 'ws',
      requestId: 'manual-during-ensure',
      sessionId: 'a',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    gate.resolve()
    await manual
    const final = await f.terminal(job.jobId)
    expect(final.counts.skipped).toBe(1)
    expect(f.store.snapshot('ws').taskSets).toHaveLength(2)
    expect(f.store.assignment('ws', 'a')).toMatchObject({ source: 'manual', locked: false, taskSetId: null })
    const request = f.audit.getJob(job.jobId)!.items[0]!.requestId!
    expect(f.audit.get(request)!.outcome!.outcome).toHaveProperty('createdTaskSetId')
  })
  it('blocks model dispatch after prepared audit fails and enforces strict direct API validation', async () => {
    const f = await setup({ ids: ['a'] })
    vi.spyOn(f.audit, 'persistPreparedRequest').mockRejectedValueOnce(new Error('private prepared write failure'))
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(final.items[0]).toMatchObject({ status: 'failed', stage: 'audit', code: 'audit-failed', retryable: false })
    expect(f.calls).toHaveLength(0)
    assertDisposed(f.leases)
    await expect(f.runner.start({ ...start(), prompt: 'raw' } as OrganizationBatchStartRequest)).rejects.toMatchObject({
      code: 'invalid-request',
    })
    expect(() =>
      createOrganizationBatchRunner(f.dependencies as unknown as OrganizationBatchRunnerDependencies, {
        config: () => baseConfig,
        workerConcurrency: 5,
      }),
    ).toThrow('invalid-request')
  })
  it('does not expose provider causes and marks unknown terminal audit consumption as interrupted/nonretryable', async () => {
    const f = await setup({ ids: ['a'] })
    vi.spyOn(f.audit, 'persistTerminal').mockRejectedValueOnce(new Error('private audit IO uncertain'))
    const final = await f.terminal((await f.runner.start(start())).jobId)
    expect(final.items[0]).toMatchObject({
      status: 'interrupted',
      stage: 'dispatch',
      code: 'unknown-dispatch',
      retryable: false,
    })
    expect(f.store.assignment('ws', 'a')).toBeUndefined()
    expect(JSON.stringify(final)).not.toMatch(/private|prompt|config|provider|messages|inputBytes/)
  })
})
