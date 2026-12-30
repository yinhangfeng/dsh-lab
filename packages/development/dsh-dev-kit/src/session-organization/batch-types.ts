import { validSessionOrganizationModelId } from './config-policy.js'
import { ORGANIZATION_LIMITS, validOrganizationId, validTaskSetDraft } from './types.js'

/** One batch's auxiliary route only; budgets and the Agent's main model stay unchanged. */
export type OrganizationBatchModelChoice =
  | { readonly route: 'session' }
  | { readonly route: 'explicit'; readonly provider: string; readonly model: string }

/** Bounded job policy, captured once; neither UI edits nor retries mutate an existing job. */
export const ORGANIZATION_BATCH_LIMITS = Object.freeze({
  candidates: 200,
  jobs: 32,
  requests: 256,
  requestInputBytes: 32 * 1024,
  recordBytes: 192 * 1024,
  concurrency: 4,
  attempts: 256,
  inputBytes: 128 * 1024,
  outputTokens: 4096,
  timeoutMs: 120_000,
})
export interface OrganizationBatchBudget {
  readonly maxAttempts: number
  readonly maxTotalInputBytes: number
  readonly maxOutputTokens: number
  readonly timeoutMs: number
}
export const DEFAULT_ORGANIZATION_BATCH_BUDGET: OrganizationBatchBudget = Object.freeze({
  maxAttempts: 256,
  maxTotalInputBytes: 128 * 1024,
  maxOutputTokens: 4096,
  timeoutMs: 120_000,
})
export interface OrganizationBatchPolicy {
  readonly allowCreate: boolean
  readonly readConcurrency: number
  readonly modelConcurrency: number
  readonly budget: OrganizationBatchBudget
  /** Legacy budgets remain metadata; new preview work has no cumulative job budget. */
  readonly unlimited?: true
}
export type OrganizationBatchState = 'running' | 'completed' | 'cancelled' | 'interrupted'
export type OrganizationBatchItemStatus =
  | 'pending'
  | 'reading'
  | 'prepared'
  | 'dispatching'
  | 'proposed'
  | 'applied'
  | 'unchanged'
  | 'skipped'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
export type OrganizationBatchStage =
  | 'input'
  | 'prepare'
  | 'audit'
  | 'dispatch'
  | 'parse'
  | 'terminal'
  | 'acceptance'
  | 'job'
/** Closed vocabulary only; unknown causes/provider messages must not cross the client seam. */
export type OrganizationBatchCode =
  | 'invalid-input'
  | 'no-route'
  | 'prepare-failed'
  | 'audit-failed'
  | 'cancelled'
  | 'timeout'
  | 'provider-failed'
  | 'invalid-output'
  | 'tool-call'
  | 'output-limit'
  | 'invalid-request'
  | 'capacity'
  | 'unavailable'
  | 'locked'
  | 'stale'
  | 'missing-task-set'
  | 'keep'
  | 'invalid-decision'
  | 'budget-exhausted'
  | 'unknown-dispatch'
export interface OrganizationBatchItemDTO {
  readonly sessionId: string
  readonly status: OrganizationBatchItemStatus
  readonly stage?: OrganizationBatchStage
  readonly code?: OrganizationBatchCode
  readonly taskSetId?: string | null
  /** Category label only; private proposal reasons and fences never cross this seam. */
  readonly taskSetName?: string
  readonly retryable: boolean
}
export interface OrganizationBatchCounts {
  readonly total: number
  readonly pending: number
  readonly active: number
  readonly applied: number
  readonly unchanged: number
  readonly skipped: number
  readonly failed: number
  readonly cancelled: number
  readonly interrupted: number
}
export interface OrganizationBatchJobDTO {
  readonly jobId: string
  readonly workspaceId: string
  readonly revision: string
  readonly state: OrganizationBatchState
  readonly startedAt: number
  readonly updatedAt: number
  readonly counts: OrganizationBatchCounts
  readonly items: readonly OrganizationBatchItemDTO[]
  readonly allowCreate: boolean
  readonly budget: OrganizationBatchBudget
  /** Actual captured auxiliary policy; absent only for legacy saved jobs. */
  readonly model?: OrganizationBatchModelChoice
  readonly preview?: true
  readonly phase?: 'preview' | 'applied'
  readonly proposalCount?: number
}
export interface OrganizationBatchStartRequest {
  readonly action: 'batch-start'
  readonly requestId: string
  readonly workspaceId: string
  /** Omission inherits the Host's captured allow-create setting. Legacy explicit choices remain accepted. */
  readonly allowCreate?: boolean
  /** Omission inherits the captured global auxiliary policy, not a new global setting. */
  readonly model?: OrganizationBatchModelChoice
  readonly preview?: true
  readonly sessionIds?: readonly string[]
  /**
   * An explicit selection may name Sessions that already carry a category. Only the
   * single-Session reclassify dialog sets it; a Workspace-wide batch never does.
   */
  readonly reclassify?: true
}
export interface OrganizationBatchCancelRequest {
  readonly action: 'batch-cancel'
  readonly requestId: string
  readonly workspaceId: string
  readonly jobId: string
  readonly expectedRevision: string
}
export interface OrganizationBatchApplyRequest {
  readonly action: 'batch-apply'
  readonly requestId: string
  readonly workspaceId: string
  readonly jobId: string
  readonly expectedRevision: string
}
export interface OrganizationBatchRetryRequest {
  readonly action: 'batch-retry'
  readonly requestId: string
  readonly workspaceId: string
  readonly jobId: string
  readonly expectedRevision: string
  /** Explicit selection; unknown-dispatch/interrupted items are never replayed. */
  readonly sessionIds: readonly string[]
}
export type OrganizationBatchRequest =
  | OrganizationBatchStartRequest
  | OrganizationBatchCancelRequest
  | OrganizationBatchApplyRequest
  | OrganizationBatchRetryRequest

