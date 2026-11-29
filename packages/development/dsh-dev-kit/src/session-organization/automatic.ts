import { SessionSeq } from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle, type SessionTitleProviderResult } from '@deepseek-ai/dsh-session-title'
import { OrganizationError, type OrganizationStore } from './store.js'
import {
  ORGANIZATION_LIMITS,
  validOrganizationId,
  validTaskSetDraft,
  type AutomaticAssignmentResult,
  type OrganizationFence,
  type SessionAssignment,
} from './types.js'
import type { OrganizationExecutionResult } from './execution.js'

export interface OrganizationAutomaticPlan {
  readonly id: string
  readonly workspaceId: string
  readonly sessionId: string
  readonly inputSeq: number
  readonly originalFence: OrganizationFence
  readonly allowCreate: boolean
  readonly response: OrganizationExecutionResult
  readonly signal: AbortSignal
  readonly configGeneration: number
  readonly currentConfigGeneration: () => number
  /** Embedding checks exact Session lifecycle, registry job, input digest/watermark and budget here. */
  readonly isCurrent: () => boolean
}
export type OrganizationAcceptanceOutcome =
  | {
      readonly status: 'applied' | 'unchanged'
      readonly assignment: SessionAssignment
      readonly createdTaskSetId?: string
    }
  | {
      readonly status: 'skipped'
      readonly reason: 'stale' | 'missing-task-set' | 'cancelled' | 'keep' | 'invalid-decision'
      readonly createdTaskSetId?: string
    }
  | {
      readonly status: 'failed'
      readonly code: 'invalid-request' | 'capacity' | 'unavailable' | 'audit-failed'
      readonly assignmentMayHaveCommitted: boolean
      readonly taskSetMayHaveCommitted: boolean
      readonly createdTaskSetId?: string
    }
export interface OrganizationAcceptanceAuditRecord {
  readonly id: string
  readonly workspaceId: string
  readonly sessionId: string
  readonly inputSeq: number
  readonly outcome: OrganizationAcceptanceOutcome
}
/** Separate durable acceptance audit. A future atomic Store committer must replace this seam explicitly. */
export interface OrganizationAcceptanceAudit {
  persistOutcome(record: OrganizationAcceptanceAuditRecord): Promise<void>
}
export type OrganizationAutomaticStore = Pick<
  OrganizationStore,
  'snapshot' | 'assignment' | 'captureFence' | 'ensureTaskSet' | 'assignAutomatic'
>
export class OrganizationAutomaticError extends Error {
  constructor(readonly code: 'cancelled' | 'invalid-title') {
    super(`organization-automatic:${code}`)
  }
}
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field))
const fencesEqual = (left: OrganizationFence, right: OrganizationFence): boolean =>
  left.assignmentRevision === right.assignmentRevision &&
  left.rosterRevision === right.rosterRevision &&
  left.assignmentIntent === right.assignmentIntent &&
  left.rosterIntent === right.rosterIntent

/**
 * Commit the group channel once for one exact plan object. Titles are a separate channel/commit.
 * No successful assignment is hidden behind audit failure: the failed outcome flags possible commits.
 */
