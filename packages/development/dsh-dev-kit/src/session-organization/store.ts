import { createHash, randomUUID } from 'node:crypto'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type {
  OrganizationPreviewApplyInput,
  OrganizationPreviewApplyResult,
  OrganizationPreviewAppliedItem,
  OrganizationPreviewProposal,
  OrganizationPreviewSkippedItem,
} from './preview-types.js'
import {
  ORGANIZATION_LIMITS,
  normalizedTaskSetName,
  taskSetNameKey,
  validOrganizationId,
  validTaskSetDraft,
  validWorkspaceDefaults,
  type AutomaticAssignmentInput,
  type AutomaticAssignmentResult,
  type OrganizationErrorCode,
  type OrganizationFence,
  type OrganizationMutation,
  type OrganizationSnapshot,
  type SessionAssignment,
  type TaskSet,
  type TaskSetDraft,
} from './types.js'
import { isUngroupedScope } from './ungrouped.js'

const TABLE = 'workspaces'
const TAIL_LIMIT = 128
const auditActions: ReadonlySet<string> = new Set([
  'create',
  'update',
  'delete',
  'reorder',
  'move',
  'unlock',
  'order-session',
  'set-workspace-classification',
  'set-defaults',
  'ensure',
  'assign',
])
export class OrganizationError extends Error {
  constructor(readonly code: OrganizationErrorCode) {
    super(code)
  }
}
function fail(code: OrganizationErrorCode): never {
  throw new OrganizationError(code)
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}
function integer(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}
function id(value: unknown): string {
  if (!validOrganizationId(value)) fail('invalid-request')
  return value
}
function nullableId(value: unknown): string | null {
  return value === null ? null : id(value)
}
function counter(value: unknown): number {
  if (!integer(value)) fail('invalid-request')
  return value
}
function increment(value: number): number {
  if (value >= Number.MAX_SAFE_INTEGER) fail('capacity')
  return value + 1
}
/** Every key a TaskSetDraft may carry on the wire; unknown keys are rejected, not ignored. */
const DRAFT_KEYS: readonly string[] = ['name', 'description', 'prompt', 'agentPreset']
function draftOf(value: unknown): TaskSetDraft {
  if (!object(value)) fail('invalid-request')
  const raw = value as Record<string, unknown>
  if (!Object.keys(raw).every((key) => DRAFT_KEYS.includes(key))) fail('invalid-request')
  if (Object.hasOwn(raw, 'prompt') && typeof raw.prompt !== 'string') fail('invalid-request')
  if (Object.hasOwn(raw, 'agentPreset') && typeof raw.agentPreset !== 'string') fail('invalid-request')
  // A blank field means "not configured", so clearing it removes the key instead of
  // storing whitespace that would shadow the Workspace default.
  const prompt = typeof raw.prompt === 'string' && raw.prompt.trim() !== '' ? raw.prompt : undefined
  const agentPreset = typeof raw.agentPreset === 'string' && raw.agentPreset !== '' ? raw.agentPreset : undefined
  const draft: TaskSetDraft = {
    name: raw.name as string,
    description: raw.description as string,
    ...(prompt === undefined ? {} : { prompt }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
  if (!validTaskSetDraft(draft)) fail('invalid-request')
  return { ...draft, name: normalizedTaskSetName(draft.name), description: draft.description.trim() }
}
/** Optional entry fields exist only while configured; JSON never stores an `undefined` key. */
function entryFields(value: { readonly prompt?: string; readonly agentPreset?: string }): {
  readonly prompt?: string
  readonly agentPreset?: string
} {
  return {
    ...(value.prompt === undefined ? {} : { prompt: value.prompt }),
    ...(value.agentPreset === undefined ? {} : { agentPreset: value.agentPreset }),
  }
}
/** Canonical, detached, strict union input shared by direct callers and the HTTP boundary. */
export function parseOrganizationMutation(value: unknown): OrganizationMutation {
  if (!object(value)) fail('invalid-request')
  const requestId = id(value.requestId),
    workspaceId = id(value.workspaceId)
  const base = { requestId, workspaceId }
  const fields = (...keys: string[]) => {
    if (!exact(value, ['requestId', 'workspaceId', 'action', ...keys])) fail('invalid-request')
  }
  switch (value.action) {
    case 'reserve-category':
      fields('taskSetId')
      return { ...base, action: 'reserve-category', taskSetId: id(value.taskSetId) }
    case 'set-workspace-classification':
      fields('enabled', 'expectedRevision')
      if (typeof value.enabled !== 'boolean') fail('invalid-request')
      return {
        ...base,
        action: 'set-workspace-classification',
        enabled: value.enabled,
        expectedRevision: id(value.expectedRevision),
      }
    case 'create':
      fields('draft', 'expectedRosterRevision')
      return {
        ...base,
        action: 'create',
        draft: draftOf(value.draft),
        expectedRosterRevision: counter(value.expectedRosterRevision),
      }
    case 'update': {
      const revised = Object.hasOwn(value, 'expectedRevision')
      fields('taskSetId', 'draft', 'expectedRosterRevision', ...(revised ? ['expectedRevision'] : []))
      return {
        ...base,
        action: 'update',
        taskSetId: id(value.taskSetId),
        draft: draftOf(value.draft),
        expectedRosterRevision: counter(value.expectedRosterRevision),
        ...(revised ? { expectedRevision: id(value.expectedRevision) } : {}),
      }
    }
    case 'delete':
      fields('taskSetId', 'expectedRosterRevision')
      return {
        ...base,
        action: 'delete',
        taskSetId: id(value.taskSetId),
        expectedRosterRevision: counter(value.expectedRosterRevision),
      }
    case 'reorder': {
      fields('taskSetIds', 'expectedRosterRevision')
      if (!Array.isArray(value.taskSetIds) || value.taskSetIds.length > ORGANIZATION_LIMITS.taskSets)
        fail('invalid-request')
      const taskSetIds = value.taskSetIds.map(id)
      if (new Set(taskSetIds).size !== taskSetIds.length) fail('invalid-request')
      return { ...base, action: 'reorder', taskSetIds, expectedRosterRevision: counter(value.expectedRosterRevision) }
    }
    case 'move': {
      // The anchor is optional so older callers keep the exact shape they sent before.
      const anchored = exact(value, [
        'requestId',
        'workspaceId',
        'action',
        'sessionId',
        'taskSetId',
        'expectedAssignmentRevision',
        'beforeSessionId',
      ])
      if (!anchored) fields('sessionId', 'taskSetId', 'expectedAssignmentRevision')
      return {
        ...base,
        action: 'move',
        sessionId: id(value.sessionId),
        taskSetId: nullableId(value.taskSetId),
        expectedAssignmentRevision: counter(value.expectedAssignmentRevision),
        ...(anchored ? { beforeSessionId: nullableId(value.beforeSessionId) } : {}),
      }
    }
    case 'unlock':
      fields('sessionId', 'expectedAssignmentRevision')
      return {
        ...base,
        action: 'unlock',
        sessionId: id(value.sessionId),
        expectedAssignmentRevision: counter(value.expectedAssignmentRevision),
      }
    case 'order-session':
      fields('sessionId', 'beforeSessionId', 'expectedRevision')
      return {
        ...base,
        action: 'order-session',
        sessionId: id(value.sessionId),
        beforeSessionId: nullableId(value.beforeSessionId),
        expectedRevision: id(value.expectedRevision),
      }
    case 'set-defaults': {
      fields('defaults', 'expectedRevision')
      if (!validWorkspaceDefaults(value.defaults)) fail('invalid-request')
      const defaults = value.defaults
      const prompt = typeof defaults.prompt === 'string' && defaults.prompt.trim() !== '' ? defaults.prompt : undefined
      return {
        ...base,
        action: 'set-defaults',
        defaults: {
          ...(prompt === undefined ? {} : { prompt }),
          ...(defaults.agentPreset === undefined ? {} : { agentPreset: defaults.agentPreset }),
        },
        expectedRevision: id(value.expectedRevision),
      }
    }
    default:
      return fail('invalid-request')
  }
}
const previewHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function previewText(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    // oxlint-disable-next-line no-control-regex -- Reject generated control/deceptive text and unpaired surrogates.
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uD800-\uDFFF\uFEFF]/u.test(
      value,
    )
  )
}
/** Validate and detach before enqueueing: queued callers cannot change the accepted intent. */
function previewInput(value: unknown): OrganizationPreviewApplyInput {
  if (
    !object(value) ||
    !exact(value, ['requestId', 'workspaceId', 'expectedRevision', 'proposals', 'allowCreate', 'isCurrent']) ||
    typeof value.allowCreate !== 'boolean' ||
    typeof value.isCurrent !== 'function' ||
    !Array.isArray(value.proposals) ||
    value.proposals.length > ORGANIZATION_LIMITS.assignments
  )
    fail('invalid-request')
  const requestId = id(value.requestId),
    workspaceId = id(value.workspaceId),
    expectedRevision = id(value.expectedRevision),
    sessions = new Set<string>()
  const proposals: OrganizationPreviewProposal[] = Array.from(value.proposals, (proposal: unknown) => {
    if (
      !object(proposal) ||
      !exact(proposal, ['sessionId', 'decision', 'reason', 'inputSeq', 'fence', 'inputFingerprint']) ||
      !previewText(proposal.reason, ORGANIZATION_LIMITS.reason) ||
      !previewHash(proposal.inputFingerprint) ||
      !object(proposal.fence) ||
      !exact(proposal.fence, ['assignmentRevision', 'rosterRevision', 'assignmentIntent', 'rosterIntent']) ||
      !Object.values(proposal.fence).every(integer) ||
      !object(proposal.decision)
    )
      fail('invalid-request')
    const sessionId = id(proposal.sessionId),
      inputSeq = counter(proposal.inputSeq)
    if (sessions.has(sessionId)) fail('invalid-request')
    sessions.add(sessionId)
    let decision: OrganizationPreviewProposal['decision']
    if (proposal.decision.kind === 'existing') {
      if (!exact(proposal.decision, ['kind', 'id'])) fail('invalid-request')
      decision = { kind: 'existing', id: id(proposal.decision.id) }
    } else if (proposal.decision.kind === 'create') {
      if (
        !value.allowCreate ||
        !exact(proposal.decision, ['kind', 'name', 'description']) ||
        !previewText(proposal.decision.name, ORGANIZATION_LIMITS.name) ||
        !previewText(proposal.decision.description, ORGANIZATION_LIMITS.description)
      )
        fail('invalid-request')
      decision = {
        kind: 'create',
        ...draftOf({ name: proposal.decision.name, description: proposal.decision.description }),
      }
    } else fail('invalid-request')
    return {
      sessionId,
      decision,
      reason: proposal.reason,
      inputSeq,
      fence: {
        assignmentRevision: counter(proposal.fence.assignmentRevision),
        rosterRevision: counter(proposal.fence.rosterRevision),
        assignmentIntent: counter(proposal.fence.assignmentIntent),
        rosterIntent: counter(proposal.fence.rosterIntent),
      },
      inputFingerprint: proposal.inputFingerprint,
    }
  })
  const input = {
    requestId,
    workspaceId,
    expectedRevision,
    proposals,
    allowCreate: value.allowCreate,
    isCurrent: value.isCurrent as () => boolean,
  }
  return input
}
interface AuditEntry {
  readonly action: string
  readonly source: 'manual' | 'automatic'
  readonly id: string
  readonly time: number
}
interface Receipt {
  readonly requestId: string
  readonly fingerprint: string
}
interface ApplyReceipt extends Receipt {
  readonly applied: readonly OrganizationPreviewAppliedItem[]
  readonly skipped: readonly OrganizationPreviewSkippedItem[]
}
export interface WorkspaceRecord extends OrganizationSnapshot {
  readonly audit: readonly AuditEntry[]
  readonly idempotencyTail: readonly Receipt[]
  /** Never evicted: capacity refuses a new apply rather than forgetting accepted work. */
  readonly applyReceipts?: readonly ApplyReceipt[]
}
function validApplyReceipt(value: unknown): value is ApplyReceipt {
  if (
    !object(value) ||
    !exact(value, ['requestId', 'fingerprint', 'applied', 'skipped']) ||
    !validOrganizationId(value.requestId) ||
    !previewHash(value.fingerprint) ||
    !Array.isArray(value.applied) ||
    !Array.isArray(value.skipped) ||
    value.applied.length + value.skipped.length > ORGANIZATION_LIMITS.assignments
  )
    return false
  const sessions = new Set<string>()
  for (const item of value.applied) {
    if (
      !object(item) ||
      !exact(item, ['sessionId', 'taskSetId', 'taskSetName']) ||
      !validOrganizationId(item.sessionId) ||
      sessions.has(item.sessionId) ||
      !validOrganizationId(item.taskSetId) ||
      !validTaskSetDraft({ name: item.taskSetName, description: '' })
    )
      return false
    // Historical target ids/names intentionally need not exist in the current roster.
    sessions.add(item.sessionId)
  }
  for (const item of value.skipped) {
    if (
      !object(item) ||
      !exact(item, ['sessionId', 'reason']) ||
      !validOrganizationId(item.sessionId) ||
      sessions.has(item.sessionId) ||
      (item.reason !== 'locked' && item.reason !== 'stale' && item.reason !== 'missing-task-set')
    )
      return false
    sessions.add(item.sessionId)
  }
  return true
}
interface Entry {
  readonly record: WorkspaceRecord
  readonly snapshot: OrganizationSnapshot
  readonly assignments: ReadonlyMap<string, SessionAssignment>
  readonly taskSets: ReadonlyMap<string, TaskSet>
}
/** Per-record KV keys are path segments, whereas native workspace ids are opaque. */
export function organizationRecordKey(workspaceId: string): string {
  return Buffer.from(id(workspaceId), 'utf8').toString('base64url')
}
function fingerprint(operation: OrganizationMutation): string {
  return createHash('sha256').update(JSON.stringify(operation)).digest('hex')
}
/**
 * Forward-tolerant read of a stored record.
 *
 * A key this version does not know is ignored rather than treated as corruption: without
 * that, a record written by a newer Host bricks the whole organization feature on
 * downgrade instead of losing only the unknown fields. Known keys are still validated
 * individually, so a known key with an unusable value stays corruption. Wire input stays
 * exact — this tolerance is only for records this package itself wrote earlier.
 */