const stages: readonly string[] = ['input', 'prepare', 'audit', 'dispatch', 'parse', 'terminal', 'acceptance', 'job']
const codes: readonly string[] = [
  'invalid-input',
  'no-route',
  'prepare-failed',
  'audit-failed',
  'cancelled',
  'timeout',
  'provider-failed',
  'invalid-output',
  'tool-call',
  'output-limit',
  'invalid-request',
  'capacity',
  'unavailable',
  'locked',
  'stale',
  'missing-task-set',
  'keep',
  'invalid-decision',
  'budget-exhausted',
  'unknown-dispatch',
]
const statuses: readonly string[] = [
  'pending',
  'reading',
  'prepared',
  'dispatching',
  'proposed',
  'applied',
  'unchanged',
  'skipped',
  'failed',
  'cancelled',
  'interrupted',
]
export const organizationBatchObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
export const organizationBatchExact = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean =>
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
export const organizationBatchInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0 && !Object.is(value, -0)
const bounded = (value: unknown, cap: number): value is number =>
  organizationBatchInteger(value) && value >= 1 && value <= cap
export const validOrganizationBatchStage = (value: unknown): value is OrganizationBatchStage =>
  typeof value === 'string' && stages.includes(value)
export const validOrganizationBatchCode = (value: unknown): value is OrganizationBatchCode =>
  typeof value === 'string' && codes.includes(value)
