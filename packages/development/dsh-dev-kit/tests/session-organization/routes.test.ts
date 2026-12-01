import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { sessionOrganizationRoute, type OrganizationRouteDeps } from '../../src/session-organization/routes.js'
import { OrganizationStore } from '../../src/session-organization/store.js'
import {
  ORGANIZATION_LIMITS,
  ORGANIZATION_ROUTE,
  type OrganizationMutation,
} from '../../src/session-organization/types.js'

async function setup() {
  const medium = {
    loadAll: async () => ({ tables: { workspaces: {} }, global: null }),
    putRecord: vi.fn(async () => {}),
    close: async () => {},
  }
  const store = new OrganizationStore(medium as never)
  await store.load()
  const members = new Map([['ws', ['a', 'b']]])
  const workspace = vi.fn((ws: string) => (members.has(ws) ? { sessionIds: members.get(ws)! } : undefined))
  return { store, medium, members, deps: { store, workspace } }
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
}
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function response() {
  return Object.assign(new EventEmitter(), {
    headers: {} as Record<string, string>,
    status: 0,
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
}
function post(stream: Readable) {
  return Object.assign(stream, {
    method: 'POST',
    url: ORGANIZATION_ROUTE,
    headers: { 'content-type': 'application/json' },
  })
}
async function call(deps: OrganizationRouteDeps, options: CallOptions = {}) {
  let consumed = 0
  const request = Readable.from(
    (async function* () {
      consumed++
      if (options.bytes) yield options.bytes
      else if (options.payload !== undefined) yield Buffer.from(JSON.stringify(options.payload))
    })(),
  )
  Object.assign(request, {
    method: options.method ?? 'GET',
    url: options.url ?? `${ORGANIZATION_ROUTE}${options.query ?? '?workspaceId=ws'}`,
    headers: { 'content-type': 'application/json', ...options.headers },
  })
  const response = Object.assign(new EventEmitter(), {
    headers: {} as Record<string, string>,
    status: 0,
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
  await sessionOrganizationRoute(connection as never, deps)(request as never, response as never)
  return { response, consumed, connection }
}
const move = (sessionId = 'a'): OrganizationMutation => ({
  action: 'move',
  workspaceId: 'ws',
  sessionId,
  taskSetId: null,
  requestId: 'move',
  expectedAssignmentRevision: 0,
})

describe('owner route withdrawal fence', () => {
  const owner = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
  it('aborts an admitted delayed body without closing the Store or allowing a later POST commit', async () => {
    const { deps, medium, store } = await setup()
    const bodyStarted = deferred(),
      bodyReady = deferred()
    const stream = post(
      Readable.from(
        (async function* () {
          bodyStarted.resolve()
          await bodyReady.promise
          yield Buffer.from(JSON.stringify(move()))
        })(),
      ),
    )
    const output = response()
    const route = sessionOrganizationRoute(owner as never, deps)
    const pending = route(stream as never, output as never)
    try {
      await bodyStarted.promise
      route.withdraw()
      expect(stream.destroyed).toBe(true)
      expect(medium.putRecord).not.toHaveBeenCalled()
      bodyReady.resolve()
      await pending
      expect(output.status).toBe(408)
      expect(output.payload).toEqual({ error: 'cancelled' })
      expect(store.assignment('ws', 'a')).toBeUndefined()
      // Data remains open for the parent to finish existing model consumers.
      await store.mutate({ ...move('b'), requestId: 'non-http-owner' })
      expect(medium.putRecord).toHaveBeenCalledOnce()
      const disposal = route.dispose()
      expect(route.dispose()).toBe(disposal)
      await disposal
    } finally {
      bodyReady.resolve()
      await pending
      await route.dispose()
      await store.close()
    }
  })

  it('denies a queued HTTP mutation whose write slot starts after withdrawal', async () => {
    const { deps, medium, store } = await setup()
    const putStarted = deferred(),
      putReady = deferred(),
      queued = deferred()
    medium.putRecord.mockImplementationOnce(async () => {
      putStarted.resolve()
      await putReady.promise
    })
    const initial = store.mutate(move('a'))
    await putStarted.promise
    const original = store.mutate.bind(store)
    vi.spyOn(store, 'mutate').mockImplementation((operation, current) => {
      const result = original(operation, current)
      queued.resolve()
      return result
    })
    const route = sessionOrganizationRoute(owner as never, deps)
    const output = response()
    const pending = route(
      post(Readable.from([Buffer.from(JSON.stringify({ ...move('b'), requestId: 'queued' }))])) as never,
      output as never,
    )
    try {
      await queued.promise
      route.withdraw()
      let drained = false
      const disposal = route.dispose().then(() => {
        drained = true
      })
      await Promise.resolve()
      expect(drained).toBe(false)
      putReady.resolve()
      await initial
      await pending
      await disposal
      expect(output.status).toBe(503)
      expect(output.payload).toEqual({ error: 'unavailable' })
      expect(store.assignment('ws', 'a')).toMatchObject({ source: 'manual', revision: 1 })
      expect(store.assignment('ws', 'b')).toBeUndefined()
      expect(medium.putRecord).toHaveBeenCalledOnce()
    } finally {
      putReady.resolve()
      await initial
      await pending
      await route.dispose()
      await store.close()
    }
  })

  it('waits for an already linearized put and reports its committed fact rather than pretending withdrawal rolled it back', async () => {
    const { deps, medium, store } = await setup()
    const putStarted = deferred(),
      putReady = deferred()
    medium.putRecord.mockImplementationOnce(async () => {
      putStarted.resolve()
      await putReady.promise
    })
    const route = sessionOrganizationRoute(owner as never, deps)
    const output = response()
    const pending = route(post(Readable.from([Buffer.from(JSON.stringify(move()))])) as never, output as never)
    try {
      await putStarted.promise
      route.withdraw()
      let drained = false
      const disposal = route.dispose().then(() => {
        drained = true
      })
      await Promise.resolve()
      expect(drained).toBe(false)
      putReady.resolve()
      await pending
      await disposal
      expect(output.status).toBe(200)
      expect(output.payload).toEqual({ snapshot: store.snapshot('ws') })
      expect(store.assignment('ws', 'a')).toMatchObject({ source: 'manual', revision: 1 })
      expect(medium.putRecord).toHaveBeenCalledOnce()
    } finally {
      putReady.resolve()
      await pending
      await route.dispose()
      await store.close()
    }
  })

  it('does not write a success response after disconnect, even though its in-progress put still commits', async () => {
    const { deps, medium, store } = await setup()
    const putStarted = deferred(),
      putReady = deferred()
    medium.putRecord.mockImplementationOnce(async () => {
      putStarted.resolve()
      await putReady.promise
    })
    const route = sessionOrganizationRoute(owner as never, deps)
    const output = response()
    const pending = route(post(Readable.from([Buffer.from(JSON.stringify(move()))])) as never, output as never)
    try {
      await putStarted.promise
      output.destroyed = true
      output.emit('close')
      putReady.resolve()
      await pending
      expect(output.status).toBe(0)
      expect(output.writableEnded).toBe(false)
      expect(store.assignment('ws', 'a')).toMatchObject({ source: 'manual', revision: 1 })
    } finally {
      putReady.resolve()
      await pending
      await route.dispose()
      await store.close()
    }
  })

  it('checks admission first even for a retained handler after withdrawal, then rejects authorized work without body reads', async () => {
    const { deps, medium } = await setup()
    let rejection: 401 | undefined = 401,
      reads = 0
    const connection = { admit: () => (rejection ? { rejection } : { peer: { principal: { kind: 'owner' } } }) }
    const route = sessionOrganizationRoute(connection as never, deps)
    route.withdraw()
    const denied = response()
    await route(
      post(
        Readable.from(
          (async function* () {
            reads++
            yield Buffer.from('invalid')
          })(),
        ),
      ) as never,
      denied as never,
    )
    expect(denied.status).toBe(401)
    rejection = undefined
    const unavailable = response()
    await route(
      post(
        Readable.from(
          (async function* () {
            reads++
            yield Buffer.from('invalid')
          })(),
        ),
      ) as never,
      unavailable as never,
    )
    expect(unavailable.status).toBe(503)
    expect(reads).toBe(0)
    expect(deps.workspace).not.toHaveBeenCalled()
    expect(medium.putRecord).not.toHaveBeenCalled()
    await route.dispose()
  })
})

describe('owner session organization route', () => {
  it('uses the same owner GET/POST boundary for reversible workspace preferences with strict revision checks', async () => {
    const { deps, store, medium } = await setup()
    const base = {
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'off',
      enabled: false,
      expectedRevision: store.snapshot('ws').revision,
    }
    expect((await call(deps)).response.payload).toMatchObject({ snapshot: { classificationEnabled: true } })
    for (const payload of [
      { ...base, enabled: 'false' },
      { ...base, expectedRevision: undefined },
      { ...base, prompt: 'raw' },
    ]) {
      expect((await call(deps, { method: 'POST', query: '', payload })).response.status).toBe(400)
    }
    expect((await call(deps, { method: 'POST', query: '', payload: base, principal: 'client' })).response.status).toBe(
      403,
    )
    expect(medium.putRecord).not.toHaveBeenCalled()
    const off = await call(deps, { method: 'POST', query: '', payload: base })
    expect(off.response.status).toBe(200)
    expect(off.response.payload).toMatchObject({ snapshot: { classificationEnabled: false, rosterRevision: 1 } })
    expect((await call(deps)).response.payload).toEqual(off.response.payload)
    expect((await call(deps, { method: 'POST', query: '', payload: base })).response.payload).toEqual(
      off.response.payload,
    )
    expect(medium.putRecord).toHaveBeenCalledOnce()
    expect(
      (await call(deps, { method: 'POST', query: '', payload: { ...base, requestId: 'stale', enabled: true } }))
        .response.status,
    ).toBe(409)
    expect((await call(deps, { method: 'POST', query: '', payload: move() })).response.status).toBe(503)
    const on = await call(deps, {
      method: 'POST',
      query: '',
      payload: { ...base, requestId: 'on', enabled: true, expectedRevision: store.snapshot('ws').revision },
    })
    expect(on.response.status).toBe(200)
    expect(on.response.payload).toMatchObject({ snapshot: { classificationEnabled: true, rosterRevision: 2 } })
  })
  it('admits before body or workspace/store access, preserving 401/origin 403/client 403', async () => {
    const { deps, medium } = await setup()
    for (const options of [{ rejection: 401 as const }, { rejection: 403 as const }, { principal: 'client' }]) {
      const result = await call(deps, { ...options, method: 'POST', query: '', bytes: Buffer.from('not JSON') })
      expect(result.response.status).toBe(options.rejection ?? 403)
      expect(result.consumed).toBe(0)
      expect(deps.workspace).not.toHaveBeenCalled()
      expect(medium.putRecord).not.toHaveBeenCalled()
    }
  })

  it('GET returns owned envelope and 304 only for unchanged durable revision', async () => {
    const { deps, store } = await setup()
    const initial = store.snapshot('ws')
    expect((await call(deps)).response.payload).toEqual({ snapshot: initial })
    const unchanged = await call(deps, { query: `?workspaceId=ws&revision=${initial.revision}` })
    expect(unchanged.response.status).toBe(304)
    expect(unchanged.response.payload).toBeUndefined()
    await store.mutate(move())
    const changed = await call(deps, { query: `?workspaceId=ws&revision=${initial.revision}` })
    expect(changed.response.status).toBe(200)
    expect(changed.response.payload).toEqual({ snapshot: store.snapshot('ws') })
    expect(changed.response.headers['Cache-Control']).toBe('no-store')
  })

  it('POST reserve-category hands the intent to the Host without touching durable state', async () => {
    const { store, deps } = await setup()
    const reserve = vi.fn(async () => {})
    const created = await store.mutate({
      action: 'create',
      requestId: 'create',
      workspaceId: 'ws',
      draft: { name: 'Category', description: '' },
      expectedRosterRevision: 0,
    })
    const taskSetId = created.taskSets[0]!.id
    const before = store.snapshot('ws')
    const result = await call(
      { ...deps, reserve },
      {
        method: 'POST',
        query: '',
        payload: { action: 'reserve-category', requestId: 'r1', workspaceId: 'ws', taskSetId },
      },
    )
    expect(result.response.status).toBe(200)
    expect(reserve).toHaveBeenCalledWith('ws', taskSetId)
    // A reservation is Host state, not a durable organization revision.
    expect(store.snapshot('ws')).toBe(before)
  })

  it('POST exact union responds with full snapshot; absent assignment uses revision zero', async () => {
    const { deps } = await setup()
    const result = await call(deps, { method: 'POST', query: '', payload: move() })
    expect(result.response.status).toBe(200)
    expect(result.response.payload).toMatchObject({
      snapshot: { assignments: [{ sessionId: 'a', revision: 1, source: 'manual', taskSetId: null }] },
    })
    const conflict = await call(deps, { method: 'POST', query: '', payload: { ...move(), requestId: 'new' } })
    expect(conflict.response.status).toBe(409)
    expect(conflict.response.payload).toEqual({ error: 'conflict' })
  })

  it('requires one bounded workspace/revision and rejects extra query keys/duplicate or invalid ids', async () => {
    const { deps } = await setup()
    for (const query of [
      '',
      '?workspaceId=ws&workspaceId=ws',
      '?workspaceId=ws&extra=true',
      '?workspaceId=bad/path',
      '?workspaceId=ws&revision=',
      '?workspaceId=ws&revision=a&revision=b',
    ]) {
      expect((await call(deps, { query })).response.status).toBe(400)
    }
    expect((await call(deps, { query: '?workspaceId=unknown' })).response.status).toBe(404)
    expect((await call(deps, { method: 'PUT' })).response.status).toBe(405)
    expect((await call(deps, { url: `${ORGANIZATION_ROUTE}/suffix` })).response.status).toBe(404)
  })

  it('requires application/json, validates declared and streamed bounds, and rejects fatal UTF-8', async () => {
    const { deps, medium } = await setup()
    expect(
      (await call(deps, { method: 'POST', query: '', payload: move(), headers: { 'content-type': 'text/plain' } }))
        .response.status,
    ).toBe(415)
    for (const length of ['banana', '-1', String(ORGANIZATION_LIMITS.bodyBytes + 1)]) {
      const result = await call(deps, {
        method: 'POST',
        query: '',
        payload: move(),
        headers: { 'content-length': length },
      })
      expect(result.response.status).toBe(413)
      expect(result.consumed).toBe(0)
    }
    expect(
      (await call(deps, { method: 'POST', query: '', bytes: Buffer.alloc(ORGANIZATION_LIMITS.bodyBytes + 1, 32) }))
        .response.status,
    ).toBe(413)
    expect(
      (await call(deps, { method: 'POST', query: '', bytes: Buffer.from([0x7b, 0xff, 0x7d]) })).response.status,
    ).toBe(400)
    expect((await call(deps, { method: 'POST', query: '', bytes: Buffer.from('{') })).response.status).toBe(400)
    expect(medium.putRecord).not.toHaveBeenCalled()
    const body = Buffer.from(JSON.stringify(move()))
    expect(
      (await call(deps, { method: 'POST', query: '', bytes: body, headers: { 'content-length': String(body.length) } }))
        .response.status,
    ).toBe(200)
  })

  it('unknown union/nested fields or omitted exact fields are rejected without writes', async () => {
    const { deps, medium } = await setup()
    for (const payload of [
      { ...move(), prompt: 'raw' },
      { ...move(), defaults: {} },
      { ...move(), action: 'attach' },
      { ...move(), expectedAssignmentRevision: undefined },
      {
        action: 'create',
        workspaceId: 'ws',
        requestId: 'create',
        expectedRosterRevision: 0,
        draft: { name: 'x', description: '', model: 'raw' },
      },
      [],
      null,
    ]) {
      expect((await call(deps, { method: 'POST', query: '', payload })).response.status).toBe(400)
    }
    expect(medium.putRecord).not.toHaveBeenCalled()
  })

  it('validates current workspace members, even when an old assignment exists for a removed index id', async () => {
    const { deps, store, members, medium } = await setup()
    await store.mutate(move('a'))
    members.set('ws', ['b'])
    const count = medium.putRecord.mock.calls.length
    for (const operation of [
      { ...move('other-workspace') },
      { ...move('a'), expectedAssignmentRevision: 1 },
      { action: 'unlock', workspaceId: 'ws', sessionId: 'a', requestId: 'unlock', expectedAssignmentRevision: 1 },
      {
        action: 'order-session',
        workspaceId: 'ws',
        sessionId: 'b',
        beforeSessionId: 'a',
        requestId: 'order',
        expectedRevision: store.snapshot('ws').revision,
      },
      { ...move('b'), workspaceId: 'unknown' },
    ]) {
      expect((await call(deps, { method: 'POST', query: '', payload: operation })).response.status).toBe(404)
    }
    expect(medium.putRecord).toHaveBeenCalledTimes(count)
  })

  it('rechecks native membership in the serial write slot if it changed while the request queued', async () => {
    const { deps, store, members, medium } = await setup()
    let release!: () => void, started!: () => void
    const gate = new Promise<void>((r) => {
        release = r
      }),
      entered = new Promise<void>((r) => {
        started = r
      })
    medium.putRecord.mockImplementationOnce(async () => {
      started()
      await gate
    })
    const active = store.mutate(move('a'))
    await entered
    const pending = call(deps, { method: 'POST', query: '', payload: { ...move('b'), requestId: 'b' } })
    // Body delivery can complete without allowing the queued store slot to run.
    await Promise.resolve()
    await Promise.resolve()
    members.set('ws', ['a'])
    release()
    await active
    expect((await pending).response.status).toBe(404)
    expect(store.assignment('ws', 'b')).toBeUndefined()
  })
})
