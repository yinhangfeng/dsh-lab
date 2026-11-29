import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ORGANIZATION_CATALOG_ROUTE,
  ORGANIZATION_CATALOG_LIMITS,
  sessionOrganizationCatalogRoute,
  type OrganizationCatalogDependencies,
  type OrganizationCatalogResponse,
} from '../../src/session-organization/catalog-route.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function fixture() {
  const llm = {
    listProviders: vi.fn(() => [{ id: 'p', name: 'Provider' }]),
    listModels: vi.fn(async (provider: string) => [{ provider, id: 'm', name: 'Model' }]),
    prepareCall: vi.fn(),
    stream: vi.fn(),
    resolveModelInfo: vi.fn(),
    discoverModels: vi.fn(),
  }
  return { llm, deps: { llm: vi.fn(() => llm) } satisfies OrganizationCatalogDependencies }
}
function exchange(
  options: {
    method?: string
    url?: string
    headers?: Record<string, string>
    rejection?: 401 | 403
    principal?: string
  } = {},
) {
  let consumed = 0
  const request = Readable.from(
    (async function* () {
      consumed++
      yield Buffer.from('private-body')
    })(),
  )
  Object.assign(request, {
    method: options.method ?? 'GET',
    url: options.url ?? ORGANIZATION_CATALOG_ROUTE,
    headers: options.headers ?? {},
    aborted: false,
  })
  const response = Object.assign(new EventEmitter(), {
    status: 0,
    headers: {} as Record<string, string>,
    payload: undefined as OrganizationCatalogResponse | undefined,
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
      this.payload = value ? (JSON.parse(value) as OrganizationCatalogResponse) : undefined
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
async function call(deps: OrganizationCatalogDependencies, options: Parameters<typeof exchange>[0] = {}) {
  const e = exchange(options),
    route = sessionOrganizationCatalogRoute(e.connection as never, deps)
  await route(e.request as never, e.response as never)
  await route.dispose()
  return e
}
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('owner-only auxiliary model metadata catalog', () => {
  it('returns only safe detached public choices and no core model calls or body reads', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue([{ id: 'p', name: 'Provider', env: ['SECRET'], oauth: true } as never])
    f.llm.listModels.mockResolvedValue([
      { provider: 'p', id: 'm', name: 'Model', description: 'credential', context: { secret: true } } as never,
    ])
    const e = await call(f.deps)
    expect(e.response.status).toBe(200)
    expect(e.response.payload).toEqual({
      choices: [{ provider: 'p', model: 'm', label: 'Provider / Model' }],
      available: true,
    })
    expect(e.response.headers).toEqual({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/json; charset=utf-8',
    })
    expect(e.consumed()).toBe(0)
    expect(f.llm.listModels).toHaveBeenCalledExactlyOnceWith('p')
    for (const method of [f.llm.prepareCall, f.llm.stream, f.llm.resolveModelInfo, f.llm.discoverModels])
      expect(method).not.toHaveBeenCalled()
  })
  it.each([{ rejection: 401 as const }, { rejection: 403 as const }, { principal: 'client' }])(
    'admits before parsing/body/optional service: %j',
    async (options) => {
      const f = fixture(),
        e = await call(f.deps, { ...options, method: 'POST', headers: { 'content-length': '999' } })
      expect(e.response.status).toBe(options.rejection ?? 403)
      expect(e.consumed()).toBe(0)
      expect(f.deps.llm).not.toHaveBeenCalled()
      expect(f.llm.listModels).not.toHaveBeenCalled()
    },
  )
  it.each(['POST', 'PUT', 'HEAD', 'DELETE'])('accepts GET only, not %s', async (method) => {
    const f = fixture(),
      e = await call(f.deps, { method })
    expect(e.response.status).toBe(405)
    expect(e.response.headers.Allow).toBe('GET')
    expect(e.consumed()).toBe(0)
    expect(f.deps.llm).not.toHaveBeenCalled()
  })
  it.each([
    { url: `${ORGANIZATION_CATALOG_ROUTE}?provider=p` },
    { headers: { 'content-length': '1' } },
    { headers: { 'content-length': 'invalid' } },
    { headers: { 'transfer-encoding': 'chunked' } },
  ])('rejects params and bodies without consuming them: %j', async (options) => {
    const f = fixture(),
      e = await call(f.deps, options)
    expect(e.response.status).toBe(400)
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'invalid-request' })
    expect(e.consumed()).toBe(0)
    expect(f.deps.llm).not.toHaveBeenCalled()
  })
  it('fails a stale/throwing public admission safely before metadata instead of rejecting the HTTP handler', async () => {
    const f = fixture(),
      e = exchange()
    e.connection.admit.mockImplementation(() => {
      throw new Error('private admission failure')
    })
    const route = sessionOrganizationCatalogRoute(e.connection as never, f.deps)
    await expect(route(e.request as never, e.response as never)).resolves.toBeUndefined()
    expect(e.response.status).toBe(503)
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'unavailable' })
    expect(f.deps.llm).not.toHaveBeenCalled()
    expect(e.consumed()).toBe(0)
    await route.dispose()
  })
  it('never reads a service when the explicit readiness epoch has already withdrawn', async () => {
    const f = fixture(),
      e = exchange()
    const route = sessionOrganizationCatalogRoute(e.connection as never, { ...f.deps, isCurrent: () => false })
    await route(e.request as never, e.response as never)
    expect(e.response.status).toBe(503)
    expect(f.deps.llm).not.toHaveBeenCalled()
    expect(f.llm.listModels).not.toHaveBeenCalled()
    await route.dispose()
  })
  it('does not claim unknown paths or invent a fallback model', async () => {
    expect((await call(fixture().deps, { url: `${ORGANIZATION_CATALOG_ROUTE}/extra` })).response.status).toBe(404)
    expect((await call({ llm: () => undefined })).response.payload).toEqual({
      choices: [],
      available: false,
      error: 'unavailable',
    })
    const f = fixture()
    f.llm.listProviders.mockImplementation(() => {
      throw new Error('token=https://private-endpoint')
    })
    expect((await call(f.deps)).response.payload).toEqual({ choices: [], available: false, error: 'unavailable' })
  })
  it('isolates provider listing errors using a fixed partial code without raw errors', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue([
      { id: 'bad', name: 'Bad' },
      { id: 'good', name: 'Good' },
    ])
    f.llm.listModels.mockImplementation(async (provider) => {
      if (provider === 'bad') throw new Error('api-key=secret; url=private')
      return [{ provider, id: 'm', name: 'Model' }]
    })
    const e = await call(f.deps)
    expect(e.response.payload).toEqual({
      choices: [{ provider: 'good', model: 'm', label: 'Good / Model' }],
      available: true,
      error: 'partial',
    })
  })
  it('caps provider work at 32 and the active listing pool at two', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue(Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, name: `P${i}` })))
    let active = 0,
      max = 0
    f.llm.listModels.mockImplementation(async (provider) => {
      active++
      max = Math.max(max, active)
      await Promise.resolve()
      active--
      return [{ provider, id: 'm', name: 'Model' }]
    })
    const e = await call(f.deps)
    expect(max).toBe(2)
    expect(f.llm.listModels).toHaveBeenCalledTimes(32)
    expect(e.response.payload?.choices).toHaveLength(32)
    expect(e.response.payload?.error).toBe('partial')
  })
  it('caps total choices at 512, deduplicates exact pairs and stops scheduling unused providers', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue(Array.from({ length: 4 }, (_, i) => ({ id: `p${i}`, name: `P${i}` })))
    f.llm.listModels.mockImplementation(async (provider) =>
      Array.from({ length: 800 }, (_, i) => ({ provider, id: `m${Math.floor(i / 2)}`, name: `M${i}` })),
    )
    const e = await call(f.deps)
    expect(e.response.payload?.choices).toHaveLength(512)
    expect(
      new Set(e.response.payload?.choices.map((choice) => JSON.stringify([choice.provider, choice.model]))).size,
    ).toBe(512)
    expect(f.llm.listModels).toHaveBeenCalledTimes(2)
    expect(e.response.payload?.error).toBe('partial')
  })
  it('rejects malformed metadata identities/labels, NUL, invalid Unicode and mismatched routes', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue([
      { id: 'bad\0', name: 'Bad' },
      { id: 'p', name: 'Provider' },
      { id: 'p', name: 'Duplicate' },
    ])
    f.llm.listModels.mockResolvedValue([
      { provider: 'p', id: 'm', name: 'Model' },
      { provider: 'other', id: 'foreign', name: 'Foreign' },
      { provider: 'p', id: 'n\0', name: 'NUL' },
      { provider: 'p', id: 'x'.repeat(257), name: 'Long' },
      { provider: 'p', id: '\ud800', name: 'Surrogate' },
      { provider: 'p', id: 'long-name', name: 'x'.repeat(257) },
    ])
    expect((await call(f.deps)).response.payload).toEqual({
      choices: [{ provider: 'p', model: 'm', label: 'Provider / Model' }],
      available: true,
      error: 'partial',
    })
    f.llm.listProviders.mockReturnValue([{ id: 'p', name: 'x'.repeat(256) }])
    f.llm.listModels.mockResolvedValue([{ provider: 'p', id: 'm', name: 'x'.repeat(256) }])
    expect((await call(f.deps)).response.payload?.choices).toEqual([])
  })
  it('rejects actual NUL metadata without interpreting it as an escaped literal', async () => {
    const f = fixture()
    f.llm.listModels.mockResolvedValue([{ provider: 'p', id: `bad${String.fromCharCode(0)}`, name: 'Bad' }])
    expect((await call(f.deps)).response.payload).toEqual({ choices: [], available: true, error: 'partial' })
  })
  it('accepts exact Unicode limits and an empty available directory', async () => {
    const f = fixture()
    f.llm.listProviders.mockReturnValue([{ id: '界'.repeat(256), name: '界' }])
    f.llm.listModels.mockImplementation(async (provider) => [{ provider, id: '😀'.repeat(128), name: 'Model' }])
    expect((await call(f.deps)).response.payload?.choices).toHaveLength(1)
    f.llm.listProviders.mockReturnValue([])
    expect((await call(f.deps)).response.payload).toEqual({ choices: [], available: true })
  })
  it('fences an explicit readiness epoch change and a provider withdrawn during listing', async () => {
    for (const replaceEpoch of [true, false]) {
      const f = fixture(),
        gate = deferred<Array<{ provider: string; id: string; name: string }>>()
      f.llm.listModels.mockReturnValue(gate.promise)
      let current = true
      const e = exchange(),
        route = sessionOrganizationCatalogRoute(e.connection as never, { ...f.deps, isCurrent: () => current })
      const work = route(e.request as never, e.response as never)
      if (replaceEpoch) current = false
      else f.llm.listProviders.mockReturnValue([])
      gate.resolve([{ provider: 'p', id: 'm', name: 'Model' }])
      await work
      expect(e.response.status).toBe(503)
      expect(e.response.payload).toEqual({ choices: [], available: false, error: 'unavailable' })
      await route.dispose()
    }
  })
  it('expires at the fixed ten-second deadline without waiting for unsignalled listModels', async () => {
    vi.useFakeTimers()
    const f = fixture(),
      gate = deferred<Array<{ provider: string; id: string; name: string }>>()
    f.llm.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      route = sessionOrganizationCatalogRoute(e.connection as never, f.deps)
    const work = route(e.request as never, e.response as never)
    await vi.advanceTimersByTimeAsync(ORGANIZATION_CATALOG_LIMITS.timeoutMs)
    await work
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'timeout' })
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await Promise.resolve()
    expect(e.response.payload?.choices).toEqual([])
    await route.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('checks monotonic elapsed time before publication even when the timeout callback has not run', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const f = fixture(),
      gate = deferred<Array<{ provider: string; id: string; name: string }>>()
    f.llm.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      route = sessionOrganizationCatalogRoute(e.connection as never, f.deps)
    const work = route(e.request as never, e.response as never)
    now = ORGANIZATION_CATALOG_LIMITS.timeoutMs + 1
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await work
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'timeout' })
    await route.dispose()
  })
  it.each(['request', 'response'] as const)('fences HTTP %s cancellation and late settlements', async (source) => {
    const f = fixture(),
      gate = deferred<Array<{ provider: string; id: string; name: string }>>()
    f.llm.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      route = sessionOrganizationCatalogRoute(e.connection as never, f.deps)
    const work = route(e.request as never, e.response as never)
    if (source === 'request') e.request.emit('aborted')
    else e.response.emit('close')
    await work
    expect(e.response.writableEnded).toBe(false)
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await Promise.resolve()
    expect(e.response.writableEnded).toBe(false)
    expect(e.request.listenerCount('aborted')).toBe(0)
    expect(e.response.listenerCount('close')).toBe(0)
    await route.dispose()
  })
  it('disposes idempotently, drains handlers not adapters, and denies later requests', async () => {
    const f = fixture(),
      gate = deferred<Array<{ provider: string; id: string; name: string }>>()
    f.llm.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      route = sessionOrganizationCatalogRoute(e.connection as never, f.deps)
    const work = route(e.request as never, e.response as never),
      disposal = route.dispose()
    expect(route.dispose()).toBe(disposal)
    await disposal
    await work
    expect(e.response.status).toBe(503)
    const later = exchange()
    await route(later.request as never, later.response as never)
    expect(later.response.status).toBe(503)
    expect(f.llm.listModels).toHaveBeenCalledTimes(1)
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await Promise.resolve()
    expect(e.response.payload?.choices).toEqual([])
  })
})
