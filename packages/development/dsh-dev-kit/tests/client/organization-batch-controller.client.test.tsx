import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOrganizationBatchController,
  organizationBatchUrl,
  organizationBatchAttemptKey,
  readOrganizationBatchBody,
  validOrganizationBatchJob,
  ORGANIZATION_BATCH_BODY_BYTES,
  type OrganizationBatchController,
} from '../../src/client/organization/batch-controller.ts'
import { organizationUrl } from '../../src/client/organization/controller.ts'
import {
  DEFAULT_ORGANIZATION_BATCH_BUDGET,
  organizationBatchCounts,
  type OrganizationBatchItemDTO,
  type OrganizationBatchJobDTO,
} from '../../src/session-organization/batch-types.ts'

const makeJob = (
  workspaceId = 'ws',
  items: readonly OrganizationBatchItemDTO[] = [],
  state: OrganizationBatchJobDTO['state'] = 'completed',
  jobId = 'job',
): OrganizationBatchJobDTO => ({
  workspaceId,
  jobId,
  state,
  revision: 'revision-one',
  startedAt: 1,
  updatedAt: 2,
  allowCreate: false,
  budget: { ...DEFAULT_ORGANIZATION_BATCH_BUDGET },
  items,
  counts: organizationBatchCounts(items),
})
const running = () =>
  makeJob(
    'ws',
    [
      { sessionId: 'applied', status: 'applied', retryable: false, taskSetId: 'category' },
      { sessionId: 'pending', status: 'pending', retryable: false },
    ],
    'running',
  )
const capabilities = { available: true, historicalReadFullLog: true }
const list = (jobs: readonly OrganizationBatchJobDTO[] = [], available = true) =>
  new Response(JSON.stringify({ jobs, capabilities: { ...capabilities, available } }))
