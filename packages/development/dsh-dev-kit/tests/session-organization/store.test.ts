import { describe, expect, it, vi } from 'vitest'
import {
  OrganizationStore,
  organizationRecordKey,
  parseOrganizationMutation,
} from '../../src/session-organization/store.js'
import { ORGANIZATION_LIMITS, type OrganizationMutation } from '../../src/session-organization/types.js'

function unit(records = new Map<string, unknown>()) {
  return {
    records,
    loadAll: vi.fn(async () => ({ tables: { workspaces: Object.fromEntries(records) }, global: null })),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      records.set(key, structuredClone(value))
    }),
    close: vi.fn(async () => {}),
  }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
async function setup() {
  const medium = unit(),
    changes: unknown[] = []
  const store = new OrganizationStore(medium as never, {
    now: () => 20,
    onChange: (snapshot) => changes.push(snapshot),
  })
  await store.load()
  let sequence = 0
  const create = (name = 'Group', expectedRosterRevision = store.snapshot('ws').rosterRevision) =>
    store.mutate({
      action: 'create',
      requestId: `r${++sequence}`,
      workspaceId: 'ws',
      draft: { name, description: '' },
      expectedRosterRevision,
    })
  const move = (
    sessionId: string,
    taskSetId: string | null,
    expectedAssignmentRevision = store.assignment('ws', sessionId)?.revision ?? 0,
  ) =>
    store.mutate({
      action: 'move',
      requestId: `r${++sequence}`,
      workspaceId: 'ws',
      sessionId,
      taskSetId,
      expectedAssignmentRevision,
    })
  const auto = (
    sessionId = 's',
    taskSetId: string | null = null,
    inputSeq = 5,
    fence = store.captureFence('ws', sessionId),
    isCurrent = () => true,
  ) =>
    store.assignAutomatic({
      workspaceId: 'ws',
      sessionId,
      taskSetId,
      reason: 'bounded explanation',
      inputSeq,
      fence,
      isCurrent,
    })
  return { medium, store, changes, create, move, auto }
}

