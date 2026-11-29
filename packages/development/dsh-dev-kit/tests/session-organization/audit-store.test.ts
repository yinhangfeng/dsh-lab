import { describe, expect, it, vi } from 'vitest'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  OrganizationAuditStore,
  ORGANIZATION_AUDIT_DESCRIPTOR,
  organizationAuditFingerprint,
  organizationAuditRecordKey,
  type OrganizationBatchStoredItem,
} from '../../src/session-organization/audit-store.js'
import {
  ORGANIZATION_REQUEST_PURPOSE,
  type OrganizationPreparedRequestAudit,
  type OrganizationRequestTerminalAudit,
} from '../../src/session-organization/execution.js'
import {
  captureOrganizationBatchPolicy,
  type OrganizationBatchModelChoice,
} from '../../src/session-organization/batch-types.js'
import type { OrganizationAcceptanceAuditRecord } from '../../src/session-organization/automatic.js'
import type { OrganizationPreviewProposal } from '../../src/session-organization/preview-types.js'

function medium() {
  const requests = new Map<string, unknown>(),
    jobs = new Map<string, unknown>()
  const tables = { requests, jobs }
  const unit = {
    loadAll: vi.fn(async () => ({
      tables: { requests: Object.fromEntries(requests), jobs: Object.fromEntries(jobs) },
      global: null,
    })),
    putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
      tables[table as keyof typeof tables].set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (table: string, key: string) => {
      tables[table as keyof typeof tables].delete(key)
    }),
    deleteRecords: vi.fn(async () => {}),
    setGlobal: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } satisfies KvUnit
  return { unit, requests, jobs }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}
function prepared(id = 'request'): OrganizationPreparedRequestAudit {
  return {
    id,
    sessionId: 'session' as SessionId,
    purpose: ORGANIZATION_REQUEST_PURPOSE,
    system: 'Exact private classifier prompt',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              schemaVersion: 1,
              titleWanted: true,
              titleMaxLength: 80,
              allowCreate: false,
              taxonomy: [],
              currentAssignment: { taskSetId: null, locked: false },
              currentProviderTitle: null,
              inputTruncated: false,
              humanWatermark: 5,
              humanMessages: [
                {
                  seq: 5,
                  text: 'private user task',
                  sourceSeqs: [5],
                  copied: false,
                  inherited: false,
                  truncated: false,
                },
              ],
              assistantContext: [],
            }),
          },
        ],
      },
    ],
    config: { provider: 'provider', model: 'model', maxTokens: 1000, temperature: 0.2, stop: ['stop'] },
    model: { provider: 'provider', model: 'model' },
    sourceSeqs: [5],
  }
}
function terminal(id = 'request'): OrganizationRequestTerminalAudit {
  return {
    id,
    preparedAcknowledged: true,
    status: 'succeeded',
    stage: 'parse',
    titleStatus: 'valid',
    classificationStatus: 'valid',
  }
}
function outcome(id = 'request'): OrganizationAcceptanceAuditRecord {
  return {
    id,
    workspaceId: 'ws',
    sessionId: 'session',
    inputSeq: 5,
    outcome: {
      status: 'applied',
      assignment: {
        workspaceId: 'ws',
        sessionId: 'session',
        taskSetId: 'set',
        source: 'automatic',
        locked: false,
        reason: 'private classification rationale',
        revision: 1,
        updatedAt: 10,
        inputSeq: 5,
      },
    },
  }
}
async function setup(options: ConstructorParameters<typeof OrganizationAuditStore>[1] = {}) {
  const storage = medium(),
    store = new OrganizationAuditStore(storage.unit, { now: () => 10, ...options })
  await store.load()
  return { ...storage, store }
}
const start = (store: OrganizationAuditStore, sessionIds = ['a', 'b', 'c'], requestId = 'start') =>
  store.startJob({
    requestId,
    workspaceId: 'ws',
    sessionIds,
    policy: captureOrganizationBatchPolicy({ allowCreate: true }),
    isCurrent: () => true,
  })

