import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  ORGANIZATION_BATCH_ROUTE,
  ORGANIZATION_BATCH_PATHS,
  sessionOrganizationBatchRoute,
  type OrganizationBatchRouteDependencies,
} from '../../src/session-organization/batch-routes.js'
import { OrganizationBatchError } from '../../src/session-organization/batch.js'
import { OrganizationAuditError } from '../../src/session-organization/audit-store.js'
import {
  organizationBatchCounts,
  DEFAULT_ORGANIZATION_BATCH_BUDGET,
  type OrganizationBatchJobDTO,
} from '../../src/session-organization/batch-types.js'

const job: OrganizationBatchJobDTO = {
  jobId: 'job',
  workspaceId: 'ws',
  revision: 'rev',
  state: 'running',
  startedAt: 1,
  updatedAt: 2,
  items: [{ sessionId: 'a', status: 'pending', retryable: false }],
  counts: organizationBatchCounts([{ sessionId: 'a', status: 'pending', retryable: false }]),
  allowCreate: false,
  budget: DEFAULT_ORGANIZATION_BATCH_BUDGET,
}
const start = { action: 'batch-start', requestId: 'start', workspaceId: 'ws', allowCreate: false }
const cancel = { action: 'batch-cancel', requestId: 'cancel', workspaceId: 'ws', jobId: 'job', expectedRevision: 'rev' }
const retry = {
  action: 'batch-retry',
  requestId: 'retry',
  workspaceId: 'ws',
  jobId: 'job',
  expectedRevision: 'rev',
  sessionIds: ['a'],
}
function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function fixture() {
  const runner = {
    start: vi.fn(async () => job),
    cancel: vi.fn(async () => ({ ...job, state: 'cancelled' as const })),
    retry: vi.fn(async () => ({ ...job, jobId: 'new-job' })),
    status: vi.fn((id: string) => (id === 'job' ? job : undefined)),
    list: vi.fn((workspaceId: string) => {
      if (workspaceId !== 'ws') throw new OrganizationBatchError('not-found')
      return [job]
    }),
  }
  const deps = { runner, canRun: vi.fn(() => true) } satisfies OrganizationBatchRouteDependencies
  return { runner, deps }
}
interface CallOptions {
  readonly method?: string
  readonly query?: string
  readonly url?: string
  readonly payload?: unknown
  readonly bytes?: Buffer
  readonly headers?: Record<string, string>
  readonly rejection?: 401 | 403
  readonly principal?: string
  readonly bodyGate?: Promise<void>
}
function exchange(options: CallOptions = {}) {
  let consumed = 0
  const request = Readable.from(
    (async function* () {
      consumed++
      await options.bodyGate
      if (options.bytes) yield options.bytes
      else if (options.payload !== undefined) yield Buffer.from(JSON.stringify(options.payload))
    })(),
  )
  Object.assign(request, {
    method: options.method ?? 'GET',
    url: options.url ?? `${ORGANIZATION_BATCH_ROUTE}${options.query ?? '?workspaceId=ws'}`,
    headers: { 'content-type': 'application/json', ...options.headers },
  })
  const response = Object.assign(new EventEmitter(), {
    status: 0,
    headers: {} as Record<string, string>,
    payload: undefined as unknown,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string) {
      this.headers[name] = value
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status
      Object.assign(this.headers, headers)
    },
    end(value?: string) {
      this.writableEnded = true
      this.payload = value ? JSON.parse(value) : undefined
    },
  })
  const connection = {
    admit: vi.fn(() =>
      options.rejection
        ? { rejection: options.rejection }
        : { peer: { principal: { kind: options.principal ?? 'owner' } } },
    ),
  }
  return { request, response, connection, consumed: () => consumed }
}
async function call(deps: OrganizationBatchRouteDependencies, options: CallOptions = {}) {
  const e = exchange(options),
    route = sessionOrganizationBatchRoute(e.connection as never, deps)
  await route(e.request as never, e.response as never)
  await route.dispose()
  return e
}