describe('workspace classification preference', () => {
  it('defaults new and legacy schema-1 records to enabled without migrating data on read', async () => {
    const { store, medium, create } = await setup()
    expect(store.snapshot('ws').classificationEnabled).toBe(true)
    expect(medium.putRecord).not.toHaveBeenCalled()
    await create()
    const legacy = structuredClone(medium.records.get(organizationRecordKey('ws'))) as Record<string, unknown>
    delete legacy.classificationEnabled
    const legacyMedium = unit(new Map([[organizationRecordKey('ws'), legacy]]))
    const reopened = new OrganizationStore(legacyMedium as never)
    await reopened.load()
    expect(reopened.snapshot('ws')).toEqual(store.snapshot('ws'))
    expect(legacyMedium.putRecord).not.toHaveBeenCalled()
    for (const classificationEnabled of [null, 0, 'false', undefined]) {
      const invalid = new OrganizationStore(
        unit(new Map([[organizationRecordKey('ws'), { ...legacy, classificationEnabled }]])) as never,
      )
      await expect(invalid.load()).rejects.toMatchObject({ code: 'unavailable' })
    }
  })

  it('starts the reserved ungrouped scope with classification off while a Workspace stays on', async () => {
    const { store, medium } = await setup()
    // The bucket files nothing until asked: no Workspace means no filing intent.
    expect(store.snapshot('__ungrouped__').classificationEnabled).toBe(false)
    expect(store.snapshot('ws').classificationEnabled).toBe(true)
    // Reading a default writes nothing, so an untouched bucket keeps no record.
    expect(medium.putRecord).not.toHaveBeenCalled()
    const on = await store.mutate({
      action: 'set-workspace-classification',
      requestId: 'bucket-on',
      workspaceId: '__ungrouped__',
      enabled: true,
      expectedRevision: store.snapshot('__ungrouped__').revision,
    })
    expect(on.classificationEnabled).toBe(true)
    expect(medium.records.has(organizationRecordKey('__ungrouped__'))).toBe(true)
    // A stored preference outranks the scope default on the next Host start.
    const reopened = new OrganizationStore(medium as never)
    await reopened.load()
    expect(reopened.snapshot('__ungrouped__').classificationEnabled).toBe(true)
    expect(reopened.snapshot('ws').classificationEnabled).toBe(true)
  })

  it('moves a Session into a category and its placement in one accepted write', async () => {
    const { store, create, move } = await setup()
    const group = (await create()).taskSets[0]!
    // A drag carries the destination and the anchor; one write must apply both.
    const moved = await store.mutate({
      action: 'move',
      requestId: 'anchored-move',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: group.id,
      expectedAssignmentRevision: 0,
      beforeSessionId: 'a',
    })
    expect(moved.assignments.find((entry) => entry.sessionId === 's')?.taskSetId).toBe(group.id)
    expect(moved.sessionOrder.indexOf('s')).toBe(moved.sessionOrder.indexOf('a') - 1)
    // The anchor is optional: the same request without it keeps the previous shape.
    const plain = await store.mutate({
      action: 'move',
      requestId: 'plain-move',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: null,
      expectedAssignmentRevision: moved.assignments.find((entry) => entry.sessionId === 's')!.revision,
    })
    expect(plain.sessionOrder).toEqual(moved.sessionOrder)
    expect(plain.assignments.find((entry) => entry.sessionId === 's')?.taskSetId).toBeNull()
    // An anchor naming the moved Session is a no-op placement, not a duplicated row.
    const selfAnchored = await move('s', null)
    expect(new Set(selfAnchored.sessionOrder).size).toBe(selfAnchored.sessionOrder.length)
  })

  it('persists reversible toggles and durable idempotence without touching sets, assignments or order', async () => {
    const { store, medium, create, move } = await setup()
    const group = (await create()).taskSets[0]!
    await move('s', group.id)
    await store.mutate({
      action: 'order-session',
      workspaceId: 'ws',
      requestId: 'order',
      sessionId: 's',
      beforeSessionId: null,
      expectedRevision: store.snapshot('ws').revision,
    })
    const before = store.snapshot('ws')
    const operation: OrganizationMutation = {
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'off',
      enabled: false,
      expectedRevision: before.revision,
    }
    const off = await store.mutate(operation)
    expect(off.classificationEnabled).toBe(false)
    expect(off.rosterRevision).toBe(before.rosterRevision + 1)
    expect(off.revision).not.toBe(before.revision)
    expect(off.taskSets).toEqual(before.taskSets)
    expect(off.assignments).toEqual(before.assignments)
    expect(off.sessionOrder).toEqual(before.sessionOrder)
    const puts = medium.putRecord.mock.calls.length
    const fence = store.captureFence('ws', 's')
    expect(await store.mutate(operation)).toBe(off)
    expect(store.captureFence('ws', 's')).toEqual(fence)
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
    await expect(store.mutate({ ...operation, enabled: true })).rejects.toMatchObject({ code: 'conflict' })
    const reopened = new OrganizationStore(unit(medium.records) as never)
    await reopened.load()
    expect(await reopened.mutate(operation)).toEqual(off)
    const on = await reopened.mutate({ ...operation, requestId: 'on', enabled: true, expectedRevision: off.revision })
    expect(on.classificationEnabled).toBe(true)
    expect(on.rosterRevision).toBe(off.rosterRevision + 1)
    expect(on.taskSets).toEqual(before.taskSets)
    expect(on.assignments).toEqual(before.assignments)
    expect(on.sessionOrder).toEqual(before.sessionOrder)
  })

  it('strictly validates booleans and durable revision tokens; no-op and stale requests do not fence categories', async () => {
    const { store, medium } = await setup()
    const before = store.snapshot('ws')
    const base = {
      action: 'set-workspace-classification' as const,
      workspaceId: 'ws',
      requestId: 'toggle',
      enabled: false,
      expectedRevision: before.revision,
    }
    for (const bad of [
      { ...base, enabled: undefined },
      { ...base, enabled: 'false' },
      { ...base, enabled: 0 },
      { ...base, expectedRevision: undefined },
      { ...base, expectedRevision: 1 },
      { ...base, expectedRevision: '' },
      { ...base, expectedRosterRevision: 0 },
      { ...base, extra: true },
    ])
      expect(() => parseOrganizationMutation(bad)).toThrow('invalid-request')
    const fence = store.captureFence('ws', 's')
    await expect(store.mutate({ ...base, expectedRevision: 'stale' })).rejects.toMatchObject({ code: 'conflict' })
    expect(medium.putRecord).not.toHaveBeenCalled()
    const noop = await store.mutate({ ...base, enabled: true })
    expect(noop.rosterRevision).toBe(before.rosterRevision)
    expect(store.captureFence('ws', 's')).toEqual(fence)
    expect(noop.classificationEnabled).toBe(true)
  })

  it('rejects every classification mutation and automatic taxonomy write while off, but allows direct row ordering', async () => {
    const { store, medium, create, move, auto } = await setup()
    const group = (await create()).taskSets[0]!
    await move('s', group.id)
    const off = await store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'off',
      enabled: false,
      expectedRevision: store.snapshot('ws').revision,
    })
    const puts = medium.putRecord.mock.calls.length
    const operations: OrganizationMutation[] = [
      {
        action: 'create',
        workspaceId: 'ws',
        requestId: 'create-off',
        draft: { name: 'No', description: '' },
        expectedRosterRevision: off.rosterRevision,
      },
      {
        action: 'update',
        workspaceId: 'ws',
        requestId: 'update-off',
        taskSetId: group.id,
        draft: { name: 'No', description: '' },
        expectedRosterRevision: off.rosterRevision,
      },
      {
        action: 'delete',
        workspaceId: 'ws',
        requestId: 'delete-off',
        taskSetId: group.id,
        expectedRosterRevision: off.rosterRevision,
      },
      {
        action: 'reorder',
        workspaceId: 'ws',
        requestId: 'reorder-off',
        taskSetIds: [group.id],
        expectedRosterRevision: off.rosterRevision,
      },
      {
        action: 'move',
        workspaceId: 'ws',
        requestId: 'move-off',
        sessionId: 'new',
        taskSetId: null,
        expectedAssignmentRevision: 0,
      },
      { action: 'unlock', workspaceId: 'ws', requestId: 'unlock-off', sessionId: 's', expectedAssignmentRevision: 1 },
    ]
    for (const operation of operations)
      await expect(store.mutate(operation)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(
      store.ensureTaskSet('ws', { name: 'No', description: '' }, off.rosterRevision, () => true),
    ).rejects.toMatchObject({ code: 'unavailable' })
    await expect(
      store.ensureTaskSet('ws', { name: group.name, description: '' }, off.rosterRevision, () => true),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(await auto('new', group.id)).toEqual({ status: 'skipped', reason: 'stale' })
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
    expect(store.snapshot('ws')).toBe(off)
    const ordered = await store.mutate({
      action: 'order-session',
      workspaceId: 'ws',
      requestId: 'off-order',
      sessionId: 'new',
      beforeSessionId: 's',
      expectedRevision: off.revision,
    })
    expect(ordered.classificationEnabled).toBe(false)
    expect(ordered.sessionOrder).toEqual(['new', 's'])
    expect(ordered.assignments).toEqual(off.assignments)
  })

  it('synchronously fences old outcomes on a real toggle and retains that fence after reopening', async () => {
    const { store, auto, medium } = await setup()
    const old = store.captureFence('ws', 's')
    const gate = deferred(),
      entered = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, value) => {
      entered.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(value))
    })
    const toggling = store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'off',
      enabled: false,
      expectedRevision: store.snapshot('ws').revision,
    })
    expect(store.captureFence('ws', 's').rosterIntent).toBe(old.rosterIntent + 1)
    await entered.promise
    const late = auto('s', null, 5, old)
    gate.resolve()
    const off = await toggling
    expect(await late).toEqual({ status: 'skipped', reason: 'stale' })
    await store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'on',
      enabled: true,
      expectedRevision: off.revision,
    })
    expect(await auto('s', null, 5, old)).toEqual({ status: 'skipped', reason: 'stale' })
    expect(store.assignment('ws', 's')).toBeUndefined()
    expect((await auto()).status).toBe('applied')
  })
})

