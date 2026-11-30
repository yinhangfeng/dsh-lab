import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOrganizationController,
  organizationUrl,
  readOrganizationBody,
  validOrganizationSnapshot,
} from '../../src/client/organization/controller.ts'
import {
  ORGANIZATION_LIMITS,
  type OrganizationClientController,
  type OrganizationSnapshot,
} from '../../src/session-organization/types.ts'

const initial = (workspaceId = 'ws', revision = 'durable:one'): OrganizationSnapshot => ({
  schemaVersion: 1,
  workspaceId,
  revision,
  rosterRevision: 0,
  taskSets: [],
  assignments: [],
  sessionOrder: [],
})
const response = (snapshot = initial()) => new Response(JSON.stringify({ snapshot }), { status: 200 })
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
const controllers: OrganizationClientController[] = []
function controller(fetcher: typeof fetch, doc?: Document) {
  const result = createOrganizationController({
    fetch: fetcher,
    url: () => organizationUrl('https://example.test/prefix/'),
    document: doc,
    pollMs: 500,
  })
  controllers.push(result)
  return result
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('organization controller authoritative snapshot lifecycle', () => {
  it('does nothing before retain, shares one workspace request, uses deployment base and same-origin credentials', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response())
    const c = controller(fetcher)
    const unlisten = c.subscribe('ws', vi.fn())
    c.getSnapshot('ws')
    c.refresh('ws')
    expect(fetcher).not.toHaveBeenCalled()
    const one = c.retain('ws'),
      two = c.retain('ws')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      'https://example.test/prefix/dev-kit/api/session-organization?workspaceId=ws',
    )
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin' })
    await flush()
    expect(c.getSnapshot('ws').status).toBe('ready')
    one.dispose()
    two.dispose()
    unlisten()
  })
  it('validates and freezes per-workspace classification flags without guessing missing legacy flags', async () => {
    expect(validOrganizationSnapshot(initial(), 'ws')).toBe(true)
    expect(validOrganizationSnapshot({ ...initial(), classificationEnabled: false }, 'ws')).toBe(true)
    expect(validOrganizationSnapshot({ ...initial(), classificationEnabled: 'off' }, 'ws')).toBe(false)
    const c = controller(
      vi.fn<typeof fetch>().mockResolvedValue(response({ ...initial(), classificationEnabled: false })),
    )
    const lease = c.retain('ws')
    await flush()
    expect(c.getSnapshot('ws').snapshot?.classificationEnabled).toBe(false)
    expect(Object.isFrozen(c.getSnapshot('ws').snapshot)).toBe(true)
    lease.dispose()
  })
  it('sends a scoped CAS toggle and waits for the authoritative flag rather than changing it optimistically', async () => {
    const next = { ...initial('ws', 'durable:two'), rosterRevision: 1, classificationEnabled: false }
    const gate = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ ...initial(), classificationEnabled: true }))
      .mockImplementationOnce(() => gate.promise)
    const c = controller(fetcher),
      lease = c.retain('ws')
    await flush()
    const pending = c.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'toggle-one',
      enabled: false,
      expectedRevision: 'durable:one',
    })
    expect(c.getSnapshot('ws').snapshot?.classificationEnabled).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toMatchObject({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      enabled: false,
      expectedRevision: 'durable:one',
    })
    gate.resolve(response(next))
    expect(await pending).toBe(true)
    expect(c.getSnapshot('ws').snapshot?.classificationEnabled).toBe(false)
    lease.dispose()
  })
  it('keeps the exact existing snapshot for a 304 and sends its durable revision', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    const c = controller(fetcher),
      lease = c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').snapshot
    c.refresh('ws')
    await flush()
    expect(c.getSnapshot('ws')).toMatchObject({ status: 'ready', pending: false })
    expect(c.getSnapshot('ws').snapshot).toBe(old)
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('revision')).toBe('durable:one')
    lease.dispose()
  })
  it.each(['GET', 'POST'] as const)(
    'admits detached deeply frozen DTOs for %s and preserves their identity on 304',
    async (method) => {
      const incoming: OrganizationSnapshot = {
        ...initial('ws', 'durable:owned'),
        rosterRevision: 1,
        taskSets: [{ id: 'group', name: 'Original', description: 'Original description', createdAt: 1, updatedAt: 2 }],
        assignments: [
          {
            workspaceId: 'ws',
            sessionId: 'sid',
            taskSetId: 'group',
            source: 'manual',
            locked: true,
            reason: 'Original reason',
            revision: 1,
            updatedAt: 2,
            inputSeq: 3,
          },
        ],
        sessionOrder: ['sid'],
      }
      const fetcher = vi.fn<typeof fetch>()
      if (method === 'POST') fetcher.mockResolvedValueOnce(response())
      fetcher.mockResolvedValueOnce(response(incoming)).mockResolvedValueOnce(new Response(null, { status: 304 }))
      const c = controller(fetcher)
      // Simulate a parser returning an aliased validated DTO: admission must detach,
      // not merely freeze the caller's object or rely on JSON.parse allocation.
      if (method === 'GET') vi.spyOn(JSON, 'parse').mockReturnValueOnce({ snapshot: incoming })
      c.retain('ws')
      await flush()
      if (method === 'POST') {
        vi.spyOn(JSON, 'parse').mockReturnValueOnce({ snapshot: incoming })
        expect(
          await c.mutate({
            action: 'move',
            workspaceId: 'ws',
            sessionId: 'sid',
            taskSetId: 'group',
            requestId: 'uuid',
            expectedAssignmentRevision: 0,
          }),
        ).toBe(true)
      }
      const admitted = c.getSnapshot('ws').snapshot!
      const containers = [
        admitted,
        admitted.taskSets,
        admitted.assignments,
        admitted.sessionOrder,
        ...admitted.taskSets,
        ...admitted.assignments,
      ]
      expect(containers.every((value) => Object.isFrozen(value))).toBe(true)
      expect(admitted).not.toBe(incoming)
      expect(admitted.taskSets).not.toBe(incoming.taskSets)
      expect(admitted.taskSets[0]).not.toBe(incoming.taskSets[0])
      expect(admitted.assignments).not.toBe(incoming.assignments)
      expect(admitted.assignments[0]).not.toBe(incoming.assignments[0])
      expect(admitted.sessionOrder).not.toBe(incoming.sessionOrder)
      expect(admitted.assignments[0]?.inputSeq).toBe(3)
      expect(Reflect.set(admitted, 'revision', 'local-corruption')).toBe(false)
      expect(Reflect.set(admitted.taskSets[0]!, 'name', 'local-corruption')).toBe(false)
      expect(Reflect.set(admitted.assignments[0]!, 'locked', false)).toBe(false)
      expect(Reflect.set(admitted.sessionOrder, '0', 'local-corruption')).toBe(false)
      expect(() => (admitted.taskSets as unknown as unknown[]).push({})).toThrow(TypeError)
      expect(() => (admitted.assignments as unknown as unknown[]).splice(0, 1)).toThrow(TypeError)
      expect(() => (admitted.sessionOrder as unknown as string[]).push('local-corruption')).toThrow(TypeError)
      expect(Reflect.set(incoming.taskSets[0]!, 'name', 'caller-corruption')).toBe(true)
      expect(Reflect.set(incoming.assignments[0]!, 'reason', 'caller-corruption')).toBe(true)
      ;(incoming.sessionOrder as string[]).push('caller-corruption')
      expect(admitted.taskSets[0]?.name).toBe('Original')
      expect(admitted.assignments[0]?.reason).toBe('Original reason')
      expect(admitted.sessionOrder).toEqual(['sid'])
      c.refresh('ws')
      await flush()
      const unchanged = c.getSnapshot('ws').snapshot!
      expect(unchanged).toBe(admitted)
      expect(unchanged.taskSets).toBe(admitted.taskSets)
      expect(unchanged.taskSets[0]).toBe(admitted.taskSets[0])
      expect(unchanged.assignments).toBe(admitted.assignments)
      expect(unchanged.assignments[0]).toBe(admitted.assignments[0])
      expect(unchanged.sessionOrder).toBe(admitted.sessionOrder)
      expect(new URL(String(fetcher.mock.calls.at(-1)![0])).searchParams.get('revision')).toBe('durable:owned')
    },
  )
  it('rejects initial 304, malformed JSON, cross-workspace snapshots and unknown error envelopes', async () => {
    for (const bad of [
      new Response(null, { status: 304 }),
      new Response('{'),
      response(initial('other')),
      new Response('{}', { status: 400 }),
    ]) {
      const c = controller(vi.fn<typeof fetch>().mockResolvedValue(bad))
      c.retain('ws')
      await flush()
      expect(c.getSnapshot('ws').status).toBe('invalid')
      expect(c.getSnapshot('ws').snapshot).toBeUndefined()
    }
  })
  it('fences quick workspace switches and late responses even when fetch ignores abort', async () => {
    const a = deferred<Response>(),
      b = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const c = controller(fetcher),
      lease = c.retain('a')
    lease.dispose()
    c.retain('b')
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    b.resolve(response(initial('b')))
    a.resolve(response(initial('a')))
    await flush()
    expect(c.getSnapshot('a').snapshot).toBeUndefined()
    expect(c.getSnapshot('b').snapshot?.workspaceId).toBe('b')
  })
  it('waits for success, cancels stale GET, and prevents GET from overwriting a mutation echo', async () => {
    const late = deferred<Response>(),
      mutation = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockReturnValueOnce(late.promise)
      .mockReturnValueOnce(mutation.promise)
    const c = controller(fetcher)
    c.retain('ws')
    await flush()
    const old = c.getSnapshot('ws').snapshot
    c.refresh('ws')
    const operation = c.mutate({
      action: 'create',
      workspaceId: 'ws',
      requestId: 'browser-uuid',
      draft: { name: 'Real', description: '' },
      expectedRosterRevision: 0,
    })
    expect(c.getSnapshot('ws').snapshot).toBe(old)
    expect(c.getSnapshot('ws').pending).toBe(true)
    expect(fetcher.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    const next = {
      ...initial(),
      revision: 'durable:two',
      rosterRevision: 1,
      taskSets: [{ id: 'group', name: 'Real', description: '', createdAt: 1, updatedAt: 1 }],
    }
    mutation.resolve(response(next))
    expect(await operation).toBe(true)
    late.resolve(response())
    await flush()
    expect(c.getSnapshot('ws').snapshot?.revision).toBe('durable:two')
    expect(fetcher.mock.calls[2]![1]).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    expect(new URL(String(fetcher.mock.calls[2]![0])).search).toBe('')
  })
  it('does not replay 409 and retains old snapshot on conflicting, unknown and failed mutation results', async () => {
    for (const failure of [
      new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }),
      new Response('{}', { status: 200 }),
      new Response(JSON.stringify({ error: 'not-found' }), { status: 404 }),
    ]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response()).mockResolvedValueOnce(failure)
      const c = controller(fetcher)
      c.retain('ws')
      await flush()
      const old = c.getSnapshot('ws').snapshot
      expect(
        await c.mutate({
          action: 'unlock',
          workspaceId: 'ws',
          requestId: 'uuid',
          sessionId: 'sid',
          expectedAssignmentRevision: 0,
        }),
      ).toBe(false)
      expect(c.getSnapshot('ws').snapshot).toBe(old)
      expect(c.getSnapshot('ws').pending).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(2)
    }
  })
  it('shows unavailable for owner-denied and Host-unready routes and blocks writes/polling', async () => {
    vi.useFakeTimers()
    for (const status of [401, 403, 503]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }))
      const c = controller(fetcher)
      c.retain('ws')
      await flush()
      expect(c.getSnapshot('ws')).toMatchObject({ status: 'unavailable', pending: false, error: 'unavailable' })
      expect(
        await c.mutate({
          action: 'unlock',
          workspaceId: 'ws',
          sessionId: 'sid',
          requestId: 'uuid',
          expectedAssignmentRevision: 0,
        }),
      ).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
  })
  it('stops owned timer, listeners and mutations on hide, release and module-off dispose', async () => {
    vi.useFakeTimers()
    const events = new EventTarget()
    const doc = {
      visibilityState: 'visible',
      addEventListener: vi.fn(events.addEventListener.bind(events)),
      removeEventListener: vi.fn(events.removeEventListener.bind(events)),
    }
    const late = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(response(initial('ws', 'three')))
    const c = controller(fetcher, doc as unknown as Document),
      lease = c.retain('ws')
    await flush()
    const pending = c.mutate({
      action: 'unlock',
      workspaceId: 'ws',
      sessionId: 'sid',
      requestId: 'uuid',
      expectedAssignmentRevision: 0,
    })
    doc.visibilityState = 'hidden'
    events.dispatchEvent(new Event('visibilitychange'))
    expect(fetcher.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    late.resolve(response(initial('ws', 'late')))
    expect(await pending).toBe(false)
    expect(c.getSnapshot('ws').snapshot?.revision).toBe('durable:one')
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    doc.visibilityState = 'visible'
    events.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(c.getSnapshot('ws').snapshot?.revision).toBe('three')
    lease.dispose()
    expect(doc.removeEventListener).toHaveBeenCalledTimes(1)
    c.dispose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
})

describe('organization response boundary validation', () => {
  it('validates IDs, identities, references, counts and metadata', () => {
    expect(validOrganizationSnapshot(initial(), 'ws')).toBe(true)
    for (const patch of [
      { revision: '' },
      { rosterRevision: -1 },
      { sessionOrder: ['sid', 'sid'] },
      { taskSets: Array(201).fill({}) },
      { assignments: [{ workspaceId: 'other' }] },
    ])
      expect(validOrganizationSnapshot({ ...initial(), ...patch }, 'ws')).toBe(false)
    expect(() => organizationUrl('https://example.test/prefix/', 'https://other.test')).toThrow('invalid-origin')
    // The desktop shell page rides its own scheme; the same-origin rule still holds.
    expect(organizationUrl('dsh-app://app/').href).toBe('dsh-app://app/dev-kit/api/session-organization')
    expect(() => organizationUrl('dsh-app://other/', 'dsh-app://app')).toThrow('invalid-origin')
  })
  it('rejects oversized, fatal UTF-8 and malformed fallback bodies', async () => {
    await expect(
      readOrganizationBody(
        new Response('x', { headers: { 'content-length': String(ORGANIZATION_LIMITS.snapshotBytes + 1) } }),
      ),
    ).rejects.toThrow()
    await expect(readOrganizationBody(new Response(new Uint8Array([0xc3, 0x28])))).rejects.toThrow()
    await expect(
      readOrganizationBody({
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(ORGANIZATION_LIMITS.snapshotBytes + 1),
      } as Response),
    ).rejects.toThrow()
  })
  it('cancels and releases a body reader on overflow and abort', async () => {
    const cancel = vi.fn(async () => {}),
      releaseLock = vi.fn()
    const r = {
      read: vi.fn(async () => ({ done: false, value: new Uint8Array(ORGANIZATION_LIMITS.snapshotBytes + 1) })),
      cancel,
      releaseLock,
    }
    await expect(
      readOrganizationBody({ headers: new Headers(), body: { getReader: () => r } } as unknown as Response),
    ).rejects.toThrow()
    expect(cancel).toHaveBeenCalled()
    expect(releaseLock).toHaveBeenCalled()
    const signal = new AbortController()
    signal.abort()
    await expect(readOrganizationBody(response(), signal.signal)).rejects.toThrow()
  })
})
