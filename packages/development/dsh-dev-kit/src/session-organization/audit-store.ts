import { createHash, randomUUID } from 'node:crypto'
import type { KvUnit, KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import type { OrganizationAcceptanceAudit, OrganizationAcceptanceAuditRecord } from './automatic.js'
import type { OrganizationPreviewProposal } from './preview-types.js'
import {
  ORGANIZATION_REQUEST_PURPOSE,
  type OrganizationExecutionAudit,
  type OrganizationPreparedRequestAudit,
  type OrganizationRequestTerminalAudit,
  type OrganizationExecutionStage,
  type OrganizationExecutionCode,
} from './execution.js'
import { ORGANIZATION_LIMITS, validOrganizationId, validTaskSetDraft } from './types.js'
import {
  ORGANIZATION_BATCH_LIMITS,
  captureOrganizationBatchPolicy,
  organizationBatchCounts,
  organizationBatchExact as exact,
  organizationBatchInteger as integer,
  organizationBatchObject as object,
  parseOrganizationBatchRequest,
  validOrganizationBatchItem,
  validOrganizationBatchModelChoice,
  validOrganizationBatchPolicy,
  type OrganizationBatchModelChoice,
  type OrganizationBatchCancelRequest,
  type OrganizationBatchRetryRequest,
  type OrganizationBatchPolicy,
  type OrganizationBatchJobDTO,
  type OrganizationBatchItemDTO,
  type OrganizationBatchState,
} from './batch-types.js'

export const ORGANIZATION_AUDIT_DESCRIPTOR: KvUnitDescriptor = Object.freeze({
  name: 'dev_kit_organization_requests',
  version: 1,
  tables: Object.freeze(['requests', 'jobs']),
  layout: 'per-record',
  hasGlobal: false,
})
export type OrganizationAuditErrorCode =
  | 'invalid-request'
  | 'conflict'
  | 'not-found'
  | 'capacity'
  | 'cancelled'
  | 'unavailable'
  | 'unknown-state'
export class OrganizationAuditError extends Error {
  constructor(readonly code: OrganizationAuditErrorCode) {
    super(`organization-audit:${code}`)
  }
}
function fail(code: OrganizationAuditErrorCode): never {
  throw new OrganizationAuditError(code)
}
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const text = (value: unknown, limit: number, nonempty = false): value is string =>
  typeof value === 'string' &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) &&
  !value.includes('\0') &&
  Buffer.byteLength(value, 'utf8') <= limit &&
  (!nonempty || value.trim().length > 0)