describe('organization authoritative workspace record', () => {
  it('starts empty, durable opaque revisions round-trip, and DTOs exclude private audit', async () => {
    const { medium, store, create } = await setup()
    const empty = store.snapshot('ws')
    expect(empty).toMatchObject({
      schemaVersion: 1,
      rosterRevision: 0,
      taskSets: [],
      assignments: [],
      sessionOrder: [],
    })
    expect(store.snapshot('ws')).toBe(empty)
    expect(medium.putRecord).not.toHaveBeenCalled()
    const saved = await create()
    expect(saved.revision).not.toBe(empty.revision)
    expect(saved.revision).toMatch(/^[a-f0-9-]{36}$/)
    expect(saved).not.toHaveProperty('audit')
    expect(saved).not.toHaveProperty('idempotencyTail')
    const reopened = new OrganizationStore(unit(medium.records) as never)
    await reopened.load()
    expect(reopened.snapshot('ws')).toEqual(saved)
    expect(medium.loadAll).toHaveBeenCalledTimes(1)
    expect(Object.isFrozen(saved.taskSets[0])).toBe(true)
  })

  it('queues read-transform-put-publish, so concurrent create and moves cannot drop one another', async () => {
    const { medium, store, create, move, changes } = await setup()
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, payload) => {
      started.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(payload))
    })
    const creation = create()
    await started.promise
    const first = move('a', null),
      second = move('b', null)
    expect(store.snapshot('ws').taskSets).toEqual([])
    gate.resolve()
    await Promise.all([creation, first, second])
    expect(store.snapshot('ws').taskSets).toHaveLength(1)
    expect(store.snapshot('ws').assignments.map((row) => row.sessionId)).toEqual(['a', 'b'])
    expect(changes).toHaveLength(3)
    expect(medium.records.get(organizationRecordKey('ws'))).toMatchObject({
      assignments: store.snapshot('ws').assignments,
    })
  })

  it('serial concurrent creates validate the latest roster rather than silently losing updates', async () => {
    const { store, create } = await setup()
    const results = await Promise.allSettled([create('a', 0), create('b', 0)])
    expect(results.map((row) => row.status)).toEqual(['fulfilled', 'rejected'])
    expect(store.snapshot('ws').taskSets.map((row) => row.name)).toEqual(['a'])
    await create('b', 1)
    expect(store.snapshot('ws').taskSets.map((row) => row.name)).toEqual(['a', 'b'])
  })

  it('rejects stale roster and assignment revisions without any durable overwrite', async () => {
    const { create, move, medium } = await setup()
    await create()
    await expect(create('other', 0)).rejects.toMatchObject({ code: 'conflict' })
    await move('s', null)
    await expect(move('s', null, 0)).rejects.toMatchObject({ code: 'conflict' })
    expect(medium.putRecord).toHaveBeenCalledTimes(2)
  })

  it('a manual uncategorized placement no longer fences automatic work, and unlock stays inert', async () => {
    const { store, move, auto } = await setup()
    await move('s', null)
    // The retired lock is no longer written by a manual placement, so the flag
    // cannot be what keeps automatic work out of an unclassified Session.
    expect(store.assignment('ws', 's')).toMatchObject({ taskSetId: null, source: 'manual', locked: false, revision: 1 })
    await store.mutate({
      action: 'unlock',
      workspaceId: 'ws',
      sessionId: 's',
      requestId: 'unlock',
      expectedAssignmentRevision: 1,
    })
    expect(store.assignment('ws', 's')).toMatchObject({ taskSetId: null, source: 'manual', locked: false, revision: 2 })
    expect((await auto()).status).toBe('applied')
  })

  it('failed manual intent invalidates old automatic fences while preserving the prior state', async () => {
    const { medium, store, auto, move } = await setup()
    const fence = store.captureFence('ws', 's'),
      before = store.snapshot('ws')
    medium.putRecord.mockRejectedValueOnce(new Error('unwritten'))
    await expect(move('s', null)).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.snapshot('ws')).toBe(before)
    expect(await auto('s', null, 5, fence)).toEqual({ status: 'skipped', reason: 'stale' })
    expect((await auto()).status).toBe('applied')
  })

  it('failed roster intent also blocks old automatic work', async () => {
    const { store, auto, create } = await setup()
    const fence = store.captureFence('ws', 's')
    await expect(create('group', 9)).rejects.toMatchObject({ code: 'conflict' })
    expect(await auto('s', null, 5, fence)).toEqual({ status: 'skipped', reason: 'stale' })
  })

  it('manual intent arriving after automatic IO starts is a subsequent action, not a memory rollback', async () => {
    const { medium, store, auto, move } = await setup()
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, payload) => {
      started.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(payload))
    })
    const automatic = auto()
    await started.promise
    const manual = move('s', null, 1)
    gate.resolve()
    expect((await automatic).status).toBe('applied')
    await manual
    expect(store.assignment('ws', 's')).toMatchObject({ revision: 2, source: 'manual', locked: false })
    expect(medium.records.get(organizationRecordKey('ws'))).toMatchObject({
      assignments: [store.assignment('ws', 's')],
    })
  })

  it('deduplicates normalized model names but explicit UI create rejects duplicates', async () => {
    const { store, create } = await setup()
    const initial = await create('  Ｔｅａｍ \t Work  ')
    expect(initial.taskSets[0]?.name).toBe('Team Work')
    const reused = await store.ensureTaskSet('ws', { name: 'team   work', description: 'new' }, 1, () => true)
    expect(reused).toMatchObject({ reused: true, rosterRevision: 1, taskSet: initial.taskSets[0] })
    await expect(create('TEAM work')).rejects.toMatchObject({ code: 'name-exists' })
    await expect(store.ensureTaskSet('ws', { name: 'x', description: '' }, 0, () => true)).rejects.toMatchObject({
      code: 'conflict',
    })
    await expect(store.ensureTaskSet('ws', { name: 'x', description: '' }, 1, () => false)).rejects.toMatchObject({
      code: 'cancelled',
    })
  })

  it('atomic delete clears and locks all members without deleting Sessions or owned order', async () => {
    const { store, create, move, medium } = await setup()
    const group = (await create()).taskSets[0]!
    await move('a', group.id)
    await move('b', group.id)
    await store.mutate({
      action: 'order-session',
      workspaceId: 'ws',
      sessionId: 'b',
      beforeSessionId: 'a',
      requestId: 'order',
      expectedRevision: store.snapshot('ws').revision,
    })
    const beforePuts = medium.putRecord.mock.calls.length
    const result = await store.mutate({
      action: 'delete',
      workspaceId: 'ws',
      taskSetId: group.id,
      requestId: 'delete',
      expectedRosterRevision: 1,
    })
    expect(result.taskSets).toEqual([])
    expect(
      result.assignments.map((row) => [row.sessionId, row.taskSetId, row.locked, row.source, row.revision]),
    ).toEqual([
      ['a', null, false, 'manual', 2],
      ['b', null, false, 'manual', 2],
    ])
    expect(result.sessionOrder).toEqual(['b', 'a'])
    expect(medium.putRecord.mock.calls.length - beforePuts).toBe(1)
    expect(Object.keys(medium)).not.toContain('deleteRecord')
  })

  it('idempotence returns current snapshot and refuses a different intent reusing a recent request id', async () => {
    const { store, medium, move } = await setup()
    const operation: OrganizationMutation = {
      action: 'create',
      workspaceId: 'ws',
      requestId: 'same',
      draft: { name: 'group', description: '' },
      expectedRosterRevision: 0,
    }
    await store.mutate(operation)
    await move('s', null)
    const current = store.snapshot('ws'),
      count = medium.putRecord.mock.calls.length
    expect(await store.mutate(operation)).toBe(current)
    expect(medium.putRecord).toHaveBeenCalledTimes(count)
    await expect(store.mutate({ ...operation, draft: { name: 'different', description: '' } })).rejects.toMatchObject({
      code: 'conflict',
    })
    const reopened = new OrganizationStore(unit(medium.records) as never)
    await reopened.load()
    expect(await reopened.mutate(operation)).toEqual(current)
  })

  it('bounded private receipt/audit tails never store the raw intent or model prompt', async () => {
    const { medium, move } = await setup()
    for (let i = 0; i < 135; i++) await move('s', null)
    const record = medium.records.get(organizationRecordKey('ws')) as Record<string, unknown[]>
    expect(record.audit).toHaveLength(128)
    expect(record.idempotencyTail).toHaveLength(128)
    expect(Object.keys(record.audit![0] as object)).toEqual(['action', 'source', 'id', 'time'])
    expect(Object.keys(record.idempotencyTail![0] as object)).toEqual(['requestId', 'fingerprint'])
  })

  it('automatic acceptance checks sequence, fence, cancellation and target existence in its slot', async () => {
    const { store, auto, create } = await setup()
    expect((await auto()).status).toBe('applied')
    expect((await auto()).status).toBe('unchanged')
    expect(await auto('s', null, 4)).toEqual({ status: 'skipped', reason: 'stale' })
    expect(await auto('s', 'missing')).toEqual({ status: 'skipped', reason: 'missing-task-set' })
    expect(await auto('s', null, 6, store.captureFence('ws', 's'), () => false)).toEqual({
      status: 'skipped',
      reason: 'cancelled',
    })
    const stale = store.captureFence('ws', 's')
    await create()
    expect(await auto('s', null, 6, stale)).toEqual({ status: 'skipped', reason: 'stale' })
  })

  it('rechecks queued automatic current state and preserves ensured empty groups after assignment failure', async () => {
    const { store, medium, auto } = await setup()
    const ensured = await store.ensureTaskSet('ws', { name: 'New', description: '' }, 0, () => true)
    medium.putRecord.mockRejectedValueOnce(new Error('unwritten'))
    await expect(auto('s', ensured.taskSet.id)).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.snapshot('ws').taskSets).toHaveLength(1)
    expect(store.assignment('ws', 's')).toBeUndefined()
    let current = true
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async () => {
      started.resolve()
      await gate.promise
    })
    const first = auto('a')
    await started.promise
    const late = auto('b', null, 5, store.captureFence('ws', 'b'), () => current)
    current = false
    gate.resolve()
    await first
    expect(await late).toEqual({ status: 'skipped', reason: 'cancelled' })
  })

  it('adjusting only the ensured roster revision cannot launder manual intent that arrived during group IO', async () => {
    const { store, medium, move, auto } = await setup()
    const original = store.captureFence('ws', 's')
    const gate = deferred(),
      started = deferred()
    medium.putRecord
      .mockImplementationOnce(async (_table, key, payload) => {
        started.resolve()
        await gate.promise
        medium.records.set(key, structuredClone(payload))
      })
      .mockRejectedValueOnce(new Error('manual write not applied'))
    const pending = store.ensureTaskSet('ws', { name: 'Created', description: '' }, original.rosterRevision, () => true)
    await started.promise
    const manual = move('s', null)
    gate.resolve()
    const ensured = await pending
    await expect(manual).rejects.toThrow('unavailable')
    expect(await auto('s', ensured.taskSet.id, 5, { ...original, rosterRevision: ensured.rosterRevision })).toEqual({
      status: 'skipped',
      reason: 'stale',
    })
    expect(store.snapshot('ws').taskSets).toHaveLength(1)
    expect(store.assignment('ws', 's')).toBeUndefined()
  })

  it('fails closed for malformed records and missing table shape, never resets them to empty', async () => {
    for (const candidate of [null, {}, { schemaVersion: 9 }, { schemaVersion: 1, taskSets: [] }]) {
      const medium = unit(new Map([[organizationRecordKey('ws'), candidate]])),
        store = new OrganizationStore(medium as never)
      await expect(store.load()).rejects.toMatchObject({ code: 'unavailable' })
      expect(() => store.snapshot('ws')).toThrow('unavailable')
      await expect(store.load()).rejects.toMatchObject({ code: 'unavailable' })
      await expect(
        store.mutate({
          action: 'unlock',
          requestId: 'r',
          workspaceId: 'ws',
          sessionId: 's',
          expectedAssignmentRevision: 0,
        }),
      ).rejects.toMatchObject({ code: 'unavailable' })
      expect(medium.putRecord).not.toHaveBeenCalled()
    }
    const missing = unit()
    missing.loadAll.mockResolvedValueOnce({ tables: {} as never, global: null })
    await expect(new OrganizationStore(missing as never).load()).rejects.toThrow('unavailable')
  })

  it('unknown-state permanently poisons reads/writes until the unit is closed and reopened', async () => {
    const { store, medium, move } = await setup()
    medium.putRecord.mockRejectedValueOnce(
      Object.assign(new Error('private medium diagnostic'), { code: 'unknown-state' }),
    )
    await expect(move('s', null)).rejects.toMatchObject({ code: 'unavailable' })
    expect(() => store.snapshot('ws')).toThrow('unavailable')
    await expect(move('s', null, 0)).rejects.toThrow('unavailable')
    await expect(store.load()).rejects.toThrow('unavailable')
    expect(medium.putRecord).toHaveBeenCalledTimes(1)
    await store.close()
    expect(medium.close).toHaveBeenCalledOnce()
  })

  it('shutdown immediately refuses new writes, drains accepted writes and closes exactly once', async () => {
    const { store, medium, move } = await setup()
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async () => {
      started.resolve()
      await gate.promise
    })
    const active = move('a', null)
    await started.promise
    const closing = store.close()
    expect(store.close()).toBe(closing)
    await expect(move('b', null)).rejects.toThrow('unavailable')
    expect(medium.close).not.toHaveBeenCalled()
    gate.resolve()
    await active
    await closing
    expect(medium.close).toHaveBeenCalledOnce()
    expect(store.assignment('ws', 'a')).toMatchObject({ source: 'manual' })
  })

  it('changes rosterRevision only for taxonomy changes, preserving owned row source on unlock', async () => {
    const { store, create, auto } = await setup()
    const first = (await create('first')).taskSets[0]!
    const second = (await create('second')).taskSets[1]!
    await store.mutate({
      action: 'update',
      workspaceId: 'ws',
      taskSetId: first.id,
      draft: { name: first.name, description: first.description },
      requestId: 'noop',
      expectedRosterRevision: 2,
    })
    expect(store.snapshot('ws').rosterRevision).toBe(2)
    await store.mutate({
      action: 'reorder',
      workspaceId: 'ws',
      taskSetIds: [first.id, second.id],
      requestId: 'same-order',
      expectedRosterRevision: 2,
    })
    expect(store.snapshot('ws').rosterRevision).toBe(2)
    await store.mutate({
      action: 'reorder',
      workspaceId: 'ws',
      taskSetIds: [second.id, first.id],
      requestId: 'reorder',
      expectedRosterRevision: 2,
    })
    expect(store.snapshot('ws').taskSets.map((row) => row.id)).toEqual([second.id, first.id])
    expect(store.snapshot('ws').rosterRevision).toBe(3)
    await store.mutate({
      action: 'update',
      workspaceId: 'ws',
      taskSetId: first.id,
      draft: { name: 'renamed', description: 'new' },
      requestId: 'rename',
      expectedRosterRevision: 3,
    })
    expect(store.snapshot('ws').rosterRevision).toBe(4)
    await auto('s', first.id)
    await store.mutate({
      action: 'unlock',
      workspaceId: 'ws',
      sessionId: 's',
      requestId: 'unlock',
      expectedAssignmentRevision: 1,
    })
    expect(store.assignment('ws', 's')).toMatchObject({
      source: 'automatic',
      locked: false,
      inputSeq: 5,
      reason: 'bounded explanation',
    })
    expect(store.snapshot('ws').rosterRevision).toBe(4)
    await expect(
      store.mutate({
        action: 'update',
        workspaceId: 'ws',
        taskSetId: first.id,
        draft: { name: second.name, description: '' },
        requestId: 'duplicate',
        expectedRosterRevision: 4,
      }),
    ).rejects.toMatchObject({ code: 'name-exists' })
    await expect(
      store.mutate({
        action: 'reorder',
        workspaceId: 'ws',
        taskSetIds: [first.id],
        requestId: 'partial',
        expectedRosterRevision: 4,
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
  })

  it('enforces 200 task sets and 10,000 unique owned sessions without depending on Session history', async () => {
    const { create, medium } = await setup()
    await create()
    const saved = medium.records.get(organizationRecordKey('ws')) as Record<string, unknown>
    const groups = Array.from({ length: ORGANIZATION_LIMITS.taskSets }, (_, i) => ({
      id: `g${i}`,
      name: `group ${i}`,
      description: '',
      createdAt: 1,
      updatedAt: 1,
    }))
    const rows = Array.from({ length: ORGANIZATION_LIMITS.assignments }, (_, i) => ({
      workspaceId: 'ws',
      sessionId: `s${i}`,
      taskSetId: null,
      source: 'manual',
      locked: true,
      reason: '',
      revision: 1,
      updatedAt: 1,
    }))
    const capacityUnit = unit(
      new Map([[organizationRecordKey('ws'), { ...saved, taskSets: groups, assignments: rows }]]),
    )
    const capacityStore = new OrganizationStore(capacityUnit as never)
    await capacityStore.load()
    await expect(
      capacityStore.mutate({
        action: 'create',
        workspaceId: 'ws',
        requestId: 'overflow-group',
        draft: { name: 'overflow', description: '' },
        expectedRosterRevision: 1,
      }),
    ).rejects.toMatchObject({ code: 'capacity' })
    await expect(
      capacityStore.mutate({
        action: 'move',
        workspaceId: 'ws',
        requestId: 'overflow-session',
        sessionId: 'extra',
        taskSetId: null,
        expectedAssignmentRevision: 0,
      }),
    ).rejects.toMatchObject({ code: 'capacity' })
    await expect(
      capacityStore.mutate({
        action: 'order-session',
        workspaceId: 'ws',
        requestId: 'overflow-order',
        sessionId: 'extra',
        beforeSessionId: null,
        expectedRevision: capacityStore.snapshot('ws').revision,
      }),
    ).rejects.toMatchObject({ code: 'capacity' })
    expect(capacityUnit.putRecord).not.toHaveBeenCalled()
    for (let i = 0; i < 50; i++) {
      capacityStore.assignment('ws', 's1')
      capacityStore.captureFence('ws', 's1')
    }
    expect(capacityUnit.loadAll).toHaveBeenCalledOnce()
  })

  it('rejects semantically malformed persisted ids, duplicate names, orphan targets and unsafe private receipts', async () => {
    const { store, create, move, medium } = await setup()
    const group = (await create()).taskSets[0]!
    await move('s', group.id)
    const saved = medium.records.get(organizationRecordKey('ws')) as Record<string, unknown>
    const base = saved as unknown as {
      taskSets: Record<string, unknown>[]
      assignments: Record<string, unknown>[]
      idempotencyTail: Record<string, unknown>[]
    }
    const variants = [
      { ...saved, workspaceId: 'wrong' },
      { ...saved, taskSets: [base.taskSets[0], { ...base.taskSets[0], id: 'other' }] },
      { ...saved, assignments: [{ ...base.assignments[0], taskSetId: 'missing' }] },
      { ...saved, sessionOrder: ['s', 's'] },
      { ...saved, audit: [{ action: 'move', source: 'manual', id: 'r', time: 1, prompt: 'raw model' }] },
      { ...saved, idempotencyTail: [{ requestId: 'r', fingerprint: 'raw' }] },
      { ...saved, revision: '' },
    ]
    for (const variant of variants) {
      const damaged = new OrganizationStore(unit(new Map([[organizationRecordKey('ws'), variant]])) as never)
      await expect(damaged.load()).rejects.toThrow('unavailable')
    }
    expect(store.snapshot('ws').taskSets).toHaveLength(1)
  })

  it('encodes opaque workspace ids into safe record keys and rejects malformed nested input', async () => {
    const { store, medium } = await setup()
    await store.mutate({
      action: 'create',
      workspaceId: 'ws:@.1',
      requestId: 'r',
      draft: { name: 'N', description: '' },
      expectedRosterRevision: 0,
    })
    expect([...medium.records.keys()][0]).toMatch(/^[A-Za-z0-9_-]+$/)
    const base = {
      action: 'create',
      workspaceId: 'ws',
      requestId: 'r',
      draft: { name: 'N', description: '' },
      expectedRosterRevision: 0,
    }
    for (const bad of [
      { ...base, surprise: true },
      { ...base, draft: { ...base.draft, model: 'raw' } },
      { ...base, draft: { ...base.draft, prompt: 'x'.repeat(ORGANIZATION_LIMITS.prompt + 1) } },
      { ...base, draft: { ...base.draft, agentPreset: 'bad preset id' } },
      { ...base, draft: { name: '\0', description: '' } },
      { ...base, expectedRosterRevision: -1 },
    ]) {
      expect(() => parseOrganizationMutation(bad)).toThrow('invalid-request')
    }
    expect(ORGANIZATION_LIMITS.assignments).toBe(10_000)
  })
})

describe('category entry prompt and preset', () => {
  it('rejects a queued stale complete draft after another author saves only the prompt', async () => {
    const { store, medium, changes } = await setup()
    const draft = {
      name: 'Group',
      description: 'original description',
      prompt: 'original prompt',
      agentPreset: 'standard',
    }
    const opened = await store.mutate({
      action: 'create',
      requestId: 'category',
      workspaceId: 'ws',
      draft,
      expectedRosterRevision: 0,
    })
    const base = {
      action: 'update' as const,
      workspaceId: 'ws',
      taskSetId: opened.taskSets[0]!.id,
      expectedRosterRevision: opened.rosterRevision,
      expectedRevision: opened.revision,
    }
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, payload) => {
      started.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(payload))
    })
    const authorA = store.mutate({ ...base, requestId: 'author-a', draft: { ...draft, prompt: 'A prompt' } })
    await started.promise
    // B opened the same record and only edited its description, but sends the whole
    // older draft. Admission sees the old record; the queued slot must see A's save.
    const authorB = store.mutate({ ...base, requestId: 'author-b', draft: { ...draft, description: 'B description' } })
    const results = Promise.allSettled([authorA, authorB])
    expect(store.snapshot('ws')).toBe(opened)
    gate.resolve()
    const settled = await results
    expect(settled.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(settled[1]).toMatchObject({ status: 'rejected', reason: { code: 'conflict' } })
    const saved = await authorA
    expect(saved.revision).not.toBe(opened.revision)
    expect(saved.rosterRevision).toBe(opened.rosterRevision)
    expect(saved.taskSets[0]).toMatchObject({ ...draft, prompt: 'A prompt' })
    expect(store.snapshot('ws')).toBe(saved)
    expect(medium.putRecord).toHaveBeenCalledTimes(2)
    expect(changes).toHaveLength(2)
    const record = medium.records.get(organizationRecordKey('ws'))
    expect(record).toMatchObject({ schemaVersion: 1, revision: saved.revision, taskSets: saved.taskSets })
    expect(record).not.toHaveProperty('expectedRevision')
    const reopened = new OrganizationStore(unit(medium.records) as never)
    await reopened.load()
    expect(reopened.snapshot('ws')).toEqual(saved)
  })

  it('keeps prompt-only and preset-only roster revisions stable and accepts legacy roster-only updates', async () => {
    const { store, create, medium } = await setup()
    const opened = await create()
    const base = {
      action: 'update' as const,
      workspaceId: 'ws',
      taskSetId: opened.taskSets[0]!.id,
      expectedRosterRevision: opened.rosterRevision,
    }
    const prompted = await store.mutate({
      ...base,
      requestId: 'prompt-only',
      draft: { name: 'Group', description: '', prompt: 'entry prompt' },
      expectedRevision: opened.revision,
    })
    expect(prompted.rosterRevision).toBe(opened.rosterRevision)
    expect(prompted.revision).not.toBe(opened.revision)
    expect(prompted.taskSets[0]).toMatchObject({ prompt: 'entry prompt' })
    // Old clients omit the full token; their original roster-only contract still works.
    const preset = await store.mutate({
      ...base,
      requestId: 'legacy-preset-only',
      draft: { name: 'Group', description: '', prompt: 'entry prompt', agentPreset: 'minimal' },
    })
    expect(preset.rosterRevision).toBe(opened.rosterRevision)
    expect(preset.revision).not.toBe(prompted.revision)
    expect(preset.taskSets[0]).toMatchObject({ prompt: 'entry prompt', agentPreset: 'minimal' })
    expect(medium.putRecord).toHaveBeenCalledTimes(3)
  })

  it('strictly parses the optional full-record token without relaxing exact update fields', async () => {
    const { store, create, medium } = await setup()
    const opened = await create()
    const base = {
      action: 'update' as const,
      requestId: 'update',
      workspaceId: 'ws',
      taskSetId: opened.taskSets[0]!.id,
      draft: { name: 'Group', description: '' },
      expectedRosterRevision: opened.rosterRevision,
    }
    const legacy = parseOrganizationMutation(base)
    expect(legacy).toEqual(base)
    expect(legacy).not.toHaveProperty('expectedRevision')
    const revised = parseOrganizationMutation({ ...base, expectedRevision: 'opaque:@.revision-1' })
    expect(revised).toEqual({ ...base, expectedRevision: 'opaque:@.revision-1' })
    expect(revised).not.toBe(base)
    if (revised.action === 'update') expect(revised.draft).not.toBe(base.draft)
    for (const expectedRevision of [
      undefined,
      null,
      0,
      false,
      '',
      ' ',
      'bad token',
      'rev/1',
      'r'.repeat(257),
      'rev\n',
    ]) {
      const bad = { ...base, expectedRevision }
      expect(() => parseOrganizationMutation(bad)).toThrow('invalid-request')
      expect(() => store.mutate(bad as unknown as OrganizationMutation)).toThrow('invalid-request')
    }
    for (const bad of [
      { ...base, expectedRevision: opened.revision, surprise: true },
      { ...base, expectedRevision: opened.revision, expectedRosterRevision: undefined },
      { ...base, expectedFullRevision: opened.revision },
      { ...base, action: 'create', expectedRevision: opened.revision },
    ]) {
      expect(() => parseOrganizationMutation(bad)).toThrow('invalid-request')
    }
    expect(store.snapshot('ws')).toBe(opened)
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('compares both full Workspace and roster tokens before any durable overwrite', async () => {
    const { store, create, move, medium } = await setup()
    const opened = await create()
    const operation = {
      action: 'update' as const,
      requestId: 'update',
      workspaceId: 'ws',
      taskSetId: opened.taskSets[0]!.id,
      draft: { name: 'Group', description: '', prompt: 'new prompt' },
      expectedRosterRevision: opened.rosterRevision,
      expectedRevision: opened.revision,
    }
    // The token covers the full record, not merely the target entry or taxonomy.
    const moved = await move('s', null)
    expect(moved.rosterRevision).toBe(opened.rosterRevision)
    const durable = structuredClone(medium.records.get(organizationRecordKey('ws')))
    await expect(store.mutate(operation)).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      store.mutate({ ...operation, expectedRevision: moved.revision, expectedRosterRevision: 0 }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(store.snapshot('ws')).toBe(moved)
    expect(medium.records.get(organizationRecordKey('ws'))).toEqual(durable)
    expect(medium.putRecord).toHaveBeenCalledTimes(2)
    // A rejected CAS consumes no receipt, so the same request can retry a fresh draft.
    const saved = await store.mutate({ ...operation, expectedRevision: moved.revision })
    expect(saved.taskSets[0]).toMatchObject({ prompt: 'new prompt' })
    expect(saved.assignments).toEqual(moved.assignments)
    expect(saved.rosterRevision).toBe(opened.rosterRevision)
    expect(medium.putRecord).toHaveBeenCalledTimes(3)
  })

  it('answers accepted update replays before stale full-record checks, including after reload', async () => {
    const { store, create, medium } = await setup()
    const opened = await create()
    const operation = {
      action: 'update' as const,
      requestId: 'accepted-update',
      workspaceId: 'ws',
      taskSetId: opened.taskSets[0]!.id,
      draft: { name: 'Group', description: '', prompt: 'first prompt' },
      expectedRosterRevision: opened.rosterRevision,
      expectedRevision: opened.revision,
    }
    const accepted = await store.mutate(operation)
    const current = await store.mutate({
      ...operation,
      requestId: 'newer-update',
      draft: { ...operation.draft, prompt: 'newer prompt' },
      expectedRevision: accepted.revision,
    })
    const durable = structuredClone(medium.records.get(organizationRecordKey('ws')))
    expect(current.rosterRevision).toBe(opened.rosterRevision)
    expect(await store.mutate(operation, () => false)).toBe(current)
    await expect(store.mutate({ ...operation, expectedRevision: current.revision })).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(medium.records.get(organizationRecordKey('ws'))).toEqual(durable)
    expect(medium.putRecord).toHaveBeenCalledTimes(3)
    const reopenedMedium = unit(medium.records)
    const reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect(await reopened.mutate(operation)).toEqual(current)
    expect(reopened.snapshot('ws').taskSets[0]).toMatchObject({ prompt: 'newer prompt' })
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
  })

  it('stores the two optional fields, drops blank ones and keeps the classifier fingerprint stable', async () => {
    const { store, create, medium } = await setup()
    const roster = store.snapshot('ws').rosterRevision
    const created = await create()
    const id = created.taskSets[0]!.id
    const updated = await store.mutate({
      action: 'update',
      requestId: 'entry-1',
      workspaceId: 'ws',
      taskSetId: id,
      draft: { name: 'Group', description: '', prompt: '先读 AGENTS.md', agentPreset: 'standard' },
      expectedRosterRevision: store.snapshot('ws').rosterRevision,
    })
    expect(updated.taskSets[0]).toMatchObject({ prompt: '先读 AGENTS.md', agentPreset: 'standard' })
    // Entry fields never reach the classifier's taxonomy fingerprint.
    expect(updated.rosterRevision).toBe(roster + 1)
    const before = updated.rosterRevision
    const cleared = await store.mutate({
      action: 'update',
      requestId: 'entry-2',
      workspaceId: 'ws',
      taskSetId: id,
      draft: { name: 'Group', description: '', prompt: '   ', agentPreset: '' },
      expectedRosterRevision: store.snapshot('ws').rosterRevision,
    })
    expect(cleared.taskSets[0]).not.toHaveProperty('prompt')
    expect(cleared.taskSets[0]).not.toHaveProperty('agentPreset')
    expect(cleared.rosterRevision).toBe(before)
    // The durable record keeps only the keys that are configured.
    const record = medium.records.get(organizationRecordKey('ws')) as { taskSets: Record<string, unknown>[] }
    expect(Object.keys(record.taskSets[0]!)).toEqual(['id', 'name', 'description', 'createdAt', 'updatedAt'])
  })

  it('writes workspace defaults independently of classification and clears them as a whole', async () => {
    const { store } = await setup()
    await store.mutate({
      action: 'set-workspace-classification',
      requestId: 'off',
      workspaceId: 'ws',
      enabled: false,
      expectedRevision: store.snapshot('ws').revision,
    })
    const rosterBefore = store.snapshot('ws').rosterRevision
    const written = await store.mutate({
      action: 'set-defaults',
      requestId: 'defaults-1',
      workspaceId: 'ws',
      defaults: { prompt: '默认提示', agentPreset: 'minimal' },
      expectedRevision: store.snapshot('ws').revision,
    })
    expect(written.defaults).toEqual({ prompt: '默认提示', agentPreset: 'minimal' })
    // A defaults write never invalidates in-flight classification work.
    expect(written.rosterRevision).toBe(rosterBefore)
    const cleared = await store.mutate({
      action: 'set-defaults',
      requestId: 'defaults-2',
      workspaceId: 'ws',
      defaults: {},
      expectedRevision: store.snapshot('ws').revision,
    })
    expect(cleared.defaults).toBeUndefined()
    await expect(
      store.mutate({
        action: 'set-defaults',
        requestId: 'defaults-3',
        workspaceId: 'ws',
        defaults: { prompt: 'x' },
        expectedRevision: written.revision,
      }),
    ).rejects.toThrow('conflict')
  })

  it('reads records written by a newer Host instead of failing the whole workspace', async () => {
    const { store, create, medium } = await setup()
    await create()
    const record = structuredClone(medium.records.get(organizationRecordKey('ws'))) as Record<string, unknown>
    const taskSets = record.taskSets as Record<string, unknown>[]
    const newer = {
      ...record,
      futureField: { anything: true },
      defaults: { prompt: '来自新版本' },
      taskSets: [{ ...taskSets[0], prompt: '入口', futureEntry: 1 }],
    }
    const reopened = new OrganizationStore(unit(new Map([[organizationRecordKey('ws'), newer]])) as never)
    await reopened.load()
    const snapshot = reopened.snapshot('ws')
    expect(snapshot.taskSets[0]!.prompt).toBe('入口')
    expect(snapshot.defaults).toEqual({ prompt: '来自新版本' })
    // A known key with an unusable value is still corruption.
    const broken = new OrganizationStore(
      unit(new Map([[organizationRecordKey('ws'), { ...record, taskSets: [{ ...taskSets[0], prompt: 7 }] }]])) as never,
    )
    await expect(broken.load()).rejects.toThrow('unavailable')
  })
})