describe('owner cold history batch routes', () => {
  it('returns safe preview metadata and applies without requiring another model call', async () => {
    const f = fixture()
    const items = [
      {
        sessionId: 'a',
        status: 'proposed' as const,
        retryable: false,
        taskSetName: 'Authentication',
        proposal: { reason: 'private model reason', inputFingerprint: 'private', fence: { private: true } },
      },
    ]
    const preview: OrganizationBatchJobDTO = {
      ...job,
      preview: true,
      phase: 'preview',
      proposalCount: 1,
      state: 'completed',
      items,
      counts: organizationBatchCounts(items),
    }
    f.runner.start.mockResolvedValueOnce(preview)
    const started = await call(f.deps, {
      method: 'POST',
      query: '',
      payload: {
        action: 'batch-start',
        requestId: 'preview',
        workspaceId: 'ws',
        preview: true,
        sessionIds: ['a'],
      },
    })
    expect(started.response.status).toBe(200)
    expect(started.response.payload).toMatchObject({
      job: {
        preview: true,
        phase: 'preview',
        proposalCount: 1,
        items: [{ taskSetName: 'Authentication', status: 'proposed' }],
      },
    })
    expect(JSON.stringify(started.response.payload)).not.toContain('private')
    const writtenItems = [
      {
        sessionId: 'a',
        status: 'applied' as const,
        retryable: false,
        taskSetId: 'auth',
        taskSetName: 'Authentication',
      },
    ]
    const apply = vi.fn(async () => ({
      ...preview,
      phase: 'applied' as const,
      proposalCount: 0,
      items: writtenItems,
      counts: organizationBatchCounts(writtenItems),
    }))
    f.deps.canRun.mockReturnValue(false)
    const applied = await call(
      { ...f.deps, runner: { ...f.runner, apply } },
      {
        method: 'POST',
        query: '',
        payload: {
          action: 'batch-apply',
          requestId: 'apply',
          workspaceId: 'ws',
          jobId: 'job',
          expectedRevision: 'rev',
        },
      },
    )
    expect(applied.response.status).toBe(200)
    expect(applied.response.payload).toMatchObject({ job: { phase: 'applied', counts: { applied: 1 } } })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(f.runner.start).toHaveBeenCalledTimes(1)
  })

  it('recovers only an exact request receipt and rejects ambiguous lookup', async () => {
    const f = fixture()
    const byRequest = vi.fn(async (workspaceId: string, requestId: string) =>
      workspaceId === 'ws' && requestId === 'known' ? job : undefined,
    )
    const deps = { ...f.deps, runner: { ...f.runner, byRequest } }
    const found = await call(deps, { query: '?workspaceId=ws&requestId=known' })
    expect(found.response.status).toBe(200)
    expect(found.response.payload).toMatchObject({ job: { jobId: 'job' } })
    expect(byRequest).toHaveBeenCalledExactlyOnceWith('ws', 'known')
    expect((await call(deps, { query: '?workspaceId=ws&requestId=missing' })).response.status).toBe(404)
    for (const query of [
      '?requestId=known',
      '?workspaceId=ws&requestId=known&jobId=job',
      '?workspaceId=ws&requestId=known&requestId=other',
    ])
      expect((await call(deps, { query })).response.status).toBe(400)
    const count = byRequest.mock.calls.length
    // Principal kind is not DevKit's decision: an admitted caller reads the same receipt.
    expect((await call(deps, { query: '?workspaceId=ws&requestId=known', principal: 'agent' })).response.status).toBe(
      200,
    )
    expect(byRequest).toHaveBeenCalledTimes(count + 1)
  })

  it('declares exact/prefix paths below only the batch base, preserving the CRUD route', () => {
    expect(ORGANIZATION_BATCH_PATHS).toEqual([
      { kind: 'exact', path: '/dev-kit/api/session-organization/batch' },
      { kind: 'prefix', path: '/dev-kit/api/session-organization/batch/' },
    ])
  })
  it('applies public Connection admission before any body consumption or owner port', async () => {
    const f = fixture()
    for (const options of [{ rejection: 401 as const }, { rejection: 403 as const }]) {
      const e = await call(f.deps, { ...options, method: 'POST', query: '', bytes: Buffer.from('not-json') })
      expect(e.response.status).toBe(options.rejection)
      expect(e.consumed()).toBe(0)
    }
    expect(f.runner.list).not.toHaveBeenCalled()
    expect(f.runner.start).not.toHaveBeenCalled()
    expect(f.deps.canRun).not.toHaveBeenCalled()
  })
  it('returns safe GET list capabilities and a job lookup, with no CORS allow-origin or hidden model readiness', async () => {
    const f = fixture()
    const listed = await call(f.deps)
    expect(listed.response.payload).toEqual({
      jobs: [job],
      capabilities: { available: true, historicalReadFullLog: true },
    })
    expect(listed.response.headers).toMatchObject({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/json; charset=utf-8',
    })
    expect(listed.response.headers).not.toHaveProperty('Access-Control-Allow-Origin')
    expect((await call(f.deps, { query: '?jobId=job' })).response.payload).toEqual({
      job,
      capabilities: { available: true, historicalReadFullLog: true },
    })
    expect((await call(f.deps, { query: '?jobId=job&workspaceId=other' })).response.status).toBe(404)
    expect((await call(f.deps, { query: '?jobId=missing' })).response.status).toBe(404)
    f.deps.canRun.mockReturnValue(false)
    expect((await call(f.deps)).response.payload).toMatchObject({
      capabilities: { available: false, historicalReadFullLog: true },
    })
  })
  it('rejects extra/duplicate/invalid query fields and suffixes; unknown Workspace is not an empty success', async () => {
    const f = fixture()
    for (const query of [
      '',
      '?workspaceId=ws&workspaceId=ws',
      '?jobId=job&jobId=job',
      '?workspaceId=ws&extra=1',
      '?workspaceId=bad/path',
      '?jobId=',
    ])
      expect((await call(f.deps, { query })).response.status).toBe(400)
    expect((await call(f.deps, { query: '?workspaceId=unknown' })).response.status).toBe(404)
    expect((await call(f.deps, { url: `${ORGANIZATION_BATCH_ROUTE}/anything` })).response.status).toBe(404)
    expect((await call(f.deps, { url: `${ORGANIZATION_BATCH_ROUTE}-other` })).response.status).toBe(404)
    const unsupported = await call(f.deps, { method: 'PUT' })
    expect(unsupported.response.status).toBe(405)
    expect(unsupported.response.headers.Allow).toBe('GET, POST')
  })
  it('dispatches only the strict declared POST union and returns a safe job envelope', async () => {
    const f = fixture()
    expect((await call(f.deps, { method: 'POST', query: '', payload: start })).response.payload).toEqual({ job })
    // Even a cached legacy caller cannot write classifications before Apply.
    expect(f.runner.start).toHaveBeenCalledWith({ ...start, preview: true })
    expect((await call(f.deps, { method: 'POST', query: '', payload: cancel })).response.payload).toEqual({
      job: { ...job, state: 'cancelled' },
    })
    expect(f.runner.cancel).toHaveBeenCalledWith(cancel)
    expect((await call(f.deps, { method: 'POST', query: '', payload: retry })).response.payload).toEqual({
      job: { ...job, jobId: 'new-job' },
    })
    expect(f.runner.retry).toHaveBeenCalledWith(retry)
  })
  it.each([
    { route: 'session' as const },
    { route: 'explicit' as const, provider: 'batch-provider', model: 'batch-model' },
  ])(
    'passes strict start model choice and exposes captured model in POST/GET/list safe DTOs: $route',
    async (model) => {
      const f = fixture()
      const captured = { ...job, model }
      f.runner.start.mockResolvedValueOnce(captured)
      const posted = await call(f.deps, { method: 'POST', query: '', payload: { ...start, model } })
      expect(posted.response.status).toBe(200)
      expect(posted.response.payload).toEqual({ job: captured })
      const parsed = (f.runner.start.mock.calls as unknown as Array<[{ model: unknown }]>)[0]![0]
      expect(parsed.model).toEqual(model)
      expect(Object.isFrozen(parsed.model)).toBe(true)
      f.runner.status.mockReturnValueOnce(captured)
      expect((await call(f.deps, { query: '?jobId=job' })).response.payload).toMatchObject({ job: { model } })
      f.runner.list.mockReturnValueOnce([captured])
      expect((await call(f.deps)).response.payload).toMatchObject({ jobs: [{ model }] })
      // The route allow-list keeps the public selection but drops contaminated private fields.
      const contaminated = {
        ...job,
        model: { route: 'explicit' as const, provider: 'p', model: 'm', token: 'private' },
      }
      f.runner.status.mockReturnValueOnce(contaminated)
      const safe = (await call(f.deps, { query: '?jobId=job' })).response.payload
      expect(safe).toMatchObject({ job: { model: { route: 'explicit', provider: 'p', model: 'm' } } })
      expect(JSON.stringify(safe)).not.toContain('private')
    },
  )
  it('rejects unknown/half-paired/extra model fields and model changes on retry before owner execution', async () => {
    const f = fixture()
    for (const model of [
      null,
      {},
      { route: 'unknown' },
      { route: 'explicit', provider: 'p' },
      { route: 'explicit', model: 'm' },
      { route: 'session', provider: 'p' },
      { route: 'explicit', provider: 'p', model: 'm', effort: 'high' },
      { route: 'session', budget: {} },
    ])
      expect((await call(f.deps, { method: 'POST', query: '', payload: { ...start, model } })).response.status).toBe(
        400,
      )
    expect(
      (await call(f.deps, { method: 'POST', query: '', payload: { ...retry, model: { route: 'session' } } })).response
        .status,
    ).toBe(400)
    expect(
      (
        await call(f.deps, {
          method: 'POST',
          query: '',
          bytes: Buffer.from(
            '{"action":"batch-start","requestId":"start","workspaceId":"ws","allowCreate":false,"model":{"route":"session","route":"explicit","provider":"p","model":"m"}}',
          ),
        })
      ).response.status,
    ).toBe(400)
    expect(f.runner.start).not.toHaveBeenCalled()
    expect(f.runner.retry).not.toHaveBeenCalled()
  })
  it('gates new start/retry on model-module readiness while explicit cancellation is still admitted', async () => {
    const f = fixture()
    f.deps.canRun.mockReturnValue(false)
    for (const payload of [start, retry])
      expect((await call(f.deps, { method: 'POST', query: '', payload })).response.status).toBe(503)
    expect(f.runner.start).not.toHaveBeenCalled()
    expect(f.runner.retry).not.toHaveBeenCalled()
    expect((await call(f.deps, { method: 'POST', query: '', payload: cancel })).response.status).toBe(200)
    expect(f.runner.cancel).toHaveBeenCalledOnce()
  })
  it('enforces body declared/streamed 16 KiB bounds, application/json, fatal UTF-8 and malformed JSON before model work', async () => {
    const f = fixture()
    for (const length of ['bad', '-1', '16385']) {
      const e = await call(f.deps, { method: 'POST', query: '', payload: start, headers: { 'content-length': length } })
      expect(e.response.status).toBe(413)
      expect(e.consumed()).toBe(0)
    }
    expect((await call(f.deps, { method: 'POST', query: '', bytes: Buffer.alloc(16385, 32) })).response.status).toBe(
      413,
    )
    expect(
      (await call(f.deps, { method: 'POST', query: '', bytes: Buffer.from([123, 255, 125]) })).response.status,
    ).toBe(400)
    expect((await call(f.deps, { method: 'POST', query: '', bytes: Buffer.from('{') })).response.status).toBe(400)
    expect(
      (await call(f.deps, { method: 'POST', query: '', payload: start, headers: { 'content-type': 'text/plain' } }))
        .response.status,
    ).toBe(415)
    expect(f.runner.start).not.toHaveBeenCalled()
  })
  it('rejects duplicate JSON keys, nonexact union fields, invalid creation flags and invalid retry ids', async () => {
    const f = fixture()
    for (const payload of [
      { ...start, allowCreate: 'yes' },
      { ...start, model: 'other' },
      { ...start, action: 'create' },
      { ...cancel, expectedRevision: undefined },
      { ...retry, sessionIds: ['a', 'a'] },
      { ...retry, sessionIds: [] },
      { ...retry, sessionIds: ['bad/path'] },
      null,
      [],
    ])
      expect((await call(f.deps, { method: 'POST', query: '', payload })).response.status).toBe(400)
    expect(
      (
        await call(f.deps, {
          method: 'POST',
          query: '',
          bytes: Buffer.from(
            '{"action":"batch-start","requestId":"start","workspaceId":"ws","allowCreate":false,"allowCreate":true}',
          ),
        })
      ).response.status,
    ).toBe(400)
    expect((await call(f.deps, { method: 'POST', query: '?workspaceId=ws', payload: start })).response.status).toBe(400)
    expect(f.runner.start).not.toHaveBeenCalled()
    expect(f.runner.retry).not.toHaveBeenCalled()
  })
  it('maps cancel revision conflicts and safe audit availability errors without exposing private causes', async () => {
    const f = fixture()
    f.runner.cancel.mockRejectedValueOnce(new OrganizationAuditError('conflict'))
    const conflict = await call(f.deps, { method: 'POST', query: '', payload: cancel })
    expect(conflict.response.status).toBe(409)
    expect(conflict.response.payload).toEqual({ error: 'conflict' })
    f.runner.start.mockRejectedValueOnce(new OrganizationAuditError('unknown-state'))
    expect((await call(f.deps, { method: 'POST', query: '', payload: start })).response.payload).toEqual({
      error: 'unavailable',
    })
    f.runner.start.mockRejectedValueOnce(new Error('private API token and prompt'))
    const failure = await call(f.deps, { method: 'POST', query: '', payload: start })
    expect(failure.response.status).toBe(503)
    expect(failure.response.payload).toEqual({ error: 'unavailable' })
  })
  it('allow-lists private job/item/usage fields out of status responses', async () => {
    const f = fixture()
    const contaminated = {
      ...job,
      config: { token: 'secret' },
      usage: { attempts: 4 },
      prompt: 'raw',
      items: [{ ...job.items[0]!, requestId: 'private-request', inputBytes: 123, input: 'private-json' }],
    }
    f.runner.status.mockReturnValueOnce(contaminated)
    expect((await call(f.deps, { query: '?jobId=job' })).response.payload).toEqual({
      job,
      capabilities: { available: true, historicalReadFullLog: true },
    })
    f.runner.start.mockResolvedValueOnce(contaminated)
    expect((await call(f.deps, { method: 'POST', query: '', payload: start })).response.payload).toEqual({ job })
  })
  it('request drop after durable start does not silently cancel its Host-owned job; route disposal drains actual owner wait', async () => {
    const f = fixture(),
      gate = deferred<OrganizationBatchJobDTO>(),
      entered = deferred()
    f.runner.start.mockImplementationOnce(async () => {
      entered.resolve()
      return gate.promise
    })
    const e = exchange({ method: 'POST', query: '', payload: start })
    const route = sessionOrganizationBatchRoute(e.connection as never, f.deps)
    const handling = route(e.request as never, e.response as never)
    await entered.promise
    e.response.emit('close')
    const disposal = route.dispose()
    let settled = false
    void disposal.then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    gate.resolve(job)
    await handling
    await disposal
    expect(f.runner.cancel).not.toHaveBeenCalled()
    expect(f.runner.start).toHaveBeenCalledOnce()
    const after = exchange()
    await route(after.request as never, after.response as never)
    expect(after.response.status).toBe(503)
  })
  it('route withdrawal aborts incomplete body reads and blocks new work before parsed requests reach the runner', async () => {
    const f = fixture(),
      gate = deferred()
    const e = exchange({ method: 'POST', query: '', payload: start, bodyGate: gate.promise })
    const route = sessionOrganizationBatchRoute(e.connection as never, f.deps)
    const work = route(e.request as never, e.response as never)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const disposal = route.dispose()
    gate.resolve()
    await work
    await disposal
    expect(f.runner.start).not.toHaveBeenCalled()
    expect(e.response.status).toBe(408)
  })
})