function validRecord(value: unknown, key: string): value is WorkspaceRecord {
  if (!object(value)) return false
  if (
    value.schemaVersion !== 1 ||
    !validOrganizationId(value.workspaceId) ||
    organizationRecordKey(value.workspaceId) !== key ||
    !validOrganizationId(value.revision) ||
    (Object.hasOwn(value, 'classificationEnabled') && typeof value.classificationEnabled !== 'boolean') ||
    (Object.hasOwn(value, 'defaults') && !validWorkspaceDefaults(value.defaults)) ||
    !integer(value.rosterRevision)
  )
    return false
  if (
    !Array.isArray(value.taskSets) ||
    value.taskSets.length > ORGANIZATION_LIMITS.taskSets ||
    !Array.isArray(value.assignments) ||
    value.assignments.length > ORGANIZATION_LIMITS.assignments ||
    !Array.isArray(value.sessionOrder) ||
    value.sessionOrder.length > ORGANIZATION_LIMITS.assignments
  )
    return false
  const groupIds = new Set<string>(),
    names = new Set<string>(),
    sessions = new Set<string>()
  for (const item of value.taskSets) {
    if (
      !object(item) ||
      !validOrganizationId(item.id) ||
      !validTaskSetDraft({
        name: item.name,
        description: item.description,
        ...(Object.hasOwn(item, 'prompt') ? { prompt: item.prompt } : {}),
        ...(Object.hasOwn(item, 'agentPreset') ? { agentPreset: item.agentPreset } : {}),
      }) ||
      !integer(item.createdAt) ||
      !integer(item.updatedAt) ||
      item.updatedAt < item.createdAt ||
      groupIds.has(item.id) ||
      names.has(taskSetNameKey(String(item.name)))
    )
      return false
    groupIds.add(item.id)
    names.add(taskSetNameKey(String(item.name)))
  }
  for (const row of value.assignments) {
    if (
      !object(row) ||
      !exact(row, [
        'workspaceId',
        'sessionId',
        'taskSetId',
        'source',
        'locked',
        'reason',
        'revision',
        'updatedAt',
        ...(Object.hasOwn(row, 'inputSeq') ? ['inputSeq'] : []),
      ]) ||
      row.workspaceId !== value.workspaceId ||
      !validOrganizationId(row.sessionId) ||
      sessions.has(row.sessionId) ||
      (row.taskSetId !== null && (!validOrganizationId(row.taskSetId) || !groupIds.has(row.taskSetId))) ||
      (row.source !== 'manual' && row.source !== 'automatic') ||
      typeof row.locked !== 'boolean' ||
      typeof row.reason !== 'string' ||
      row.reason.length > ORGANIZATION_LIMITS.reason ||
      row.reason.includes('\0') ||
      !integer(row.revision) ||
      row.revision === 0 ||
      !integer(row.updatedAt) ||
      (Object.hasOwn(row, 'inputSeq') && !integer(row.inputSeq))
    )
      return false
    sessions.add(row.sessionId)
  }
  if (
    !value.sessionOrder.every(validOrganizationId) ||
    new Set(value.sessionOrder).size !== value.sessionOrder.length ||
    new Set([...sessions, ...value.sessionOrder]).size > ORGANIZATION_LIMITS.assignments
  )
    return false
  if (
    !Array.isArray(value.audit) ||
    value.audit.length > TAIL_LIMIT ||
    !value.audit.every(
      (row) =>
        object(row) &&
        exact(row, ['action', 'source', 'id', 'time']) &&
        typeof row.action === 'string' &&
        auditActions.has(row.action) &&
        (row.source === 'manual' || row.source === 'automatic') &&
        validOrganizationId(row.id) &&
        integer(row.time),
    )
  )
    return false
  if (
    !Array.isArray(value.idempotencyTail) ||
    value.idempotencyTail.length > TAIL_LIMIT ||
    !value.idempotencyTail.every(
      (row) =>
        object(row) &&
        exact(row, ['requestId', 'fingerprint']) &&
        validOrganizationId(row.requestId) &&
        typeof row.fingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(row.fingerprint),
    ) ||
    new Set(value.idempotencyTail.map((row) => row.requestId)).size !== value.idempotencyTail.length
  )
    return false
  if (
    Object.hasOwn(value, 'applyReceipts') &&
    (!Array.isArray(value.applyReceipts) ||
      !Array.from(value.applyReceipts).every(validApplyReceipt) ||
      new Set(value.applyReceipts.map((row) => row.requestId)).size !== value.applyReceipts.length)
  )
    return false
  return Buffer.byteLength(JSON.stringify(value)) <= ORGANIZATION_LIMITS.snapshotBytes
}
function materialize(record: WorkspaceRecord): Entry {
  const taskSets = Object.freeze(record.taskSets.map((row) => Object.freeze({ ...row })))
  const assignments = Object.freeze(record.assignments.map((row) => Object.freeze({ ...row })))
  const sessionOrder = Object.freeze([...record.sessionOrder])
  const snapshot: OrganizationSnapshot = Object.freeze({
    schemaVersion: 1,
    workspaceId: record.workspaceId,
    classificationEnabled: record.classificationEnabled !== false,
    revision: record.revision,
    rosterRevision: record.rosterRevision,
    taskSets,
    assignments,
    sessionOrder,
    ...(record.defaults === undefined ? {} : { defaults: Object.freeze({ ...record.defaults }) }),
  })
  const durable = Object.freeze({
    ...snapshot,
    audit: Object.freeze(record.audit.map((row) => Object.freeze({ ...row }))),
    idempotencyTail: Object.freeze(record.idempotencyTail.map((row) => Object.freeze({ ...row }))),
    ...(record.applyReceipts === undefined
      ? {}
      : {
          applyReceipts: Object.freeze(
            record.applyReceipts.map((row) =>
              Object.freeze({
                ...row,
                applied: Object.freeze(row.applied.map((item) => Object.freeze({ ...item }))),
                skipped: Object.freeze(row.skipped.map((item) => Object.freeze({ ...item }))),
              }),
            ),
          ),
        }),
  })
  return {
    record: durable,
    snapshot,
    assignments: new Map(assignments.map((row) => [row.sessionId, row])),
    taskSets: new Map(taskSets.map((row) => [row.id, row])),
  }
}
export interface OrganizationStoreOptions {
  readonly now?: () => number
  readonly mintId?: () => string
  readonly onChange?: (snapshot: OrganizationSnapshot) => void
}
/**
 * One owner and one serial write chain per unit: read latest -> fence -> transform
 * -> durable single-record put -> publish, all inside that chain. No history reads.
 * A put's start is the acceptance point for automatic work: later manual intent is
 * a subsequent action, never a promise to undo in-flight durable IO.
 */
