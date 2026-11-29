import { describe, expect, it, vi } from 'vitest'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { OrganizationStore } from '../../src/session-organization/store.js'
import {
  OrganizationAutomaticAcceptance,
  nativeOrganizationTitle,
  type OrganizationAutomaticPlan,
  type OrganizationAcceptanceAuditRecord,
} from '../../src/session-organization/automatic.js'
import type { OrganizationDecision } from '../../src/session-organization/prompt.js'
import type { OrganizationExecutionResult } from '../../src/session-organization/execution.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
function response(decision: OrganizationDecision): OrganizationExecutionResult {
  return {
    id: 'request-1',
    model: { provider: 'aux', model: 'small' },
    messageSeqs: [5],
    result: {
      title: { status: 'valid', value: 'Native title' },
      classification: { status: 'valid', decision, reason: 'By topic' },
    },
  }
}
async function setup() {
  const records = new Map<string, unknown>()
  const unit: KvUnit = {
    loadAll: vi.fn(async () => ({ tables: { workspaces: Object.fromEntries(records) }, global: null })),
    putRecord: vi.fn(async (_table, key, value) => {
      records.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (_table, key) => {
      records.delete(key)
    }),
    deleteRecords: vi.fn(async (_table, keys) => {
      for (const key of keys) records.delete(key)
    }),
    setGlobal: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  let next = 0
  const store = new OrganizationStore(unit, { now: () => 20, mintId: () => `id-${++next}` })
  await store.load()
  await store.mutate({
    action: 'create',
    requestId: 'create-a',
    workspaceId: 'ws',
    draft: { name: 'Existing', description: 'Owned description' },
    expectedRosterRevision: 0,
  })
  const group = store.snapshot('ws').taskSets[0]!
  const auditRecords: OrganizationAcceptanceAuditRecord[] = []
  const audit = {
    persistOutcome: vi.fn(async (record: OrganizationAcceptanceAuditRecord) => {
      auditRecords.push(record)
    }),
  }
  const adapter = new OrganizationAutomaticAcceptance(store, audit)
  const plan = (
    decision: OrganizationDecision = { kind: 'existing', id: group.id },
    changes: Partial<OrganizationAutomaticPlan> = {},
  ): OrganizationAutomaticPlan => ({
    id: 'request-1',
    workspaceId: 'ws',
    sessionId: 's',
    inputSeq: 5,
    originalFence: store.captureFence('ws', 's'),
    allowCreate: false,
    response: response(decision),
    signal: new AbortController().signal,
    configGeneration: 1,
    currentConfigGeneration: () => 1,
    isCurrent: () => true,
    ...changes,
  })
  return { unit, store, group, adapter, audit, auditRecords, plan }
}

describe('Unified group acceptance against real memory-backed OrganizationStore', () => {
  it('rejects late move/create results after workspace off, including a fresh fence, while the title remains usable', async () => {
    const { store, adapter, plan, group, unit } = await setup()
    const oldMove = plan()
    const oldCreate = plan({ kind: 'create', name: 'Forbidden new taxonomy', description: '' }, { allowCreate: true })
    const off = await store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'off',
      enabled: false,
      expectedRevision: store.snapshot('ws').revision,
    })
    const puts = vi.mocked(unit.putRecord).mock.calls.length
    const ensure = vi.spyOn(store, 'ensureTaskSet')
    const assign = vi.spyOn(store, 'assignAutomatic')
    for (const request of [
      oldMove,
      oldCreate,
      plan({ kind: 'create', name: 'Still forbidden', description: '' }, { allowCreate: true }),
    ]) {
      expect(await adapter.accept(request)).toEqual({ status: 'skipped', reason: 'stale' })
    }
    expect(ensure).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
    expect(unit.putRecord).toHaveBeenCalledTimes(puts)
    expect(store.snapshot('ws').taskSets).toEqual([group])
    expect(store.assignment('ws', 's')).toBeUndefined()
    expect(nativeOrganizationTitle(oldCreate.response, true)?.title).toBe('Native title')
    await store.mutate({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      requestId: 'on',
      enabled: true,
      expectedRevision: off.revision,
    })
    expect(await adapter.accept(plan(undefined, { originalFence: oldMove.originalFence }))).toMatchObject({
      status: 'skipped',
      reason: 'stale',
    })
    await store.close()
  })
  it('commits one exact plan only once and audits the real automatic assignment', async () => {
    const fixture = await setup(),
      { store, adapter, group, plan, audit } = fixture
    const request = plan(),
      first = adapter.accept(request),
      second = adapter.accept(request)
    expect(first).toBe(second)
    const result = await first
    expect(result).toMatchObject({
      status: 'applied',
      assignment: { taskSetId: group.id, source: 'automatic', inputSeq: 5, reason: 'By topic' },
    })
    expect(store.assignment('ws', 's')?.revision).toBe(1)
    expect(await adapter.accept(request)).toBe(result)
    expect(audit.persistOutcome).toHaveBeenCalledTimes(1)
    await store.close()
  })

  it('creates only on explicit opt-in, preserves original fence, and reuses normalized existing names', async () => {
    const { store, adapter, plan, group } = await setup()
    expect(await adapter.accept(plan({ kind: 'create', name: 'New', description: 'New task' }))).toMatchObject({
      status: 'skipped',
      reason: 'invalid-decision',
    })
    const created = await adapter.accept(
      plan({ kind: 'create', name: 'New', description: 'New task' }, { allowCreate: true }),
    )
    expect(created.status).toBe('applied')
    expect(created).toHaveProperty('createdTaskSetId')
    expect(store.snapshot('ws').taskSets).toHaveLength(2)
    const other = plan(
      { kind: 'create', name: ' ＥＸＩＳＴＩＮＧ ', description: 'Do not change user description' },
      { allowCreate: true, sessionId: 'other', originalFence: store.captureFence('ws', 'other') },
    )
    const reused = await adapter.accept(other)
    expect(reused).toMatchObject({ status: 'applied', assignment: { taskSetId: group.id } })
    expect(reused).not.toHaveProperty('createdTaskSetId')
    expect(store.snapshot('ws').taskSets[0]?.description).toBe('Owned description')
    await store.close()
  })

  it('manual move during ensure invalidates assignment without laundering the old intent; empty created group remains', async () => {
    const { store, adapter, plan, unit, group } = await setup(),
      gate = deferred(),
      started = deferred()
    const originalPut = unit.putRecord
    vi.mocked(unit.putRecord).mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      await originalPut(...args)
    })
    const request = plan({ kind: 'create', name: 'New', description: '' }, { allowCreate: true })
    const accepting = adapter.accept(request)
    await started.promise
    const moved = store.mutate({
      action: 'move',
      requestId: 'manual-move',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: group.id,
      expectedAssignmentRevision: 0,
    })
    gate.resolve()
    const result = await accepting
    await moved
    expect(result).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(result).toHaveProperty('createdTaskSetId')
    expect(store.assignment('ws', 's')).toMatchObject({ taskSetId: group.id, source: 'manual', locked: false })
    expect(store.snapshot('ws').taskSets.map((set) => set.name)).toEqual(['Existing', 'New'])
    await store.close()
  })

  it('manual roster intent during ensure stays stale even when that later manual write conflicts', async () => {
    const { store, adapter, plan, unit, group } = await setup(),
      gate = deferred(),
      started = deferred()
    const originalPut = unit.putRecord
    vi.mocked(unit.putRecord).mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      await originalPut(...args)
    })
    const accepting = adapter.accept(plan({ kind: 'create', name: 'New', description: '' }, { allowCreate: true }))
    await started.promise
    const edited = store
      .mutate({
        action: 'update',
        requestId: 'manual-update',
        workspaceId: 'ws',
        taskSetId: group.id,
        draft: { name: 'Changed', description: '' },
        expectedRosterRevision: 1,
      })
      .catch((error) => error)
    gate.resolve()
    expect(await accepting).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(await edited).toHaveProperty('code', 'conflict')
    expect(store.assignment('ws', 's')).toBeUndefined()
    expect(store.snapshot('ws').taskSets).toHaveLength(2)
    await store.close()
  })

  it('group deletion/modification after the model result rejects old plans; missing ids never get invented', async () => {
    const { store, adapter, plan, group } = await setup()
    const old = plan()
    await store.mutate({
      action: 'update',
      requestId: 'edit',
      workspaceId: 'ws',
      taskSetId: group.id,
      draft: { name: 'Renamed', description: 'new user text' },
      expectedRosterRevision: 1,
    })
    expect(await adapter.accept(old)).toMatchObject({ status: 'skipped', reason: 'stale' })
    const toDelete = plan()
    await store.mutate({
      action: 'delete',
      requestId: 'delete',
      workspaceId: 'ws',
      taskSetId: group.id,
      expectedRosterRevision: 2,
    })
    expect(await adapter.accept(toDelete)).toMatchObject({ status: 'skipped', reason: 'stale' })
    expect(await adapter.accept(plan({ kind: 'existing', id: group.id }))).toMatchObject({
      status: 'skipped',
      reason: 'missing-task-set',
    })
    expect(store.assignment('ws', 's')).toBeUndefined()
    await store.close()
  })

  it('a manual uncategorized placement no longer fences automatic acceptance', async () => {
    const { store, adapter, plan } = await setup()
    await store.mutate({
      action: 'move',
      requestId: 'manual-null',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    // An unclassified Session stays a candidate: only a named task set settles it.
    expect(
      await adapter.accept(plan({ kind: 'create', name: 'No', description: '' }, { allowCreate: true })),
    ).toMatchObject({ status: 'applied' })
    expect(store.assignment('ws', 's')).toMatchObject({ source: 'automatic' })
    await store.close()
  })

  it('keep is no mutation, unclassified is an explicit automatic decision, and invalid classification cannot hide title', async () => {
    const { store, adapter, plan } = await setup()
    expect(await adapter.accept(plan({ kind: 'keep' }))).toMatchObject({ status: 'skipped', reason: 'keep' })
    const valid = response({ kind: 'keep' })
    const invalid: OrganizationExecutionResult = {
      ...valid,
      result: { ...valid.result, classification: { status: 'invalid', reason: 'bad-group' } },
    }
    expect(await adapter.accept(plan({ kind: 'keep' }, { response: invalid }))).toMatchObject({
      status: 'skipped',
      reason: 'invalid-decision',
    })
    expect(nativeOrganizationTitle(invalid, true)).toEqual({
      title: 'Native title',
      messageSeqs: [5],
      model: { provider: 'aux', model: 'small' },
    })
    const noTitle: OrganizationExecutionResult = {
      ...valid,
      result: { ...valid.result, title: { status: 'invalid', reason: 'bad-title' } },
    }
    expect(
      await adapter.accept(
        plan(
          { kind: 'unclassified' },
          {
            response: {
              ...noTitle,
              result: {
                ...noTitle.result,
                classification: { status: 'valid', decision: { kind: 'unclassified' }, reason: 'No set' },
              },
            },
          },
        ),
      ),
    ).toMatchObject({ status: 'applied', assignment: { taskSetId: null, source: 'automatic' } })
    expect(nativeOrganizationTitle(noTitle, true)).toBeUndefined()
    await store.close()
  })

  it('backend and acceptance-audit failure are never misreported applied, including possible durable assignment', async () => {
    const { store, adapter, plan, unit, audit } = await setup()
    vi.mocked(unit.putRecord).mockRejectedValueOnce(new Error('private disk failure'))
    const failed = await adapter.accept(plan())
    expect(failed).toMatchObject({ status: 'failed', code: 'unavailable', assignmentMayHaveCommitted: true })
    expect(store.assignment('ws', 's')).toBeUndefined()
    audit.persistOutcome.mockRejectedValueOnce(new Error('private audit failure'))
    const afterCommit = await adapter.accept(plan())
    expect(afterCommit).toMatchObject({ status: 'failed', code: 'audit-failed', assignmentMayHaveCommitted: true })
    expect(store.assignment('ws', 's')?.source).toBe('automatic')
    expect(JSON.stringify(failed)).not.toContain('private')
    await store.close()
  })

  it('cancellation/config/lifecycle fence after model or while Store is queued prevents assignment', async () => {
    const { store, adapter, plan, unit } = await setup()
    const cancelled = new AbortController()
    cancelled.abort()
    expect(await adapter.accept(plan({ kind: 'unclassified' }, { signal: cancelled.signal }))).toMatchObject({
      status: 'skipped',
      reason: 'cancelled',
    })
    expect(await adapter.accept(plan({ kind: 'unclassified' }, { currentConfigGeneration: () => 2 }))).toMatchObject({
      status: 'skipped',
      reason: 'cancelled',
    })
    expect(await adapter.accept(plan({ kind: 'unclassified' }, { isCurrent: () => false }))).toMatchObject({
      status: 'skipped',
      reason: 'cancelled',
    })
    const gate = deferred(),
      started = deferred(),
      originalPut = unit.putRecord
    vi.mocked(unit.putRecord).mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      await originalPut(...args)
    })
    const blocker = store.mutate({
      action: 'order-session',
      requestId: 'display-order',
      workspaceId: 'ws',
      sessionId: 'other',
      beforeSessionId: null,
      expectedRevision: store.snapshot('ws').revision,
    })
    await started.promise
    const queued = deferred(),
      originalAssign = store.assignAutomatic.bind(store)
    vi.spyOn(store, 'assignAutomatic').mockImplementation((input) => {
      const operation = originalAssign(input)
      queued.resolve()
      return operation
    })
    const controller = new AbortController(),
      pending = adapter.accept(plan({ kind: 'unclassified' }, { signal: controller.signal }))
    await queued.promise
    controller.abort()
    gate.resolve()
    await blocker
    expect(await pending).toMatchObject({ status: 'skipped', reason: 'cancelled' })
    expect(store.assignment('ws', 's')).toBeUndefined()
    await store.close()
  })

  it('native title channel returns only valid current native results, never refreshes or renames', () => {
    const result = response({ kind: 'keep' })
    expect(nativeOrganizationTitle(result, false)).toBeUndefined()
    const cancelled = new AbortController()
    cancelled.abort()
    expect(() => nativeOrganizationTitle(result, true, cancelled.signal)).toThrow('cancelled')
    expect(() => nativeOrganizationTitle(result, true, undefined, () => false)).toThrow('cancelled')
    expect(() => nativeOrganizationTitle({ ...result, messageSeqs: [5, 5] }, true)).toThrow('invalid-title')
    expect(() => nativeOrganizationTitle({ ...result, model: { provider: '', model: 'm' } }, true)).toThrow(
      'invalid-title',
    )
    expect(() =>
      nativeOrganizationTitle(
        { ...result, result: { ...result.result, title: { status: 'valid', value: '\u200B' } } },
        true,
      ),
    ).toThrow('invalid-title')
  })
})