const post = (job: OrganizationBatchJobDTO) => new Response(JSON.stringify({ job }))
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const controllers: OrganizationBatchController[] = []
function controller(
  fetcher: typeof fetch,
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
) {
  const c = createOrganizationBatchController({
    fetch: fetcher,
    url: () => organizationBatchUrl(organizationUrl('https://example.test/prefix/')),
    document: doc,
    storage,
  })
  controllers.push(c)
  return c
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
function attemptStorage() {
  const values = new Map<string, string>()
  return {
    values,
    storage: {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        values.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        values.delete(key)
      }),
    },
  }
}
function documentVisibility() {
  const events = new EventTarget()
  let visibilityState: DocumentVisibilityState = 'visible'
  const add = vi.fn(events.addEventListener.bind(events)),
    remove = vi.fn(events.removeEventListener.bind(events))
  return {
    doc: {
      get visibilityState() {
        return visibilityState
      },
      addEventListener: add,
      removeEventListener: remove,
    },
    change(next: DocumentVisibilityState) {
      visibilityState = next
      events.dispatchEvent(new Event('visibilitychange'))
    },
    add,
    remove,
  }
}
afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('batch demand-scoped immutable HTTP controller', () => {
  it('has no fetch before retain, shares leases, and uses the deployment base with same-origin credentials', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(list())
    const c = controller(fetcher),
      notify = vi.fn()
    const unsubscribe = c.subscribe('ws', notify)
    c.getSnapshot('ws')
    c.refresh('ws')
    expect(await c.start('ws', false)).toBe(false)
    expect(fetcher).not.toHaveBeenCalled()
    const one = c.retain('ws'),
      two = c.retain('ws')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      'https://example.test/prefix/dev-kit/api/session-organization/batch?workspaceId=ws',
    )
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'ready', jobs: [], pending: false, capabilities })
    expect(notify).toHaveBeenCalled()
    one.dispose()
    two.dispose()
    unsubscribe()
    c.refresh('ws')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(organizationBatchUrl(new URL('https://host.test/base/org')).pathname).toBe('/base/org/batch')
    expect(() => organizationBatchUrl(new URL('file:///org'))).toThrow('invalid-origin')
    expect(organizationBatchUrl(new URL('dsh-app://app/base/org')).pathname).toBe('/base/org/batch')
  })
  it('serializes a detached batch override and freezes the captured model in the returned job', async () => {
    const selection = { route: 'explicit' as const, provider: 'provider-x', model: 'aux-987' }
    const saved = { ...makeJob(), model: { ...selection } }
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(post(saved))
    const c = controller(fetcher),
      lease = c.retain('ws')
    await flush()
    const pending = c.start('ws', false, selection)
    selection.model = 'mutated-after-submit'
    expect(await pending).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toMatchObject({ model: saved.model })
    expect(c.getSnapshot('ws').jobs[0]!.model).toEqual(saved.model)
    expect(Object.isFrozen(c.getSnapshot('ws').jobs[0]!.model)).toBe(true)
    lease.dispose()
  })
  it('rejects unsafe model DTO fields and a server acknowledgement that ignores the chosen model', async () => {
    expect(validOrganizationBatchJob({ ...makeJob(), model: { route: 'session' } }, 'ws')).toBe(true)
    for (const model of [
      { route: 'bogus' },
      { route: 'explicit', provider: 'p' },
      { route: 'explicit', provider: 'p', model: 'm', apiKey: 'never-render-this' },
    ])
      expect(validOrganizationBatchJob({ ...makeJob(), model }, 'ws')).toBe(false)
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post({ ...makeJob(), model: { route: 'session' } }))
    const c = controller(fetcher),
      lease = c.retain('ws')
    await flush()
    expect(await c.start('ws', false, { route: 'explicit', provider: 'p', model: 'm' })).toBe(false)
    expect(c.getSnapshot('ws').status).toBe('invalid')
    expect(c.getSnapshot('ws').jobs).toEqual([])
    lease.dispose()
  })
  it('does not poll settled jobs and polls only running jobs while leased and visible at the 1500ms default', async () => {
    vi.useFakeTimers()
    const visibility = documentVisibility()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => list([running()]))
    const c = controller(fetcher, visibility.doc),
      lease = c.retain('ws')
    await flush()
    await vi.advanceTimersByTimeAsync(1499)
    expect(fetcher).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetcher).toHaveBeenCalledTimes(2)
    visibility.change('hidden')
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    visibility.change('visible')
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(3)
    fetcher.mockImplementation(async () => list([makeJob()]))
    await vi.advanceTimersByTimeAsync(1500)
    expect(fetcher).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(4)
    lease.dispose()
    expect(visibility.remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })
  it('retaining a hidden document does not fetch; visibility begins one read and closing aborts only HTTP', async () => {
    const visibility = documentVisibility()
    visibility.change('hidden')
    const pending = deferred<Response>(),
      fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise)
    const c = controller(fetcher, visibility.doc),
      lease = c.retain('ws')
    expect(fetcher).not.toHaveBeenCalled()
    visibility.change('visible')
    expect(fetcher).toHaveBeenCalledTimes(1)
    const signal = fetcher.mock.calls[0]![1]!.signal!
    lease.dispose()
    lease.dispose()
    expect(signal.aborted).toBe(true)
    pending.resolve(list([running()]))
    await flush()
    expect(c.getSnapshot('ws').jobs).toEqual([])
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true)
  })
  it.each(['GET', 'POST'] as const)(
    'detaches and deep-freezes all records, arrays, rows, counts, budgets and capabilities on %s admission',
    async (method) => {
      const incoming = makeJob('ws', [
        {
          sessionId: 'sid',
          status: 'failed',
          stage: 'terminal',
          code: 'provider-failed',
          retryable: true,
          taskSetId: null,
        },
      ])
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(method === 'GET' ? list([incoming]) : list())
        .mockResolvedValueOnce(post(incoming))
      const c = controller(fetcher)
      if (method === 'GET') vi.spyOn(JSON, 'parse').mockReturnValueOnce({ jobs: [incoming], capabilities })
      c.retain('ws')
      await flush()
      if (method === 'POST') {
        vi.spyOn(JSON, 'parse').mockReturnValueOnce({ job: incoming })
        expect(await c.start('ws', false)).toBe(true)
      }
      const state = c.getSnapshot('ws'),
        job = state.jobs[0]!
      expect(
        [state, state.jobs, state.capabilities, job, job.items, job.items[0], job.counts, job.budget].every(
          Object.isFrozen,
        ),
      ).toBe(true)
      expect(job).not.toBe(incoming)
      expect(job.items).not.toBe(incoming.items)
      expect(job.items[0]).not.toBe(incoming.items[0])
      expect(job.counts).not.toBe(incoming.counts)
      expect(job.budget).not.toBe(incoming.budget)
      expect(Reflect.set(job.items[0]!, 'retryable', false)).toBe(false)
      expect(Reflect.set(job.counts, 'failed', 0)).toBe(false)
      expect(Reflect.set(job.budget, 'maxAttempts', 0)).toBe(false)
      expect(() => (job.items as unknown as unknown[]).push({})).toThrow(TypeError)
      expect(Reflect.set(incoming.items[0]!, 'code', 'timeout')).toBe(true)
      expect(job.items[0]!.code).toBe('provider-failed')
    },
  )
  it.each([
    [
      'root',
      (body: any) => {
        body.rawProviderError = 'secret'
      },
    ],
    [
      'job',
      (body: any) => {
        body.jobs[0].privatePrompt = 'secret'
      },
    ],
    [
      'item',
      (body: any) => {
        body.jobs[0].items[0].raw = 'secret'
      },
    ],
    [
      'counts',
      (body: any) => {
        body.jobs[0].counts.failed = 99
      },
    ],
    [
      'budget',
      (body: any) => {
        body.jobs[0].budget.tokens = 1
      },
    ],
    [
      'capabilities',
      (body: any) => {
        body.capabilities.extra = true
      },
    ],
    [
      'unknown outcome retryable',
      (body: any) => {
        body.jobs[0].items[0] = { sessionId: 'sid', status: 'interrupted', code: 'unknown-dispatch', retryable: true }
      },
    ],
    [
      'duplicate jobs',
      (body: any) => {
        body.jobs.push(body.jobs[0])
      },
    ],
    [
      'wrong workspace',
      (body: any) => {
        body.jobs[0].workspaceId = 'other'
      },
    ],
  ])('rejects %s and keeps old saved data', async (_name, corrupt) => {
    const job = makeJob('ws', [{ sessionId: 'sid', status: 'failed', retryable: true }])
    const body = JSON.parse(JSON.stringify({ jobs: [job], capabilities }))
    corrupt(body)
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([job]))
      .mockResolvedValueOnce(new Response(JSON.stringify(body)))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').jobs
    c.refresh('ws')
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'invalid', error: 'invalid-response', pending: false })
    expect(c.getSnapshot('ws').jobs).toBe(old)
  })
  it('rejects wrong counts, duplicates and active items in a terminal DTO using shared vocabulary validators', () => {
    expect(validOrganizationBatchJob(makeJob(), 'ws')).toBe(true)
    expect(validOrganizationBatchJob({ ...running(), state: 'cancelled' }, 'ws')).toBe(false)
    expect(validOrganizationBatchJob({ ...makeJob(), revision: '' }, 'ws')).toBe(false)
    expect(
      validOrganizationBatchJob(
        makeJob('ws', [
          { sessionId: 'same', status: 'skipped', retryable: false },
          { sessionId: 'same', status: 'skipped', retryable: false },
        ]),
        'ws',
      ),
    ).toBe(false)
  })
  it.each([401, 403, 503])(
    'marks HTTP %s unavailable and preserves old facts without automatic retry',
    async (status) => {
      vi.useFakeTimers()
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(list([makeJob()]))
        .mockResolvedValueOnce(new Response(null, { status }))
      const c = controller(fetcher)
      c.retain('ws')
      await flush()
      const old = c.getSnapshot('ws').jobs
      c.refresh('ws')
      await flush()
      expect(c.getSnapshot('ws')).toMatchObject({ status: 'unavailable', error: 'unavailable' })
      expect(c.getSnapshot('ws').jobs).toBe(old)
      expect(await c.start('ws', true)).toBe(false)
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetcher).toHaveBeenCalledTimes(2)
    },
  )
  it('keeps old data on failed GET and does not invent revision queries or a 304 protocol', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([makeJob()]))
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').jobs
    c.refresh('ws')
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'failed', error: 'request-failed' })
    expect(c.getSnapshot('ws').jobs).toBe(old)
    c.refresh('ws')
    await flush()
    expect(c.getSnapshot('ws').status).not.toBe('ready')
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.has('revision')).toBe(false)
  })
  it('reads a single job with current capabilities and strictly validates its identity', async () => {
    const job = makeJob()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([job]))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ job: { ...job, revision: 'two' }, capabilities: { ...capabilities, available: false } }),
        ),
      )
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    c.refresh('ws', 'job')
    await flush()
    expect(c.getSnapshot('ws').jobs[0]!.revision).toBe('two')
    expect(c.getSnapshot('ws').capabilities?.available).toBe(false)
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('jobId')).toBe('job')
  })
  it('starts with an explicit boolean and fresh UUID, cancels with current expectedRevision without rolling back applied facts', async () => {
    const cancelled = makeJob(
      'ws',
      [
        { sessionId: 'applied', status: 'applied', retryable: false, taskSetId: 'category' },
        { sessionId: 'pending', status: 'cancelled', code: 'cancelled', retryable: false },
      ],
      'cancelled',
    )
    const wait = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(running()))
      .mockReturnValueOnce(wait.promise)
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    expect(await c.start('ws', true)).toBe(true)
    const startBody = JSON.parse(String(fetcher.mock.calls[1]![1]!.body))
    expect(startBody).toEqual({
      action: 'batch-start',
      workspaceId: 'ws',
      requestId: expect.any(String),
      allowCreate: true,
    })
    expect(startBody.requestId).toMatch(/^[\da-f-]{36}$/u)
    const old = c.getSnapshot('ws').jobs
    const operation = c.cancel('ws', 'job')
    expect(c.getSnapshot('ws').pending).toBe('cancel')
    expect(c.getSnapshot('ws').jobs).toBe(old)
    expect(c.getSnapshot('ws').jobs[0]!.counts.applied).toBe(1)
    const cancelBody = JSON.parse(String(fetcher.mock.calls[2]![1]!.body))
    expect(cancelBody).toEqual({
      action: 'batch-cancel',
      workspaceId: 'ws',
      jobId: 'job',
      expectedRevision: 'revision-one',
      requestId: expect.any(String),
    })
    expect(cancelBody.requestId).not.toBe(startBody.requestId)
    wait.resolve(post(cancelled))
    expect(await operation).toBe(true)
    expect(c.getSnapshot('ws').jobs[0]!.counts).toMatchObject({ applied: 1, cancelled: 1 })
    expect(c.getSnapshot('ws').jobs[0]!.items[0]!.taskSetId).toBe('category')
    expect(fetcher.mock.calls.slice(1).every(([url]) => !new URL(String(url)).search)).toBe(true)
  })
  it('canRun false prevents start/retry but owner can cancel a running job', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([running()], false))
      .mockResolvedValueOnce(post(makeJob('ws', [], 'cancelled')))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    expect(await c.start('ws', false)).toBe(false)
    expect(await c.retry('ws', 'job', ['pending'])).toBe(false)
    expect(await c.cancel('ws', 'job')).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('requires an explicit nonempty failed retryable selection and creates a new job without mutating the old one', async () => {
    const oldJob = makeJob(
      'ws',
      [
        { sessionId: 'yes', status: 'failed', code: 'provider-failed', retryable: true },
        { sessionId: 'no', status: 'failed', retryable: false },
        { sessionId: 'unknown', status: 'interrupted', code: 'unknown-dispatch', retryable: false },
      ],
      'interrupted',
    )
    const retryJob = makeJob('ws', [{ sessionId: 'yes', status: 'pending', retryable: false }], 'running', 'retry-job')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([oldJob]))
      .mockResolvedValueOnce(post(retryJob))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const admitted = c.getSnapshot('ws').jobs[0]
    for (const ids of [[], ['no'], ['unknown'], ['missing'], ['yes', 'yes']])
      expect(await c.retry('ws', 'job', ids)).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(await c.retry('ws', 'job', ['yes'])).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({
      action: 'batch-retry',
      requestId: expect.any(String),
      workspaceId: 'ws',
      jobId: 'job',
      expectedRevision: 'revision-one',
      sessionIds: ['yes'],
    })
    expect(c.getSnapshot('ws').jobs).toHaveLength(2)
    expect(c.getSnapshot('ws').jobs[0]).toBe(admitted)
  })
  it('does not replay conflicts, retains old data, disables another mutation until a deliberate refresh, then uses a new UUID', async () => {
    vi.useFakeTimers()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([makeJob()]))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(list([makeJob()]))
      .mockResolvedValueOnce(post(makeJob('ws', [], 'completed', 'new')))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').jobs
    expect(await c.start('ws', false)).toBe(false)
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'failed', error: 'conflict' })
    expect(c.getSnapshot('ws').jobs).toBe(old)
    expect(await c.start('ws', false)).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    c.refresh('ws')
    await flush()
    expect(await c.start('ws', false)).toBe(true)
    const one = JSON.parse(String(fetcher.mock.calls[1]![1]!.body)),
      two = JSON.parse(String(fetcher.mock.calls[3]![1]!.body))
    expect(one.requestId).not.toBe(two.requestId)
  })
  it('fences late POST on close/workspace switch even if fetch ignores abort and never reports success after closing', async () => {
    const late = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([makeJob()]))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(list([makeJob('other')]))
    const c = controller(fetcher),
      oldLease = c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').jobs
    const operation = c.start('ws', false),
      signal = fetcher.mock.calls[1]![1]!.signal!
    oldLease.dispose()
    c.retain('other')
    await flush()
    expect(signal.aborted).toBe(true)
    late.resolve(post(makeJob('ws', [], 'completed', 'late')))
    expect(await operation).toBe(false)
    expect(c.getSnapshot('ws').jobs).toBe(old)
    expect(c.getSnapshot('other').jobs[0]!.workspaceId).toBe('other')
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it('uses a refreshed current revision for cancel and suppresses a disposed POST that ignores abort', async () => {
    const late = deferred<Response>(),
      job = running()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([job]))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: { ...job, revision: 'revision-current' }, capabilities })),
      )
      .mockReturnValueOnce(late.promise)
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    c.refresh('ws', 'job')
    await flush()
    const old = c.getSnapshot('ws').jobs,
      operation = c.cancel('ws', 'job')
    expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body)).expectedRevision).toBe('revision-current')
    c.dispose()
    expect(fetcher.mock.calls[2]![1]!.signal!.aborted).toBe(true)
    late.resolve(post(makeJob('ws', [], 'cancelled')))
    expect(await operation).toBe(false)
    expect(c.getSnapshot('ws').jobs).toBe(old)
  })
  it('fences late reads on disposal; invalid identities do not fetch', async () => {
    const late = deferred<Response>(),
      fetcher = vi.fn<typeof fetch>().mockReturnValue(late.promise)
    const c = controller(fetcher),
      notify = vi.fn()
    c.subscribe('ws', notify)
    c.retain('ws')
    c.dispose()
    const calls = notify.mock.calls.length
    late.resolve(list([running()]))
    await flush()
    expect(notify).toHaveBeenCalledTimes(calls)
    expect(c.getSnapshot('ws').jobs).toEqual([])
    c.retain('ws')
    c.refresh('ws')
    c.retain('/path')
    c.refresh('/path')
    expect(c.getSnapshot('/path')).toMatchObject({ status: 'invalid', error: 'invalid-request' })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('unlimited preview HTTP contract', () => {
  const proposal = (sessionId: string): OrganizationBatchItemDTO => ({
    sessionId,
    status: 'proposed',
    taskSetId: 'category',
    taskSetName: 'Named category',
    retryable: false,
  })
  const preview = (items: readonly OrganizationBatchItemDTO[], jobId = 'preview'): OrganizationBatchJobDTO => ({
    ...makeJob('ws', items, 'completed', jobId),
    preview: true,
    phase: 'preview',
    proposalCount: items.filter((item) => item.status === 'proposed').length,
  })
  it('accepts and freezes 350 safe suggestions without candidate truncation or exposing private proposal data', async () => {
    const items = Array.from({ length: 350 }, (_, index) => proposal(`root-${index}`))
    const job = preview(items)
    expect(validOrganizationBatchJob(job, 'ws')).toBe(true)
    expect(validOrganizationBatchJob({ ...job, proposalCount: 349 }, 'ws')).toBe(false)
    expect(validOrganizationBatchJob({ ...job, preview: false }, 'ws')).toBe(false)
    expect(validOrganizationBatchJob({ ...job, phase: 'private' }, 'ws')).toBe(false)
    expect(validOrganizationBatchJob({ ...job, proposals: [{ privateReason: 'never show' }] }, 'ws')).toBe(false)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(post(job))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const sessionIds = items.map((item) => item.sessionId)
    expect(await c.startPreview('ws', sessionIds)).toBe('preview')
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({
      action: 'batch-start',
      workspaceId: 'ws',
      requestId: expect.any(String),
      preview: true,
      sessionIds,
    })
    expect(c.getSnapshot('ws').jobs[0]?.items).toHaveLength(350)
    expect(c.getSnapshot('ws').jobs[0]?.items[349]?.taskSetName).toBe('Named category')
    expect(Object.isFrozen(c.getSnapshot('ws').jobs[0]?.items[349])).toBe(true)
  })
  it('current-only leases never poll unrelated history and target only the acknowledged run', async () => {
    vi.useFakeTimers()
    const historyFetch = vi.fn<typeof fetch>().mockResolvedValue(list([running()]))
    const idle = controller(historyFetch)
    idle.retain('ws', true)
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(historyFetch).toHaveBeenCalledTimes(1)
    const current = {
      ...preview([{ sessionId: 'one', status: 'pending', retryable: false }]),
      state: 'running' as const,
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(current))
      .mockResolvedValue(new Response(JSON.stringify({ job: current, capabilities })))
    const c = controller(fetcher)
    const lease = c.retain('ws', true)
    await flush()
    expect(await c.startPreview('ws', ['one'])).toBe('preview')
    await vi.advanceTimersByTimeAsync(1500)
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.get('jobId')).toBe('preview')
    lease.dispose()
  })
  it.each(['network', 'invalid-ack', 'unavailable'] as const)(
    'recovers %s start acknowledgement only by its original request receipt',
    async (kind) => {
      const job = preview([proposal('one')])
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list())
      if (kind === 'network') fetcher.mockRejectedValueOnce(new Error('lost acknowledgement'))
      else
        fetcher.mockResolvedValueOnce(
          kind === 'invalid-ack' ? new Response('not-json') : new Response(null, { status: 503 }),
        )
      fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ job, capabilities })))
      const c = controller(fetcher)
      c.retain('ws', true)
      await flush()
      expect(await c.startPreview('ws', ['one'])).toBe('preview')
      const submitted = JSON.parse(String(fetcher.mock.calls[1]![1]!.body))
      const lookup = new URL(String(fetcher.mock.calls[2]![0]))
      expect(lookup.searchParams.get('workspaceId')).toBe('ws')
      expect(lookup.searchParams.get('requestId')).toBe(submitted.requestId)
      expect(fetcher.mock.calls[2]![1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
      expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
      expect(c.getSnapshot('ws')).toMatchObject({ status: 'ready', pending: false })
    },
  )
  it('recovers a retry receipt as its exact new job and never returns the prior job', async () => {
    const original = preview([
      proposal('saved'),
      { sessionId: 'failed', status: 'failed', code: 'provider-failed', retryable: true },
    ])
    const next = preview([proposal('saved'), proposal('failed')], 'new-retry')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([original]))
      .mockRejectedValueOnce(new Error('lost retry ack'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ job: next, capabilities })))
    const c = controller(fetcher)
    c.retain('ws', true)
    await flush()
    expect(await c.retryPreview('ws', 'preview', ['failed'])).toBe('new-retry')
    const submitted = JSON.parse(String(fetcher.mock.calls[1]![1]!.body))
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.get('requestId')).toBe(submitted.requestId)
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  })
  it('keeps a failed request unknown when both POST and receipt lookup fail, never replaying start', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
    const c = controller(fetcher)
    c.retain('ws', true)
    await flush()
    expect(await c.startPreview('ws', ['one'])).toBeUndefined()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'failed', error: 'request-failed', jobs: [], pending: false })
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  })
  it('distinguishes a definitive absent receipt from an unknown network outcome', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockRejectedValueOnce(new Error('no ack'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    const c = controller(fetcher)
    c.retain('ws', true)
    await flush()
    expect(await c.startPreview('ws', ['one'])).toBeUndefined()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'failed', error: 'not-found', jobs: [] })
  })
  it('preserves admitted hidden start acknowledgement so its owner can cancel by identity', async () => {
    const visibility = documentVisibility()
    const wait = deferred<Response>()
    const job = preview([proposal('one')])
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockReturnValueOnce(wait.promise)
      .mockResolvedValueOnce(post({ ...job, state: 'cancelled' }))
    const c = controller(fetcher, visibility.doc)
    c.retain('ws', true)
    await flush()
    const starting = c.startPreview('ws', ['one'])
    const signal = fetcher.mock.calls[1]![1]!.signal!
    visibility.change('hidden')
    expect(signal.aborted).toBe(false)
    wait.resolve(post(job))
    expect(await starting).toBe('preview')
    expect(await c.cancel('ws', 'preview')).toBe(true)
  })
  it('rejects preview acknowledgements that substitute a legacy job or unrelated Session', async () => {
    for (const response of [makeJob(), preview([proposal('other')])]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(post(response))
      const c = controller(fetcher)
      c.retain('ws')
      await flush()
      expect(await c.startPreview('ws', ['one'])).toBeUndefined()
      expect(c.getSnapshot('ws').status).toBe('invalid')
    }
  })
  it('applies and cancels completed previews with current revision even while models are unavailable', async () => {
    const job = preview([proposal('one')])
    const appliedItem: OrganizationBatchItemDTO = { ...proposal('one'), status: 'applied' }
    const applied: OrganizationBatchJobDTO = {
      ...job,
      phase: 'applied',
      proposalCount: 0,
      items: [appliedItem],
      counts: organizationBatchCounts([appliedItem]),
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([job], false))
      .mockResolvedValueOnce(post(applied))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    expect(await c.apply('ws', 'preview')).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({
      action: 'batch-apply',
      workspaceId: 'ws',
      jobId: 'preview',
      expectedRevision: 'revision-one',
      requestId: expect.any(String),
    })
    expect(await c.apply('ws', 'preview')).toBe(false)
    expect(await c.cancel('ws', 'preview')).toBe(false)
    const cancellingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([job], false))
      .mockResolvedValueOnce(post({ ...job, state: 'cancelled' }))
    const cancelling = controller(cancellingFetch)
    cancelling.retain('ws')
    await flush()
    expect(await cancelling.cancel('ws', 'preview')).toBe(true)
    expect(JSON.parse(String(cancellingFetch.mock.calls[1]![1]!.body))).toMatchObject({
      action: 'batch-cancel',
      expectedRevision: 'revision-one',
    })
  })
  it('returns retry identity and retains successful proposals without resubmitting ambiguous items', async () => {
    const original = preview([
      proposal('saved'),
      { sessionId: 'failed', status: 'failed', retryable: true, code: 'provider-failed' },
      { sessionId: 'unknown', status: 'interrupted', retryable: false, code: 'unknown-dispatch' },
    ])
    const next = preview([proposal('saved'), proposal('failed')], 'retry-preview')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([original]))
      .mockResolvedValueOnce(post(next))
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    expect(await c.retryPreview('ws', 'preview', ['unknown'])).toBeUndefined()
    expect(await c.retryPreview('ws', 'preview', ['failed'])).toBe('retry-preview')
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toMatchObject({
      action: 'batch-retry',
      sessionIds: ['failed'],
    })
    expect(c.getSnapshot('ws').jobs.find((job) => job.jobId === 'retry-preview')?.proposalCount).toBe(2)
  })
})

