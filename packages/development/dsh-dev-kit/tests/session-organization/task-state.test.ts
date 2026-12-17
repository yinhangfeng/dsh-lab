import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { SessionTaskStateStore, ORGANIZATION_STATE_LIMITS } from '../../src/session-organization/task-state.js'
import { ORGANIZATION_STATE_ROUTE } from '../../src/session-organization/task-state.js'
import { sessionOrganizationStateRoute } from '../../src/session-organization/state-routes.js'
import { ENGAGED_HEADER } from '../../src/session-organization/task-state-types.js'

/** In-memory KvUnit double: one table, durable between reopenings. */
function unit(initial: Record<string, unknown> = {}) {
  const tables: Record<string, Record<string, unknown>> = { states: { ...initial } }
  return {
    tables,
    loadAll: async () => ({ tables, global: null }),
    putRecord: async (table: string, key: string, value: unknown) => {
      tables[table]![key] = structuredClone(value)
    },
    deleteRecord: async (table: string, key: string) => {
      delete tables[table]![key]
    },
    close: async () => {},
  }
}
const SESSION = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
/** The virtual id shape dsh-zen-remote mints for a remote Session (`zr~<serverId>~<id>`). */
const REMOTE = `zr~6831d5e8~session-${SESSION}`

describe('Host-owned Session task state', () => {
  it('moves unviewed to unacknowledged on open, and only an explicit acknowledgement clears it', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.view(SESSION)
    expect(store.list()[0]?.state).toBe('unacknowledged')
    // Viewing twice, or viewing an idle Session, changes nothing.
    await store.view(SESSION)
    expect(store.list()[0]?.state).toBe('unacknowledged')
    expect((await store.acknowledge(SESSION)).state).toBe('idle')
    await store.view(SESSION)
    expect(store.list()[0]?.state).toBe('idle')
    await store.close()
  })
  it('treats a turn that ends while the reader is engaged as already viewed', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    // Someone else is engaged: this Session's turn finished off screen, so it keeps the
    // reminder instead of being silently counted as seen.
    await store.engage(OTHER)
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.engage(SESSION)
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unacknowledged')
    await store.close()
  })
  it('never settles a reminder just by claiming engagement', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unviewed')
    // Coming back to the page is not reading it. Only acting in the Session is, and that
    // arrives as its own `view`; the claim itself must leave the marker alone.
    await store.engage(SESSION)
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.engage(null)
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.close()
  })
  it('judges the claim at the turn boundary, not when the write happens to drain', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    // The claim arrives a moment after the turn ended: that reader was not there when it
    // ended, so the reminder must survive. Reading the claim from inside the queued write
    // would let the late claim flip it to "seen".
    const ended = store.turnEnded(SESSION)
    void store.engage(SESSION)
    await ended
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.close()
  })
  it('stops honouring an engagement claim the browser never renewed', async () => {
    let now = 1000
    const store = new SessionTaskStateStore(unit() as never, { now: () => now })
    await store.load()
    await store.engage(SESSION)
    // The tab was closed or crashed: nothing renews the claim, so a turn that ends after
    // the window leaves the reminder instead of assuming someone was reading.
    now += ORGANIZATION_STATE_LIMITS.engagementTtlMs + 1
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unviewed')
    await store.engage(SESSION)
    await store.turnEnded(SESSION)
    expect(store.list()[0]?.state).toBe('unacknowledged')
    await store.close()
  })
  it('records the live approval block and clears it when it disappears', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    await store.observe(SESSION, 'running')
    await store.live(SESSION, true)
    expect(store.list()[0]?.state).toBe('waiting')
    await store.live(SESSION, false)
    expect(store.list()[0]?.state).toBe('running')
    await store.close()
  })
  it.each(['unviewed', 'unacknowledged'] as const)(
    'preserves a %s completion when stale browser waiting reports arrive after turn end',
    async (completion) => {
      let now = 1000
      const medium = unit()
      const store = new SessionTaskStateStore(medium as never, { now: () => now++ })
      await store.load()
      await store.observe(SESSION, 'running')
      await store.turnEnded(SESSION)
      if (completion === 'unacknowledged') await store.view(SESSION)
      const finished = store.list()
      const durable = structuredClone(medium.tables.states![SESSION])

      await store.live(SESSION, true)
      expect(store.list()).toEqual(finished)
      await store.live(SESSION, false)
      expect(store.list()).toEqual(finished)
      expect(medium.tables.states![SESSION]).toEqual(durable)
      await store.close()

      const reopened = new SessionTaskStateStore(medium as never)
      await reopened.load()
      expect(reopened.list()).toEqual(finished)
      await reopened.close()
    },
  )
  it.each(['unviewed', 'unacknowledged'] as const)(
    'lets an authoritative new turn replace %s and receive live waiting reports',
    async (completion) => {
      const store = new SessionTaskStateStore(unit() as never)
      await store.load()
      await store.turnEnded(SESSION)
      if (completion === 'unacknowledged') await store.view(SESSION)
      expect(store.list()[0]?.state).toBe(completion)

      await store.observe(SESSION, 'running')
      expect(store.list()[0]?.state).toBe('running')
      await store.live(SESSION, true)
      expect(store.list()[0]?.state).toBe('waiting')
      await store.live(SESSION, false)
      expect(store.list()[0]?.state).toBe('running')
      await store.turnEnded(SESSION)
      expect(store.list()[0]?.state).toBe('unviewed')
      await store.close()
    },
  )
  it('keeps browser waiting reports usable when observation starts midway through a turn', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    // There may be no observed turn/start or only an existing idle record after enable.
    await store.live(SESSION, true)
    expect(store.list()[0]?.state).toBe('waiting')
    await store.live(SESSION, false)
    expect(store.list()[0]?.state).toBe('running')
    await store.observe(SESSION, 'idle')
    await store.live(SESSION, true)
    expect(store.list()[0]?.state).toBe('waiting')
    await store.close()
  })
  it('turns a live turn into working and a finished turn into pending until acknowledged', async () => {
    let now = 1000
    const store = new SessionTaskStateStore(unit() as never, { now: () => now++ })
    await store.load()
    expect(store.list()).toEqual([])
    await store.observe(SESSION, 'running')
    expect(store.list()).toEqual([{ sessionId: SESSION, state: 'running', updatedAt: expect.any(Number) }])
    await store.observe(SESSION, 'unviewed')
    expect(store.list()[0]?.state).toBe('unviewed')
    // Repeating the same transition is a no-op, not a new write.
    await store.observe(SESSION, 'unviewed')
    expect(store.list()[0]?.state).toBe('unviewed')
    expect(await store.acknowledge(SESSION)).toMatchObject({ sessionId: SESSION, state: 'idle' })
    // Acknowledging twice stays idle.
    expect(await store.acknowledge(SESSION)).toMatchObject({ state: 'idle' })
    expect(store.list()[0]?.state).toBe('idle')
    await store.observe(SESSION, 'running')
    expect(store.list()[0]?.state).toBe('running')
  })

  it('demotes a running record left by an interrupted turn when the Host starts', async () => {
    // A turn cannot survive a restart, so a durable `running` record is stale by
    // definition; loading it as running would draw a spinner on an idle Session.
    const persisted = unit({
      [SESSION]: {
        schemaVersion: 1,
        revision: 'r1',
        sessionId: SESSION,
        state: 'running',
        updatedAt: 10,
      },
    })
    const store = new SessionTaskStateStore(persisted as never)
    await store.load()
    expect(store.list()[0]?.state).toBe('idle')
    await store.close()
  })
  it('persists across a reopen and drops only expired idle markers', async () => {
    const medium = unit({
      [SESSION]: {
        schemaVersion: 1,
        revision: 'r1',
        sessionId: SESSION,
        state: 'unviewed',
        updatedAt: 10,
      },
      [OTHER]: { schemaVersion: 1, revision: 'r2', sessionId: OTHER, state: 'idle', updatedAt: 10 },
      broken: { schemaVersion: 1, state: 'unviewed' },
    })
    const store = new SessionTaskStateStore(medium as never, {
      now: () => 10 + ORGANIZATION_STATE_LIMITS.idleRetentionMs + 1,
    })
    await store.load()
    // Pending survives the retention window; the expired idle marker is dropped.
    expect(store.list()).toEqual([{ sessionId: SESSION, state: 'unviewed', updatedAt: 10 }])
    expect(medium.tables.states![OTHER]).toBeUndefined()
  })

  it('rejects an unknown Session id and refuses writes after close', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    await expect(store.observe('', 'running')).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(store.observe(SESSION, 'nonsense' as never)).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(store.acknowledge('x'.repeat(400))).rejects.toMatchObject({ code: 'invalid-request' })
    await store.close()
    await expect(store.observe(SESSION, 'running')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('accepts a remote Session virtual id while still refusing unsafe ids', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    await store.observe(REMOTE, 'running')
    expect(store.list().find((record) => record.sessionId === REMOTE)?.state).toBe('running')
    await store.engage(REMOTE)
    await store.turnEnded(REMOTE)
    expect(store.list().find((record) => record.sessionId === REMOTE)?.state).toBe('unacknowledged')
    await expect(store.observe('../unsafe', 'running')).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(store.observe('with space', 'running')).rejects.toMatchObject({ code: 'invalid-request' })
    await store.close()
  })
})

