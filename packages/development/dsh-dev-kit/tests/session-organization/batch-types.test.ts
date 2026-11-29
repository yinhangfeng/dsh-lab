import { describe, expect, it } from 'vitest'
import {
  ORGANIZATION_BATCH_LIMITS,
  captureOrganizationBatchPolicy,
  organizationBatchCounts,
  parseOrganizationBatchRequest,
  validOrganizationBatchBudget,
  validOrganizationBatchItem,
  validOrganizationBatchModelChoice,
  type OrganizationBatchItemDTO,
  type OrganizationBatchModelChoice,
} from '../../src/session-organization/batch-types.js'

const base = { requestId: 'request', workspaceId: 'ws:owner@repo' }
describe('bounded organization batch wire contract', () => {
  it('captures immutable defaults and accepts only explicitly bounded controls', () => {
    const source = {
      allowCreate: true,
      budget: { maxAttempts: 200, maxTotalInputBytes: 1000, maxOutputTokens: 100, timeoutMs: 5000 },
    }
    const policy = captureOrganizationBatchPolicy(source)
    source.budget.maxAttempts = 256
    expect(policy).toMatchObject({
      allowCreate: true,
      readConcurrency: 2,
      modelConcurrency: 2,
      budget: { maxAttempts: 200 },
    })
    expect(Object.isFrozen(policy.budget)).toBe(true)
    for (const concurrency of [0, 5, -0, NaN, 1.2])
      expect(() => captureOrganizationBatchPolicy({ readConcurrency: concurrency })).toThrow('invalid-request')
    expect(() => captureOrganizationBatchPolicy({ credentials: 'private' })).toThrow('invalid-request')
    expect(() => captureOrganizationBatchPolicy({ allowCreate: 'yes' })).toThrow('invalid-request')
    for (const key of ['allowCreate', 'readConcurrency', 'modelConcurrency', 'budget']) {
      for (const invalid of [null, undefined])
        expect(() => captureOrganizationBatchPolicy({ [key]: invalid })).toThrow('invalid-request')
    }
    for (const key of ['maxAttempts', 'maxTotalInputBytes', 'maxOutputTokens', 'timeoutMs'] as const) {
      const budget = captureOrganizationBatchPolicy().budget
      for (const invalid of [0, -0, NaN, 1.5, Number.MAX_SAFE_INTEGER])
        expect(validOrganizationBatchBudget({ ...budget, [key]: invalid })).toBe(false)
    }
    expect(ORGANIZATION_BATCH_LIMITS).toMatchObject({
      candidates: 200,
      requests: 256,
      jobs: 32,
      recordBytes: 192 * 1024,
    })
  })
  it('parses exact start/cancel/retry unions and detaches explicit selection', () => {
    expect(parseOrganizationBatchRequest({ ...base, action: 'batch-start', allowCreate: false })).toEqual({
      ...base,
      action: 'batch-start',
      allowCreate: false,
    })
    const cancel = { ...base, action: 'batch-cancel', jobId: 'job', expectedRevision: 'revision' }
    expect(parseOrganizationBatchRequest(cancel)).toEqual(cancel)
    const sessionIds = ['a', 'b']
    const result = parseOrganizationBatchRequest({ ...cancel, action: 'batch-retry', sessionIds })
    sessionIds.push('c')
    expect(result).toMatchObject({ sessionIds: ['a', 'b'] })
    expect(Object.isFrozen(result)).toBe(true)
    const invalids = [
      null,
      { ...base, action: 'batch-start', allowCreate: 'false' },
      { ...base, action: 'batch-start', allowCreate: true, route: 'secret' },
      { ...cancel, unknown: true },
      { ...cancel, workspaceId: '../unsafe' },
      { ...cancel, action: 'batch-retry', sessionIds: [] },
      { ...cancel, action: 'batch-retry', sessionIds: ['a', 'a'] },
      { ...cancel, action: 'replay' },
    ]
    for (const invalid of invalids) expect(() => parseOrganizationBatchRequest(invalid)).toThrow('invalid-request')
  })
  it('accepts only exact auxiliary model choices and freezes a detached start draft', () => {
    const choices: OrganizationBatchModelChoice[] = [
      { route: 'session' },
      { route: 'explicit', provider: 'provider:exact', model: 'model/with spaces' },
    ]
    for (const model of choices) {
      expect(validOrganizationBatchModelChoice(model)).toBe(true)
      const parsed = parseOrganizationBatchRequest({ ...base, action: 'batch-start', allowCreate: false, model })
      expect(parsed).toMatchObject({ model })
      expect(parsed.action).toBe('batch-start')
      if (parsed.action !== 'batch-start') throw new Error('wrong action')
      expect(parsed.model).not.toBe(model)
      expect(Object.isFrozen(parsed.model)).toBe(true)
      expect(Object.isFrozen(model)).toBe(false)
    }
    const source = { route: 'explicit' as const, provider: 'original', model: 'original-model' }
    const parsed = parseOrganizationBatchRequest({ ...base, action: 'batch-start', allowCreate: false, model: source })
    source.provider = 'changed'
    source.model = 'changed-model'
    expect(parsed).toMatchObject({ model: { route: 'explicit', provider: 'original', model: 'original-model' } })
    const invalids = [
      undefined,
      null,
      [],
      'session',
      {},
      { route: 'unknown' },
      { route: 'session', provider: 'p' },
      { route: 'session', model: 'm' },
      { route: 'explicit', provider: 'p' },
      { route: 'explicit', model: 'm' },
      { route: 'explicit', provider: '', model: 'm' },
      { route: 'explicit', provider: 'p', model: '' },
      { route: 'explicit', provider: 1, model: 'm' },
      { route: 'explicit', provider: 'p', model: 'm'.repeat(257) },
      { route: 'explicit', provider: 'p\0', model: 'm' },
      { route: 'explicit', provider: 'p', model: 'm', effort: 'high' },
      { route: 'session', budget: {} },
    ]
    for (const model of invalids) {
      expect(validOrganizationBatchModelChoice(model)).toBe(false)
      expect(() =>
        parseOrganizationBatchRequest({ ...base, action: 'batch-start', allowCreate: false, model }),
      ).toThrow('invalid-request')
    }
    expect(() =>
      parseOrganizationBatchRequest({
        ...base,
        action: 'batch-retry',
        jobId: 'job',
        expectedRevision: 'rev',
        sessionIds: ['a'],
        model: choices[0],
      }),
    ).toThrow('invalid-request')
  })
  it('counts actual terminal facts and never makes unknown consumption retryable', () => {
    const statuses = [
      'pending',
      'reading',
      'prepared',
      'dispatching',
      'applied',
      'unchanged',
      'skipped',
      'failed',
      'cancelled',
      'interrupted',
    ] as const
    const items: OrganizationBatchItemDTO[] = statuses.map((status, index) => ({
      sessionId: `s${index}`,
      status,
      retryable: status === 'failed',
    }))
    expect(items.every(validOrganizationBatchItem)).toBe(true)
    expect(organizationBatchCounts(items)).toEqual({
      total: 10,
      pending: 1,
      active: 3,
      applied: 1,
      unchanged: 1,
      skipped: 1,
      failed: 1,
      cancelled: 1,
      interrupted: 1,
    })
    expect(validOrganizationBatchItem({ sessionId: 's', status: 'applied', retryable: true })).toBe(false)
    expect(
      validOrganizationBatchItem({ sessionId: 's', status: 'failed', retryable: true, code: 'unknown-dispatch' }),
    ).toBe(false)
    expect(
      validOrganizationBatchItem({ sessionId: 's', status: 'interrupted', retryable: false, code: 'unknown-dispatch' }),
    ).toBe(true)
    expect(
      validOrganizationBatchItem({ sessionId: 's', status: 'failed', retryable: true, code: 'raw provider prompt' }),
    ).toBe(false)
    expect(validOrganizationBatchItem({ sessionId: 's', status: 'pending', retryable: false, error: 'private' })).toBe(
      false,
    )
    expect(validOrganizationBatchItem({ sessionId: 's', status: 'pending', retryable: false, stage: 'unknown' })).toBe(
      false,
    )
  })
  it('accepts unlimited cumulative policy without weakening the per-call budget or concurrency contract', () => {
    const policy = captureOrganizationBatchPolicy({ unlimited: true })
    expect(policy.unlimited).toBe(true)
    expect(policy.budget).toEqual(captureOrganizationBatchPolicy().budget)
    expect(Object.isFrozen(policy)).toBe(true)
    for (const unlimited of [false, 'true', null, undefined])
      expect(() => captureOrganizationBatchPolicy({ unlimited })).toThrow('invalid-request')
    expect(() => captureOrganizationBatchPolicy({ unlimited: true, modelConcurrency: 5 })).toThrow('invalid-request')
  })
  it('parses a detached complete preview selection, inherited allow-create and exact apply intent', () => {
    const sessionIds = Array.from({ length: 512 }, (_, index) => `s${index}`)
    const parsed = parseOrganizationBatchRequest({ ...base, action: 'batch-start', preview: true, sessionIds })
    expect(parsed).not.toHaveProperty('allowCreate')
    expect(parsed).toMatchObject({ preview: true, sessionIds })
    expect(parsed.action).toBe('batch-start')
    if (parsed.action !== 'batch-start') throw new Error('wrong action')
    expect(Object.isFrozen(parsed.sessionIds)).toBe(true)
    sessionIds.push('late')
    expect(parsed.sessionIds).toHaveLength(512)
    const apply = { ...base, action: 'batch-apply', jobId: 'job', expectedRevision: 'revision' }
    expect(parseOrganizationBatchRequest(apply)).toEqual(apply)
    expect(parseOrganizationBatchRequest({ ...apply, action: 'batch-retry', sessionIds })).toMatchObject({ sessionIds })
    for (const value of [
      { ...apply, proposal: {} },
      { ...apply, sessionIds: ['a'] },
      { ...base, action: 'batch-start', preview: false },
      { ...base, action: 'batch-start', preview: true, allowCreate: undefined },
      { ...base, action: 'batch-start', sessionIds: ['a', 'a'] },
      { ...base, action: 'batch-start', sessionIds: undefined },
    ])
      expect(() => parseOrganizationBatchRequest(value)).toThrow('invalid-request')
  })
  it('counts a proposal outside legacy active/terminal counts and admits only a safe category label', () => {
    const item = { sessionId: 's', status: 'proposed', retryable: false, taskSetName: '工作分类' }
    expect(validOrganizationBatchItem(item)).toBe(true)
    const counts = organizationBatchCounts([item as OrganizationBatchItemDTO])
    expect(counts).toMatchObject({ total: 1, active: 0, pending: 0, applied: 0 })
    expect(counts).not.toHaveProperty('proposed')
    expect(Object.values(counts).every(Number.isSafeInteger)).toBe(true)
    for (const taskSetName of ['', ' ', 'x'.repeat(81), 'category\nprivate'])
      expect(validOrganizationBatchItem({ ...item, taskSetName })).toBe(false)
    expect(validOrganizationBatchItem({ ...item, reason: 'private', inputFingerprint: 'fence' })).toBe(false)
    expect(validOrganizationBatchItem({ ...item, retryable: true })).toBe(false)
  })
})
