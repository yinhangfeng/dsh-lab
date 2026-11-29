import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type {
  OrganizationPreviewApplyInput,
  OrganizationPreviewProposal,
} from '../../src/session-organization/preview-types.js'
import { OrganizationStore, organizationRecordKey, type WorkspaceRecord } from '../../src/session-organization/store.js'
import { ORGANIZATION_LIMITS } from '../../src/session-organization/types.js'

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
function sparseArray(): unknown[] {
  const result: unknown[] = []
  result.length = 1
  return result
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
    changes = vi.fn()
  let sequence = 0
  const store = new OrganizationStore(medium as never, {
    mintId: () => `id-${++sequence}`,
    now: () => 20,
    onChange: changes,
  })
  await store.load()
  const create = (name = 'Existing') =>
    store.mutate({
      action: 'create',
      requestId: `manual-create-${++sequence}`,
      workspaceId: 'ws',
      draft: { name, description: 'retained description' },
      expectedRosterRevision: store.snapshot('ws').rosterRevision,
    })
  const move = (
    sessionId: string,
    taskSetId: string | null,
    expectedAssignmentRevision = store.assignment('ws', sessionId)?.revision ?? 0,
  ) =>
    store.mutate({
      action: 'move',
      requestId: `manual-move-${++sequence}`,
      workspaceId: 'ws',
      sessionId,
      taskSetId,
      expectedAssignmentRevision,
    })
  return { store, medium, changes, create, move }
}
function proposal(
  store: OrganizationStore,
  sessionId = 's',
  overrides: Partial<OrganizationPreviewProposal> = {},
): OrganizationPreviewProposal {
  return {
    sessionId,
    decision: { kind: 'create', name: 'New', description: 'A new category' },
    reason: 'bounded explanation',
    inputSeq: 5,
    fence: store.captureFence('ws', sessionId),
    inputFingerprint: createHash('sha256').update(sessionId).digest('hex'),
    ...overrides,
  }
}
function input(
  store: OrganizationStore,
  proposals: readonly OrganizationPreviewProposal[] = [proposal(store)],
  overrides: Partial<OrganizationPreviewApplyInput> = {},
): OrganizationPreviewApplyInput {
  return {
    requestId: 'preview-job-1',
    workspaceId: 'ws',
    expectedRevision: store.snapshot('ws').revision,
    allowCreate: true,
    proposals,
    isCurrent: () => true,
    ...overrides,
  }
}
const durable = (medium: ReturnType<typeof unit>): WorkspaceRecord =>
  medium.records.get(organizationRecordKey('ws')) as WorkspaceRecord