export class OrganizationAutomaticAcceptance {
  private readonly accepted = new WeakMap<OrganizationAutomaticPlan, Promise<OrganizationAcceptanceOutcome>>()
  constructor(
    private readonly store: OrganizationAutomaticStore,
    private readonly audit: OrganizationAcceptanceAudit,
  ) {}
  accept(plan: OrganizationAutomaticPlan): Promise<OrganizationAcceptanceOutcome> {
    const previous = this.accepted.get(plan)
    if (previous) return previous
    // Publish the promise before Store/audit callbacks can re-enter.
    const snapshot = { ...plan, originalFence: { ...plan.originalFence }, response: structuredClone(plan.response) }
    const run = Promise.resolve().then(() => this.commit(snapshot))
    this.accepted.set(plan, run)
    return run
  }
  private async commit(plan: OrganizationAutomaticPlan): Promise<OrganizationAcceptanceOutcome> {
    let assignmentAttempted = false,
      ensureAttempted = false,
      createdTaskSetId: string | undefined
    const created = () => (createdTaskSetId === undefined ? {} : { createdTaskSetId })
    let outcome: OrganizationAcceptanceOutcome
    const fence = { ...plan.originalFence }
    const live = (): boolean => {
      try {
        return !plan.signal.aborted && plan.configGeneration === plan.currentConfigGeneration() && plan.isCurrent()
      } catch {
        return false
      }
    }
    const current = (): boolean =>
      live() &&
      this.store.snapshot(plan.workspaceId).classificationEnabled !== false &&
      fencesEqual(fence, this.store.captureFence(plan.workspaceId, plan.sessionId))
    try {
      if (
        !validOrganizationId(plan.id) ||
        !validOrganizationId(plan.workspaceId) ||
        !validOrganizationId(plan.sessionId) ||
        !integer(plan.inputSeq) ||
        !integer(plan.configGeneration) ||
        !object(plan.originalFence) ||
        !exact(plan.originalFence as unknown as Record<string, unknown>, [
          'assignmentRevision',
          'rosterRevision',
          'assignmentIntent',
          'rosterIntent',
        ]) ||
        !Object.values(plan.originalFence).every(integer) ||
        plan.response.id !== plan.id ||
        !Array.isArray(plan.response.messageSeqs) ||
        plan.response.messageSeqs.length < 1 ||
        plan.response.messageSeqs.length > 7 ||
        plan.response.messageSeqs.some((seq) => !integer(seq) || seq > plan.inputSeq) ||
        typeof plan.allowCreate !== 'boolean' ||
        typeof plan.currentConfigGeneration !== 'function' ||
        typeof plan.isCurrent !== 'function'
      )
        throw new OrganizationError('invalid-request')
      const parsed = plan.response.result.classification
      if (this.store.snapshot(plan.workspaceId).classificationEnabled === false)
        outcome = { status: 'skipped', reason: 'stale' }
      else if (!live()) outcome = { status: 'skipped', reason: 'cancelled' }
      else if (!current() || plan.inputSeq < (this.store.assignment(plan.workspaceId, plan.sessionId)?.inputSeq ?? 0))
        outcome = { status: 'skipped', reason: 'stale' }
      else if (
        parsed.status !== 'valid' ||
        typeof parsed.reason !== 'string' ||
        parsed.reason.length > ORGANIZATION_LIMITS.reason ||
        parsed.reason.includes('\0') ||
        !object(parsed.decision)
      )
        outcome = { status: 'skipped', reason: 'invalid-decision' }
      else {
        const decision = parsed.decision
        let target: string | null | undefined
        if (decision.kind === 'keep' && exact(decision, ['kind'])) outcome = { status: 'skipped', reason: 'keep' }
        else if (decision.kind === 'unclassified' && exact(decision, ['kind'])) target = null
        else if (decision.kind === 'existing' && exact(decision, ['kind', 'id']) && validOrganizationId(decision.id)) {
          if (this.store.snapshot(plan.workspaceId).taskSets.some((set) => set.id === decision.id)) target = decision.id
          else outcome = { status: 'skipped', reason: 'missing-task-set' }
        } else if (
          decision.kind === 'create' &&
          exact(decision, ['kind', 'name', 'description']) &&
          plan.allowCreate &&
          validTaskSetDraft({ name: decision.name, description: decision.description })
        ) {
          ensureAttempted = true
          const ensured = await this.store.ensureTaskSet(
            plan.workspaceId,
            { name: decision.name, description: decision.description },
            fence.rosterRevision,
            current,
          )
          if (!ensured.reused) createdTaskSetId = ensured.taskSet.id
          // Retain ORIGINAL assignment revision/intent and roster intent. Never recapture the fence.
          fence.rosterRevision = ensured.rosterRevision
          target = ensured.taskSet.id
        } else outcome = { status: 'skipped', reason: 'invalid-decision' }
        if (target !== undefined) {
          if (!live()) outcome = { status: 'skipped', reason: 'cancelled', ...created() }
          else if (!current()) outcome = { status: 'skipped', reason: 'stale', ...created() }
          else {
            assignmentAttempted = true
            const accepted: AutomaticAssignmentResult = await this.store.assignAutomatic({
              workspaceId: plan.workspaceId,
              sessionId: plan.sessionId,
              taskSetId: target,
              reason: parsed.reason,
              inputSeq: plan.inputSeq,
              fence,
              isCurrent: current,
            })
            outcome = { ...accepted, ...created() }
          }
        }
      }
    } catch (error) {
      if (error instanceof OrganizationError && error.code === 'cancelled')
        outcome = { status: 'skipped', reason: plan.signal.aborted ? 'cancelled' : 'stale', ...created() }
      else if (error instanceof OrganizationError && error.code === 'conflict')
        outcome = { status: 'skipped', reason: 'stale', ...created() }
      else
        outcome = {
          status: 'failed',
          code:
            error instanceof OrganizationError && (error.code === 'invalid-request' || error.code === 'capacity')
              ? error.code
              : 'unavailable',
          assignmentMayHaveCommitted: assignmentAttempted,
          taskSetMayHaveCommitted: ensureAttempted,
          ...created(),
        }
    }
    try {
      await this.audit.persistOutcome(
        Object.freeze({
          id: plan.id,
          workspaceId: plan.workspaceId,
          sessionId: plan.sessionId,
          inputSeq: plan.inputSeq,
          outcome: Object.freeze(outcome!),
        }),
      )
      return outcome!
    } catch {
      return {
        status: 'failed',
        code: 'audit-failed',
        assignmentMayHaveCommitted:
          outcome!.status === 'applied' || (outcome!.status === 'failed' && outcome!.assignmentMayHaveCommitted),
        taskSetMayHaveCommitted:
          createdTaskSetId !== undefined || (outcome!.status === 'failed' && outcome!.taskSetMayHaveCommitted),
        ...created(),
      }
    }
  }
}

/** Only a valid, current title becomes a Native Result; Core owns source/provider acceptance. */
export function nativeOrganizationTitle(
  response: OrganizationExecutionResult,
  titleWanted: boolean,
  signal?: AbortSignal,
  isCurrent: () => boolean = () => true,
): SessionTitleProviderResult | undefined {
  if (!titleWanted) return undefined
  let current = false
  try {
    current = isCurrent()
  } catch {
    current = false
  }
  if (signal?.aborted || !current) throw new OrganizationAutomaticError('cancelled')
  if (response.result.title.status !== 'valid') return undefined
  if (
    !response.messageSeqs.length ||
    response.messageSeqs.some(
      (seq, index) => !integer(seq) || Object.is(seq, -0) || (index > 0 && seq <= response.messageSeqs[index - 1]!),
    )
  )
    throw new OrganizationAutomaticError('invalid-title')
  if (typeof response.result.title.value !== 'string') throw new OrganizationAutomaticError('invalid-title')
  const title = normalizeSessionTitle(response.result.title.value, Number.MAX_SAFE_INTEGER)
  if (
    title.trim().length === 0 ||
    typeof response.model.provider !== 'string' ||
    response.model.provider.length === 0 ||
    typeof response.model.model !== 'string' ||
    response.model.model.length === 0
  )
    throw new OrganizationAutomaticError('invalid-title')
  return { title, messageSeqs: response.messageSeqs.map(SessionSeq), model: { ...response.model } }
}