export class OrganizationStore {
  private readonly entries = new Map<string, Entry>()
  private readonly assignmentIntents = new Map<string, Map<string, number>>()
  private readonly rosterIntents = new Map<string, number>()
  private writes: Promise<void> = Promise.resolve()
  private loading: Promise<void> | undefined
  private loaded = false
  private failed = false
  private closing = false
  private closed: Promise<void> | undefined
  private readonly now: () => number
  private readonly mintId: () => string
  constructor(
    private readonly unit: KvUnit,
    private readonly options: OrganizationStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.mintId = options.mintId ?? randomUUID
  }
  load(): Promise<void> {
    if (this.closing || this.failed) return Promise.reject(new OrganizationError('unavailable'))
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        const data = await this.unit.loadAll()
        if (!object(data.tables) || !object(data.tables[TABLE])) fail('unavailable')
        const next = new Map<string, Entry>()
        for (const [key, candidate] of Object.entries(data.tables[TABLE])) {
          if (!validRecord(candidate, key)) fail('unavailable')
          next.set(candidate.workspaceId, materialize(candidate))
        }
        for (const [workspaceId, entry] of next) this.entries.set(workspaceId, entry)
        this.loaded = true
      } catch {
        this.failed = true
        fail('unavailable')
      }
    })()
    return this.loading
  }
  private readable(): void {
    if (!this.loaded || this.failed) fail('unavailable')
  }
  private current(workspaceId: string): Entry {
    this.readable()
    id(workspaceId)
    let entry = this.entries.get(workspaceId)
    if (!entry) {
      entry = materialize({
        schemaVersion: 1,
        workspaceId,
        // A real Workspace keeps the legacy on-by-default preference. The reserved
        // ungrouped bucket has no filing intent behind it, so its categories start off
        // and only an explicit switch writes `true`.
        classificationEnabled: !isUngroupedScope(workspaceId),
        revision: id(this.mintId()),
        rosterRevision: 0,
        taskSets: [],
        assignments: [],
        sessionOrder: [],
        audit: [],
        idempotencyTail: [],
      })
      this.entries.set(workspaceId, entry)
    }
    return entry
  }
  snapshot(workspaceId: string): OrganizationSnapshot {
    return this.current(workspaceId).snapshot
  }
  /** Read committed preview evidence without revalidating the Session's later input. */
  previewApplyResult(workspaceId: string, requestId: string): OrganizationPreviewApplyResult | undefined {
    id(workspaceId)
    id(requestId)
    this.readable()
    const entry = this.entries.get(workspaceId)
    const receipt = entry?.record.applyReceipts?.find((row) => row.requestId === requestId)
    return entry && receipt
      ? { snapshot: entry.snapshot, applied: receipt.applied, skipped: receipt.skipped }
      : undefined
  }
  assignment(workspaceId: string, sessionId: string): SessionAssignment | undefined {
    id(sessionId)
    return this.current(workspaceId).assignments.get(sessionId)
  }
  captureFence(workspaceId: string, sessionId: string): OrganizationFence {
    const entry = this.current(workspaceId)
    id(sessionId)
    return {
      assignmentRevision: entry.assignments.get(sessionId)?.revision ?? 0,
      rosterRevision: entry.record.rosterRevision,
      assignmentIntent: this.assignmentIntents.get(workspaceId)?.get(sessionId) ?? 0,
      rosterIntent: this.rosterIntents.get(workspaceId) ?? 0,
    }
  }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing || !this.loaded || this.failed) return Promise.reject(new OrganizationError('unavailable'))
    const pending = this.writes.then(() => {
      this.readable()
      return operation()
    })
    this.writes = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  private timestamp(): number {
    const at = this.now()
    if (!integer(at)) fail('unavailable')
    return at
  }
  private async save(
    current: Entry,
    next: WorkspaceRecord,
    audit: AuditEntry,
    receipt?: Receipt,
    beforePut?: () => void,
  ): Promise<OrganizationSnapshot> {
    const record: WorkspaceRecord = {
      ...next,
      revision: id(this.mintId()),
      audit: [...current.record.audit, audit].slice(-TAIL_LIMIT),
      idempotencyTail: receipt
        ? [...current.record.idempotencyTail, receipt].slice(-TAIL_LIMIT)
        : current.record.idempotencyTail,
    }
    if (record.revision === current.record.revision) fail('unavailable')
    if (Buffer.byteLength(JSON.stringify(record)) > ORGANIZATION_LIMITS.snapshotBytes) fail('capacity')
    const entry = materialize(record)
    // No await follows this final acceptance check before putRecord starts.
    beforePut?.()
    try {
      await this.unit.putRecord(TABLE, organizationRecordKey(record.workspaceId), entry.record)
    } catch (error) {
      if (
        object(error) &&
        (error.code === 'unknown-state' || error.code === 'closed' || error.code === 'malformed-medium')
      )
        this.failed = true
      fail('unavailable')
    }
    this.entries.set(record.workspaceId, entry)
    // Observer failure cannot turn an already durable write into a rejected mutation.
    try {
      this.options.onChange?.(entry.snapshot)
    } catch {
      /* owner observes separately */
    }
    return entry.snapshot
  }
  private group(entry: Entry, taskSetId: string): TaskSet {
    return entry.taskSets.get(taskSetId) ?? fail('not-found')
  }
  private uniqueName(entry: Entry, draft: TaskSetDraft, except?: string): void {
    if (
      entry.record.taskSets.some((row) => row.id !== except && taskSetNameKey(row.name) === taskSetNameKey(draft.name))
    )
      fail('name-exists')
  }
  private newGroup(entry: Entry, draft: TaskSetDraft, at: number): TaskSet {
    if (entry.taskSets.size >= ORGANIZATION_LIMITS.taskSets) fail('capacity')
    const taskSetId = id(this.mintId())
    if (entry.taskSets.has(taskSetId)) fail('unavailable')
    // `draftOf` already dropped unconfigured entry fields, so the spread stores no key.
    return { id: taskSetId, ...draft, createdAt: at, updatedAt: at }
  }
  private row(entry: Entry, sessionId: string, changes: Partial<SessionAssignment>, at: number): SessionAssignment {
    const previous = entry.assignments.get(sessionId)
    if (
      !previous &&
      new Set([...entry.assignments.keys(), ...entry.record.sessionOrder, sessionId]).size >
        ORGANIZATION_LIMITS.assignments
    )
      fail('capacity')
    return {
      workspaceId: entry.record.workspaceId,
      sessionId,
      taskSetId: null,
      source: 'manual',
      locked: false,
      reason: '',
      ...previous,
      ...changes,
      revision: increment(previous?.revision ?? 0),
      updatedAt: at,
    }
  }
  private replaceRow(entry: Entry, row: SessionAssignment): WorkspaceRecord {
    return {
      ...entry.record,
      assignments: entry.assignments.has(row.sessionId)
        ? entry.record.assignments.map((item) => (item.sessionId === row.sessionId ? row : item))
        : [...entry.record.assignments, row],
    }
  }
  mutate(candidate: OrganizationMutation, isCurrent?: () => boolean): Promise<OrganizationSnapshot> {
    // Basic validation is synchronous; valid manual intent invalidates old automatic
    // acceptance even when a later revision check or durable write fails.
    const operation = parseOrganizationMutation(candidate)
    if (this.closing || !this.loaded || this.failed) return Promise.reject(new OrganizationError('unavailable'))
    const classificationOperation =
      operation.action !== 'order-session' &&
      operation.action !== 'set-workspace-classification' &&
      operation.action !== 'set-defaults'
    const admitted = this.current(operation.workspaceId)
    if (classificationOperation && admitted.snapshot.classificationEnabled === false)
      return Promise.reject(new OrganizationError('unavailable'))
    if (operation.action === 'set-workspace-classification') {
      // A real toggle invalidates in-flight classification synchronously, without
      // treating a no-op or an idempotent replay as a new roster edit.
      if (
        operation.expectedRevision === admitted.record.revision &&
        operation.enabled !== admitted.snapshot.classificationEnabled &&
        !admitted.record.idempotencyTail.some((row) => row.requestId === operation.requestId)
      )
        this.rosterIntents.set(operation.workspaceId, increment(this.rosterIntents.get(operation.workspaceId) ?? 0))
    } else if (operation.action === 'move' || operation.action === 'unlock') {
      let intents = this.assignmentIntents.get(operation.workspaceId)
      if (!intents) {
        intents = new Map()
        this.assignmentIntents.set(operation.workspaceId, intents)
      }
      intents.set(operation.sessionId, increment(intents.get(operation.sessionId) ?? 0))
    } else if (operation.action !== 'order-session' && operation.action !== 'set-defaults') {
      this.rosterIntents.set(operation.workspaceId, increment(this.rosterIntents.get(operation.workspaceId) ?? 0))
    }
    return this.enqueue(async () => {
      const entry = this.current(operation.workspaceId),
        hash = fingerprint(operation)
      if (classificationOperation && entry.snapshot.classificationEnabled === false) fail('unavailable')
      // Idempotent replay answers from the accepted record before any scope fence:
      // a retried request must return its own previous result, not `not-found`
      // merely because the Session left the workspace afterwards.
      const replay = entry.record.idempotencyTail.find((row) => row.requestId === operation.requestId)
      if (replay) {
        if (replay.fingerprint !== hash) fail('conflict')
        return entry.snapshot
      }
      if (isCurrent && !isCurrent()) fail('not-found')
      const at = this.timestamp()
      let next = entry.record
      if ('expectedRosterRevision' in operation && entry.record.rosterRevision !== operation.expectedRosterRevision)
        fail('conflict')
      switch (operation.action) {
        case 'set-workspace-classification':
          if (operation.expectedRevision !== next.revision) fail('conflict')
          next = { ...next, classificationEnabled: operation.enabled }
          break
        case 'create': {
          this.uniqueName(entry, operation.draft)
          next = { ...next, taskSets: [...next.taskSets, this.newGroup(entry, operation.draft, at)] }
          break
        }
        case 'update':
          if (operation.expectedRevision !== undefined && operation.expectedRevision !== entry.record.revision)
            fail('conflict')
          this.group(entry, operation.taskSetId)
          this.uniqueName(entry, operation.draft, operation.taskSetId)
          next = {
            ...next,
            taskSets: next.taskSets.map((row) => {
              if (row.id !== operation.taskSetId) return row
              const updated: TaskSet = {
                id: row.id,
                name: operation.draft.name,
                description: operation.draft.description,
                createdAt: row.createdAt,
                updatedAt: Math.max(row.updatedAt, at),
                ...entryFields(operation.draft),
              }
              const unchanged =
                row.name === updated.name &&
                row.description === updated.description &&
                row.prompt === updated.prompt &&
                row.agentPreset === updated.agentPreset
              // A cleared entry field removes the key, so an unchanged save writes nothing.
              return unchanged ? row : updated
            }),
          }
          break
        case 'delete':
          this.group(entry, operation.taskSetId)
          next = {
            ...next,
            taskSets: next.taskSets.filter((row) => row.id !== operation.taskSetId),
            assignments: next.assignments.map((row) =>
              row.taskSetId === operation.taskSetId
                ? this.row(entry, row.sessionId, { taskSetId: null, source: 'manual', locked: false, reason: '' }, at)
                : row,
            ),
          }
          break
        case 'reorder':
          if (operation.taskSetIds.length !== next.taskSets.length) fail('invalid-request')
          next = { ...next, taskSets: operation.taskSetIds.map((taskSetId) => this.group(entry, taskSetId)) }
          break
        case 'move':
        case 'unlock': {
          if ((entry.assignments.get(operation.sessionId)?.revision ?? 0) !== operation.expectedAssignmentRevision)
            fail('conflict')
          if (operation.action === 'move' && operation.taskSetId !== null) this.group(entry, operation.taskSetId)
          next = this.replaceRow(
            entry,
            this.row(
              entry,
              operation.sessionId,
              operation.action === 'move'
                ? { taskSetId: operation.taskSetId, source: 'manual', locked: false, reason: '' }
                : { locked: false },
              at,
            ),
          )
          // A drag carries its destination and its placement in one write; the order splice
          // is the same one `order-session` performs, applied to this operation's revision.
          if (
            operation.action === 'move' &&
            operation.beforeSessionId !== undefined &&
            operation.beforeSessionId !== operation.sessionId
          ) {
            const order = next.sessionOrder.filter((sessionId) => sessionId !== operation.sessionId)
            if (operation.beforeSessionId !== null && !order.includes(operation.beforeSessionId))
              order.push(operation.beforeSessionId)
            const position =
              operation.beforeSessionId === null ? order.length : order.indexOf(operation.beforeSessionId)
            order.splice(position, 0, operation.sessionId)
            if (new Set([...entry.assignments.keys(), ...order]).size > ORGANIZATION_LIMITS.assignments)
              fail('capacity')
            next = { ...next, sessionOrder: order }
          }
          break
        }
        case 'order-session': {
          if (operation.expectedRevision !== next.revision) fail('conflict')
          if (operation.beforeSessionId === operation.sessionId) break
          const order = next.sessionOrder.filter((sessionId) => sessionId !== operation.sessionId)
          if (operation.beforeSessionId !== null && !order.includes(operation.beforeSessionId))
            order.push(operation.beforeSessionId)
          const position = operation.beforeSessionId === null ? order.length : order.indexOf(operation.beforeSessionId)
          order.splice(position, 0, operation.sessionId)
          if (new Set([...entry.assignments.keys(), ...order]).size > ORGANIZATION_LIMITS.assignments) fail('capacity')
          next = { ...next, sessionOrder: order }
          break
        }
        case 'set-defaults': {
          if (operation.expectedRevision !== next.revision) fail('conflict')
          // Clearing both fields drops the key instead of storing an empty object.
          const { defaults: _previous, ...rest } = next
          next =
            Object.keys(operation.defaults).length === 0 ? rest : { ...next, defaults: entryFields(operation.defaults) }
          break
        }
      }
      const taxonomyChanged =
        next.taskSets.length !== entry.record.taskSets.length ||
        next.taskSets.some((row, index) => {
          const previous = entry.record.taskSets[index]
          return (
            !previous ||
            row.id !== previous.id ||
            row.name !== previous.name ||
            row.description !== previous.description
          )
        })
      if (taxonomyChanged || next.classificationEnabled !== entry.record.classificationEnabled)
        next = { ...next, rosterRevision: increment(next.rosterRevision) }
      return this.save(
        entry,
        next,
        { action: operation.action, source: 'manual', id: operation.requestId, time: at },
        { requestId: operation.requestId, fingerprint: hash },
      )
    })
  }
  /** One acceptance point for the entire preview, including its durable replay result. */
  applyPreview(candidate: OrganizationPreviewApplyInput): Promise<OrganizationPreviewApplyResult> {
    const input = previewInput(candidate),
      hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    return this.enqueue(async () => {
      const entry = this.current(input.workspaceId)
      const replay = entry.record.applyReceipts?.find((receipt) => receipt.requestId === input.requestId)
      if (replay) {
        if (replay.fingerprint !== hash) fail('conflict')
        // Replay observes a committed result even if the caller has since cancelled
        // or the user renamed/deleted/moved the original targets. It never writes.
        return { snapshot: entry.snapshot, applied: replay.applied, skipped: replay.skipped }
      }
      if (entry.record.idempotencyTail.some((receipt) => receipt.requestId === input.requestId)) fail('conflict')
      if (entry.snapshot.classificationEnabled === false) fail('unavailable')
      if (input.isCurrent() !== true) fail('cancelled')
      if (entry.record.revision !== input.expectedRevision) fail('conflict')
      const taskSets = new Map(entry.taskSets),
        names = new Map(entry.record.taskSets.map((taskSet) => [taskSetNameKey(taskSet.name), taskSet])),
        assignments = new Map(entry.assignments),
        sessions = new Set([...entry.assignments.keys(), ...entry.record.sessionOrder]),
        applied: OrganizationPreviewAppliedItem[] = [],
        skipped: OrganizationPreviewSkippedItem[] = [],
        accepted: OrganizationPreviewProposal[] = [],
        at = this.timestamp()
      const matchesFence = (proposal: OrganizationPreviewProposal): boolean => {
        const fence = this.captureFence(input.workspaceId, proposal.sessionId)
        return (
          fence.assignmentRevision === proposal.fence.assignmentRevision &&
          fence.rosterRevision === proposal.fence.rosterRevision &&
          fence.assignmentIntent === proposal.fence.assignmentIntent &&
          fence.rosterIntent === proposal.fence.rosterIntent
        )
      }
      for (const proposal of input.proposals) {
        const previous = entry.assignments.get(proposal.sessionId)
        if (!matchesFence(proposal) || proposal.inputSeq < (previous?.inputSeq ?? 0)) {
          skipped.push({ sessionId: proposal.sessionId, reason: 'stale' })
          continue
        }
        let taskSet: TaskSet | undefined
        if (proposal.decision.kind === 'existing') taskSet = entry.taskSets.get(proposal.decision.id)
        else {
          const draft = { name: proposal.decision.name, description: proposal.decision.description },
            key = taskSetNameKey(draft.name)
          taskSet = names.get(key)
          if (!taskSet) {
            if (taskSets.size >= ORGANIZATION_LIMITS.taskSets) fail('capacity')
            const taskSetId = id(this.mintId())
            if (taskSets.has(taskSetId)) fail('unavailable')
            taskSet = { id: taskSetId, ...draft, createdAt: at, updatedAt: at }
            taskSets.set(taskSet.id, taskSet)
            names.set(key, taskSet)
          }
        }
        if (!taskSet) {
          skipped.push({ sessionId: proposal.sessionId, reason: 'missing-task-set' })
          continue
        }
        sessions.add(proposal.sessionId)
        if (sessions.size > ORGANIZATION_LIMITS.assignments) fail('capacity')
        assignments.set(proposal.sessionId, {
          workspaceId: input.workspaceId,
          sessionId: proposal.sessionId,
          taskSetId: taskSet.id,
          source: 'automatic',
          locked: false,
          reason: proposal.reason,
          revision: increment(previous?.revision ?? 0),
          updatedAt: at,
          inputSeq: proposal.inputSeq,
        })
        applied.push({ sessionId: proposal.sessionId, taskSetId: taskSet.id, taskSetName: taskSet.name })
        accepted.push(proposal)
      }
      const receipt: ApplyReceipt = { requestId: input.requestId, fingerprint: hash, applied, skipped }
      const snapshot = await this.save(
        entry,
        {
          ...entry.record,
          taskSets: [...taskSets.values()],
          assignments: [...assignments.values()],
          rosterRevision:
            taskSets.size === entry.taskSets.size
              ? entry.record.rosterRevision
              : increment(entry.record.rosterRevision),
          applyReceipts: [...(entry.record.applyReceipts ?? []), receipt],
        },
        { action: 'assign', source: 'automatic', id: input.requestId, time: at },
        undefined,
        () => {
          if (input.isCurrent() !== true) fail('cancelled')
          // Also fence manual intent queued synchronously by that final callback.
          if (accepted.some((proposal) => !matchesFence(proposal))) fail('conflict')
        },
      )
      const stored = this.current(input.workspaceId).record.applyReceipts!.at(-1)!
      return { snapshot, applied: stored.applied, skipped: stored.skipped }
    })
  }
  ensureTaskSet(
    workspaceId: string,
    candidate: TaskSetDraft,
    expectedRosterRevision: number,
    isCurrent: () => boolean,
  ): Promise<{ taskSet: TaskSet; rosterRevision: number; reused: boolean }> {
    id(workspaceId)
    const draft = draftOf(candidate)
    counter(expectedRosterRevision)
    if (typeof isCurrent !== 'function') fail('invalid-request')
    return this.enqueue(async () => {
      const entry = this.current(workspaceId)
      if (entry.snapshot.classificationEnabled === false) fail('unavailable')
      if (!isCurrent()) fail('cancelled')
      if (entry.record.rosterRevision !== expectedRosterRevision) fail('conflict')
      const existing = entry.record.taskSets.find((row) => taskSetNameKey(row.name) === taskSetNameKey(draft.name))
      if (existing) return { taskSet: existing, rosterRevision: entry.record.rosterRevision, reused: true }
      const at = this.timestamp(),
        taskSet = this.newGroup(entry, draft, at)
      if (!isCurrent()) fail('cancelled')
      const snapshot = await this.save(
        entry,
        {
          ...entry.record,
          taskSets: [...entry.record.taskSets, taskSet],
          rosterRevision: increment(entry.record.rosterRevision),
        },
        { action: 'ensure', source: 'automatic', id: taskSet.id, time: at },
      )
      // Ensure and assign are separate acceptance points. A durable empty group
      // remains when the subsequent assignment is stale/cancelled or fails.
      // The caller must retain its ORIGINAL assignmentRevision/assignmentIntent/
      // rosterIntent and replace only fence.rosterRevision with this result.
      // Blindly captureFence() again would launder intervening manual intent.
      // isCurrent must also guard that original intent while ensure is queued.
      return {
        taskSet: snapshot.taskSets.find((row) => row.id === taskSet.id)!,
        rosterRevision: snapshot.rosterRevision,
        reused: false,
      }
    })
  }
  assignAutomatic(candidate: AutomaticAssignmentInput): Promise<AutomaticAssignmentResult> {
    id(candidate.workspaceId)
    id(candidate.sessionId)
    nullableId(candidate.taskSetId)
    counter(candidate.inputSeq)
    if (
      typeof candidate.reason !== 'string' ||
      candidate.reason.length > ORGANIZATION_LIMITS.reason ||
      candidate.reason.includes('\0') ||
      typeof candidate.isCurrent !== 'function' ||
      !object(candidate.fence) ||
      !exact(candidate.fence as unknown as Record<string, unknown>, [
        'assignmentRevision',
        'rosterRevision',
        'assignmentIntent',
        'rosterIntent',
      ]) ||
      !Object.values(candidate.fence).every(integer)
    )
      fail('invalid-request')
    const input = { ...candidate, fence: { ...candidate.fence } }
    return this.enqueue(async () => {
      const entry = this.current(input.workspaceId),
        previous = entry.assignments.get(input.sessionId)
      if (entry.snapshot.classificationEnabled === false) return { status: 'skipped', reason: 'stale' }
      if (!input.isCurrent()) return { status: 'skipped', reason: 'cancelled' }
      const currentFence = this.captureFence(input.workspaceId, input.sessionId)
      if (
        Object.keys(currentFence).some(
          (key) => currentFence[key as keyof OrganizationFence] !== input.fence[key as keyof OrganizationFence],
        ) ||
        input.inputSeq < (previous?.inputSeq ?? 0)
      )
        return { status: 'skipped', reason: 'stale' }
      if (input.taskSetId !== null && !entry.taskSets.has(input.taskSetId))
        return { status: 'skipped', reason: 'missing-task-set' }
      if (
        previous &&
        previous.taskSetId === input.taskSetId &&
        previous.reason === input.reason &&
        previous.inputSeq === input.inputSeq
      )
        return { status: 'unchanged', assignment: previous }
      const at = this.timestamp(),
        row = this.row(
          entry,
          input.sessionId,
          {
            taskSetId: input.taskSetId,
            source: 'automatic',
            locked: false,
            reason: input.reason,
            inputSeq: input.inputSeq,
          },
          at,
        )
      if (!input.isCurrent()) return { status: 'skipped', reason: 'cancelled' }
      const snapshot = await this.save(entry, this.replaceRow(entry, row), {
        action: 'assign',
        source: 'automatic',
        id: input.sessionId,
        time: at,
      })
      return { status: 'applied', assignment: snapshot.assignments.find((item) => item.sessionId === input.sessionId)! }
    })
  }
  close(): Promise<void> {
    if (this.closed) return this.closed
    this.closing = true
    this.closed = (async () => {
      await this.loading?.catch(() => {})
      await this.writes
      await this.unit.close()
    })()
    return this.closed
  }
}