describe('atomic organization preview apply', () => {
  it('applies 175 proposals in one record put and deduplicates normalized existing/new names', async () => {
    const { store, medium, create, changes } = await setup()
    const existing = (await create('Team Work')).taskSets[0]!
    const before = store.snapshot('ws'),
      puts = medium.putRecord.mock.calls.length
    const proposals = Array.from({ length: 175 }, (_, index) =>
      proposal(store, `s${index}`, {
        decision:
          index < 80
            ? {
                kind: 'create',
                name: index % 2 ? 'team   work' : '  Ｔｅａｍ \t Work ',
                description: 'must not replace existing',
              }
            : { kind: 'create', name: index % 2 ? ' NEW ' : 'Ｎｅｗ', description: 'first description wins' },
      }),
    )
    const result = await store.applyPreview(input(store, proposals))
    expect(result.applied).toHaveLength(175)
    expect(result.skipped).toEqual([])
    expect(result.snapshot.taskSets).toHaveLength(2)
    expect(result.snapshot.taskSets[0]).toEqual(existing)
    expect(result.snapshot.taskSets[1]).toMatchObject({ name: 'New', description: 'first description wins' })
    expect(result.snapshot.rosterRevision).toBe(before.rosterRevision + 1)
    expect(result.snapshot.assignments).toHaveLength(175)
    expect(result.applied.slice(0, 80).every((item) => item.taskSetId === existing.id)).toBe(true)
    expect(new Set(result.applied.slice(80).map((item) => item.taskSetId)).size).toBe(1)
    expect(
      result.snapshot.assignments.every(
        (item) => item.source === 'automatic' && !item.locked && item.inputSeq === 5 && item.revision === 1,
      ),
    ).toBe(true)
    expect(medium.putRecord.mock.calls.length - puts).toBe(1)
    expect(changes).toHaveBeenCalledTimes(2)
    expect(durable(medium).applyReceipts).toEqual([
      expect.objectContaining({ requestId: 'preview-job-1', applied: result.applied, skipped: [] }),
    ])
    expect(durable(medium).applyReceipts![0]).not.toHaveProperty('proposals')
    expect(result.snapshot).not.toHaveProperty('applyReceipts')
    expect(Object.isFrozen(result.applied)).toBe(true)
    expect(Object.isFrozen(result.applied[0])).toBe(true)
  })

  it('creates 155 distinct categories atomically without a per-proposal revision barrier', async () => {
    const { store, medium } = await setup()
    const result = await store.applyPreview(
      input(
        store,
        Array.from({ length: 155 }, (_, index) =>
          proposal(store, `s${index}`, {
            decision: { kind: 'create', name: `Category ${index}`, description: '' },
          }),
        ),
      ),
    )
    expect(result.snapshot.taskSets).toHaveLength(155)
    expect(result.applied).toHaveLength(155)
    expect(result.snapshot.rosterRevision).toBe(1)
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('rejects duplicate session proposals rather than accepting ambiguous decisions', async () => {
    const { store, medium } = await setup()
    const first = proposal(store)
    expect(() =>
      store.applyPreview(
        input(store, [first, { ...first, decision: { kind: 'create', name: 'Other', description: '' } }]),
      ),
    ).toThrow('invalid-request')
    expect(medium.putRecord).not.toHaveBeenCalled()
  })

  it('stores skipped stale fences/sequences and missing targets without creating their categories', async () => {
    const { store, medium, create, move } = await setup()
    const group = (await create()).taskSets[0]!
    await store.assignAutomatic({
      workspaceId: 'ws',
      sessionId: 'older-input',
      taskSetId: group.id,
      inputSeq: 20,
      reason: '',
      fence: store.captureFence('ws', 'older-input'),
      isCurrent: () => true,
    })
    const staleIntent = proposal(store, 'manual-intent')
    await expect(move('manual-intent', null, 99)).rejects.toMatchObject({ code: 'conflict' })
    const before = store.snapshot('ws'),
      puts = medium.putRecord.mock.calls.length
    const result = await store.applyPreview(
      input(store, [
        staleIntent,
        proposal(store, 'older-input', { decision: { kind: 'create', name: 'No stale orphan', description: '' } }),
        proposal(store, 'missing', { decision: { kind: 'existing', id: 'missing-target' } }),
        proposal(store, 'valid'),
      ]),
    )
    expect(result.skipped).toEqual([
      { sessionId: 'manual-intent', reason: 'stale' },
      { sessionId: 'older-input', reason: 'stale' },
      { sessionId: 'missing', reason: 'missing-task-set' },
    ])
    expect(result.applied.map((item) => item.sessionId)).toEqual(['valid'])
    expect(result.snapshot.taskSets.map((item) => item.name)).toEqual(['Existing', 'New'])
    expect(result.snapshot.assignments.filter((row) => row.sessionId !== 'valid')).toEqual(before.assignments)
    expect(medium.putRecord.mock.calls.length - puts).toBe(1)
    expect(durable(medium).applyReceipts![0]?.skipped).toEqual(result.skipped)
  })

  it('rejects a stale workspace revision without writing or overwriting manual changes', async () => {
    const { store, medium, move } = await setup()
    const old = input(store)
    await move('s', null)
    const before = store.snapshot('ws'),
      puts = medium.putRecord.mock.calls.length
    await expect(store.applyPreview(old)).rejects.toMatchObject({ code: 'conflict' })
    expect(store.snapshot('ws')).toBe(before)
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
    expect(durable(medium).applyReceipts).toBeUndefined()
  })

  it('fences failed roster intent even though its revision and durable record did not change', async () => {
    const { store, medium } = await setup()
    const old = input(store),
      before = store.snapshot('ws')
    await expect(
      store.mutate({
        action: 'create',
        requestId: 'failed-roster-intent',
        workspaceId: 'ws',
        draft: { name: 'Manual', description: '' },
        expectedRosterRevision: 9,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(store.snapshot('ws')).toBe(before)
    const result = await store.applyPreview(old)
    expect(result.applied).toEqual([])
    expect(result.skipped).toEqual([{ sessionId: 's', reason: 'stale' }])
    expect(result.snapshot.taskSets).toEqual([])
    expect(result.snapshot.assignments).toEqual([])
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('does not write categories, assignments or a receipt when cancelled before final put acceptance', async () => {
    const { store, medium } = await setup()
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const operation = input(
      store,
      Array.from({ length: 151 }, (_, index) => proposal(store, `s${index}`)),
      { isCurrent },
    )
    const before = store.snapshot('ws')
    await expect(store.applyPreview(operation)).rejects.toMatchObject({ code: 'cancelled' })
    expect(isCurrent).toHaveBeenCalledTimes(2)
    expect(medium.putRecord).not.toHaveBeenCalled()
    expect(store.snapshot('ws')).toBe(before)
    expect((await store.applyPreview({ ...operation, isCurrent: () => true })).applied).toHaveLength(151)
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('rechecks cancellation after waiting in the serial queue', async () => {
    const { store, medium } = await setup()
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(value))
    })
    const blocked = store.assignAutomatic({
      workspaceId: 'ws',
      sessionId: 'other',
      taskSetId: null,
      inputSeq: 1,
      fence: store.captureFence('ws', 'other'),
      reason: '',
      isCurrent: () => true,
    })
    await started.promise
    let current = true
    const pending = store.applyPreview(input(store, undefined, { isCurrent: () => current }))
    const rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    current = false
    gate.resolve()
    await blocked
    await rejected
    expect(medium.putRecord).toHaveBeenCalledOnce()
    expect(store.assignment('ws', 's')).toBeUndefined()
  })

  it('fences manual intent queued synchronously by the last isCurrent check before put', async () => {
    const { store, medium, move } = await setup()
    let calls = 0,
      manual: Promise<unknown> | undefined
    const pending = store.applyPreview(
      input(store, undefined, {
        isCurrent: () => {
          if (++calls === 2) manual = move('s', null)
          return true
        },
      }),
    )
    await expect(pending).rejects.toMatchObject({ code: 'conflict' })
    await manual
    expect(store.assignment('ws', 's')).toMatchObject({ source: 'manual', locked: false, revision: 1 })
    expect(store.snapshot('ws').taskSets).toEqual([])
    expect(durable(medium).applyReceipts).toBeUndefined()
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('reports commit after cancellation during put and serializes later manual changes without rollback', async () => {
    const { store, medium, move } = await setup()
    const gate = deferred(),
      started = deferred()
    medium.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      medium.records.set(key, structuredClone(value))
    })
    let current = true
    const operation = input(
      store,
      Array.from({ length: 151 }, (_, index) => proposal(store, `s${index}`)),
      { isCurrent: () => current },
    )
    const applying = store.applyPreview(operation)
    await started.promise
    current = false
    const manual = move('s0', null, 1)
    gate.resolve()
    const result = await applying
    expect(result.applied).toHaveLength(151)
    await manual
    expect(store.assignment('ws', 's0')).toMatchObject({
      source: 'manual',
      taskSetId: null,
      locked: false,
      revision: 2,
    })
    const replay = await store.applyPreview(operation)
    expect(replay.applied).toEqual(result.applied)
    expect(replay.snapshot).toBe(store.snapshot('ws'))
    expect(medium.putRecord).toHaveBeenCalledTimes(2)
    expect(durable(medium).applyReceipts![0]?.applied).toEqual(result.applied)
  })

  it('rejects disabled classification, forbidden creation and permission/current-check failure before any put', async () => {
    const { store, medium } = await setup()
    const operation = input(store)
    expect(() => store.applyPreview({ ...operation, allowCreate: false })).toThrow('invalid-request')
    await expect(store.applyPreview({ ...operation, isCurrent: () => false })).rejects.toMatchObject({
      code: 'cancelled',
    })
    await expect(
      store.applyPreview({
        ...operation,
        isCurrent: () => {
          throw new Error('permission refused')
        },
      }),
    ).rejects.toThrow('permission refused')
    expect(medium.putRecord).not.toHaveBeenCalled()
    await store.mutate({
      action: 'set-workspace-classification',
      requestId: 'off',
      workspaceId: 'ws',
      enabled: false,
      expectedRevision: operation.expectedRevision,
    })
    const puts = medium.putRecord.mock.calls.length
    await expect(store.applyPreview(input(store))).rejects.toMatchObject({ code: 'unavailable' })
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
    expect(store.snapshot('ws').taskSets).toEqual([])
  })

  it('deduplicates concurrent replay and refuses any changed fingerprint under the same request id', async () => {
    const { store, medium } = await setup()
    const operation = input(store)
    const [first, second] = await Promise.all([store.applyPreview(operation), store.applyPreview(operation)])
    expect(second).toEqual(first)
    expect(medium.putRecord).toHaveBeenCalledOnce()
    await expect(
      store.applyPreview({
        ...operation,
        proposals: [{ ...operation.proposals[0]!, inputFingerprint: 'b'.repeat(64) }],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(store.applyPreview({ ...operation, expectedRevision: first.snapshot.revision })).rejects.toMatchObject(
      { code: 'conflict' },
    )
    await expect(
      store.applyPreview({ ...operation, proposals: [{ ...operation.proposals[0]!, reason: 'different reason' }] }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })

  it('returns historical applied results with the latest snapshot after manual edits and reopen', async () => {
    const { store, medium, move } = await setup()
    await move('settled', null)
    const operation = input(store, [proposal(store), proposal(store, 'settled')])
    const result = await store.applyPreview(operation)
    expect(result.applied.map((item) => item.sessionId)).toEqual(['s', 'settled'])
    await store.mutate({
      action: 'delete',
      requestId: 'later-delete',
      workspaceId: 'ws',
      taskSetId: result.applied[0]!.taskSetId,
      expectedRosterRevision: store.snapshot('ws').rosterRevision,
    })
    await store.mutate({
      action: 'unlock',
      requestId: 'later-unlock',
      workspaceId: 'ws',
      sessionId: 'settled',
      expectedAssignmentRevision: store.assignment('ws', 'settled')!.revision,
    })
    const latest = store.snapshot('ws')
    expect(latest.taskSets).toEqual([])
    expect(latest.assignments.find((row) => row.sessionId === 's')).toMatchObject({ source: 'manual', locked: false })
    await store.close()
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    const replay = await reopened.applyPreview({ ...operation, isCurrent: () => false })
    expect(replay.snapshot).toEqual(latest)
    expect(replay.applied).toEqual(result.applied)
    expect(replay.skipped).toEqual([])
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
    expect(Object.isFrozen(replay.applied[0])).toBe(true)
  })

  it('looks up committed results read-only with strict ids, latest snapshots and durable reopen', async () => {
    const unopened = new OrganizationStore(unit() as never)
    expect(() => unopened.previewApplyResult('ws', 'apply:preview-job-1')).toThrow('unavailable')
    const { store, medium, move } = await setup()
    expect(store.previewApplyResult('unknown-workspace', 'apply:preview-job-1')).toBeUndefined()
    expect(store.previewApplyResult('ws', 'apply:missing')).toBeUndefined()
    expect(medium.putRecord).not.toHaveBeenCalled()
    for (const [workspaceId, requestId] of [
      ['/ws', 'apply:preview-job-1'],
      ['ws', ''],
      ['ws', 'r'.repeat(257)],
    ])
      expect(() => store.previewApplyResult(workspaceId!, requestId!)).toThrow('invalid-request')
    await move('locked', null)
    const operation = input(store, [proposal(store), proposal(store, 'locked')], { requestId: 'apply:preview-job-1' })
    const committed = await store.applyPreview(operation)
    await move('s', null)
    const latest = store.snapshot('ws'),
      puts = medium.putRecord.mock.calls.length
    expect(store.previewApplyResult('ws', operation.requestId)).toEqual({
      snapshot: latest,
      applied: committed.applied,
      skipped: committed.skipped,
    })
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
    await store.close()
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect(reopened.previewApplyResult('ws', operation.requestId)).toEqual({
      snapshot: latest,
      applied: committed.applied,
      skipped: committed.skipped,
    })
    expect(reopened.previewApplyResult('ws', 'apply:missing')).toBeUndefined()
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
    expect(reopenedMedium.loadAll).toHaveBeenCalledOnce()
  })

  it('never evicts apply receipts at the manual/audit tail limit and preserves replay after reopen', async () => {
    const { store, medium, create } = await setup()
    const group = (await create()).taskSets[0]!
    const first = input(store, [proposal(store, 's', { decision: { kind: 'existing', id: group.id } })])
    const firstResult = await store.applyPreview(first)
    for (let index = 1; index < 140; index++)
      await store.applyPreview(
        input(
          store,
          [
            proposal(store, 's', {
              decision: { kind: 'existing', id: group.id },
              inputSeq: index + 5,
            }),
          ],
          { requestId: `preview-job-${index + 1}` },
        ),
      )
    expect(durable(medium).applyReceipts).toHaveLength(140)
    expect(durable(medium).audit).toHaveLength(128)
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect((await reopened.applyPreview(first)).applied).toEqual(firstResult.applied)
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
    expect(reopened.assignment('ws', 's')?.revision).toBe(140)
  })

  it('does not leave empty categories or receipts after a known unwritten put failure; retry is safe', async () => {
    const { store, medium } = await setup()
    const operation = input(store),
      before = store.snapshot('ws')
    medium.putRecord.mockRejectedValueOnce(new Error('not written'))
    await expect(store.applyPreview(operation)).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.snapshot('ws')).toBe(before)
    expect(medium.records.size).toBe(0)
    const result = await store.applyPreview(operation)
    expect(result.applied).toHaveLength(1)
    expect(result.snapshot.taskSets).toHaveLength(1)
    expect(durable(medium).applyReceipts).toHaveLength(1)
    expect(medium.putRecord).toHaveBeenCalledTimes(2)
  })

  it('fails closed on unknown-state IO and recovers committed replay only from authoritative reopen', async () => {
    const { store, medium } = await setup()
    const operation = input(store)
    medium.putRecord.mockImplementationOnce(async (_table, key, value) => {
      medium.records.set(key, structuredClone(value))
      throw Object.assign(new Error('unknown durable state'), { code: 'unknown-state' })
    })
    await expect(store.applyPreview(operation)).rejects.toMatchObject({ code: 'unavailable' })
    expect(() => store.snapshot('ws')).toThrow('unavailable')
    await expect(store.applyPreview(operation)).rejects.toMatchObject({ code: 'unavailable' })
    await store.close()
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect((await reopened.applyPreview(operation)).applied).toHaveLength(1)
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
  })

  it('refuses category capacity atomically and does not claim any prefix was applied', async () => {
    const { store, medium } = await setup()
    const operation = input(
      store,
      Array.from({ length: ORGANIZATION_LIMITS.taskSets + 1 }, (_, index) =>
        proposal(store, `s${index}`, {
          decision: { kind: 'create', name: `Group ${index}`, description: '' },
        }),
      ),
    )
    const before = store.snapshot('ws')
    await expect(store.applyPreview(operation)).rejects.toMatchObject({ code: 'capacity' })
    expect(store.snapshot('ws')).toBe(before)
    expect(medium.putRecord).not.toHaveBeenCalled()
  })

  it('updates 151 sessions at assignment capacity but refuses one new session atomically', async () => {
    const { store, medium } = await setup()
    await store.applyPreview(input(store))
    const saved = durable(medium),
      taskSetId = saved.taskSets[0]!.id
    const rows = Array.from({ length: ORGANIZATION_LIMITS.assignments }, (_, index) => ({
      workspaceId: 'ws',
      sessionId: `s${index}`,
      taskSetId,
      source: 'automatic',
      locked: false,
      reason: '',
      revision: 1,
      updatedAt: 1,
      inputSeq: 1,
    }))
    const capacityMedium = unit(new Map([[organizationRecordKey('ws'), { ...saved, assignments: rows }]]))
    const capacityStore = new OrganizationStore(capacityMedium as never)
    await capacityStore.load()
    const result = await capacityStore.applyPreview(
      input(
        capacityStore,
        Array.from({ length: 151 }, (_, index) =>
          proposal(capacityStore, `s${index}`, {
            decision: { kind: 'existing', id: taskSetId },
          }),
        ),
        { requestId: 'at-capacity' },
      ),
    )
    expect(result.applied).toHaveLength(151)
    expect(result.snapshot.assignments).toHaveLength(ORGANIZATION_LIMITS.assignments)
    const before = capacityStore.snapshot('ws')
    await expect(
      capacityStore.applyPreview(
        input(
          capacityStore,
          [
            proposal(capacityStore, 'extra', {
              decision: { kind: 'existing', id: taskSetId },
            }),
          ],
          { requestId: 'over-capacity' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'capacity' })
    expect(capacityStore.snapshot('ws')).toBe(before)
    expect(capacityMedium.putRecord).toHaveBeenCalledOnce()
  })

  it('refuses receipt byte capacity instead of evicting earlier durable replay evidence', async () => {
    const { store, medium } = await setup()
    const original = input(store),
      originalResult = await store.applyPreview(original),
      saved = durable(medium)
    const items = Array.from({ length: ORGANIZATION_LIMITS.assignments }, (_, index) => ({
      sessionId: `s${index}-${'s'.repeat(240)}`,
      taskSetId: 'g'.repeat(256),
      taskSetName: 'N'.repeat(80),
    }))
    const filler = (requestId: string, count: number) => ({
      requestId,
      fingerprint: 'a'.repeat(64),
      applied: items.slice(0, count),
      skipped: [],
    })
    const first = filler('filler-one', items.length)
    const record = (count: number): WorkspaceRecord => ({
      ...saved,
      applyReceipts: [...saved.applyReceipts!, first, filler('filler-two', count)],
    })
    let low = 0,
      high = items.length,
      count = 0
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      if (Buffer.byteLength(JSON.stringify(record(middle))) <= ORGANIZATION_LIMITS.snapshotBytes - 4096) {
        count = middle
        low = middle + 1
      } else high = middle - 1
    }
    const capacityRecord = record(count)
    expect(Buffer.byteLength(JSON.stringify(capacityRecord))).toBeGreaterThan(ORGANIZATION_LIMITS.snapshotBytes - 5000)
    const capacityMedium = unit(new Map([[organizationRecordKey('ws'), capacityRecord]]))
    const capacityStore = new OrganizationStore(capacityMedium as never)
    await capacityStore.load()
    const before = capacityStore.snapshot('ws')
    await expect(
      capacityStore.applyPreview(
        input(
          capacityStore,
          Array.from({ length: 151 }, (_, index) => proposal(capacityStore, `new${index}`)),
          {
            requestId: 'receipt-over-capacity',
          },
        ),
      ),
    ).rejects.toMatchObject({ code: 'capacity' })
    expect(capacityStore.snapshot('ws')).toBe(before)
    expect(capacityMedium.putRecord).not.toHaveBeenCalled()
    expect((await capacityStore.applyPreview(original)).applied).toEqual(originalResult.applied)
    expect(durable(capacityMedium).applyReceipts).toHaveLength(3)
  })

  it('detaches queued proposals, decisions and fences from caller mutation', async () => {
    const { store, medium } = await setup()
    const mutable = proposal(store) as {
      -readonly [K in keyof OrganizationPreviewProposal]: OrganizationPreviewProposal[K]
    }
    const operation = input(store, [mutable])
    const applying = store.applyPreview(operation)
    mutable.sessionId = 'other'
    mutable.reason = 'changed'
    ;(mutable.decision as { name: string }).name = 'Changed'
    ;(mutable.fence as { assignmentRevision: number }).assignmentRevision = 99
    const result = await applying
    expect(result.applied[0]).toMatchObject({ sessionId: 's', taskSetName: 'New' })
    expect(store.assignment('ws', 's')?.reason).toBe('bounded explanation')
    expect(medium.putRecord).toHaveBeenCalledOnce()
  })
})

describe('preview apply strict input and persisted receipt validation', () => {
  it('rejects unknown/missing fields, malformed ids, counters, fingerprints, generated text and decisions', async () => {
    const { store, medium } = await setup()
    const base = input(store),
      first = base.proposals[0]!
    const invalidProposals: unknown[] = [
      null,
      {},
      { ...first, extra: true },
      { ...first, sessionId: '' },
      { ...first, sessionId: 'a/b' },
      { ...first, sessionId: 'a'.repeat(257) },
      { ...first, reason: null },
      { ...first, reason: 'a'.repeat(241) },
      { ...first, reason: '\0' },
      { ...first, reason: '\uD800' },
      { ...first, reason: '\u202Ehidden' },
      { ...first, inputSeq: -1 },
      { ...first, inputSeq: 0.5 },
      { ...first, inputSeq: Number.MAX_SAFE_INTEGER + 1 },
      { ...first, inputFingerprint: '' },
      { ...first, inputFingerprint: 'a'.repeat(63) },
      { ...first, inputFingerprint: 'A'.repeat(64) },
      { ...first, fence: { ...first.fence, extra: 0 } },
      { ...first, fence: { ...first.fence, assignmentIntent: -1 } },
      { ...first, fence: { assignmentRevision: 0 } },
      { ...first, fence: [] },
      { ...first, decision: { kind: 'keep' } },
      { ...first, decision: { kind: 'unclassified' } },
      { ...first, decision: { kind: 'existing', id: null } },
      { ...first, decision: { kind: 'existing', id: 'g', name: 'x' } },
      { ...first, decision: { kind: 'create', name: 'x' } },
      { ...first, decision: { kind: 'create', name: ' ', description: '' } },
      { ...first, decision: { kind: 'create', name: 'x'.repeat(81), description: '' } },
      { ...first, decision: { kind: 'create', name: 'x', description: 'x'.repeat(1201) } },
      { ...first, decision: { kind: 'create', name: '\0', description: '' } },
      { ...first, decision: { kind: 'create', name: 'x', description: '\uD800' } },
      { ...first, decision: { kind: 'create', name: 'x', description: '', extra: true } },
    ]
    for (const invalid of invalidProposals)
      expect(() => store.applyPreview({ ...base, proposals: [invalid] } as never)).toThrow('invalid-request')
    const invalidInputs: unknown[] = [
      null,
      {},
      { ...base, extra: true },
      { ...base, workspaceId: '/ws' },
      { ...base, requestId: '' },
      { ...base, expectedRevision: 1 },
      { ...base, expectedRevision: 'a'.repeat(257) },
      { ...base, allowCreate: 'true' },
      { ...base, isCurrent: undefined },
      { ...base, proposals: {} },
      { ...base, proposals: sparseArray() },
      { ...base, proposals: Array.from({ length: ORGANIZATION_LIMITS.assignments + 1 }, () => first) },
    ]
    for (const invalid of invalidInputs) expect(() => store.applyPreview(invalid as never)).toThrow('invalid-request')
    expect(medium.putRecord).not.toHaveBeenCalled()
    expect(store.snapshot('ws').assignments).toEqual([])
  })

  it('applies 6000 proposals above 8MiB input with deduplicated descriptions and a smaller durable record', async () => {
    const { store, medium } = await setup()
    const operation = input(
      store,
      Array.from({ length: 6000 }, (_, index) =>
        proposal(store, `s${index}`, {
          decision: { kind: 'create', name: 'N', description: 'd'.repeat(1200) },
        }),
      ),
    )
    expect(Buffer.byteLength(JSON.stringify(operation))).toBeGreaterThan(ORGANIZATION_LIMITS.snapshotBytes)
    const result = await store.applyPreview(operation)
    expect(result.applied).toHaveLength(6000)
    expect(result.skipped).toEqual([])
    expect(result.snapshot.taskSets).toHaveLength(1)
    expect(result.snapshot.taskSets[0]).toMatchObject({ name: 'N', description: 'd'.repeat(1200) })
    expect(result.snapshot.assignments).toHaveLength(6000)
    expect(Buffer.byteLength(JSON.stringify(durable(medium)))).toBeLessThan(ORGANIZATION_LIMITS.snapshotBytes)
    expect(medium.putRecord).toHaveBeenCalledOnce()
    await store.close()
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect(reopened.previewApplyResult('ws', operation.requestId)?.applied).toHaveLength(6000)
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
  })

  it('accepts existing-only and empty previews without create permission and persists their receipts', async () => {
    const { store, medium, create } = await setup()
    const taskSetId = (await create()).taskSets[0]!.id
    const existing = await store.applyPreview(
      input(
        store,
        [
          proposal(store, 's', {
            decision: { kind: 'existing', id: taskSetId },
          }),
        ],
        { allowCreate: false },
      ),
    )
    expect(existing.applied).toHaveLength(1)
    const emptyInput = input(store, [], { requestId: 'empty-preview', allowCreate: false })
    const empty = await store.applyPreview(emptyInput)
    expect(empty.applied).toEqual([])
    expect(empty.skipped).toEqual([])
    expect(durable(medium).applyReceipts).toHaveLength(2)
    const puts = medium.putRecord.mock.calls.length
    expect(await store.applyPreview({ ...emptyInput, isCurrent: () => false })).toEqual(empty)
    expect(medium.putRecord).toHaveBeenCalledTimes(puts)
  })

  it('loads legacy schema-1 records without applyReceipts, and does not migrate them on read', async () => {
    const { store, medium, create } = await setup()
    const snapshot = await create()
    expect(durable(medium).applyReceipts).toBeUndefined()
    const reopenedMedium = unit(medium.records),
      reopened = new OrganizationStore(reopenedMedium as never)
    await reopened.load()
    expect(reopened.snapshot('ws')).toEqual(snapshot)
    expect(reopenedMedium.putRecord).not.toHaveBeenCalled()
    const group = reopened.snapshot('ws').taskSets[0]!
    await reopened.applyPreview(
      input(reopened, [proposal(reopened, 's', { decision: { kind: 'existing', id: group.id } })]),
    )
    expect(durable(reopenedMedium).applyReceipts).toHaveLength(1)
    expect(store.snapshot('ws')).toEqual(snapshot)
  })

  it('fails closed on malformed receipt schemas, results, duplicate ids and leaked raw fields', async () => {
    const { store, medium } = await setup()
    await store.applyPreview(input(store))
    const record = durable(medium),
      receipt = record.applyReceipts![0]!,
      applied = receipt.applied[0]!
    const badReceipts: unknown[] = [
      null,
      {},
      { ...receipt, prompt: 'raw' },
      { ...receipt, fingerprint: 'raw' },
      { ...receipt, requestId: '' },
      { ...receipt, applied: null },
      { ...receipt, skipped: null },
      { ...receipt, applied: [{ ...applied, taskSetId: 'a/b' }] },
      { ...receipt, applied: [{ ...applied, taskSetName: '' }] },
      { ...receipt, applied: [{ ...applied, reason: 'extra' }] },
      { ...receipt, applied: [applied, applied] },
      { ...receipt, skipped: [{ sessionId: applied.sessionId, reason: 'stale' }] },
      { ...receipt, skipped: [{ sessionId: 'x', reason: 'cancelled' }] },
      { ...receipt, skipped: [{ sessionId: 'x', reason: 'stale', extra: true }] },
    ]
    for (const invalid of [
      undefined,
      null,
      {},
      sparseArray(),
      ...badReceipts.map((item) => [item]),
      [receipt, receipt],
    ]) {
      const damagedMedium = unit(new Map([[organizationRecordKey('ws'), { ...record, applyReceipts: invalid }]]))
      await expect(new OrganizationStore(damagedMedium as never).load()).rejects.toMatchObject({ code: 'unavailable' })
      expect(damagedMedium.putRecord).not.toHaveBeenCalled()
    }
  })
})