const seqs = (value: unknown, cap = 7): value is number[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= cap &&
  value.every((item, index) => integer(item) && (index === 0 || item > value[index - 1]))
const id = (value: unknown): string => (validOrganizationId(value) ? value : fail('invalid-request'))
/** Path-safe key for every opaque identity, including dots, colons and @. */
export const organizationAuditRecordKey = (identity: string): string =>
  Buffer.from(id(identity), 'utf8').toString('base64url')
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (object(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`
  return fail('invalid-request')
}
export const organizationAuditFingerprint = (value: unknown): string =>
  createHash('sha256').update(canonical(value)).digest('hex')
function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child)
    Object.freeze(value)
  }
  return value
}
function detached<T>(value: T): T {
  return frozen(structuredClone(value))
}
const recordSize = (value: unknown): boolean =>
  Buffer.byteLength(canonical(value), 'utf8') <= ORGANIZATION_BATCH_LIMITS.recordBytes

/** Reject JSON.parse's ambiguous duplicate member behavior without exposing the raw input. */
function uniqueJson(textValue: string): unknown {
  const stack: Array<Set<string> | null> = []
  for (let index = 0; index < textValue.length; index++) {
    const point = textValue[index]
    if (point === '{') stack.push(new Set())
    else if (point === '[') stack.push(null)
    else if (point === '}' || point === ']') stack.pop()
    else if (point === '"') {
      const start = index++
      for (; index < textValue.length; index++) {
        if (textValue[index] === '\\') index++
        else if (textValue[index] === '"') break
      }
      let after = index + 1
      while (after < textValue.length && /\s/u.test(textValue[after]!)) after++
      const keys = stack.at(-1)
      if (textValue[after] === ':' && keys) {
        const key = JSON.parse(textValue.slice(start, index + 1)) as string
        if (keys.has(key)) fail('invalid-request')
        keys.add(key)
      }
    }
  }
  return JSON.parse(textValue)
}
/**
 * The envelope keeps the model input on disk. At rest only a redacted form is
 * stored: the digest proves what was sent without keeping the user's text.
 */
function redactedEnvelope(input: string, sources: readonly number[]): string {
  return JSON.stringify({
    redacted: true,
    digest: createHash('sha256').update(input, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(input, 'utf8'),
    sourceSeqs: [...sources],
  })
}
function validInput(input: string, sources: readonly number[]): boolean {
  try {
    const body = uniqueJson(input)
    if (
      object(body) &&
      exact(body, ['redacted', 'digest', 'bytes', 'sourceSeqs']) &&
      body.redacted === true &&
      typeof body.digest === 'string' &&
      /^[0-9a-f]{64}$/u.test(body.digest) &&
      integer(body.bytes) &&
      body.bytes >= 0 &&
      seqs(body.sourceSeqs) &&
      body.sourceSeqs.length === sources.length &&
      body.sourceSeqs.every((seq, index) => seq === sources[index])
    )
      return true
    if (
      !object(body) ||
      !exact(body, [
        'schemaVersion',
        'titleWanted',
        'titleMaxLength',
        'allowCreate',
        'taxonomy',
        'currentAssignment',
        'currentProviderTitle',
        'inputTruncated',
        'humanWatermark',
        'humanMessages',
        'assistantContext',
      ]) ||
      body.schemaVersion !== 1 ||
      typeof body.titleWanted !== 'boolean' ||
      typeof body.allowCreate !== 'boolean' ||
      !integer(body.titleMaxLength) ||
      body.titleMaxLength < 1 ||
      body.titleMaxLength > 1024 ||
      typeof body.inputTruncated !== 'boolean' ||
      (body.humanWatermark !== null && !integer(body.humanWatermark)) ||
      (body.currentProviderTitle !== null && !text(body.currentProviderTitle, 4096)) ||
      !Array.isArray(body.taxonomy) ||
      body.taxonomy.length > ORGANIZATION_LIMITS.taskSets ||
      !Array.isArray(body.humanMessages) ||
      body.humanMessages.length !== sources.length ||
      !Array.isArray(body.assistantContext) ||
      body.assistantContext.length > 2
    )
      return false
    const ids = new Set<string>()
    for (const item of body.taxonomy) {
      if (
        !object(item) ||
        !exact(item, ['id', 'name', 'description']) ||
        !validOrganizationId(item.id) ||
        ids.has(item.id) ||
        !validTaskSetDraft({ name: item.name, description: item.description })
      )
        return false
      ids.add(item.id)
    }
    if (
      !object(body.currentAssignment) ||
      // `locked` is optional: records written before the manual lock was retired
      // still carry it, and the current envelope no longer does.
      !exact(body.currentAssignment, ['taskSetId'], ['locked']) ||
      (Object.hasOwn(body.currentAssignment, 'locked') && typeof body.currentAssignment.locked !== 'boolean') ||
      (body.currentAssignment.taskSetId !== null && !ids.has(String(body.currentAssignment.taskSetId)))
    )
      return false
    const fragment = (item: unknown): boolean =>
      object(item) &&
      exact(item, ['seq', 'text', 'sourceSeqs', 'copied', 'inherited', 'truncated']) &&
      integer(item.seq) &&
      text(item.text, ORGANIZATION_BATCH_LIMITS.requestInputBytes, true) &&
      seqs(item.sourceSeqs, 8) &&
      item.sourceSeqs.every((seq) => seq <= Number(item.seq)) &&
      typeof item.copied === 'boolean' &&
      typeof item.inherited === 'boolean' &&
      typeof item.truncated === 'boolean'
    return (
      body.humanMessages.every((item, index) => fragment(item) && item.seq === sources[index]) &&
      body.assistantContext.every(fragment)
    )
  } catch {
    return false
  }
}
function validPrepared(value: unknown): value is OrganizationPreparedRequestAudit {
  if (
    !object(value) ||
    !exact(value, ['id', 'purpose', 'system', 'messages', 'config', 'model', 'sourceSeqs'], ['sessionId']) ||
    !validOrganizationId(value.id) ||
    value.purpose !== ORGANIZATION_REQUEST_PURPOSE ||
    (Object.hasOwn(value, 'sessionId') && !validOrganizationId(value.sessionId)) ||
    !text(value.system, 16 * 1024, true) ||
    !seqs(value.sourceSeqs) ||
    !object(value.model) ||
    !exact(value.model, ['provider', 'model']) ||
    !text(value.model.provider, 256, true) ||
    !text(value.model.model, 256, true) ||
    !object(value.config) ||
    !exact(value.config, ['provider', 'model', 'maxTokens'], ['reasoningEffort', 'temperature', 'stop']) ||
    value.config.provider !== value.model.provider ||
    value.config.model !== value.model.model ||
    !integer(value.config.maxTokens) ||
    value.config.maxTokens < 1 ||
    value.config.maxTokens > ORGANIZATION_BATCH_LIMITS.outputTokens ||
    (Object.hasOwn(value.config, 'reasoningEffort') && !text(value.config.reasoningEffort, 256, true)) ||
    (Object.hasOwn(value.config, 'temperature') &&
      (typeof value.config.temperature !== 'number' ||
        !Number.isFinite(value.config.temperature) ||
        value.config.temperature < 0 ||
        value.config.temperature > 2)) ||
    (Object.hasOwn(value.config, 'stop') &&
      (!Array.isArray(value.config.stop) ||
        value.config.stop.length > 16 ||
        !value.config.stop.every((stop) => text(stop, 1024)))) ||
    !Array.isArray(value.messages) ||
    value.messages.length !== 1
  )
    return false
  const message = value.messages[0]
  if (
    !object(message) ||
    !exact(message, ['role', 'content']) ||
    message.role !== 'user' ||
    !Array.isArray(message.content) ||
    message.content.length !== 1
  )
    return false
  const block = message.content[0]
  return (
    object(block) &&
    exact(block, ['type', 'text']) &&
    block.type === 'text' &&
    text(block.text, ORGANIZATION_BATCH_LIMITS.requestInputBytes, true) &&
    validInput(block.text, value.sourceSeqs)
  )
}
const executionStages = ['input', 'prepare', 'audit', 'dispatch', 'parse', 'terminal']
const executionCodes = [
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
]
function validTerminal(value: unknown): value is OrganizationRequestTerminalAudit {
  if (
    !object(value) ||
    !exact(value, ['id', 'preparedAcknowledged', 'status', 'stage'], ['code', 'titleStatus', 'classificationStatus']) ||
    !validOrganizationId(value.id) ||
    typeof value.preparedAcknowledged !== 'boolean' ||
    !executionStages.includes(String(value.stage))
  )
    return false
  if (value.status === 'succeeded' || value.status === 'partial')
    return (
      value.preparedAcknowledged &&
      value.stage === 'parse' &&
      !Object.hasOwn(value, 'code') &&
      ['valid', 'invalid', 'not-requested'].includes(String(value.titleStatus)) &&
      ['valid', 'invalid'].includes(String(value.classificationStatus)) &&
      (value.status === 'partial'
        ? value.titleStatus === 'invalid' || value.classificationStatus === 'invalid'
        : value.titleStatus !== 'invalid' && value.classificationStatus === 'valid')
    )
  return (
    ['failed', 'cancelled', 'timed-out'].includes(String(value.status)) &&
    executionCodes.includes(String(value.code)) &&
    !Object.hasOwn(value, 'titleStatus') &&
    !Object.hasOwn(value, 'classificationStatus') &&
    (value.status === 'cancelled'
      ? value.code === 'cancelled'
      : value.status === 'timed-out'
        ? value.code === 'timeout'
        : value.code !== 'cancelled' && value.code !== 'timeout')
  )
}
function validAssignment(value: unknown, workspaceId: string, sessionId: string): boolean {
  return (
    object(value) &&
    exact(
      value,
      ['workspaceId', 'sessionId', 'taskSetId', 'source', 'locked', 'reason', 'revision', 'updatedAt'],
      ['inputSeq'],
    ) &&
    value.workspaceId === workspaceId &&
    value.sessionId === sessionId &&
    (value.taskSetId === null || validOrganizationId(value.taskSetId)) &&
    (value.source === 'automatic' || value.source === 'manual') &&
    typeof value.locked === 'boolean' &&
    text(value.reason, ORGANIZATION_LIMITS.reason * 4) &&
    String(value.reason).length <= ORGANIZATION_LIMITS.reason &&
    integer(value.revision) &&
    value.revision > 0 &&
    integer(value.updatedAt) &&
    (!Object.hasOwn(value, 'inputSeq') || integer(value.inputSeq))
  )
}
function validOutcome(value: unknown): value is OrganizationAcceptanceAuditRecord {
  if (
    !object(value) ||
    !exact(value, ['id', 'workspaceId', 'sessionId', 'inputSeq', 'outcome']) ||
    !validOrganizationId(value.id) ||
    !validOrganizationId(value.workspaceId) ||
    !validOrganizationId(value.sessionId) ||
    !integer(value.inputSeq) ||
    !object(value.outcome)
  )
    return false
  const result = value.outcome
  if (Object.hasOwn(result, 'createdTaskSetId') && !validOrganizationId(result.createdTaskSetId)) return false
  if (result.status === 'applied' || result.status === 'unchanged')
    return (
      exact(result, ['status', 'assignment'], ['createdTaskSetId']) &&
      validAssignment(result.assignment, value.workspaceId, value.sessionId)
    )
  if (result.status === 'skipped')
    return (
      exact(result, ['status', 'reason'], ['createdTaskSetId']) &&
      ['stale', 'locked', 'missing-task-set', 'cancelled', 'keep', 'invalid-decision'].includes(String(result.reason))
    )
  return (
    result.status === 'failed' &&
    exact(result, ['status', 'code', 'assignmentMayHaveCommitted', 'taskSetMayHaveCommitted'], ['createdTaskSetId']) &&
    ['invalid-request', 'capacity', 'unavailable', 'audit-failed'].includes(String(result.code)) &&
    typeof result.assignmentMayHaveCommitted === 'boolean' &&
    typeof result.taskSetMayHaveCommitted === 'boolean'
  )
}
export type OrganizationAuditRequestState =
  | 'prepared'
  | 'model-succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
export interface OrganizationAuditRequestRecord {
  readonly schemaVersion: 1
  readonly id: string
  readonly purpose: typeof ORGANIZATION_REQUEST_PURPOSE
  readonly revision: string
  readonly state: OrganizationAuditRequestState
  readonly createdAt: number
  readonly updatedAt: number
  readonly fingerprint: string
  readonly prepared?: OrganizationPreparedRequestAudit
  readonly terminal?: OrganizationRequestTerminalAudit
  readonly outcome?: OrganizationAcceptanceAuditRecord
  readonly recovery?: 'unknown-dispatch'
}
export interface OrganizationSafeRequestDTO {
  readonly id: string
  readonly revision: string
  readonly state: OrganizationAuditRequestState
  readonly sessionId?: string
  readonly sourceSeqs: readonly number[]
  readonly stage?: OrganizationExecutionStage
  readonly code?: OrganizationExecutionCode | 'unknown-dispatch'
  readonly classificationStatus?: 'applied' | 'unchanged' | 'skipped' | 'failed'
  readonly taskSetId?: string | null
  readonly assignmentMayHaveCommitted?: boolean
  readonly taskSetMayHaveCommitted?: boolean
}
const terminalState = (terminal: OrganizationRequestTerminalAudit): OrganizationAuditRequestState =>
  terminal.status === 'succeeded' ? 'model-succeeded' : terminal.status === 'timed-out' ? 'failed' : terminal.status
function validRequest(value: unknown, key: string): value is OrganizationAuditRequestRecord {
  if (
    !object(value) ||
    !exact(
      value,
      ['schemaVersion', 'id', 'purpose', 'revision', 'state', 'createdAt', 'updatedAt', 'fingerprint'],
      ['prepared', 'terminal', 'outcome', 'recovery'],
    ) ||
    value.schemaVersion !== 1 ||
    !validOrganizationId(value.id) ||
    organizationAuditRecordKey(value.id) !== key ||
    value.purpose !== ORGANIZATION_REQUEST_PURPOSE ||
    !uuid(value.revision) ||
    !integer(value.createdAt) ||
    !integer(value.updatedAt) ||
    value.updatedAt < value.createdAt ||
    !hash(value.fingerprint)
  )
    return false
  if (
    Object.hasOwn(value, 'prepared') &&
    (!validPrepared(value.prepared) ||
      value.prepared.id !== value.id ||
      organizationAuditFingerprint(value.prepared) !== value.fingerprint)
  )
    return false
  if (
    Object.hasOwn(value, 'terminal') &&
    (!validTerminal(value.terminal) ||
      value.terminal.id !== value.id ||
      (value.terminal.preparedAcknowledged && !value.prepared))
  )
    return false
  if (!value.prepared && (!value.terminal || organizationAuditFingerprint(value.terminal) !== value.fingerprint))
    return false
  if (value.state === 'prepared') {
    if (!value.prepared || value.terminal || value.outcome || value.recovery) return false
  } else if (value.state === 'interrupted') {
    if (!value.prepared || value.terminal || value.outcome || value.recovery !== 'unknown-dispatch') return false
  } else if (
    !value.terminal ||
    terminalState(value.terminal as OrganizationRequestTerminalAudit) !== value.state ||
    value.recovery
  )
    return false
  if (Object.hasOwn(value, 'outcome')) {
    if (
      !validOutcome(value.outcome) ||
      value.outcome.id !== value.id ||
      !value.prepared ||
      !value.terminal ||
      (value.prepared as OrganizationPreparedRequestAudit).sessionId !== value.outcome.sessionId ||
      value.outcome.inputSeq < (value.prepared as OrganizationPreparedRequestAudit).sourceSeqs.at(-1)!
    )
      return false
    if (
      (value.outcome.outcome.status === 'applied' || value.outcome.outcome.status === 'unchanged') &&
      ((value.terminal as OrganizationRequestTerminalAudit).classificationStatus !== 'valid' ||
        (value.outcome.outcome.assignment.inputSeq !== undefined &&
          value.outcome.outcome.assignment.inputSeq !== value.outcome.inputSeq))
    )
      return false
  }
  return recordSize(value)
}
export interface OrganizationBatchStoredItem extends OrganizationBatchItemDTO {
  readonly attempt: number
  readonly requestId?: string
  readonly inputBytes?: number
  /** Private validated decision and acceptance fences; never copied into a Client DTO. */
  readonly proposal?: OrganizationPreviewProposal
}
interface Receipt {
  readonly requestId: string
  readonly fingerprint: string
}
export interface OrganizationBatchJobRecord {
  readonly schemaVersion: 1
  readonly jobId: string
  readonly workspaceId: string
  readonly revision: string
  readonly state: OrganizationBatchState
  readonly startedAt: number
  readonly updatedAt: number
  readonly policy: OrganizationBatchPolicy
  readonly items: readonly OrganizationBatchStoredItem[]
  readonly usage: { readonly attempts: number; readonly inputBytes: number }
  readonly receipts: readonly Receipt[]
  readonly retryOf?: string
  /** Actual captured route policy; legacy records may omit it, never synthesize history. */
  readonly model?: OrganizationBatchModelChoice
  readonly preview?: true
  readonly phase?: 'preview' | 'applied'
  readonly expectedWorkspaceRevision?: string
}
export interface OrganizationAuditJobStart {
  readonly requestId: string
  readonly workspaceId: string
  readonly sessionIds: readonly string[]
  readonly policy: OrganizationBatchPolicy
  /** Runner supplies the effective choice even when the user's request omitted model. */
  readonly model?: OrganizationBatchModelChoice
  /** Exact frozen client intent, distinct from the effective captured model. */
  readonly requestFingerprint?: string
  readonly preview?: true
  readonly expectedWorkspaceRevision?: string
  readonly isCurrent: () => boolean
}
export interface OrganizationAuditJobUpdate {
  readonly jobId: string
  readonly expectedRevision?: string
  readonly items?: readonly OrganizationBatchStoredItem[]
  readonly usage?: OrganizationBatchJobRecord['usage']
  readonly state?: OrganizationBatchState
  /** Only a completed, unconsumed preview may transition its proposals to acknowledged outcomes. */
  readonly phase?: 'applied'
  readonly isCurrent: () => boolean
}
function safeItem(item: OrganizationBatchStoredItem): OrganizationBatchItemDTO {
  return frozen({
    sessionId: item.sessionId,
    status: item.status,
    retryable: item.retryable,
    ...(item.stage === undefined ? {} : { stage: item.stage }),
    ...(item.code === undefined ? {} : { code: item.code }),
    ...(item.taskSetId === undefined ? {} : { taskSetId: item.taskSetId }),
    ...(item.taskSetName === undefined ? {} : { taskSetName: item.taskSetName }),
  })
}
function validProposal(value: unknown, sessionId: string): value is OrganizationPreviewProposal {
  if (
    !object(value) ||
    !exact(value, ['sessionId', 'decision', 'reason', 'inputSeq', 'fence', 'inputFingerprint']) ||
    value.sessionId !== sessionId ||
    !text(value.reason, ORGANIZATION_LIMITS.reason * 4) ||
    value.reason.length > ORGANIZATION_LIMITS.reason ||
    !integer(value.inputSeq) ||
    !hash(value.inputFingerprint) ||
    !object(value.fence) ||
    !exact(value.fence, ['assignmentRevision', 'rosterRevision', 'assignmentIntent', 'rosterIntent']) ||
    !Object.values(value.fence).every(integer) ||
    !object(value.decision)
  )
    return false
  const decision = value.decision
  return (
    (decision.kind === 'existing' && exact(decision, ['kind', 'id']) && validOrganizationId(decision.id)) ||
    (decision.kind === 'create' &&
      exact(decision, ['kind', 'name', 'description']) &&
      validTaskSetDraft({ name: decision.name, description: decision.description }) &&
      text(decision.name, ORGANIZATION_LIMITS.name * 4, true) &&
      text(decision.description, ORGANIZATION_LIMITS.description * 4))
  )
}
const activeItem = (item: OrganizationBatchItemDTO): boolean =>
  ['pending', 'reading', 'prepared', 'dispatching'].includes(item.status)
/** A durable retry owns every original suggestion before its predecessor can lose retention protection. */
function inheritsPreview(parent: OrganizationBatchJobRecord, child: OrganizationBatchJobRecord): boolean {
  if (
    parent.preview !== true ||
    child.preview !== true ||
    child.jobId === parent.jobId ||
    child.retryOf !== parent.jobId ||
    child.workspaceId !== parent.workspaceId ||
    child.expectedWorkspaceRevision !== parent.expectedWorkspaceRevision ||
    canonical(child.policy) !== canonical(parent.policy) ||
    canonical(child.model ?? null) !== canonical(parent.model ?? null) ||
    child.items.length !== parent.items.length
  )
    return false
  const items = new Map(child.items.map((item) => [item.sessionId, item]))
  return parent.items.every((previous) => {
    const inherited = items.get(previous.sessionId)
    if (!inherited) return false
    if (previous.proposal !== undefined)
      return inherited.proposal !== undefined && canonical(inherited.proposal) === canonical(previous.proposal)
    // An explicit retry may replace a failed attempt, but must not discard other terminal facts.
    return previous.status === 'failed' || canonical(inherited) === canonical(previous)
  })
}
function validJob(value: unknown, key: string): value is OrganizationBatchJobRecord {
  if (
    !object(value) ||
    !exact(
      value,
      [
        'schemaVersion',
        'jobId',
        'workspaceId',
        'revision',
        'state',
        'startedAt',
        'updatedAt',
        'policy',
        'items',
        'usage',
        'receipts',
      ],
      ['retryOf', 'model', 'preview', 'phase', 'expectedWorkspaceRevision'],
    ) ||
    value.schemaVersion !== 1 ||
    !uuid(value.jobId) ||
    organizationAuditRecordKey(value.jobId) !== key ||
    !validOrganizationId(value.workspaceId) ||
    !uuid(value.revision) ||
    !['running', 'completed', 'cancelled', 'interrupted'].includes(String(value.state)) ||
    !integer(value.startedAt) ||
    !integer(value.updatedAt) ||
    value.updatedAt < value.startedAt ||
    !validOrganizationBatchPolicy(value.policy) ||
    (Object.hasOwn(value, 'model') && !validOrganizationBatchModelChoice(value.model)) ||
    (Object.hasOwn(value, 'preview') && value.preview !== true) ||
    (Object.hasOwn(value, 'phase') &&
      (value.preview !== true || !['preview', 'applied'].includes(String(value.phase)))) ||
    (Object.hasOwn(value, 'expectedWorkspaceRevision') &&
      (value.preview !== true || !validOrganizationId(value.expectedWorkspaceRevision))) ||
    !Array.isArray(value.items) ||
    !object(value.usage) ||
    !exact(value.usage, ['attempts', 'inputBytes']) ||
    !integer(value.usage.attempts) ||
    !integer(value.usage.inputBytes) ||
    (value.policy.unlimited !== true &&
      (value.usage.attempts > value.policy.budget.maxAttempts ||
        value.usage.inputBytes > value.policy.budget.maxTotalInputBytes)) ||
    !Array.isArray(value.receipts) ||
    value.receipts.length < 1 ||
    value.receipts.length > ORGANIZATION_BATCH_LIMITS.attempts ||
    (Object.hasOwn(value, 'retryOf') && !uuid(value.retryOf))
  )
    return false
  const sessions = new Set<string>(),
    requestIds = new Set<string>(),
    receipts = new Set<string>()
  let attempts = 0,
    inputBytes = 0
  for (const item of value.items) {
    if (
      !object(item) ||
      !exact(
        item,
        ['sessionId', 'status', 'retryable', 'attempt'],
        ['stage', 'code', 'taskSetId', 'taskSetName', 'requestId', 'inputBytes', 'proposal'],
      ) ||
      !integer(item.attempt) ||
      (value.policy.unlimited !== true && item.attempt > ORGANIZATION_BATCH_LIMITS.attempts) ||
      (item.status === 'proposed' && (value.preview !== true || !Object.hasOwn(item, 'proposal'))) ||
      (Object.hasOwn(item, 'proposal') &&
        (value.preview !== true || !validProposal(item.proposal, String(item.sessionId)))) ||
      !validOrganizationBatchItem(safeItem(item as unknown as OrganizationBatchStoredItem)) ||
      sessions.has(String(item.sessionId)) ||
      (Object.hasOwn(item, 'requestId') && (!validOrganizationId(item.requestId) || requestIds.has(item.requestId))) ||
      (Object.hasOwn(item, 'inputBytes') &&
        (!integer(item.inputBytes) || item.inputBytes > ORGANIZATION_BATCH_LIMITS.requestInputBytes))
    )
      return false
    sessions.add(String(item.sessionId))
    if (typeof item.requestId === 'string') requestIds.add(item.requestId)
    attempts += item.attempt
    inputBytes += Number(item.inputBytes ?? 0)
  }
  if (
    attempts > value.usage.attempts ||
    inputBytes > value.usage.inputBytes ||
    (value.state !== 'running' && value.items.some(activeItem)) ||
    (value.phase === 'applied' &&
      (value.state !== 'completed' || value.items.some((item) => item.status === 'proposed')))
  )
    return false
  for (const receipt of value.receipts) {
    if (
      !object(receipt) ||
      !exact(receipt, ['requestId', 'fingerprint']) ||
      !validOrganizationId(receipt.requestId) ||
      !hash(receipt.fingerprint) ||
      receipts.has(receipt.requestId)
    )
      return false
    receipts.add(receipt.requestId)
  }
  // Candidate lists grow with the complete explicit selection, not a model-input or audit-record budget.
  return true
}
function safeJob(record: OrganizationBatchJobRecord): OrganizationBatchJobDTO {
  const items = Object.freeze(record.items.map(safeItem))
  return frozen({
    jobId: record.jobId,
    workspaceId: record.workspaceId,
    revision: record.revision,
    state: record.state,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    counts: organizationBatchCounts(items),
    items,
    allowCreate: record.policy.allowCreate,
    budget: record.policy.budget,
    ...(record.model === undefined ? {} : { model: Object.freeze({ ...record.model }) }),
    ...(record.preview === true
      ? {
          preview: true as const,
          ...(record.phase === undefined ? {} : { phase: record.phase }),
          proposalCount: items.filter((item) => item.status === 'proposed').length,
        }
      : {}),
  })
}
function safeRequest(record: OrganizationAuditRequestRecord): OrganizationSafeRequestDTO {
  const outcome = record.outcome?.outcome
  return frozen({
    id: record.id,
    revision: record.revision,
    state: record.state,
    ...(record.prepared?.sessionId === undefined ? {} : { sessionId: record.prepared.sessionId }),
    sourceSeqs: record.prepared?.sourceSeqs ?? Object.freeze([]),
    ...(record.terminal === undefined
      ? {}
      : {
          stage: record.terminal.stage,
          ...(record.terminal.code === undefined ? {} : { code: record.terminal.code }),
        }),
    ...(record.recovery === undefined ? {} : { stage: 'dispatch', code: record.recovery }),
    ...(outcome === undefined
      ? {}
      : {
          classificationStatus: outcome.status,
          ...(outcome.status === 'applied' || outcome.status === 'unchanged'
            ? { taskSetId: outcome.assignment.taskSetId }
            : {}),
          ...(outcome.status === 'failed'
            ? {
                assignmentMayHaveCommitted: outcome.assignmentMayHaveCommitted,
                taskSetMayHaveCommitted: outcome.taskSetMayHaveCommitted,
              }
            : {}),
        }),
  })
}

/** One owned unit, one serialized RMW queue. No cross-unit assignment/audit atomicity is claimed. */
/** Terminal audit records older than this are reclaimed automatically. */
export const ORGANIZATION_AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** A forced reclaim leaves this share of each table free instead of only one slot. */
const AUDIT_RECLAIM_TARGET = 0.75
/** Production scheduling interval for the retention sweep. */
export const ORGANIZATION_AUDIT_SWEEP_MS = 6 * 60 * 60 * 1000

export class OrganizationAuditStore implements OrganizationExecutionAudit, OrganizationAcceptanceAudit {
  private readonly requests = new Map<string, OrganizationAuditRequestRecord>()
  private readonly jobs = new Map<string, OrganizationBatchJobRecord>()
  private queue: Promise<void> = Promise.resolve()
  private loading: Promise<void> | undefined
  private disposal: Promise<void> | undefined
  private ready = false
  private closed = false
  private poisoned = false
  constructor(
    private readonly unit: KvUnit,
    private readonly options: {
      readonly now?: () => number
      /** Fixed callback sees only acknowledged safe snapshots. Observer failure never rolls back a commit. */
      readonly onChange?: (
        change:
          | { readonly kind: 'request'; readonly request: OrganizationSafeRequestDTO }
          | { readonly kind: 'job'; readonly job: OrganizationBatchJobDTO },
      ) => void | Promise<void>
    } = {},
  ) {
    this.options = Object.freeze({ ...options })
  }
  private current(check: () => boolean): void {
    let live = false
    try {
      live = check()
    } catch {
      /* Unknown scope is not current. */
    }
    if (!live) fail('cancelled')
  }
  private available(): void {
    if (this.poisoned) fail('unknown-state')
    if (this.closed || !this.ready) fail('unavailable')
  }
  private timestamp(previous = 0): number {
    const time = this.options.now?.() ?? Date.now()
    if (!integer(time)) fail('invalid-request')
    return Math.max(previous, time)
  }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.poisoned)
      return Promise.reject(new OrganizationAuditError(this.poisoned ? 'unknown-state' : 'unavailable'))
    const run = this.queue.then(async () => {
      this.available()
      try {
        return await operation()
      } catch (error) {
        throw error instanceof OrganizationAuditError ? error : new OrganizationAuditError('unavailable')
      }
    })
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }
  private async io<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      let unknown = false
      try {
        // Inspect only a known safe code, including Error instances; a throwing getter is not disclosed.
        unknown = error !== null && typeof error === 'object' && 'code' in error && error.code === 'unknown-state'
      } catch {
        unknown = true
      }
      if (unknown) {
        this.poisoned = true
        fail('unknown-state')
      }
      return fail('unavailable')
    }
  }
  private publishRequest(record: OrganizationAuditRequestRecord): void {
    this.requests.set(record.id, record)
    try {
      void Promise.resolve(this.options.onChange?.({ kind: 'request', request: safeRequest(record) })).catch(() => {})
    } catch {
      /* Durable commit remains authoritative. */
    }
  }
  private publishJob(record: OrganizationBatchJobRecord): void {
    this.jobs.set(record.jobId, record)
    try {
      void Promise.resolve(this.options.onChange?.({ kind: 'job', job: safeJob(record) })).catch(() => {})
    } catch {
      /* No rollback after durable write. */
    }
  }
  private async putRequest(record: OrganizationAuditRequestRecord, isCurrent: () => boolean): Promise<void> {
    const saved = detached(record)
    if (!validRequest(saved, organizationAuditRecordKey(saved.id))) fail('invalid-request')
    this.available()
    this.current(isCurrent)
    await this.io(() => this.unit.putRecord('requests', organizationAuditRecordKey(saved.id), saved))
    this.publishRequest(saved)
  }
  private async putJob(record: OrganizationBatchJobRecord, isCurrent: () => boolean): Promise<OrganizationBatchJobDTO> {
    const saved = detached(record)
    if (!validJob(saved, organizationAuditRecordKey(saved.jobId))) fail('invalid-request')
    this.available()
    this.current(isCurrent)
    await this.io(() => this.unit.putRecord('jobs', organizationAuditRecordKey(saved.jobId), saved))
    this.publishJob(saved)
    return safeJob(saved)
  }
  load(): Promise<void> {
    if (this.loading) return this.loading
    if (this.closed || this.poisoned) return Promise.reject(new OrganizationAuditError('unavailable'))
    this.loading = this.queue.then(async () => {
      try {
        const data = await this.io(() => this.unit.loadAll())
        if (
          !object(data.tables) ||
          !exact(data.tables, ['requests', 'jobs']) ||
          data.global !== null ||
          !object(data.tables.requests) ||
          !object(data.tables.jobs) ||
          Object.keys(data.tables.requests).length > ORGANIZATION_BATCH_LIMITS.requests ||
          Object.keys(data.tables.jobs).length > ORGANIZATION_BATCH_LIMITS.jobs
        )
          fail('unknown-state')
        const requests = new Map<string, OrganizationAuditRequestRecord>(),
          jobs = new Map<string, OrganizationBatchJobRecord>(),
          receipts = new Set<string>()
        for (const [key, value] of Object.entries(data.tables.requests)) {
          if (!validRequest(value, key) || requests.has(value.id)) fail('unknown-state')
          requests.set(value.id, detached(value))
        }
        for (const [key, value] of Object.entries(data.tables.jobs)) {
          if (!validJob(value, key) || jobs.has(value.jobId)) fail('unknown-state')
          for (const receipt of value.receipts) {
            if (receipts.has(receipt.requestId)) fail('unknown-state')
            receipts.add(receipt.requestId)
          }
          jobs.set(value.jobId, detached(value))
        }
        if (this.closed) fail('unavailable')
        // Recovery records keep the ORIGINAL exact prepared request. Never replay unknown consumption.
        for (const [key, record] of requests) {
          if (record.state === 'prepared') {
            if (this.closed) fail('unavailable')
            const interrupted: OrganizationAuditRequestRecord = detached({
              ...record,
              state: 'interrupted',
              recovery: 'unknown-dispatch',
              revision: randomUUID(),
              updatedAt: this.timestamp(record.updatedAt),
            })
            await this.io(() => this.unit.putRecord('requests', organizationAuditRecordKey(key), interrupted))
            requests.set(key, interrupted)
          }
        }
        for (const [key, record] of jobs) {
          if (record.state === 'running') {
            if (this.closed) fail('unavailable')
            const interrupted: OrganizationBatchJobRecord = detached({
              ...record,
              state: 'interrupted',
              revision: randomUUID(),
              updatedAt: this.timestamp(record.updatedAt),
              items: record.items.map((item) =>
                activeItem(item)
                  ? { ...item, status: 'interrupted', stage: 'dispatch', code: 'unknown-dispatch', retryable: false }
                  : item,
              ),
            })
            await this.io(() => this.unit.putRecord('jobs', organizationAuditRecordKey(key), interrupted))
            jobs.set(key, interrupted)
          }
        }
        if (this.closed) fail('unavailable')
        for (const [key, record] of requests) this.requests.set(key, record)
        for (const [key, record] of jobs) this.jobs.set(key, record)
        this.ready = true
      } catch (error) {
        this.poisoned = true
        throw error instanceof OrganizationAuditError ? error : new OrganizationAuditError('unknown-state')
      }
    })
    this.queue = this.loading.then(
      () => {},
      () => {},
    )
    return this.loading
  }
  /** Private owner-only audit; never return this record from an HTTP handler. */
  get(requestId: string): OrganizationAuditRequestRecord | undefined {
    this.available()
    return this.requests.get(id(requestId))
  }
  getSafeRequest(requestId: string): OrganizationSafeRequestDTO | undefined {
    const value = this.get(requestId)
    return value === undefined ? undefined : safeRequest(value)
  }
  listSafeRequests(): readonly OrganizationSafeRequestDTO[] {
    this.available()
    return Object.freeze([...this.requests.values()].map(safeRequest))
  }
  getJob(jobId: string): OrganizationBatchJobRecord | undefined {
    this.available()
    return this.jobs.get(id(jobId))
  }
  listSafeJobs(workspaceId?: string): readonly OrganizationBatchJobDTO[] {
    this.available()
    if (workspaceId !== undefined) id(workspaceId)
    return Object.freeze(
      [...this.jobs.values()]
        .filter((job) => workspaceId === undefined || job.workspaceId === workspaceId)
        .sort((left, right) => right.startedAt - left.startedAt || right.updatedAt - left.updatedAt)
        .map(safeJob),
    )
  }
  persistPreparedRequest(
    value: OrganizationPreparedRequestAudit,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    let record: OrganizationPreparedRequestAudit
    try {
      if (!validPrepared(value)) fail('invalid-request')
      record = detached(value)
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      // Validate the dispatched request, then store only its redacted form: the
      // user's message text must not be written to disk.
      const stored: OrganizationPreparedRequestAudit = Object.freeze({
        ...record,
        messages: Object.freeze([
          Object.freeze({
            role: 'user' as const,
            content: Object.freeze([
              Object.freeze({
                type: 'text' as const,
                text: redactedEnvelope(
                  (record.messages[0]!.content[0] as { readonly text: string }).text,
                  record.sourceSeqs,
                ),
              }),
            ]),
          }),
        ]) as unknown as OrganizationPreparedRequestAudit['messages'],
      })
      const fingerprint = organizationAuditFingerprint(stored),
        previous = this.requests.get(record.id)
      if (previous) {
        if (previous.fingerprint !== fingerprint || previous.state !== 'prepared') fail('conflict')
        return
      }
      if (this.requests.size >= ORGANIZATION_BATCH_LIMITS.requests) {
        await this.reclaimLocked(isCurrent, Number.MAX_SAFE_INTEGER, true)
        if (this.requests.size >= ORGANIZATION_BATCH_LIMITS.requests) fail('capacity')
      }
      const time = this.timestamp()
      await this.putRequest(
        {
          schemaVersion: 1,
          id: record.id,
          purpose: ORGANIZATION_REQUEST_PURPOSE,
          revision: randomUUID(),
          state: 'prepared',
          createdAt: time,
          updatedAt: time,
          fingerprint,
          prepared: stored,
        },
        isCurrent,
      )
    })
  }
  persistTerminal(value: OrganizationRequestTerminalAudit, isCurrent: () => boolean = () => true): Promise<void> {
    let terminal: OrganizationRequestTerminalAudit
    try {
      if (!validTerminal(value)) fail('invalid-request')
      terminal = detached(value)
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      const previous = this.requests.get(terminal.id)
      if (previous?.terminal) {
        if (organizationAuditFingerprint(previous.terminal) !== organizationAuditFingerprint(terminal)) fail('conflict')
        return
      }
      if (previous?.state === 'interrupted') fail('conflict')
      if (terminal.preparedAcknowledged && !previous?.prepared) fail('conflict')
      if (!previous && this.requests.size >= ORGANIZATION_BATCH_LIMITS.requests) {
        await this.reclaimLocked(isCurrent, Number.MAX_SAFE_INTEGER, true)
        if (this.requests.size >= ORGANIZATION_BATCH_LIMITS.requests) fail('capacity')
      }
      const time = this.timestamp(previous?.updatedAt)
      await this.putRequest(
        {
          ...(previous ?? {
            schemaVersion: 1,
            id: terminal.id,
            purpose: ORGANIZATION_REQUEST_PURPOSE,
            createdAt: time,
            fingerprint: organizationAuditFingerprint(terminal),
          }),
          revision: randomUUID(),
          state: terminalState(terminal),
          updatedAt: time,
          terminal,
        },
        isCurrent,
      )
    })
  }
  persistOutcome(value: OrganizationAcceptanceAuditRecord, isCurrent: () => boolean = () => true): Promise<void> {
    let outcome: OrganizationAcceptanceAuditRecord
    try {
      if (!validOutcome(value)) fail('invalid-request')
      outcome = detached(value)
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      const previous = this.requests.get(outcome.id)
      if (
        !previous?.terminal ||
        !previous.prepared ||
        previous.prepared.sessionId !== outcome.sessionId ||
        outcome.inputSeq < previous.prepared.sourceSeqs.at(-1)!
      )
        fail('conflict')
      if (previous.outcome) {
        if (organizationAuditFingerprint(previous.outcome) !== organizationAuditFingerprint(outcome)) fail('conflict')
        return
      }
      await this.putRequest(
        {
          ...previous,
          outcome,
          revision: randomUUID(),
          updatedAt: this.timestamp(previous.updatedAt),
        },
        isCurrent,
      )
    })
  }
  private receipt(requestId: string, fingerprint: string): OrganizationBatchJobRecord | undefined {
    for (const job of this.jobs.values()) {
      const receipt = job.receipts.find((row) => row.requestId === requestId)
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) fail('conflict')
        return job
      }
    }
    return undefined
  }
  startJob(value: OrganizationAuditJobStart): Promise<OrganizationBatchJobDTO> {
    const isCurrent = value?.isCurrent
    let captured: Omit<OrganizationAuditJobStart, 'isCurrent'>
    try {
      if (
        !object(value) ||
        !exact(
          value,
          ['requestId', 'workspaceId', 'sessionIds', 'policy', 'isCurrent'],
          ['model', 'requestFingerprint', 'preview', 'expectedWorkspaceRevision'],
        ) ||
        !validOrganizationId(value.requestId) ||
        !validOrganizationId(value.workspaceId) ||
        !Array.isArray(value.sessionIds) ||
        !value.sessionIds.every(validOrganizationId) ||
        new Set(value.sessionIds).size !== value.sessionIds.length ||
        !validOrganizationBatchPolicy(value.policy) ||
        (Object.hasOwn(value, 'model') && !validOrganizationBatchModelChoice(value.model)) ||
        (Object.hasOwn(value, 'requestFingerprint') && !hash(value.requestFingerprint)) ||
        (Object.hasOwn(value, 'preview') && value.preview !== true) ||
        (Object.hasOwn(value, 'expectedWorkspaceRevision') &&
          (value.preview !== true || !validOrganizationId(value.expectedWorkspaceRevision))) ||
        typeof value.isCurrent !== 'function'
      )
        fail('invalid-request')
      captured = detached({
        requestId: value.requestId,
        workspaceId: value.workspaceId,
        sessionIds: [...value.sessionIds],
        policy: captureOrganizationBatchPolicy(value.policy),
        ...(value.model === undefined ? {} : { model: value.model }),
        ...(value.requestFingerprint === undefined ? {} : { requestFingerprint: value.requestFingerprint }),
        ...(value.preview === true ? { preview: true as const } : {}),
        ...(value.expectedWorkspaceRevision === undefined
          ? {}
          : { expectedWorkspaceRevision: value.expectedWorkspaceRevision }),
      })
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      // Idempotency binds the exact client intent, not a later roster/config snapshot.
      const fingerprint =
          captured.requestFingerprint ??
          organizationAuditFingerprint({
            action: 'batch-start',
            requestId: captured.requestId,
            workspaceId: captured.workspaceId,
            allowCreate: captured.policy.allowCreate,
            ...(captured.model === undefined ? {} : { model: captured.model }),
            ...(captured.preview === true ? { preview: true } : {}),
          }),
        previous = this.receipt(captured.requestId, fingerprint)
      if (previous) return safeJob(previous)
      if (this.jobs.size >= ORGANIZATION_BATCH_LIMITS.jobs) {
        await this.reclaimLocked(isCurrent, Number.MAX_SAFE_INTEGER, true)
        if (this.jobs.size >= ORGANIZATION_BATCH_LIMITS.jobs) fail('capacity')
      }
      const time = this.timestamp()
      return this.putJob(
        {
          schemaVersion: 1,
          jobId: randomUUID(),
          workspaceId: captured.workspaceId,
          revision: randomUUID(),
          state: captured.sessionIds.length ? 'running' : 'completed',
          startedAt: time,
          updatedAt: time,
          policy: captured.policy,
          model: captured.model ?? { route: 'session' },
          ...(captured.preview === true ? { preview: true as const, phase: 'preview' as const } : {}),
          ...(captured.expectedWorkspaceRevision === undefined
            ? {}
            : { expectedWorkspaceRevision: captured.expectedWorkspaceRevision }),
          items: captured.sessionIds.map((sessionId) => ({
            sessionId,
            status: 'pending',
            retryable: false,
            attempt: 0,
          })),
          usage: { attempts: 0, inputBytes: 0 },
          receipts: [{ requestId: captured.requestId, fingerprint }],
        },
        isCurrent,
      )
    })
  }
  updateJob(value: OrganizationAuditJobUpdate): Promise<OrganizationBatchJobDTO> {
    const isCurrent = value?.isCurrent
    let update: Omit<OrganizationAuditJobUpdate, 'isCurrent'>
    try {
      if (
        !object(value) ||
        !exact(value, ['jobId', 'isCurrent'], ['expectedRevision', 'items', 'usage', 'state', 'phase']) ||
        !validOrganizationId(value.jobId) ||
        typeof value.isCurrent !== 'function' ||
        (value.expectedRevision !== undefined && !uuid(value.expectedRevision)) ||
        (Object.hasOwn(value, 'phase') && value.phase !== 'applied') ||
        (value.items !== undefined && !Array.isArray(value.items))
      )
        fail('invalid-request')
      const { isCurrent: _check, ...rest } = value
      update = detached(rest)
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      const previous = this.jobs.get(update.jobId)
      if (!previous) fail('not-found')
      const applying =
        update.phase === 'applied' &&
        previous.preview === true &&
        previous.phase !== 'applied' &&
        previous.state === 'completed'
      if (
        (update.phase === 'applied' ? !applying : previous.state !== 'running') ||
        (update.expectedRevision !== undefined && update.expectedRevision !== previous.revision)
      )
        fail('conflict')
      const changes = new Map<string, OrganizationBatchStoredItem>()
      for (const item of update.items ?? []) {
        if (!object(item) || !validOrganizationId(item.sessionId) || changes.has(item.sessionId))
          fail('invalid-request')
        const prior = previous.items.find((row) => row.sessionId === item.sessionId)
        if (!prior) fail('not-found')
        const applyingProposal = applying && prior.status === 'proposed'
        if (applyingProposal && !['applied', 'skipped'].includes(item.status)) fail('conflict')
        if (!activeItem(prior) && !applyingProposal && canonical(prior) !== canonical(item)) fail('conflict')
        if (
          prior.proposal !== undefined &&
          (item.proposal === undefined || canonical(prior.proposal) !== canonical(item.proposal))
        )
          fail('conflict')
        const ranks: Readonly<Record<string, number>> = { pending: 0, reading: 1, prepared: 2, dispatching: 3 }
        if (activeItem(item) && (ranks[item.status] ?? 0) < (ranks[prior.status] ?? 0)) fail('conflict')
        if (
          item.attempt < prior.attempt ||
          (prior.requestId !== undefined && item.requestId !== prior.requestId) ||
          (item.inputBytes ?? 0) < (prior.inputBytes ?? 0)
        )
          fail('conflict')
        changes.set(item.sessionId, item)
      }
      const usage = update.usage ?? previous.usage
      if (
        !object(usage) ||
        !integer(usage.attempts) ||
        !integer(usage.inputBytes) ||
        usage.attempts < previous.usage.attempts ||
        usage.inputBytes < previous.usage.inputBytes
      )
        fail('invalid-request')
      const items = previous.items.map((item) => changes.get(item.sessionId) ?? item)
      const state = update.state ?? (items.some(activeItem) ? 'running' : 'completed')
      if (applying && (state !== 'completed' || items.some((item) => item.status === 'proposed'))) fail('conflict')
      return this.putJob(
        {
          ...previous,
          revision: randomUUID(),
          updatedAt: this.timestamp(previous.updatedAt),
          items,
          usage,
          state,
          ...(applying ? { phase: 'applied' as const } : {}),
        },
        isCurrent,
      )
    })
  }
  cancelJob(value: OrganizationBatchCancelRequest, isCurrent: () => boolean): Promise<OrganizationBatchJobDTO> {
    let request: OrganizationBatchCancelRequest
    try {
      const parsed = parseOrganizationBatchRequest(value)
      if (parsed.action !== 'batch-cancel') fail('invalid-request')
      request = parsed
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      const fingerprint = organizationAuditFingerprint(request),
        receipt = this.receipt(request.requestId, fingerprint)
      if (receipt) return safeJob(receipt)
      const previous = this.jobs.get(request.jobId)
      if (!previous || previous.workspaceId !== request.workspaceId) fail('not-found')
      const discardPreview = previous.preview === true && previous.phase !== 'applied' && previous.state === 'completed'
      if (previous.revision !== request.expectedRevision || (previous.state !== 'running' && !discardPreview))
        fail('conflict')
      if (previous.receipts.length >= ORGANIZATION_BATCH_LIMITS.attempts) fail('capacity')
      // Applied/unchanged/skipped facts survive cancellation. Unknown dispatch consumption is not retried.
      return this.putJob(
        {
          ...previous,
          state: 'cancelled',
          revision: randomUUID(),
          updatedAt: this.timestamp(previous.updatedAt),
          items: previous.items.map((item) =>
            !activeItem(item) && item.status !== 'proposed'
              ? item
              : item.status === 'dispatching' || item.status === 'prepared'
                ? { ...item, status: 'interrupted', stage: 'dispatch', code: 'unknown-dispatch', retryable: false }
                : { ...item, status: 'cancelled', stage: 'job', code: 'cancelled', retryable: false },
          ),
          receipts: [...previous.receipts, { requestId: request.requestId, fingerprint }],
        },
        isCurrent,
      )
    })
  }
  retryJob(value: OrganizationBatchRetryRequest, isCurrent: () => boolean): Promise<OrganizationBatchJobDTO> {
    let request: OrganizationBatchRetryRequest
    try {
      const parsed = parseOrganizationBatchRequest(value)
      if (parsed.action !== 'batch-retry') fail('invalid-request')
      request = parsed
    } catch {
      return Promise.reject(new OrganizationAuditError('invalid-request'))
    }
    return this.enqueue(async () => {
      this.current(isCurrent)
      const fingerprint = organizationAuditFingerprint(request),
        receipt = this.receipt(request.requestId, fingerprint)
      if (receipt) return safeJob(receipt)
      const previous = this.jobs.get(request.jobId)
      if (!previous || previous.workspaceId !== request.workspaceId) fail('not-found')
      if (
        previous.revision !== request.expectedRevision ||
        previous.state === 'running' ||
        previous.phase === 'applied'
      )
        fail('conflict')
      for (const sessionId of request.sessionIds) {
        const item = previous.items.find((row) => row.sessionId === sessionId)
        if (item?.status !== 'failed' || !item.retryable) fail('conflict')
      }
      if (this.jobs.size >= ORGANIZATION_BATCH_LIMITS.jobs) {
        await this.reclaimLocked(isCurrent, Number.MAX_SAFE_INTEGER, true)
        if (this.jobs.size >= ORGANIZATION_BATCH_LIMITS.jobs) fail('capacity')
      }
      const time = this.timestamp()
      const selected = new Set(request.sessionIds)
      const retriedItems: OrganizationBatchStoredItem[] = request.sessionIds.map((sessionId) => ({
        sessionId,
        status: 'pending',
        retryable: false,
        attempt: 0,
      }))
      const pendingById = new Map(retriedItems.map((item) => [item.sessionId, item]))
      const items =
        previous.preview === true
          ? previous.items.map((item) => (selected.has(item.sessionId) ? pendingById.get(item.sessionId)! : item))
          : retriedItems
      return this.putJob(
        {
          schemaVersion: 1,
          jobId: randomUUID(),
          workspaceId: previous.workspaceId,
          revision: randomUUID(),
          state: 'running',
          startedAt: time,
          updatedAt: time,
          policy: previous.policy,
          ...(previous.model === undefined ? {} : { model: { ...previous.model } }),
          retryOf: previous.jobId,
          ...(previous.preview === true ? { preview: true as const, phase: 'preview' as const } : {}),
          ...(previous.expectedWorkspaceRevision === undefined
            ? {}
            : { expectedWorkspaceRevision: previous.expectedWorkspaceRevision }),
          items,
          usage: previous.preview === true ? previous.usage : { attempts: 0, inputBytes: 0 },
          receipts: [{ requestId: request.requestId, fingerprint }],
        },
        isCurrent,
      )
    })
  }
  /**
   * Retention-only reclaim. Unknown consumption and prepared work are always
   * retained; the store is otherwise append-only between explicit calls.
   */
  prune(
    before: number,
    isCurrent: () => boolean = () => true,
  ): Promise<{ readonly requests: number; readonly jobs: number }> {
    if (!integer(before)) return Promise.reject(new OrganizationAuditError('invalid-request'))
    return this.enqueue(() => this.reclaimLocked(isCurrent, before, false))
  }
  /**
   * Production reclaim: drop expired terminal records, and — when a table is at
   * its cap — the oldest settled ones. Without this, a long-lived profile would
   * permanently exhaust the audit budget and stop title/classification work.
   */
  reclaim(isCurrent: () => boolean = () => true): Promise<{ readonly requests: number; readonly jobs: number }> {
    return this.enqueue(() => this.reclaimLocked(isCurrent, Number.MAX_SAFE_INTEGER, true))
  }
  /** Runs inside the queue, so callers already hold the serialization slot. */
  private async reclaimLocked(
    isCurrent: () => boolean,
    before: number,
    force: boolean,
  ): Promise<{ readonly requests: number; readonly jobs: number }> {
    this.current(isCurrent)
    let requests = 0,
      jobs = 0
    const linkedActiveRequests = new Set(
      [...this.jobs.values()].flatMap((job) =>
        job.items.flatMap((item) =>
          item.requestId !== undefined && (activeItem(item) || item.status === 'interrupted') ? [item.requestId] : [],
        ),
      ),
    )
    const requestFloor = force ? Math.floor(ORGANIZATION_BATCH_LIMITS.requests * AUDIT_RECLAIM_TARGET) : 0
    const jobFloor = force ? Math.floor(ORGANIZATION_BATCH_LIMITS.jobs * AUDIT_RECLAIM_TARGET) : 0
    const requestCandidates = [...this.requests.values()]
      .filter(
        (record) =>
          record.state !== 'prepared' &&
          record.state !== 'interrupted' &&
          !linkedActiveRequests.has(record.id) &&
          (force || record.updatedAt < before),
      )
      .sort((left, right) => left.updatedAt - right.updatedAt)
    for (const record of requestCandidates) {
      if (this.requests.size <= requestFloor) break
      this.available()
      this.current(isCurrent)
      await this.io(() => this.unit.deleteRecord('requests', organizationAuditRecordKey(record.id)))
      this.requests.delete(record.id)
      requests++
    }
    const supersededPreviews = new Set<string>()
    for (const child of this.jobs.values()) {
      if (child.retryOf === undefined) continue
      const parent = this.jobs.get(child.retryOf)
      if (!parent || !inheritsPreview(parent, child)) continue
      // Malformed cycles must never make every saved preview appear superseded.
      const seen = new Set<string>()
      let ancestor: OrganizationBatchJobRecord | undefined = child
      while (ancestor && !seen.has(ancestor.jobId)) {
        seen.add(ancestor.jobId)
        ancestor = ancestor.retryOf === undefined ? undefined : this.jobs.get(ancestor.retryOf)
      }
      if (ancestor === undefined) supersededPreviews.add(parent.jobId)
    }
    const jobCandidates = [...this.jobs.values()]
      .filter(
        (job) =>
          job.state !== 'running' &&
          !(
            job.preview === true &&
            job.phase !== 'applied' &&
            job.state !== 'cancelled' &&
            !supersededPreviews.has(job.jobId)
          ) &&
          !job.items.some((item) => item.status === 'interrupted') &&
          (force || job.updatedAt < before),
      )
      .sort((left, right) => left.updatedAt - right.updatedAt)
    for (const job of jobCandidates) {
      if (this.jobs.size <= jobFloor) break
      this.available()
      this.current(isCurrent)
      await this.io(() => this.unit.deleteRecord('jobs', organizationAuditRecordKey(job.jobId)))
      this.jobs.delete(job.jobId)
      jobs++
    }
    return Object.freeze({ requests, jobs })
  }
  drain(): Promise<void> {
    return this.queue
  }
  /** Withdraw routes first. Blocks NEW/queued writes immediately, drains already-started IO, then closes once. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.closed = true
    this.disposal = this.queue.then(async () => {
      await this.io(() => this.unit.close())
    })
    return this.disposal
  }
}