describe('owned auxiliary request audit', () => {
  it('declares an independent per-record unit and safe keys without touching workspace data', () => {
    expect(ORGANIZATION_AUDIT_DESCRIPTOR).toEqual({
      name: 'dev_kit_organization_requests',
      version: 1,
      tables: ['requests', 'jobs'],
      layout: 'per-record',
      hasGlobal: false,
    })
    expect(organizationAuditRecordKey('ws.owner:repo@branch')).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(() => organizationAuditRecordKey('../unsafe')).toThrow('invalid-request')
    expect(organizationAuditFingerprint({ z: [1, true], a: 'x' })).toBe(
      organizationAuditFingerprint({ a: 'x', z: [1, true] }),
    )
    expect(() => organizationAuditFingerprint({ a: undefined })).toThrow('invalid-request')
  })
  it('publishes exact frozen audit only after durability, and concurrent RMW never loses writes', async () => {
    const { store, unit, requests } = await setup()
    const gate = deferred(),
      started = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      requests.set(key, structuredClone(value))
    })
    const first = store.persistPreparedRequest(prepared())
    await started.promise
    const second = store.persistPreparedRequest(prepared('other'))
    expect(store.get('request')).toBeUndefined()
    expect(requests.size).toBe(0)
    gate.resolve()
    await Promise.all([first, second])
    expect(requests.size).toBe(2)
    const saved = store.get('request')!
    // At rest the envelope is redacted: digest + size prove what was sent, the
    // user's own text never reaches disk.
    const stored = saved.prepared!
    const envelope = JSON.parse(
      (stored.messages[0]!.content[0] as unknown as { readonly text: string }).text,
    ) as Record<string, unknown>
    expect(Object.keys(envelope).sort()).toEqual(['bytes', 'digest', 'redacted', 'sourceSeqs'])
    expect(envelope).toMatchObject({ redacted: true, sourceSeqs: prepared().sourceSeqs })
    expect(String(envelope.digest)).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(stored)).not.toContain('private user task')
    expect(Object.isFrozen(stored.messages[0]!.content[0])).toBe(true)
    expect(saved.revision).toMatch(/^[a-f0-9-]{36}$/)
    const priorRevision = saved.revision
    await store.persistTerminal(terminal())
    expect(store.get('request')!.revision).not.toBe(priorRevision)
    expect(store.getSafeRequest('request')).toMatchObject({ state: 'model-succeeded' })
    expect(store.getSafeRequest('request')).not.toHaveProperty('classificationStatus')
  })
  it('serializes concurrently queued preparation, model terminal and acceptance on one exact request', async () => {
    const { store, unit, requests } = await setup(),
      gate = deferred(),
      started = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      requests.set(key, structuredClone(value))
    })
    const preparing = store.persistPreparedRequest(prepared())
    await started.promise
    const finishing = store.persistTerminal(terminal()),
      accepting = store.persistOutcome(outcome())
    gate.resolve()
    await Promise.all([preparing, finishing, accepting])
    expect(store.get('request')).toMatchObject({
      prepared: expect.objectContaining({ id: prepared().id, purpose: prepared().purpose }),
      terminal: terminal(),
      outcome: outcome(),
    })
    expect(requests.get(organizationAuditRecordKey('request'))).toEqual(store.get('request'))
    expect(unit.putRecord).toHaveBeenCalledTimes(3)
  })
  it('preserves old snapshot on ordinary write failure, with no published prepared request', async () => {
    const events = vi.fn(),
      { store, unit } = await setup({ onChange: events })
    unit.putRecord.mockRejectedValueOnce(new Error('PRIVATE provider prompt credential-like text'))
    await expect(store.persistPreparedRequest(prepared())).rejects.toMatchObject({
      code: 'unavailable',
      message: 'organization-audit:unavailable',
    })
    expect(store.get('request')).toBeUndefined()
    expect(events).not.toHaveBeenCalled()
    await store.persistPreparedRequest(prepared())
    const old = store.get('request')
    unit.putRecord.mockRejectedValueOnce(new Error('private terminal error'))
    await expect(store.persistTerminal(terminal())).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.get('request')).toBe(old)
  })
  it('keeps model completion separate from acceptance and exposes only safe DTOs', async () => {
    const changes: unknown[] = [],
      { store, requests } = await setup({
        onChange: (change) => {
          changes.push(change)
        },
      })
    await store.persistPreparedRequest(prepared())
    await store.persistTerminal(terminal())
    await store.persistOutcome(outcome())
    expect(store.getSafeRequest('request')).toMatchObject({
      state: 'model-succeeded',
      classificationStatus: 'applied',
      taskSetId: 'set',
      sourceSeqs: [5],
    })
    const wire = JSON.stringify([store.listSafeRequests(), changes])
    for (const secret of [
      'Exact private',
      'private user task',
      'private classification rationale',
      'maxTokens',
      'temperature',
      'stop',
      'messages',
      'config',
      'system',
    ])
      expect(wire).not.toContain(secret)
    expect(JSON.stringify([...requests.values()])).not.toContain('private user task')
    expect(JSON.stringify([...requests.values()])).toContain('private classification rationale')
    expect(store.getSafeRequest('missing')).toBeUndefined()
    await expect(store.persistOutcome({ ...outcome(), workspaceId: 'other' })).rejects.toMatchObject({
      code: 'invalid-request',
    })
    const prior = store.get('request')
    await store.persistOutcome(outcome())
    expect(store.get('request')).toBe(prior)
    await expect(store.persistOutcome({ ...outcome(), inputSeq: 6 })).rejects.toMatchObject({ code: 'conflict' })
  })
  it('accurately preserves possibly committed facts after acceptance audit fails', async () => {
    const { store, unit } = await setup()
    await store.persistPreparedRequest(prepared())
    await store.persistTerminal(terminal())
    unit.putRecord.mockRejectedValueOnce(new Error('failed outcome write'))
    await expect(store.persistOutcome(outcome())).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.getSafeRequest('request')).not.toHaveProperty('classificationStatus')
    await store.persistOutcome({
      ...outcome(),
      outcome: {
        status: 'failed',
        code: 'audit-failed',
        assignmentMayHaveCommitted: true,
        taskSetMayHaveCommitted: true,
        createdTaskSetId: 'set',
      },
    })
    expect(store.getSafeRequest('request')).toMatchObject({
      classificationStatus: 'failed',
      assignmentMayHaveCommitted: true,
      taskSetMayHaveCommitted: true,
    })
  })
  it('is idempotent only for identical payloads and will not re-dispatch completed/recovered ids', async () => {
    const { store, unit } = await setup()
    await store.persistPreparedRequest(prepared())
    await store.persistPreparedRequest(prepared())
    expect(unit.putRecord).toHaveBeenCalledTimes(1)
    await expect(store.persistPreparedRequest({ ...prepared(), system: 'different' })).rejects.toMatchObject({
      code: 'conflict',
    })
    await store.persistTerminal(terminal())
    await store.persistTerminal(terminal())
    expect(unit.putRecord).toHaveBeenCalledTimes(2)
    await expect(store.persistPreparedRequest(prepared())).rejects.toMatchObject({ code: 'conflict' })
    await expect(store.persistTerminal({ ...terminal(), titleStatus: 'not-requested' })).rejects.toMatchObject({
      code: 'conflict',
    })
    await expect(store.persistTerminal(terminal('missing'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('audits safe pre-prepare failures without claiming acknowledged preparation', async () => {
    const { store } = await setup()
    await store.persistTerminal({
      id: 'bad',
      preparedAcknowledged: false,
      status: 'failed',
      stage: 'input',
      code: 'invalid-input',
    })
    expect(store.get('bad')).toMatchObject({ state: 'failed', terminal: { preparedAcknowledged: false } })
    expect(store.get('bad')).not.toHaveProperty('prepared')
    await expect(store.persistOutcome(outcome('bad'))).rejects.toMatchObject({ code: 'conflict' })
  })
  it('recovers prepared audit as durable interrupted unknown-dispatch, never replaying or pruning it', async () => {
    const { store, unit, requests } = await setup()
    await store.persistPreparedRequest(prepared())
    await store.persistPreparedRequest(prepared('done'))
    await store.persistTerminal(terminal('done'))
    const source = store.get('request')!.prepared,
      previousRevision = store.get('request')!.revision,
      doneRevision = store.get('done')!.revision
    await store.dispose()
    const reopened = new OrganizationAuditStore(unit, { now: () => 20 })
    await reopened.load()
    expect(reopened.get('request')).toMatchObject({
      state: 'interrupted',
      recovery: 'unknown-dispatch',
      prepared: source,
    })
    expect(reopened.get('request')!.revision).not.toBe(previousRevision)
    expect(reopened.get('done')!.revision).toBe(doneRevision)
    expect(requests.get(organizationAuditRecordKey('request'))).toMatchObject({ state: 'interrupted' })
    await expect(reopened.persistPreparedRequest(prepared())).rejects.toMatchObject({ code: 'conflict' })
    expect(await reopened.prune(30)).toEqual({ requests: 1, jobs: 0 })
    expect(reopened.get('request')).toBeDefined()
    expect(reopened.get('done')).toBeUndefined()
  })
  it('fails closed on malformed authoritative record, key identity, purpose and total capacity', async () => {
    const { store, requests } = await setup()
    await store.persistPreparedRequest(prepared())
    const good = structuredClone(store.get('request')!)
    const variants = [
      { ...good, schemaVersion: 2 },
      { ...good, state: 'unknown' },
      { ...good, purpose: 'agent-loop' },
      { ...good, fingerprint: '0'.repeat(64) },
      { ...good, prepared: { ...good.prepared, sourceSeqs: [5, 5] } },
      { ...good, recovery: 'unknown-dispatch' },
      { ...good, extra: 'private' },
    ]
    for (const bad of variants) {
      requests.set(organizationAuditRecordKey('request'), bad)
      const reopen = new OrganizationAuditStore(mediumFrom(requests))
      await expect(reopen.load()).rejects.toMatchObject({ code: 'unknown-state' })
      expect(() => reopen.listSafeRequests()).toThrow('unknown-state')
      await expect(reopen.persistPreparedRequest(prepared('new'))).rejects.toMatchObject({ code: 'unknown-state' })
      expect(requests.get(organizationAuditRecordKey('request'))).toBe(bad)
      await reopen.dispose()
    }
    requests.clear()
    requests.set('wrong-key', good)
    await expect(new OrganizationAuditStore(mediumFrom(requests)).load()).rejects.toMatchObject({
      code: 'unknown-state',
    })
  })
  it('validates bounded exact prepared messages/config and rejects tools, markers, duplicate JSON and unknown terminal causes', async () => {
    const { store } = await setup()
    const base = prepared(),
      message = base.messages[0]!,
      block = message.content[0]!
    const input = block.type === 'text' ? block.text : ''
    const withText = (text: string) => ({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
    const malformed: unknown[] = [
      { ...base, purpose: 'agent-loop' },
      { ...base, agentLoop: true },
      { ...base, sourceSeqs: [5, 4] },
      { ...base, config: { ...base.config, credentials: 'secret' } },
      { ...base, config: { ...base.config, maxTokens: 4097 } },
      { ...base, config: { ...base.config, stop: Array(17).fill('stop') } },
      { ...base, config: { ...base.config, temperature: NaN } },
      { ...base, config: { ...base.config, provider: 'wrong' } },
      { ...base, messages: [{ ...message, id: 'fake-human' }] },
      { ...base, messages: [{ role: 'user', content: [{ type: 'tool-call', name: 'bash' }] }] },
      withText('x'.repeat(32 * 1024 + 1)),
      withText(input.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')),
      withText(input.replace('"seq":5', '"seq":4')),
      { ...base, system: 'x'.repeat(16 * 1024 + 1) },
    ]
    for (const value of malformed)
      await expect(store.persistPreparedRequest(value as OrganizationPreparedRequestAudit)).rejects.toMatchObject({
        code: 'invalid-request',
      })
    for (const value of [
      { ...terminal(), code: 'private raw cause' },
      { ...terminal(), stage: 'unknown' },
      { ...terminal(), titleStatus: undefined },
      { ...terminal(), status: 'failed' },
    ])
      await expect(store.persistTerminal(value as OrganizationRequestTerminalAudit)).rejects.toMatchObject({
        code: 'invalid-request',
      })
    expect(store.listSafeRequests()).toEqual([])
  })
  it('unknown-state IO poisons further reads/writes until a distinct reopen, with no raw error disclosure', async () => {
    const { store, unit, requests } = await setup()
    await store.persistPreparedRequest(prepared())
    unit.putRecord.mockRejectedValueOnce(
      Object.assign(new Error('PRIVATE RAW provider data'), { code: 'unknown-state' }),
    )
    await expect(store.persistTerminal(terminal())).rejects.toMatchObject({
      code: 'unknown-state',
      message: 'organization-audit:unknown-state',
    })
    expect(() => store.get('request')).toThrow('unknown-state')
    await expect(store.persistPreparedRequest(prepared('other'))).rejects.toMatchObject({ code: 'unknown-state' })
    await store.dispose()
    const reopened = new OrganizationAuditStore(mediumFrom(requests))
    await reopened.load()
    expect(reopened.get('request')!.state).toBe('interrupted')
  })
  it('checks queued late guards before write and disposal drains only already-started IO', async () => {
    const { store, unit, requests } = await setup(),
      gate = deferred(),
      started = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      requests.set(key, structuredClone(value))
    })
    const first = store.persistPreparedRequest(prepared())
    await started.promise
    let current = true
    const stale = store.persistPreparedRequest(prepared('stale'), () => current)
    current = false
    gate.resolve()
    await first
    await expect(stale).rejects.toMatchObject({ code: 'cancelled' })
    expect(requests.has(organizationAuditRecordKey('stale'))).toBe(false)
    const gate2 = deferred(),
      started2 = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started2.resolve()
      await gate2.promise
      requests.set(key, structuredClone(value))
    })
    const active = store.persistPreparedRequest(prepared('active'))
    await started2.promise
    const late = store.persistPreparedRequest(prepared('late')),
      disposed = store.dispose()
    await expect(store.persistPreparedRequest(prepared('new'))).rejects.toMatchObject({ code: 'unavailable' })
    expect(unit.close).not.toHaveBeenCalled()
    gate2.resolve()
    await active
    await expect(late).rejects.toMatchObject({ code: 'unavailable' })
    await disposed
    expect(unit.close).toHaveBeenCalledTimes(1)
    expect(requests.has(organizationAuditRecordKey('active'))).toBe(true)
    expect(requests.has(organizationAuditRecordKey('late'))).toBe(false)
    await store.dispose()
    expect(unit.close).toHaveBeenCalledTimes(1)
  })
  it('guards immediately before put even when a clock callback invalidates scope, and contains async observer failures', async () => {
    let live = true
    const storage = medium(),
      store = new OrganizationAuditStore(storage.unit, {
        now: () => {
          live = false
          return 10
        },
        onChange: async () => {
          throw new Error('PRIVATE async observer cause')
        },
      })
    await store.load()
    await expect(store.persistPreparedRequest(prepared(), () => live)).rejects.toMatchObject({ code: 'cancelled' })
    expect(storage.unit.putRecord).not.toHaveBeenCalled()
    await store.persistPreparedRequest(prepared())
    await store.drain()
    expect(store.get('request')).toBeDefined()
    await expect(
      store.persistPreparedRequest({ ...prepared('bad-surrogate'), system: String.fromCharCode(0xd800) }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      store.persistPreparedRequest({ ...prepared('bad-nul'), system: String.fromCharCode(0) }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
  })
  it('ignores observer failure after commit and reloads persisted IDs rather than resetting counters', async () => {
    const { store, unit } = await setup({
      onChange: () => {
        throw new Error('private observer cause')
      },
    })
    await store.persistPreparedRequest(prepared())
    await store.persistTerminal(terminal())
    const record = store.get('request')!
    const reopened = new OrganizationAuditStore(unit)
    await reopened.load()
    expect(reopened.get('request')).toEqual(record)
    expect(reopened.get('request')!.revision).toBe(record.revision)
  })
  it('captures a fixed safe observer and fences recovery writes after disposal during load', async () => {
    const original = vi.fn(),
      replacement = vi.fn(),
      options = { now: () => 10, onChange: original }
    const storage = medium(),
      store = new OrganizationAuditStore(storage.unit, options)
    expect(() => store.get('request')).toThrow('unavailable')
    await store.load()
    options.onChange = replacement
    await store.persistPreparedRequest(prepared())
    expect(original).toHaveBeenCalledOnce()
    expect(replacement).not.toHaveBeenCalled()
    const gate = deferred(),
      started = deferred()
    storage.unit.loadAll.mockImplementationOnce(async () => {
      started.resolve()
      await gate.promise
      return { tables: { requests: Object.fromEntries(storage.requests), jobs: {} }, global: null }
    })
    const reopened = new OrganizationAuditStore(storage.unit),
      loading = reopened.load()
    await started.promise
    const count = storage.unit.putRecord.mock.calls.length,
      disposal = reopened.dispose()
    gate.resolve()
    await expect(loading).rejects.toMatchObject({ code: 'unavailable' })
    await disposal
    expect(storage.unit.putRecord).toHaveBeenCalledTimes(count)
    expect(storage.requests.get(organizationAuditRecordKey('request'))).toMatchObject({ state: 'prepared' })
  })
  it('sanitizes close failures and refuses to claim recovery success after durable recovery fails', async () => {
    const { store, unit, requests } = await setup()
    await store.persistPreparedRequest(prepared())
    unit.putRecord.mockRejectedValueOnce(new Error('PRIVATE recovery cause'))
    const reopened = new OrganizationAuditStore(unit)
    await expect(reopened.load()).rejects.toMatchObject({ code: 'unavailable' })
    expect(() => reopened.get('request')).toThrow('unknown-state')
    expect(requests.get(organizationAuditRecordKey('request'))).toMatchObject({ state: 'prepared' })
    unit.close.mockRejectedValueOnce(new Error('PRIVATE close cause'))
    await expect(reopened.dispose()).rejects.toMatchObject({
      code: 'unavailable',
      message: 'organization-audit:unavailable',
    })
  })
  it('protects active requests and enforces global request capacity without event-time pruning', async () => {
    const { store, unit } = await setup()
    for (let index = 0; index < 256; index++) await store.persistPreparedRequest(prepared(`r${index}`))
    await expect(store.persistPreparedRequest(prepared('overflow'))).rejects.toMatchObject({ code: 'capacity' })
    expect(await store.prune(20)).toEqual({ requests: 0, jobs: 0 })
    expect(unit.deleteRecord).not.toHaveBeenCalled()
    await store.persistTerminal(terminal('r0'))
    expect(await store.prune(20)).toEqual({ requests: 1, jobs: 0 })
    await store.persistPreparedRequest(prepared('replacement'))
    expect(store.listSafeRequests()).toHaveLength(256)
  })
})
function mediumFrom(requests: Map<string, unknown>): KvUnit {
  const storage = medium()
  storage.unit.loadAll.mockImplementation(async () => ({
    tables: { requests: Object.fromEntries(requests), jobs: {} },
    global: null,
  }))
  storage.unit.putRecord.mockImplementation(async (_table, key, value) => {
    requests.set(key, structuredClone(value))
  })
  return storage.unit
}

describe('bounded persisted batch jobs', () => {
  it('detaches model drafts before queued durability and binds model differences to request receipts', async () => {
    const { store, unit, jobs } = await setup()
    const gate = deferred(),
      entered = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      entered.resolve()
      await gate.promise
      jobs.set(key, structuredClone(value))
    })
    const model = { route: 'explicit' as const, provider: 'original', model: 'original-model' }
    const draft = {
      requestId: 'model-start',
      workspaceId: 'ws',
      sessionIds: [] as string[],
      policy: captureOrganizationBatchPolicy(),
      model,
      isCurrent: () => true,
    }
    const starting = store.startJob(draft)
    model.provider = 'mutated'
    model.model = 'mutated-model'
    draft.sessionIds.push('alias')
    await entered.promise
    gate.resolve()
    const job = await starting
    const expected = { route: 'explicit', provider: 'original', model: 'original-model' }
    expect(job.model).toEqual(expected)
    expect(job.counts.total).toBe(0)
    expect(store.getJob(job.jobId)!.model).toEqual(expected)
    expect(Object.isFrozen(job.model)).toBe(true)
    expect(job.model).not.toBe(model)
    expect(Object.isFrozen(model)).toBe(false)
    expect(await store.startJob({ ...draft, sessionIds: [], model: expected as OrganizationBatchModelChoice })).toEqual(
      job,
    )
    await expect(store.startJob({ ...draft, model: { route: 'session' } })).rejects.toMatchObject({ code: 'conflict' })
    expect(unit.putRecord).toHaveBeenCalledTimes(1)
    for (const invalid of [
      undefined,
      null,
      {},
      { route: 'unknown' },
      { route: 'session', model: 'extra' },
      { route: 'explicit', provider: 'p' },
      { route: 'explicit', provider: 'p', model: 'm', effort: 'high' },
    ])
      await expect(store.startJob({ ...draft, requestId: 'invalid', model: invalid } as never)).rejects.toMatchObject({
        code: 'invalid-request',
      })
  })
  it.each<OrganizationBatchModelChoice>([
    { route: 'session' },
    { route: 'explicit', provider: 'saved-provider', model: 'saved-model' },
  ])(
    'reopens saved model policy ($route) and copies it into durable retry without changing schema version',
    async (model) => {
      const { store, unit } = await setup()
      const job = await store.startJob({
        requestId: 'saved-model',
        workspaceId: 'ws',
        sessionIds: ['a'],
        policy: captureOrganizationBatchPolicy(),
        model,
        isCurrent: () => true,
      })
      const done = await store.updateJob({
        jobId: job.jobId,
        isCurrent: () => true,
        items: [
          { sessionId: 'a', status: 'failed', retryable: true, stage: 'prepare', code: 'prepare-failed', attempt: 0 },
        ],
      })
      await store.dispose()
      const reopened = new OrganizationAuditStore(unit)
      await reopened.load()
      expect(reopened.listSafeJobs('ws')[0]!.model).toEqual(model)
      expect(reopened.getJob(job.jobId)!.schemaVersion).toBe(1)
      const retry = await reopened.retryJob(
        {
          action: 'batch-retry',
          requestId: 'retry-model',
          workspaceId: 'ws',
          jobId: job.jobId,
          expectedRevision: done.revision,
          sessionIds: ['a'],
        },
        () => true,
      )
      expect(retry.model).toEqual(model)
      expect(retry.model).not.toBe(reopened.getJob(job.jobId)!.model)
      expect(reopened.getJob(retry.jobId)!.model).toEqual(model)
      expect(Object.isFrozen(retry.model)).toBe(true)
      await reopened.dispose()
      const again = new OrganizationAuditStore(unit)
      await again.load()
      expect(again.listSafeJobs().every((saved) => JSON.stringify(saved.model) === JSON.stringify(model))).toBe(true)
      expect(again.getJob(retry.jobId)!.model).toEqual(model)
      await again.dispose()
    },
  )
  it('keeps missing legacy model fields absent through recovery and retry, without synthesizing historical policy', async () => {
    const { store, unit, jobs } = await setup()
    const job = await start(store, ['a'])
    expect(job.model).toEqual({ route: 'session' })
    const done = await store.updateJob({
      jobId: job.jobId,
      isCurrent: () => true,
      items: [{ sessionId: 'a', status: 'failed', retryable: true, attempt: 0 }],
    })
    const legacy = structuredClone(store.getJob(job.jobId)!)
    delete (legacy as { model?: OrganizationBatchModelChoice }).model
    jobs.set(organizationAuditRecordKey(job.jobId), legacy)
    await store.dispose()
    const reopened = new OrganizationAuditStore(unit)
    await reopened.load()
    expect(reopened.getJob(job.jobId)).not.toHaveProperty('model')
    expect(reopened.listSafeJobs()[0]).not.toHaveProperty('model')
    const retry = await reopened.retryJob(
      {
        action: 'batch-retry',
        requestId: 'legacy-retry',
        workspaceId: 'ws',
        jobId: job.jobId,
        expectedRevision: done.revision,
        sessionIds: ['a'],
      },
      () => true,
    )
    expect(retry).not.toHaveProperty('model')
    expect(reopened.getJob(retry.jobId)).not.toHaveProperty('model')
    await reopened.dispose()
    const again = new OrganizationAuditStore(unit)
    await again.load()
    expect(again.listSafeJobs().every((saved) => !Object.hasOwn(saved, 'model'))).toBe(true)
    expect(again.getJob(retry.jobId)!.state).toBe('interrupted')
    await again.dispose()
  })
  it('captures policy and creates durable opaque IDs; identical start is idempotent and changed payload conflicts', async () => {
    const { store, jobs, unit } = await setup(),
      policy = captureOrganizationBatchPolicy({ allowCreate: true })
    const job = await start(store)
    expect(jobs.get(organizationAuditRecordKey(job.jobId))).toMatchObject({
      policy,
      usage: { attempts: 0, inputBytes: 0 },
    })
    expect(job).toMatchObject({ state: 'running', counts: { total: 3, pending: 3, applied: 0 } })
    expect(job).not.toHaveProperty('receipts')
    expect(job).not.toHaveProperty('policy')
    expect(await start(store)).toEqual(job)
    expect(await start(store, ['different'])).toEqual(job)
    await expect(
      store.startJob({
        requestId: 'start',
        workspaceId: 'ws',
        sessionIds: ['different'],
        policy: captureOrganizationBatchPolicy({ allowCreate: false }),
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(unit.putRecord).toHaveBeenCalledTimes(1)
    expect(store.listSafeJobs('other')).toEqual([])
    expect(store.getJob('missing')).toBeUndefined()
  })
  it('cancellation preserves applied results/counts and marks unknown dispatch rather than rolling it back', async () => {
    const { store } = await setup()
    const job = await start(store)
    const updated = await store.updateJob({
      jobId: job.jobId,
      isCurrent: () => true,
      items: [
        {
          sessionId: 'a',
          status: 'applied',
          attempt: 1,
          requestId: 'r-a',
          inputBytes: 10,
          taskSetId: 'set',
          retryable: false,
        },
        { sessionId: 'b', status: 'dispatching', attempt: 1, requestId: 'r-b', inputBytes: 10, retryable: false },
      ],
      usage: { attempts: 2, inputBytes: 20 },
    })
    const request = {
      action: 'batch-cancel' as const,
      workspaceId: 'ws',
      requestId: 'cancel',
      jobId: job.jobId,
      expectedRevision: updated.revision,
    }
    const cancelled = await store.cancelJob(request, () => true)
    expect(cancelled.state).toBe('cancelled')
    expect(cancelled.counts).toEqual({
      total: 3,
      pending: 0,
      active: 0,
      applied: 1,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      cancelled: 1,
      interrupted: 1,
    })
    expect(cancelled.items[0]).toMatchObject({ status: 'applied', taskSetId: 'set' })
    expect(cancelled.items[1]).toMatchObject({ status: 'interrupted', code: 'unknown-dispatch', retryable: false })
    expect(await store.cancelJob(request, () => true)).toEqual(cancelled)
    await expect(store.updateJob({ jobId: job.jobId, isCurrent: () => true, items: [] })).rejects.toMatchObject({
      code: 'conflict',
    })
    await expect(
      store.retryJob(
        {
          ...request,
          action: 'batch-retry',
          requestId: 'retry',
          expectedRevision: cancelled.revision,
          sessionIds: ['b'],
        },
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
  })
  it('retries only explicitly selected failed/retryable items into a new job with original captured policy', async () => {
    const { store } = await setup(),
      job = await start(store)
    const done = await store.updateJob({
      jobId: job.jobId,
      isCurrent: () => true,
      items: [
        { sessionId: 'a', status: 'failed', stage: 'prepare', code: 'prepare-failed', retryable: true, attempt: 1 },
        { sessionId: 'b', status: 'failed', stage: 'dispatch', code: 'provider-failed', retryable: false, attempt: 1 },
        { sessionId: 'c', status: 'unchanged', retryable: false, attempt: 1, taskSetId: null },
      ],
      usage: { attempts: 3, inputBytes: 0 },
    })
    const retry = {
      action: 'batch-retry' as const,
      workspaceId: 'ws',
      requestId: 'retry',
      jobId: job.jobId,
      expectedRevision: done.revision,
      sessionIds: ['a'],
    }
    const next = await store.retryJob(retry, () => true)
    expect(next.jobId).not.toBe(job.jobId)
    expect(next.revision).not.toBe(done.revision)
    expect(next.items).toEqual([{ sessionId: 'a', status: 'pending', retryable: false }])
    expect(store.getJob(next.jobId)).toMatchObject({
      retryOf: job.jobId,
      policy: store.getJob(job.jobId)!.policy,
      usage: { attempts: 0, inputBytes: 0 },
    })
    expect(await store.retryJob(retry, () => true)).toEqual(next)
    await expect(
      store.retryJob({ ...retry, requestId: 'retry-other', sessionIds: ['b'] }, () => true),
    ).rejects.toMatchObject({ code: 'conflict' })
  })
  it('rejects invalid bounds, forged safe fields, stale revisions and terminal rewrites', async () => {
    const { store } = await setup(),
      job = await start(store)
    const update = (items: readonly OrganizationBatchStoredItem[], usage = { attempts: 1, inputBytes: 0 }) =>
      store.updateJob({ jobId: job.jobId, items, usage, isCurrent: () => true })
    expect(
      await start(
        store,
        Array.from({ length: 201 }, (_, index) => `s${index}`),
        'complete-selection',
      ),
    ).toMatchObject({ counts: { total: 201 } })
    await expect(start(store, ['a', 'a'], 'duplicate')).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      update([{ sessionId: 'a', status: 'reading', retryable: false, attempt: 1 }], { attempts: 257, inputBytes: 0 }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      update([{ sessionId: 'a', status: 'reading', retryable: false, attempt: 1 }], {
        attempts: 1,
        inputBytes: 128 * 1024 + 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      update([{ sessionId: 'a', status: 'failed', retryable: true, attempt: 1, code: 'PRIVATE' as never }]),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      update([{ sessionId: 'a', status: 'reading', retryable: false, attempt: 1, cause: 'PRIVATE' } as never]),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      store.updateJob({
        jobId: job.jobId,
        expectedRevision: '00000000-0000-4000-8000-000000000000',
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await update([{ sessionId: 'a', status: 'applied', retryable: false, attempt: 1 }])
    await expect(update([{ sessionId: 'a', status: 'failed', retryable: true, attempt: 1 }])).rejects.toMatchObject({
      code: 'conflict',
    })
  })
  it('recovers running jobs with applied items intact, original opaque identity and no automatic retry', async () => {
    const { store, unit } = await setup(),
      job = await start(store)
    await store.updateJob({
      jobId: job.jobId,
      isCurrent: () => true,
      items: [{ sessionId: 'a', status: 'applied', retryable: false, attempt: 1 }],
      usage: { attempts: 1, inputBytes: 0 },
    })
    const reopened = new OrganizationAuditStore(unit)
    await reopened.load()
    const recovered = reopened.listSafeJobs()[0]!
    expect(recovered.jobId).toBe(job.jobId)
    expect(recovered).toMatchObject({
      state: 'interrupted',
      counts: { applied: 1, interrupted: 2 },
      items: [{ status: 'applied' }, { code: 'unknown-dispatch' }, { code: 'unknown-dispatch' }],
    })
    expect(await reopened.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
  })
  it('reclaims settled audit rows at the cap, protects active work and keeps retention pruning explicit', async () => {
    const { store } = await setup()
    for (let index = 0; index < 32; index++) await start(store, [], `start-${index}`)
    // A full table of settled jobs is reclaimed instead of bricking batch work
    // until the next remount; the reclaim keeps the newest quarter-free margin.
    const fresh = await start(store, [], 'after-cap')
    expect(store.listSafeJobs()).toHaveLength(25)
    expect(store.listSafeJobs().some((job) => job.jobId === fresh.jobId)).toBe(true)
    // Active work is never reclaimed: a full table of running jobs still reports capacity.
    const active = await setup()
    for (let index = 0; index < 32; index++) await start(active.store, ['a'], `run-${index}`)
    await expect(start(active.store, ['a'], 'overflow')).rejects.toMatchObject({ code: 'capacity' })
    expect(await active.store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
  })
  it('fails closed for malformed jobs and duplicate receipts without truncating a large valid record', async () => {
    const { store, unit, jobs } = await setup(),
      job = await start(store, [], 'start')
    const good = structuredClone(store.getJob(job.jobId)!)
    const invalids = [
      { ...good, items: Array(201).fill({ sessionId: 'a', status: 'applied', retryable: false, attempt: 0 }) },
      { ...good, state: 'unknown' },
      { ...good, model: undefined },
      { ...good, model: { route: 'unknown' } },
      { ...good, model: { route: 'explicit', provider: 'p' } },
      { ...good, model: { route: 'session', effort: 'extra' } },
      { ...good, policy: { ...good.policy, readConcurrency: 5 } },
      { ...good, usage: { attempts: 257, inputBytes: 0 } },
      { ...good, receipts: [...good.receipts, good.receipts[0]] },
      { ...good, items: [{ sessionId: 'a', status: 'pending', retryable: false, attempt: 0 }] },
      { ...good, items: [{ sessionId: 'a', status: 'applied', retryable: true, attempt: 0 }] },
      { ...good, items: [{ sessionId: 'a', status: 'applied', retryable: false, attempt: 0, cause: 'PRIVATE' }] },
    ]
    for (const invalid of invalids) {
      jobs.set(organizationAuditRecordKey(job.jobId), invalid)
      const reopened = new OrganizationAuditStore(unit)
      await expect(reopened.load()).rejects.toMatchObject({ code: 'unknown-state' })
      expect(() => reopened.listSafeJobs()).toThrow('unknown-state')
      expect(jobs.get(organizationAuditRecordKey(job.jobId))).toBe(invalid)
    }
    const large = {
      ...good,
      items: Array.from({ length: 200 }, (_, index) => ({
        sessionId: `${index}`.padEnd(256, 's'),
        status: 'applied',
        retryable: false,
        attempt: 0,
        requestId: `${index}`.padEnd(256, 'r'),
        taskSetId: `${index}`.padEnd(256, 't'),
      })),
      receipts: Array.from({ length: 256 }, (_, index) => ({
        requestId: `${index}`.padEnd(256, 'q'),
        fingerprint: 'a'.repeat(64),
      })),
    }
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(192 * 1024)
    jobs.set(organizationAuditRecordKey(job.jobId), large)
    const largeStore = new OrganizationAuditStore(unit)
    await expect(largeStore.load()).resolves.toBeUndefined()
    expect(largeStore.getJob(job.jobId)!.items).toHaveLength(200)
    jobs.set(organizationAuditRecordKey(job.jobId), good)
    const duplicate = { ...good, jobId: '00000000-0000-4000-8000-000000000000' }
    jobs.set(organizationAuditRecordKey(duplicate.jobId), duplicate)
    await expect(new OrganizationAuditStore(unit).load()).rejects.toMatchObject({ code: 'unknown-state' })
  })
  it('enforces monotonic progress and protects audit referenced by an active job from prune', async () => {
    const { store } = await setup(),
      job = await start(store)
    await store.persistPreparedRequest(prepared())
    await store.persistTerminal(terminal())
    await store.updateJob({
      jobId: job.jobId,
      isCurrent: () => true,
      items: [{ sessionId: 'a', status: 'prepared', requestId: 'request', retryable: false, attempt: 1 }],
      usage: { attempts: 1, inputBytes: 0 },
    })
    await expect(
      store.updateJob({
        jobId: job.jobId,
        isCurrent: () => true,
        items: [{ sessionId: 'a', status: 'reading', requestId: 'request', retryable: false, attempt: 1 }],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await store.prune(20)).toEqual({ requests: 0, jobs: 0 })
    expect(store.get('request')).toBeDefined()
  })
  it('blocks a queued stale job write and preserves an ordinary failed update snapshot', async () => {
    const { store, unit, jobs } = await setup(),
      job = await start(store),
      gate = deferred(),
      started = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await gate.promise
      jobs.set(key, structuredClone(value))
    })
    const first = store.updateJob({ jobId: job.jobId, isCurrent: () => true })
    await started.promise
    let current = true
    const stale = store.updateJob({
      jobId: job.jobId,
      isCurrent: () => current,
      items: [{ sessionId: 'a', status: 'reading', retryable: false, attempt: 0 }],
    })
    current = false
    gate.resolve()
    await first
    await expect(stale).rejects.toMatchObject({ code: 'cancelled' })
    const previous = store.getJob(job.jobId)
    unit.putRecord.mockRejectedValueOnce(new Error('PRIVATE cause'))
    await expect(store.updateJob({ jobId: job.jobId, isCurrent: () => true })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(store.getJob(job.jobId)).toBe(previous)
  })
})

function proposal(sessionId: string): OrganizationPreviewProposal {
  return {
    sessionId,
    decision: { kind: 'create', name: '工作分类', description: 'Private category description' },
    reason: 'private preview rationale',
    inputSeq: 5,
    fence: { assignmentRevision: 0, rosterRevision: 1, assignmentIntent: 2, rosterIntent: 3 },
    inputFingerprint: 'a'.repeat(64),
  }
}
function proposedItem(sessionId: string): OrganizationBatchStoredItem {
  return {
    sessionId,
    status: 'proposed',
    retryable: false,
    attempt: 1,
    requestId: `model-${sessionId}`,
    inputBytes: 1000,
    taskSetName: '工作分类',
    proposal: proposal(sessionId),
  }
}
function startPreview(store: OrganizationAuditStore, sessionIds = ['a'], requestId = 'preview-start') {
  return store.startJob({
    requestId,
    workspaceId: 'ws',
    sessionIds,
    preview: true,
    expectedWorkspaceRevision: 'workspace-revision',
    policy: captureOrganizationBatchPolicy({ allowCreate: true, unlimited: true }),
    isCurrent: () => true,
  })
}

describe('persisted organization preview proposals', () => {
  it('preserves a complete large preview and unlimited usage across reopen without leaking private acceptance data', async () => {
    const { store, unit, jobs } = await setup()
    const ids = Array.from({ length: 512 }, (_, index) => `s${index}`)
    const job = await startPreview(store, ids)
    const items = ids.map((sessionId) => ({
      ...proposedItem(sessionId),
      proposal: {
        ...proposal(sessionId),
        decision: { kind: 'create' as const, name: '工作分类', description: 'x'.repeat(1200) },
      },
    }))
    const saved = await store.updateJob({
      jobId: job.jobId,
      items,
      usage: { attempts: 512, inputBytes: 512_000 },
      isCurrent: () => true,
    })
    expect(saved).toMatchObject({ state: 'completed', preview: true, phase: 'preview', proposalCount: 512 })
    expect(saved.counts).toMatchObject({ total: 512, active: 0, pending: 0, applied: 0 })
    expect(Buffer.byteLength(JSON.stringify(jobs.get(organizationAuditRecordKey(job.jobId))))).toBeGreaterThan(
      192 * 1024,
    )
    const wire = JSON.stringify(saved)
    for (const privateField of ['private preview rationale', 'fence', 'inputFingerprint', 'expectedWorkspaceRevision'])
      expect(wire).not.toContain(privateField)
    expect(saved.items[0]).not.toHaveProperty('proposal')
    expect(saved.items[0]).toEqual({ sessionId: ids[0], status: 'proposed', retryable: false, taskSetName: '工作分类' })
    expect(Object.isFrozen(store.getJob(job.jobId)!.items[0]!.proposal!.fence)).toBe(true)
    const reopened = new OrganizationAuditStore(unit)
    await reopened.load()
    expect(reopened.getJob(job.jobId)).toEqual(store.getJob(job.jobId))
    expect(reopened.listSafeJobs()[0]).toEqual(saved)
    expect(await reopened.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
  })
  it('validates every nested proposal field and keeps legacy jobs free of synthetic preview fields', async () => {
    const { store, jobs, unit } = await setup()
    const legacy = await start(store, ['legacy'], 'legacy')
    expect(legacy).not.toHaveProperty('preview')
    expect(legacy).not.toHaveProperty('phase')
    expect(legacy).not.toHaveProperty('proposalCount')
    await expect(
      store.updateJob({
        jobId: legacy.jobId,
        items: [proposedItem('legacy')],
        usage: { attempts: 1, inputBytes: 1000 },
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    const job = await startPreview(store)
    const good = proposal('a')
    for (const invalid of [
      { ...good, sessionId: 'other' },
      { ...good, inputSeq: -1 },
      { ...good, inputFingerprint: 'not-a-digest' },
      { ...good, reason: 'x'.repeat(241) },
      { ...good, fence: { ...good.fence, assignmentIntent: -1 } },
      { ...good, fence: { ...good.fence, provider: 'private' } },
      { ...good, decision: { kind: 'keep' } },
      { ...good, decision: { kind: 'unclassified' } },
      { ...good, decision: { kind: 'existing', id: '../unsafe' } },
      { ...good, decision: { kind: 'create', name: '', description: '' } },
      { ...good, rawOutput: 'private' },
    ])
      await expect(
        store.updateJob({
          jobId: job.jobId,
          items: [{ ...proposedItem('a'), proposal: invalid as OrganizationPreviewProposal }],
          usage: { attempts: 1, inputBytes: 1000 },
          isCurrent: () => true,
        }),
      ).rejects.toMatchObject({ code: 'invalid-request' })
    await expect(
      store.updateJob({
        jobId: job.jobId,
        items: [{ sessionId: 'a', status: 'proposed', retryable: false, attempt: 0 }],
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'invalid-request' })
    const done = await store.updateJob({
      jobId: job.jobId,
      items: [proposedItem('a')],
      usage: { attempts: 1, inputBytes: 1000 },
      isCurrent: () => true,
    })
    const record = structuredClone(store.getJob(done.jobId)!)
    jobs.set(organizationAuditRecordKey(done.jobId), { ...record, preview: false })
    await expect(new OrganizationAuditStore(unit).load()).rejects.toMatchObject({ code: 'unknown-state' })
  })
  it('accepts acknowledged apply results exactly once while preserving immutable proposals and other terminal facts', async () => {
    const { store, unit } = await setup()
    const job = await startPreview(store, ['a', 'b', 'c'])
    await expect(store.updateJob({ jobId: job.jobId, phase: 'applied', isCurrent: () => true })).rejects.toMatchObject({
      code: 'conflict',
    })
    const done = await store.updateJob({
      jobId: job.jobId,
      items: [proposedItem('a'), proposedItem('b'), { sessionId: 'c', status: 'failed', retryable: true, attempt: 0 }],
      usage: { attempts: 2, inputBytes: 2000 },
      isCurrent: () => true,
    })
    const prior = store.getJob(job.jobId)!
    const appliedItems: OrganizationBatchStoredItem[] = prior.items.map((item) =>
      item.sessionId === 'a'
        ? { ...item, status: 'applied', taskSetId: 'category' }
        : item.sessionId === 'b'
          ? { ...item, status: 'skipped', stage: 'acceptance', code: 'stale' }
          : item,
    )
    await expect(
      store.updateJob({
        jobId: job.jobId,
        phase: 'applied',
        expectedRevision: job.revision,
        items: appliedItems,
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      store.updateJob({
        jobId: job.jobId,
        phase: 'applied',
        items: [appliedItems[0]!],
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      store.updateJob({
        jobId: job.jobId,
        phase: 'applied',
        items: [{ ...appliedItems[0]!, proposal: { ...proposal('a'), reason: 'changed' } }],
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    unit.putRecord.mockRejectedValueOnce(new Error('private write failure'))
    await expect(
      store.updateJob({
        jobId: job.jobId,
        phase: 'applied',
        items: appliedItems,
        isCurrent: () => true,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.getJob(job.jobId)).toBe(prior)
    const applied = await store.updateJob({
      jobId: job.jobId,
      phase: 'applied',
      expectedRevision: done.revision,
      items: appliedItems,
      isCurrent: () => true,
    })
    expect(applied).toMatchObject({
      state: 'completed',
      phase: 'applied',
      proposalCount: 0,
      counts: { applied: 1, skipped: 1, failed: 1 },
    })
    expect(store.getJob(job.jobId)!.items[0]!.proposal).toEqual(proposal('a'))
    await expect(
      store.updateJob({ jobId: job.jobId, phase: 'applied', items: appliedItems, isCurrent: () => true }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      store.cancelJob(
        {
          action: 'batch-cancel',
          requestId: 'late-cancel',
          workspaceId: 'ws',
          jobId: job.jobId,
          expectedRevision: applied.revision,
        },
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      store.retryJob(
        {
          action: 'batch-retry',
          requestId: 'late-retry',
          workspaceId: 'ws',
          jobId: job.jobId,
          expectedRevision: applied.revision,
          sessionIds: ['c'],
        },
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
  })
  it('discards an unconsumed completed preview idempotently without changing classified data or manufacturing moves', async () => {
    const { store, unit } = await setup()
    const job = await startPreview(store)
    const done = await store.updateJob({
      jobId: job.jobId,
      items: [proposedItem('a')],
      usage: { attempts: 1, inputBytes: 1000 },
      isCurrent: () => true,
    })
    const request = {
      action: 'batch-cancel' as const,
      requestId: 'discard',
      workspaceId: 'ws',
      jobId: job.jobId,
      expectedRevision: done.revision,
    }
    const before = unit.putRecord.mock.calls.length
    const cancelled = await store.cancelJob(request, () => true)
    expect(cancelled).toMatchObject({
      state: 'cancelled',
      phase: 'preview',
      proposalCount: 0,
      counts: { applied: 0, cancelled: 1 },
    })
    expect(await store.cancelJob(request, () => true)).toEqual(cancelled)
    expect(unit.putRecord.mock.calls.slice(before).map(([table]) => table)).toEqual(['jobs'])
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 1 })
  })
  it('preserves every preview item on explicit failed-item retry and never replays successful model proposals', async () => {
    const { store } = await setup()
    const job = await startPreview(store, ['a', 'b', 'c', 'd'])
    const done = await store.updateJob({
      jobId: job.jobId,
      items: [
        proposedItem('a'),
        { sessionId: 'b', status: 'failed', retryable: true, attempt: 1, requestId: 'failed-b', inputBytes: 1000 },
        { sessionId: 'c', status: 'skipped', retryable: false, attempt: 0, code: 'keep' },
        { sessionId: 'd', status: 'failed', retryable: true, attempt: 1, requestId: 'failed-d', inputBytes: 1000 },
      ],
      usage: { attempts: 3, inputBytes: 3000 },
      isCurrent: () => true,
    })
    const previous = store.getJob(job.jobId)!
    const retry = await store.retryJob(
      {
        action: 'batch-retry',
        requestId: 'retry-preview',
        workspaceId: 'ws',
        jobId: job.jobId,
        expectedRevision: done.revision,
        sessionIds: ['b'],
      },
      () => true,
    )
    expect(retry).toMatchObject({
      state: 'running',
      preview: true,
      phase: 'preview',
      proposalCount: 1,
      counts: { total: 4, pending: 1, failed: 1, skipped: 1 },
    })
    const next = store.getJob(retry.jobId)!
    expect(next.items[0]).toEqual(previous.items[0])
    expect(next.items[1]).toEqual({ sessionId: 'b', status: 'pending', retryable: false, attempt: 0 })
    expect(next.items.slice(2)).toEqual(previous.items.slice(2))
    expect(next).toMatchObject({
      usage: previous.usage,
      expectedWorkspaceRevision: previous.expectedWorkspaceRevision,
      policy: previous.policy,
    })
    expect(previous.items[1]!.status).toBe('failed')
  })
  it('reclaims terminal requests from proposed items beyond 256 while retaining unknown consumption and ready previews', async () => {
    const { store, requests } = await setup()
    const ids = Array.from({ length: 300 }, (_, index) => `s${index}`)
    const job = await startPreview(store, ids)
    await store.persistPreparedRequest(prepared('unknown'))
    for (let index = 0; index < ids.length; index++) {
      const sessionId = ids[index]!
      const id = `model-${sessionId}`
      await store.persistPreparedRequest(prepared(id))
      await store.persistTerminal(terminal(id))
      await store.updateJob({
        jobId: job.jobId,
        items: [proposedItem(sessionId)],
        usage: { attempts: index + 1, inputBytes: (index + 1) * 1000 },
        isCurrent: () => true,
      })
    }
    expect(requests.size).toBeLessThanOrEqual(256)
    expect(store.get('unknown')).toMatchObject({ state: 'prepared' })
    expect(store.listSafeJobs()[0]).toMatchObject({ state: 'completed', proposalCount: 300, counts: { applied: 0 } })
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toMatchObject({ jobs: 0 })
    expect(requests.size).toBe(1)
    expect(store.getJob(job.jobId)!.items).toHaveLength(300)
  })
  it('sorts saved jobs newest-first and uses updates only to resolve equal start times', async () => {
    let time = 10
    const { store } = await setup({ now: () => time })
    const first = await startPreview(store, ['a'], 'first')
    time = 20
    const second = await startPreview(store, ['a'], 'second')
    const third = await startPreview(store, ['a'], 'third')
    time = 30
    await store.updateJob({ jobId: second.jobId, isCurrent: () => true })
    expect(store.listSafeJobs().map((job) => job.jobId)).toEqual([second.jobId, third.jobId, first.jobId])
    const legacy = await start(store, [], 'legacy')
    expect(store.listSafeJobs()[0]!.jobId).toBe(legacy.jobId)
  })
})

async function retryablePreview(store: OrganizationAuditStore) {
  const job = await startPreview(store, ['a', 'b', 'c'])
  return store.updateJob({
    jobId: job.jobId,
    items: [
      proposedItem('a'),
      { sessionId: 'b', status: 'failed', retryable: true, attempt: 0 },
      { sessionId: 'c', status: 'unchanged', retryable: false, attempt: 0, code: 'keep' },
    ],
    usage: { attempts: 1, inputBytes: 1000 },
    isCurrent: () => true,
  })
}

describe('retention of superseded preview retries', () => {
  it('continues beyond 32 explicit retries while retaining the complete latest preview and its original fence', async () => {
    const { store } = await setup()
    let current = await retryablePreview(store)
    const expected = store.getJob(current.jobId)!.items[0]!.proposal
    for (let index = 0; index < 40; index++) {
      current = await store.retryJob(
        {
          action: 'batch-retry',
          requestId: `retry-${index}`,
          workspaceId: 'ws',
          jobId: current.jobId,
          expectedRevision: current.revision,
          sessionIds: ['b'],
        },
        () => true,
      )
      current = await store.updateJob({
        jobId: current.jobId,
        items: [{ sessionId: 'b', status: 'failed', retryable: true, attempt: 0 }],
        isCurrent: () => true,
      })
      expect(current).toMatchObject({ phase: 'preview', proposalCount: 1, counts: { total: 3 } })
      expect(store.getJob(current.jobId)!.items[0]!.proposal).toEqual(expected)
      expect(store.listSafeJobs().length).toBeLessThanOrEqual(32)
    }
    const previousCount = store.listSafeJobs().length
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: previousCount - 1 })
    expect(store.listSafeJobs().map((job) => job.jobId)).toEqual([current.jobId])
    expect(store.getJob(current.jobId)!.expectedWorkspaceRevision).toBe('workspace-revision')
  })
  it('reclaims a fully inherited predecessor while its retry is running, and discards the entire lineage after cancellation', async () => {
    const { store } = await setup()
    const parent = await retryablePreview(store)
    const child = await store.retryJob(
      {
        action: 'batch-retry',
        requestId: 'retry-child',
        workspaceId: 'ws',
        jobId: parent.jobId,
        expectedRevision: parent.revision,
        sessionIds: ['b'],
      },
      () => true,
    )
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 1 })
    expect(store.getJob(parent.jobId)).toBeUndefined()
    expect(store.getJob(child.jobId)!.items[0]!.proposal).toEqual(proposal('a'))
    const cancelled = await store.cancelJob(
      {
        action: 'batch-cancel',
        requestId: 'discard-child',
        workspaceId: 'ws',
        jobId: child.jobId,
        expectedRevision: child.revision,
      },
      () => true,
    )
    expect(cancelled).toMatchObject({ state: 'cancelled', proposalCount: 0 })
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 1 })
    expect(store.listSafeJobs()).toEqual([])
  })
  it('protects a predecessor unless its child preserves all identities, proposals, policy and non-failed terminal facts', async () => {
    for (const mutation of [
      'missing-session',
      'changed-proposal',
      'changed-policy',
      'changed-revision',
      'changed-keep',
    ] as const) {
      const { store, unit, jobs } = await setup()
      const parent = await retryablePreview(store)
      const child = await store.retryJob(
        {
          action: 'batch-retry',
          requestId: 'child',
          workspaceId: 'ws',
          jobId: parent.jobId,
          expectedRevision: parent.revision,
          sessionIds: ['b'],
        },
        () => true,
      )
      const saved = structuredClone(store.getJob(child.jobId)!)
      const items: OrganizationBatchStoredItem[] = saved.items.map((item) =>
        item.sessionId === 'b' ? { sessionId: 'b', status: 'failed', retryable: true, attempt: 0 } : item,
      )
      const candidate = {
        ...saved,
        state: 'completed',
        items:
          mutation === 'missing-session'
            ? items.filter((item) => item.sessionId !== 'a')
            : mutation === 'changed-proposal'
              ? items.map((item) =>
                  item.sessionId === 'a'
                    ? { ...item, proposal: { ...proposal('a'), reason: 'different private rationale' } }
                    : item,
                )
              : mutation === 'changed-keep'
                ? items.map((item) => (item.sessionId === 'c' ? { ...item, status: 'failed', retryable: true } : item))
                : items,
        policy: mutation === 'changed-policy' ? { ...saved.policy, allowCreate: false } : saved.policy,
        expectedWorkspaceRevision:
          mutation === 'changed-revision' ? 'another-revision' : saved.expectedWorkspaceRevision,
      }
      jobs.set(organizationAuditRecordKey(child.jobId), candidate)
      const reopened = new OrganizationAuditStore(unit)
      await reopened.load()
      expect(await reopened.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
      expect(reopened.getJob(parent.jobId)).toBeDefined()
    }
  })
  it('does not forget unknown consumption even after a complete retry inherits it', async () => {
    const { store } = await setup()
    const initial = await startPreview(store, ['a', 'b', 'c'])
    const parent = await store.updateJob({
      jobId: initial.jobId,
      items: [
        proposedItem('a'),
        { sessionId: 'b', status: 'failed', retryable: true, attempt: 0 },
        { sessionId: 'c', status: 'interrupted', retryable: false, attempt: 0, code: 'unknown-dispatch' },
      ],
      usage: { attempts: 1, inputBytes: 1000 },
      isCurrent: () => true,
    })
    await store.retryJob(
      {
        action: 'batch-retry',
        requestId: 'unknown-child',
        workspaceId: 'ws',
        jobId: parent.jobId,
        expectedRevision: parent.revision,
        sessionIds: ['b'],
      },
      () => true,
    )
    expect(await store.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
    expect(store.getJob(parent.jobId)).toBeDefined()
  })
  it('does not treat a malformed retry cycle as proof every preview has a durable successor', async () => {
    const { store, unit, jobs } = await setup()
    const parent = await retryablePreview(store)
    const child = await store.retryJob(
      {
        action: 'batch-retry',
        requestId: 'cycle-child',
        workspaceId: 'ws',
        jobId: parent.jobId,
        expectedRevision: parent.revision,
        sessionIds: ['b'],
      },
      () => true,
    )
    const savedParent = structuredClone(store.getJob(parent.jobId)!)
    const savedChild = structuredClone(store.getJob(child.jobId)!)
    jobs.set(organizationAuditRecordKey(parent.jobId), { ...savedParent, retryOf: child.jobId })
    jobs.set(organizationAuditRecordKey(child.jobId), { ...savedChild, state: 'completed', items: savedParent.items })
    const reopened = new OrganizationAuditStore(unit)
    await reopened.load()
    expect(await reopened.prune(Number.MAX_SAFE_INTEGER)).toEqual({ requests: 0, jobs: 0 })
    expect(reopened.listSafeJobs()).toHaveLength(2)
  })
})