describe('browser-owned opaque attempt breadcrumbs', () => {
  const key = organizationBatchAttemptKey(organizationBatchUrl(organizationUrl('https://example.test/prefix/')), 'ws')
  const proposed = (sessionId = 'one'): OrganizationBatchItemDTO => ({
    sessionId,
    status: 'proposed',
    taskSetId: 'category',
    taskSetName: 'Category',
    retryable: false,
  })
  const preview = (
    items: readonly OrganizationBatchItemDTO[] = [proposed()],
    jobId = 'owned',
  ): OrganizationBatchJobDTO => ({
    ...makeJob('ws', items, 'completed', jobId),
    preview: true,
    phase: 'preview',
    proposalCount: items.filter((item) => item.status === 'proposed').length,
  })
  const lookup = (job: OrganizationBatchJobDTO) => new Response(JSON.stringify({ job, capabilities }))
  it('writes only the original opaque request ID before POST, then the exact acknowledged job ID', async () => {
    const cache = attemptStorage()
    const gate = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockReturnValueOnce(gate.promise)
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    const starting = c.startPreview('ws', ['one'])
    const payload = JSON.parse(String(fetcher.mock.calls[1]![1]!.body))
    expect(JSON.parse(cache.values.get(key)!)).toEqual({ requestId: payload.requestId })
    expect(cache.values.get(key)).not.toContain('sessionIds')
    gate.resolve(post(preview()))
    expect(await starting).toBe('owned')
    expect(JSON.parse(cache.values.get(key)!)).toEqual({ requestId: payload.requestId, jobId: 'owned' })
  })
  it.each(['running', 'completed'] as const)(
    'restores only its exact %s preview after a controller/page remount without model dispatch',
    async (state) => {
      const cache = attemptStorage()
      cache.values.set(key, JSON.stringify({ requestId: 'original-request', jobId: 'owned' }))
      const job =
        state === 'running'
          ? { ...preview([{ sessionId: 'one', status: 'pending', retryable: false }]), state: 'running' as const }
          : preview()
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(job))
      const c = controller(fetcher, undefined, cache.storage)
      expect(fetcher).not.toHaveBeenCalled()
      c.retain('ws', true)
      await flush()
      expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get('jobId')).toBe('owned')
      expect(c.getSnapshot('ws')).toMatchObject({ ownedAttempt: true, ownedJobId: 'owned' })
      expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
    },
  )
  it('recovers a request-only breadcrumb after reload without sending a duplicate start', async () => {
    const cache = attemptStorage()
    const gate = deferred<Response>()
    const oldFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockReturnValueOnce(gate.promise)
    const old = controller(oldFetch, undefined, cache.storage)
    old.retain('ws', true)
    await flush()
    const starting = old.startPreview('ws', ['one'])
    const requestId = JSON.parse(cache.values.get(key)!).requestId
    old.dispose()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(preview()))
    const next = controller(fetcher, undefined, cache.storage)
    next.retain('ws', true)
    await flush()
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get('requestId')).toBe(requestId)
    expect(next.getSnapshot('ws').ownedJobId).toBe('owned')
    expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
    gate.resolve(post(preview()))
    expect(await starting).toBeUndefined()
  })
  it('keeps the prior exact ID during a pending retry and recovers only the new retry receipt after reload', async () => {
    const cache = attemptStorage()
    const original = preview([
      proposed(),
      { sessionId: 'failed', status: 'failed', code: 'provider-failed', retryable: true },
    ])
    const retried = preview([proposed(), proposed('failed')], 'new-retry')
    const gate = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(original))
      .mockReturnValueOnce(gate.promise)
    const old = controller(fetcher, undefined, cache.storage)
    old.retain('ws', true)
    await flush()
    expect(await old.startPreview('ws', ['one', 'failed'])).toBe('owned')
    const originalRequestId = JSON.parse(cache.values.get(key)!).requestId
    const retrying = old.retryPreview('ws', 'owned', ['failed'])
    const attempt = JSON.parse(cache.values.get(key)!)
    expect(attempt).toMatchObject({ jobId: 'owned', previousJobId: 'owned', previousRequestId: originalRequestId })
    expect(attempt.requestId).not.toBe(originalRequestId)
    old.dispose()
    const recoveredFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(retried))
    const next = controller(recoveredFetch, undefined, cache.storage)
    next.retain('ws', true)
    await flush()
    expect(new URL(String(recoveredFetch.mock.calls[0]![0])).searchParams.get('requestId')).toBe(attempt.requestId)
    expect(next.getSnapshot('ws').ownedJobId).toBe('new-retry')
    expect(JSON.parse(cache.values.get(key)!)).toEqual({ requestId: attempt.requestId, jobId: 'new-retry' })
    expect(recoveredFetch.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
    gate.resolve(post(retried))
    expect(await retrying).toBeUndefined()
  })
  it.each(['cancelled', 'applied'] as const)(
    'clears a cached %s result and never adopts it as an active preview',
    async (terminal) => {
      const cache = attemptStorage()
      cache.values.set(key, JSON.stringify({ requestId: 'original-request', jobId: 'owned' }))
      const item: OrganizationBatchItemDTO = { ...proposed(), status: 'applied' }
      const job =
        terminal === 'cancelled'
          ? { ...preview(), state: 'cancelled' as const }
          : { ...preview([item]), phase: 'applied' as const, proposalCount: 0 }
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(job))
      const c = controller(fetcher, undefined, cache.storage)
      c.retain('ws', true)
      await flush()
      expect(cache.values.has(key)).toBe(false)
      expect(c.getSnapshot('ws').ownedJobId).toBeUndefined()
      expect(c.getSnapshot('ws').ownedAttempt).toBeUndefined()
    },
  )
  it.each(['cancel', 'apply'] as const)('clears the breadcrumb only after an acknowledged %s', async (action) => {
    const cache = attemptStorage()
    cache.values.set(key, JSON.stringify({ requestId: 'original-request', jobId: 'owned' }))
    const gate = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(preview())).mockReturnValueOnce(gate.promise)
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    const operation = action === 'cancel' ? c.cancel('ws', 'owned') : c.apply('ws', 'owned')
    expect(cache.values.has(key)).toBe(true)
    const item: OrganizationBatchItemDTO = { ...proposed(), status: 'applied' }
    gate.resolve(
      post(
        action === 'cancel'
          ? { ...preview(), state: 'cancelled' }
          : { ...preview([item]), phase: 'applied', proposalCount: 0 },
      ),
    )
    expect(await operation).toBe(true)
    expect(cache.values.has(key)).toBe(false)
  })
  it('clears an absent request receipt then returns to an idle capability read, without replaying start', async () => {
    const cache = attemptStorage()
    cache.values.set(key, JSON.stringify({ requestId: 'never-admitted' }))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(list())
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    expect(cache.values.has(key)).toBe(false)
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'ready', pending: false, capabilities })
    expect(c.getSnapshot('ws').ownedAttempt).toBeUndefined()
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.has('requestId')).toBe(false)
    expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
  })
  it('retains an unknown receipt on network failure and later refresh resolves that exact receipt', async () => {
    const cache = attemptStorage()
    cache.values.set(key, JSON.stringify({ requestId: 'original-request' }))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(lookup(preview()))
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'failed', ownedAttempt: true })
    expect(cache.values.has(key)).toBe(true)
    c.refresh('ws')
    await flush()
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('requestId')).toBe('original-request')
    expect(c.getSnapshot('ws').ownedJobId).toBe('owned')
  })
  it('does not adopt foreign running history or malformed/private breadcrumb fields', async () => {
    const cache = attemptStorage()
    cache.values.set(
      key,
      JSON.stringify({ requestId: 'foreign', jobId: 'foreign-job', prompt: 'must not enter state' }),
    )
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list([running()]))
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    expect(c.getSnapshot('ws').ownedJobId).toBeUndefined()
    expect(c.getSnapshot('ws').ownedAttempt).toBeUndefined()
    const url = new URL(String(fetcher.mock.calls[0]![0]))
    expect([...url.searchParams.keys()]).toEqual(['workspaceId'])
  })
  it('rejects a pending retry lookup that substitutes the prior job', async () => {
    const cache = attemptStorage()
    cache.values.set(
      key,
      JSON.stringify({
        requestId: 'retry-request',
        jobId: 'prior',
        previousJobId: 'prior',
        previousRequestId: 'old-request',
      }),
    )
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(lookup(preview([proposed()], 'prior')))
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'invalid', ownedAttempt: true })
    expect(c.getSnapshot('ws').ownedJobId).toBeUndefined()
    expect(JSON.parse(cache.values.get(key)!).requestId).toBe('retry-request')
  })
  it('restores the previous exact preview when a retry request was never admitted', async () => {
    const cache = attemptStorage()
    cache.values.set(
      key,
      JSON.stringify({
        requestId: 'retry-request',
        jobId: 'prior',
        previousJobId: 'prior',
        previousRequestId: 'old-request',
      }),
    )
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(lookup(preview([proposed()], 'prior')))
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('jobId')).toBe('prior')
    expect(c.getSnapshot('ws').ownedJobId).toBe('prior')
    expect(JSON.parse(cache.values.get(key)!)).toEqual({ requestId: 'old-request', jobId: 'prior' })
    expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
  })
  it('isolates an identical workspace in a different Host/deployment namespace', async () => {
    const cache = attemptStorage()
    cache.values.set(key, JSON.stringify({ requestId: 'original-request', jobId: 'owned' }))
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list([running()]))
    const c = createOrganizationBatchController({
      url: () => new URL('https://another.test/other/dev-kit/api/session-organization/batch'),
      fetch: fetcher,
      storage: cache.storage,
    })
    controllers.push(c)
    c.retain('ws', true)
    await flush()
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.has('jobId')).toBe(false)
    expect(c.getSnapshot('ws').ownedJobId).toBeUndefined()
  })
  it('does not overwrite a newer tab receipt with a late acknowledgement', async () => {
    const cache = attemptStorage()
    const gate = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockReturnValueOnce(gate.promise)
    const c = controller(fetcher, undefined, cache.storage)
    c.retain('ws', true)
    await flush()
    const starting = c.startPreview('ws', ['one'])
    cache.values.set(key, JSON.stringify({ requestId: 'other-tab-request', jobId: 'other-tab-job' }))
    gate.resolve(post(preview()))
    expect(await starting).toBe('owned')
    expect(JSON.parse(cache.values.get(key)!)).toEqual({ requestId: 'other-tab-request', jobId: 'other-tab-job' })
  })
})