function response() {
  return Object.assign(new EventEmitter(), {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    writableEnded: false,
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
async function call(
  states: {
    list: () => unknown
    acknowledge: (id: string) => Promise<unknown>
    view: (id: string) => Promise<unknown>
    engage: (id: string | null) => Promise<unknown>
    live: (id: string, waiting: boolean) => Promise<unknown>
  },
  options: {
    readonly method?: string
    readonly url?: string
    readonly payload?: unknown
    readonly principal?: string
    readonly rejection?: 401
    readonly contentType?: string
    readonly headers?: Record<string, string>
  } = {},
) {
  const request = Readable.from(options.payload === undefined ? [] : [Buffer.from(JSON.stringify(options.payload))])
  Object.assign(request, {
    method: options.method ?? 'GET',
    url: options.url ?? ORGANIZATION_STATE_ROUTE,
    headers: { 'content-type': options.contentType ?? 'application/json', ...options.headers },
  })
  const out = response()
  const connection = {
    admit: vi.fn(() =>
      options.rejection
        ? { rejection: options.rejection }
        : { peer: { principal: { kind: options.principal ?? 'owner' } } },
    ),
  }
  await sessionOrganizationStateRoute(connection as never, { states } as never)(request as never, out as never)
  return out
}

describe('Session task state route', () => {
  it('lists states for the owner and acknowledges one Session idempotently', async () => {
    const acknowledged: string[] = []
    const states = {
      list: () => [{ sessionId: SESSION, state: 'unviewed', updatedAt: 1 }],
      acknowledge: async (id: string) => {
        acknowledged.push(id)
        return { sessionId: id, state: 'idle', updatedAt: 2 }
      },
      view: async () => undefined,
      engage: async () => undefined,
      live: async () => undefined,
    }
    const listed = await call(states)
    expect(listed.status).toBe(200)
    expect(listed.payload).toEqual({ states: [{ sessionId: SESSION, state: 'unviewed', updatedAt: 1 }] })
    expect(listed.headers['Cache-Control']).toBe('no-store')
    const acked = await call(states, { method: 'POST', payload: { action: 'ack', sessionId: SESSION } })
    expect(acked.status).toBe(200)
    expect(acked.payload).toEqual({ state: { sessionId: SESSION, state: 'idle', updatedAt: 2 } })
    expect(acknowledged).toEqual([SESSION])
    // Opening, focusing and the live approval signal are their own commands.
    const viewed = await call(states, { method: 'POST', payload: { action: 'view', sessionId: SESSION } })
    expect(viewed.status).toBe(200)
    const engaged = await call(states, { method: 'POST', payload: { action: 'engage', sessionId: null } })
    expect(engaged.status).toBe(200)
    const waiting = await call(states, {
      method: 'POST',
      payload: { action: 'live', sessionId: SESSION, waiting: true },
    })
    expect(waiting.status).toBe(200)
    expect((await call(states, { method: 'POST', payload: { action: 'live', sessionId: SESSION } })).status).toBe(400)
  })

  it('renews the engagement claim from the poll, and only from a positive claim', async () => {
    const engaged: (string | null)[] = []
    const states = {
      list: () => [],
      acknowledge: async () => ({}),
      view: async () => undefined,
      engage: async (id: string | null) => {
        engaged.push(id)
      },
      live: async () => undefined,
    }
    // The claim rides on the ordinary poll: a visible tab renews it without a request of
    // its own, and a tab with nothing to say stays silent rather than clearing the claim.
    await call(states, { headers: { [ENGAGED_HEADER]: SESSION } })
    await call(states, { headers: { [ENGAGED_HEADER]: '' } })
    await call(states)
    expect(engaged).toEqual([SESSION, null])
  })
  it('fails closed for unknown paths, bad bodies and query parameters', async () => {
    const states = {
      list: () => [],
      acknowledge: async () => ({}),
      view: async () => undefined,
      engage: async () => undefined,
      live: async () => undefined,
    }
    const statuses = {
      guest: (await call(states, { principal: 'guest' })).status,
      extra: (await call(states, { url: `${ORGANIZATION_STATE_ROUTE}/extra` })).status,
      query: (await call(states, { url: `${ORGANIZATION_STATE_ROUTE}?workspaceId=ws` })).status,
      put: (await call(states, { method: 'PUT' })).status,
      missingId: (await call(states, { method: 'POST', payload: { action: 'ack' } })).status,
      badId: (await call(states, { method: 'POST', payload: { action: 'ack', sessionId: '' } })).status,
    }
    // An admitted caller is served whatever its principal kind; the rest still fail closed.
    expect(statuses).toEqual({ guest: 200, extra: 400, query: 400, put: 400, missingId: 400, badId: 400 })
    expect(
      (
        await call(states, {
          method: 'POST',
          payload: { action: 'ack', sessionId: SESSION },
          contentType: 'text/plain',
        })
      ).status,
    ).toBe(415)
  })

  it('renews a remote Session claim on the poll and accepts its task-state commands', async () => {
    const store = new SessionTaskStateStore(unit() as never)
    await store.load()
    // A tab viewing a remote (dsh-zen-remote) Session sends its virtual id on the poll.
    // Rejecting it would fail every state read for as long as that tab stays claimed.
    const polled = await call(store, { headers: { [ENGAGED_HEADER]: REMOTE } })
    expect(polled.status).toBe(200)
    expect(polled.payload).toEqual({ states: [] })
    await store.turnEnded(REMOTE)
    expect(store.list().find((record) => record.sessionId === REMOTE)?.state).toBe('unacknowledged')
    const live = await call(store, {
      method: 'POST',
      payload: { action: 'live', sessionId: REMOTE, waiting: true },
    })
    expect(live.status).toBe(200)
    expect((await call(store, { method: 'POST', payload: { action: 'view', sessionId: REMOTE } })).status).toBe(200)
    const acknowledged = await call(store, {
      method: 'POST',
      payload: { action: 'ack', sessionId: REMOTE },
    })
    expect(acknowledged.status).toBe(200)
    expect(acknowledged.payload).toMatchObject({ state: { sessionId: REMOTE, state: 'idle' } })
    await store.close()
  })
})