export function validOrganizationBatchModelChoice(value: unknown): value is OrganizationBatchModelChoice {
  return (
    organizationBatchObject(value) &&
    ((value.route === 'session' && organizationBatchExact(value, ['route'])) ||
      (value.route === 'explicit' &&
        organizationBatchExact(value, ['route', 'provider', 'model']) &&
        validSessionOrganizationModelId(value.provider) &&
        validSessionOrganizationModelId(value.model)))
  )
}
export function validOrganizationBatchBudget(value: unknown): value is OrganizationBatchBudget {
  return (
    organizationBatchObject(value) &&
    organizationBatchExact(value, ['maxAttempts', 'maxTotalInputBytes', 'maxOutputTokens', 'timeoutMs']) &&
    bounded(value.maxAttempts, ORGANIZATION_BATCH_LIMITS.attempts) &&
    bounded(value.maxTotalInputBytes, ORGANIZATION_BATCH_LIMITS.inputBytes) &&
    bounded(value.maxOutputTokens, ORGANIZATION_BATCH_LIMITS.outputTokens) &&
    bounded(value.timeoutMs, ORGANIZATION_BATCH_LIMITS.timeoutMs)
  )
}
export function validOrganizationBatchPolicy(value: unknown): value is OrganizationBatchPolicy {
  return (
    organizationBatchObject(value) &&
    organizationBatchExact(value, ['allowCreate', 'readConcurrency', 'modelConcurrency', 'budget'], ['unlimited']) &&
    typeof value.allowCreate === 'boolean' &&
    bounded(value.readConcurrency, ORGANIZATION_BATCH_LIMITS.concurrency) &&
    bounded(value.modelConcurrency, ORGANIZATION_BATCH_LIMITS.concurrency) &&
    validOrganizationBatchBudget(value.budget) &&
    (!Object.hasOwn(value, 'unlimited') || value.unlimited === true)
  )
}
export function captureOrganizationBatchPolicy(value: unknown = {}): OrganizationBatchPolicy {
  if (
    !organizationBatchObject(value) ||
    !organizationBatchExact(value, [], ['allowCreate', 'readConcurrency', 'modelConcurrency', 'budget', 'unlimited'])
  )
    throw new Error('organization-batch:invalid-request')
  const policy = {
    allowCreate: Object.hasOwn(value, 'allowCreate') ? value.allowCreate : false,
    readConcurrency: Object.hasOwn(value, 'readConcurrency') ? value.readConcurrency : 2,
    modelConcurrency: Object.hasOwn(value, 'modelConcurrency') ? value.modelConcurrency : 2,
    budget: Object.hasOwn(value, 'budget') ? value.budget : DEFAULT_ORGANIZATION_BATCH_BUDGET,
    ...(Object.hasOwn(value, 'unlimited') ? { unlimited: value.unlimited } : {}),
  }
  if (!validOrganizationBatchPolicy(policy)) throw new Error('organization-batch:invalid-request')
  return Object.freeze({ ...policy, budget: Object.freeze({ ...policy.budget }) })
}
export function validOrganizationBatchTaskSetName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= ORGANIZATION_LIMITS.name &&
    validTaskSetDraft({ name: value, description: '' }) &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/u.test(value)
  )
}
export function validOrganizationBatchItem(value: unknown): value is OrganizationBatchItemDTO {
  if (
    !organizationBatchObject(value) ||
    !organizationBatchExact(
      value,
      ['sessionId', 'status', 'retryable'],
      ['stage', 'code', 'taskSetId', 'taskSetName'],
    ) ||
    !validOrganizationId(value.sessionId) ||
    typeof value.status !== 'string' ||
    !statuses.includes(value.status) ||
    typeof value.retryable !== 'boolean' ||
    (value.retryable && value.status !== 'failed') ||
    (Object.hasOwn(value, 'stage') && !validOrganizationBatchStage(value.stage)) ||
    (Object.hasOwn(value, 'code') && !validOrganizationBatchCode(value.code)) ||
    (Object.hasOwn(value, 'taskSetId') && value.taskSetId !== null && !validOrganizationId(value.taskSetId)) ||
    (Object.hasOwn(value, 'taskSetName') && !validOrganizationBatchTaskSetName(value.taskSetName))
  )
    return false
  if (value.code === 'unknown-dispatch' && (value.retryable || value.status !== 'interrupted')) return false
  if (value.status === 'interrupted' && value.retryable) return false
  return true
}
export function organizationBatchCounts(items: readonly OrganizationBatchItemDTO[]): OrganizationBatchCounts {
  const counts = {
    total: items.length,
    pending: 0,
    active: 0,
    applied: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  }
  for (const item of items) {
    if (item.status === 'pending') counts.pending++
    else if (item.status === 'reading' || item.status === 'prepared' || item.status === 'dispatching') counts.active++
    else if (item.status !== 'proposed') counts[item.status]++
  }
  return Object.freeze(counts)
}
export function parseOrganizationBatchRequest(value: unknown): OrganizationBatchRequest {
  const fail = (): never => {
    throw new Error('organization-batch:invalid-request')
  }
  if (
    !organizationBatchObject(value) ||
    !validOrganizationId(value.requestId) ||
    !validOrganizationId(value.workspaceId)
  )
    return fail()
  const base = { requestId: value.requestId, workspaceId: value.workspaceId }
  if (
    value.action === 'batch-start' &&
    organizationBatchExact(
      value,
      ['action', 'requestId', 'workspaceId'],
      ['allowCreate', 'model', 'preview', 'sessionIds', 'reclassify'],
    ) &&
    (!Object.hasOwn(value, 'allowCreate') || typeof value.allowCreate === 'boolean') &&
    (!Object.hasOwn(value, 'model') || validOrganizationBatchModelChoice(value.model)) &&
    (!Object.hasOwn(value, 'preview') || value.preview === true) &&
    (!Object.hasOwn(value, 'reclassify') || value.reclassify === true) &&
    (!Object.hasOwn(value, 'sessionIds') ||
      (Array.isArray(value.sessionIds) &&
        value.sessionIds.every(validOrganizationId) &&
        new Set(value.sessionIds).size === value.sessionIds.length))
  )
    return Object.freeze({
      ...base,
      action: 'batch-start',
      ...(Object.hasOwn(value, 'allowCreate') ? { allowCreate: value.allowCreate as boolean } : {}),
      ...(value.preview === true ? { preview: true as const } : {}),
      ...(value.reclassify === true ? { reclassify: true as const } : {}),
      ...(Array.isArray(value.sessionIds) ? { sessionIds: Object.freeze([...value.sessionIds] as string[]) } : {}),
      ...(value.model === undefined
        ? {}
        : { model: Object.freeze({ ...(value.model as OrganizationBatchModelChoice) }) }),
    })
  if (
    (value.action === 'batch-cancel' || value.action === 'batch-apply' || value.action === 'batch-retry') &&
    validOrganizationId(value.jobId) &&
    validOrganizationId(value.expectedRevision)
  ) {
    if (
      (value.action === 'batch-cancel' || value.action === 'batch-apply') &&
      organizationBatchExact(value, ['action', 'requestId', 'workspaceId', 'jobId', 'expectedRevision'])
    )
      return Object.freeze({
        ...base,
        action: value.action,
        jobId: value.jobId,
        expectedRevision: value.expectedRevision,
      })
    if (
      value.action === 'batch-retry' &&
      organizationBatchExact(value, [
        'action',
        'requestId',
        'workspaceId',
        'jobId',
        'expectedRevision',
        'sessionIds',
      ]) &&
      Array.isArray(value.sessionIds) &&
      value.sessionIds.length > 0 &&
      value.sessionIds.every(validOrganizationId) &&
      new Set(value.sessionIds).size === value.sessionIds.length
    )
      return Object.freeze({
        ...base,
        action: 'batch-retry',
        jobId: value.jobId,
        expectedRevision: value.expectedRevision,
        sessionIds: Object.freeze([...value.sessionIds]),
      })
  }
  return fail()
}