describe('bounded fatal UTF-8 batch response bodies', () => {
  it('rejects malformed UTF-8, oversized declared/actual/streamed bytes and malformed lengths', async () => {
    expect(ORGANIZATION_BATCH_BODY_BYTES).toBeGreaterThanOrEqual(8 * 1024 * 1024)
    await expect(readOrganizationBatchBody(new Response(new Uint8Array([0xc3, 0x28])))).rejects.toThrow()
    for (const length of ['no', '-1', String(ORGANIZATION_BATCH_BODY_BYTES + 1)])
      await expect(
        readOrganizationBatchBody(new Response('{}', { headers: { 'content-length': length } })),
      ).rejects.toThrow()
    const huge = new Uint8Array(ORGANIZATION_BATCH_BODY_BYTES + 1)
    await expect(readOrganizationBatchBody(new Response(huge))).rejects.toThrow()
    const fallback = { headers: new Headers(), body: null, arrayBuffer: async () => huge.buffer } as unknown as Response
    await expect(readOrganizationBatchBody(fallback)).rejects.toThrow()
    const validFallback = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new TextEncoder().encode('{"ok":true}').buffer,
    } as unknown as Response
    await expect(readOrganizationBatchBody(validFallback)).resolves.toEqual({ ok: true })
    const aborted = new AbortController()
    aborted.abort()
    await expect(readOrganizationBatchBody(new Response('{}'), aborted.signal)).rejects.toThrow()
  })
  it('retains old DTO after invalid UTF-8 or an oversized successful response', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([makeJob()]))
      .mockResolvedValueOnce(new Response(new Uint8Array([0xc3])))
      .mockResolvedValueOnce(
        new Response('{}', { headers: { 'content-length': String(ORGANIZATION_BATCH_BODY_BYTES + 1) } }),
      )
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').jobs
    for (let i = 0; i < 2; i++) {
      c.refresh('ws')
      await flush()
      expect(c.getSnapshot('ws').status).toBe('invalid')
      expect(c.getSnapshot('ws').jobs).toBe(old)
    }
  })
})
