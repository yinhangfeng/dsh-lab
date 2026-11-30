import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionHeader, type SessionStore } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation, type SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import { WorkspaceId, type WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { drainWithin } from './drain.js'
import {
  OrganizationAuditError,
  organizationAuditFingerprint,
  type OrganizationAuditStore,
  type OrganizationBatchJobRecord,
  type OrganizationBatchStoredItem,
} from './audit-store.js'
import {
  ORGANIZATION_BATCH_LIMITS,
  captureOrganizationBatchPolicy,
  parseOrganizationBatchRequest,
  validOrganizationBatchModelChoice,
  type OrganizationBatchModelChoice,
  type OrganizationBatchBudget,
  type OrganizationBatchCancelRequest,
  type OrganizationBatchCode,
  type OrganizationBatchJobDTO,
  type OrganizationBatchPolicy,
  type OrganizationBatchRequest,
  type OrganizationBatchRetryRequest,
  type OrganizationBatchStage,
  type OrganizationBatchStartRequest,
  type OrganizationBatchApplyRequest,
} from './batch-types.js'
import type {
  OrganizationPreviewApplyInput,
  OrganizationPreviewApplyResult,
  OrganizationPreviewProposal,
} from './preview-types.js'
import {
  OrganizationAutomaticAcceptance,
  type OrganizationAcceptanceAudit,
  type OrganizationAutomaticStore,
} from './automatic.js'
import {
  executeOrganizationRequest,
  resolveOrganizationRoute,
  OrganizationExecutionError,
  type OrganizationExecutionConfig,
  type OrganizationExecutionDependencies,
} from './execution.js'
import {
  createOrganizationInput,
  isNonOrdinaryOrigin,
  reduceOrganizationInput,
  type OrganizationInputState,
} from './input.js'
import { isUngroupedScope, ungroupedSessionIds } from './ungrouped.js'
import { prepareUnifiedOrganizationInput } from './prompt.js'
import { validOrganizationId, type OrganizationFence, type TaskSet } from './types.js'
import { OrganizationError } from './store.js'

/** Cold observation restores a COMPLETE log. Bounded model input is not bounded physical IO. */
export const ORGANIZATION_BATCH_READ_METADATA = Object.freeze({
  fullLogRead: true,
  boundedPhysicalIO: false,
  projectionMode: 'none' as const,
  titleWanted: false,
})
export interface OrganizationBatchRunnerConfig extends OrganizationExecutionConfig {
  readonly enabled: boolean
  /** Capability, intersected with the explicit start request's allowCreate. */
  readonly allowCreate: boolean
  readonly readConcurrency?: number
  readonly modelConcurrency?: number
  readonly budget?: OrganizationBatchBudget
}
export type OrganizationBatchAudit = Pick<
  OrganizationAuditStore,
  'startJob' | 'updateJob' | 'cancelJob' | 'retryJob' | 'getJob' | 'listSafeJobs'
>
export interface OrganizationBatchRunnerDependencies {
  readonly query: Pick<SessionQueryEngine, 'observeSession'>
  readonly sessions?: Pick<SessionStore, 'get' | 'list'>
  readonly workspaceRegistry: Pick<WorkspaceRegistry, 'get' | 'list'> &
    Partial<Pick<WorkspaceRegistry, 'archivedSessionIds'>>
  readonly sessionPersistence?: Pick<SessionPersistence, 'identity' | 'stat'> &
    Partial<Pick<SessionPersistence, 'list'>>
  readonly store: OrganizationAutomaticStore & {
    readonly applyPreview?: (input: OrganizationPreviewApplyInput) => Promise<OrganizationPreviewApplyResult>
    readonly previewApplyResult?: (workspaceId: string, requestId: string) => OrganizationPreviewApplyResult | undefined
  }
  readonly audit: OrganizationBatchAudit
  readonly execution: OrganizationExecutionDependencies
  readonly acceptanceAudit: OrganizationAcceptanceAudit
}
export interface OrganizationBatchRunnerOptions {
  readonly config: () => OrganizationBatchRunnerConfig
  /** Host-scoped lifecycle feed, not an Agent-scoped or fabricated cold Context. */
  readonly on?: Context['on']
  /** Shared read+model pool across ALL jobs; default 2, hard cap 4. */
  readonly workerConcurrency?: number
  readonly now?: () => number
}
export interface OrganizationBatchRunner {
  start(request: OrganizationBatchStartRequest): Promise<OrganizationBatchJobDTO>
  status(jobId: string): OrganizationBatchJobDTO | undefined
  byRequest(workspaceId: string, requestId: string): Promise<OrganizationBatchJobDTO | undefined>
  list(workspaceId: string): readonly OrganizationBatchJobDTO[]
  cancel(request: OrganizationBatchCancelRequest): Promise<OrganizationBatchJobDTO>
  apply(request: OrganizationBatchApplyRequest): Promise<OrganizationBatchJobDTO>
  retry(request: OrganizationBatchRetryRequest): Promise<OrganizationBatchJobDTO>
  /** Immediately stops claims/aborts owned work, then drains actual ignore-abort work. Does not close stores. */
  dispose(): Promise<void>
}
export class OrganizationBatchError extends Error {
  constructor(readonly code: 'invalid-request' | 'not-found' | 'conflict' | 'capacity' | 'unavailable') {
    super(`organization-batch:${code}`)
  }
}
class ItemFailure extends Error {
  constructor(
    readonly stage: OrganizationBatchStage,
    readonly code: OrganizationBatchCode,
    readonly retryable: boolean,
  ) {
    super(`organization-batch:${stage}:${code}`)
  }
}
interface Candidate {
  readonly sessionId: string
  readonly fence: OrganizationFence
}
interface Captured {
  readonly model: OrganizationBatchModelChoice
  readonly config: OrganizationBatchRunnerConfig
  readonly key: string
  readonly generation: number
  readonly policy: OrganizationBatchPolicy
  readonly taxonomy: readonly Pick<TaskSet, 'id' | 'name' | 'description'>[]
}
interface Job {
  readonly jobId: string
  readonly workspaceId: string
  readonly captured: Captured
  readonly candidates: readonly Candidate[]
  readonly controller: AbortController
  /** Saved suggestions can be checked and applied without restarting model work. */
  readonly applying?: boolean
  readonly started: number
  readonly work: Set<Promise<void>>
  next: number
  active: number
  stopped: 'cancelled' | 'timeout' | 'stale' | 'audit-failed' | 'budget-exhausted' | undefined
  writes: Promise<void>
  finalizing: boolean
  timer?: ReturnType<typeof setTimeout>
}
interface Cut {
  readonly header: SessionHeader
  readonly source: SessionObservation['source']
  readonly cursor: number
  readonly inherited: number
  readonly revision?: string
  readonly persistenceIdentity?: symbol
  readonly epoch: number
}
const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0
const configKey = (config: OrganizationBatchRunnerConfig): string =>
  JSON.stringify([
    config.enabled,
    config.allowCreate,
    config.maxInputBytes,
    config.maxOutputBytes,
    config.maxOutputTokens,
    config.timeoutMs,
    config.provider ?? null,
    config.model ?? null,
    config.readConcurrency ?? 2,
    config.modelConcurrency ?? 2,
    config.budget ?? null,
  ])
const sameHeader = (a: SessionHeader, b: SessionHeader): boolean =>
  a.id === b.id &&
  a.version === b.version &&
  a.createdAt === b.createdAt &&
  a.cwd === b.cwd &&
  a.parentSession === b.parentSession &&
  a.isSeeded === b.isSeeded &&
  a.origin === b.origin &&
  a.delegationDepth === b.delegationDepth &&
  a.agentPreset === b.agentPreset
const sameFence = (a: OrganizationFence, b: OrganizationFence): boolean =>
  a.assignmentRevision === b.assignmentRevision &&
  a.assignmentIntent === b.assignmentIntent &&
  a.rosterRevision === b.rosterRevision &&
  a.rosterIntent === b.rosterIntent
const activeStatus = (item: OrganizationBatchStoredItem): boolean =>
  ['pending', 'reading', 'prepared', 'dispatching'].includes(item.status)

/** No Session writes, Agent retain/resume, title provider/rename/refresh, or automatic replay. */
export function createOrganizationBatchRunner(
  dependencies: OrganizationBatchRunnerDependencies,
  options: OrganizationBatchRunnerOptions,
): OrganizationBatchRunner {
  const workerLimit = options.workerConcurrency ?? 2
  if (!positive(workerLimit) || workerLimit > ORGANIZATION_BATCH_LIMITS.concurrency)
    throw new OrganizationBatchError('invalid-request')
  const now = options.now ?? (() => performance.now())
  const jobs = new Map<string, Job>()
  // Bookkeeping, not an audit: a settled intent may be dropped once its durable
  // receipt/idempotency guard is in place, so this table must never become a
  // permanent ceiling for the mount.
  const operations = new Map<
    string,
    { fingerprint: string; promise: Promise<OrganizationBatchJobDTO>; settled: boolean }
  >()
  const pending = new Set<Promise<unknown>>()
  const applications = new Map<string, { controller: AbortController; promise: Promise<OrganizationBatchJobDTO> }>()
  const retryIntents = new Set<string>()
  // Accepted cancellation is monotonic, even if its outcome-audit write fails.
  const cancelIntents = new Set<string>()
  const epochs = new Map<string, number>()
  const releases: Array<() => void> = []
  const acceptance = new OrganizationAutomaticAcceptance(dependencies.store, dependencies.acceptanceAudit)
  let closed = false,
    scheduled = false,
    workers = 0,
    generation = 0,
    lastKey: string | undefined
  let disposal: Promise<void> | undefined

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise)
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    )
    return promise
  }
  const getConfig = (): { config: OrganizationBatchRunnerConfig; key: string; generation: number } => {
    const config = Object.freeze({ ...options.config() })
    if (
      typeof config.enabled !== 'boolean' ||
      typeof config.allowCreate !== 'boolean' ||
      !positive(config.maxInputBytes) ||
      config.maxInputBytes < 128 ||
      config.maxInputBytes > ORGANIZATION_BATCH_LIMITS.requestInputBytes ||
      !positive(config.maxOutputBytes) ||
      config.maxOutputBytes > 1024 * 1024 ||
      !positive(config.maxOutputTokens) ||
      config.maxOutputTokens > ORGANIZATION_BATCH_LIMITS.outputTokens ||
      !positive(config.timeoutMs) ||
      config.timeoutMs > ORGANIZATION_BATCH_LIMITS.timeoutMs
    )
      throw new OrganizationBatchError('invalid-request')
    const key = configKey(config)
    if (lastKey !== key) {
      lastKey = key
      generation++
    }
    return {
      config: Object.freeze({
        ...config,
        ...(config.budget === undefined ? {} : { budget: Object.freeze({ ...config.budget }) }),
      }),
      key,
      generation,
    }
  }
  const available = (): void => {
    if (closed) throw new OrganizationBatchError('unavailable')
  }
  const workspace = (workspaceId: string) => dependencies.workspaceRegistry.get(WorkspaceId(workspaceId))
  const ungrouped = (): readonly string[] =>
    ungroupedSessionIds(
      dependencies.workspaceRegistry.list(),
      (dependencies.sessions?.list() ?? []).map((session) => session.id),
    )
  const member = (workspaceId: string, sessionId: string): boolean =>
    isUngroupedScope(workspaceId)
      ? !dependencies.workspaceRegistry.list().some((row) => row.sessionIds.includes(SessionId(sessionId)))
      : workspace(workspaceId)?.sessionIds.includes(SessionId(sessionId)) === true
  /**
   * Whether a Session may take part at all. The "no category yet" rule is not here:
   * it belongs to the Workspace-wide scan, while an explicit selection may name a
   * Session that already has one — that is how a single Session is reclassified.
   */
  const eligible = (workspaceId: string, sessionId: string): boolean => {
    const archived = dependencies.workspaceRegistry.archivedSessionIds?.includes(SessionId(sessionId)) === true
    const live = dependencies.sessions?.get(SessionId(sessionId))
    const origin = live?.header.origin
    const blank = live !== undefined && Number(live.seq) <= Number(live.inheritedEventCount)
    return !archived && !blank && !isNonOrdinaryOrigin(origin) && member(workspaceId, sessionId)
  }
  /** A Workspace-wide batch only ever offers the Sessions nothing has filed yet. */
  const unfiled = (workspaceId: string, sessionId: string): boolean =>
    (dependencies.store.assignment(workspaceId, sessionId)?.taskSetId ?? null) === null
  const record = (job: Job): OrganizationBatchJobRecord => {
    const value = dependencies.audit.getJob(job.jobId)
    if (!value) throw new OrganizationBatchError('unavailable')
    return value
  }
  const hasPreviewSuccessor = (jobId: string): boolean =>
    dependencies.audit.listSafeJobs().some((job) => {
      const record = dependencies.audit.getJob(job.jobId)
      return record?.preview === true && record.retryOf === jobId
    })
  const stop = (job: Job, reason: NonNullable<Job['stopped']>): void => {
    if (job.stopped === undefined || reason === 'cancelled') job.stopped = reason
    job.controller.abort()
    schedule()
  }
  const current = (job: Job): boolean => {
    if (closed || job.stopped !== undefined || job.controller.signal.aborted) return false
    if (job.applying && (cancelIntents.has(job.jobId) || retryIntents.has(job.jobId) || hasPreviewSuccessor(job.jobId)))
      return false
    if (!job.captured.policy.unlimited && now() - job.started >= job.captured.policy.budget.timeoutMs) {
      stop(job, 'timeout')
      return false
    }
    try {
      const config = getConfig()
      if (
        !config.config.enabled ||
        config.key !== job.captured.key ||
        config.generation !== job.captured.generation ||
        dependencies.store.snapshot(job.workspaceId).classificationEnabled === false
      ) {
        stop(job, 'stale')
        return false
      }
      return job.applying
        ? record(job).state === 'completed' && record(job).phase !== 'applied'
        : jobs.get(job.jobId) === job && record(job).state === 'running'
    } catch {
      stop(job, 'stale')
      return false
    }
  }
  const requireCurrent = (job: Job): void => {
    if (!current(job))
      throw new ItemFailure(
        'job',
        job.stopped === 'timeout'
          ? 'timeout'
          : job.stopped === 'stale'
            ? 'stale'
            : job.stopped === 'budget-exhausted'
              ? 'budget-exhausted'
              : 'cancelled',
        job.stopped === 'timeout' || job.stopped === 'budget-exhausted',
      )
  }
  // Job writes are serialized independently of Store acceptance. Complete items preserve reservation fields.
  const update = (
    job: Job,
    change: (previous: OrganizationBatchJobRecord) => Parameters<OrganizationBatchAudit['updateJob']>[0],
  ): Promise<OrganizationBatchJobDTO> => {
    const operation = job.writes.then(() => dependencies.audit.updateJob(change(record(job))))
    job.writes = operation.then(
      () => {},
      (error) => {
        if (error instanceof ItemFailure) {
          if (error.code === 'budget-exhausted') stop(job, 'budget-exhausted')
        } else stop(job, 'audit-failed')
      },
    )
    return operation
  }
  const itemUpdate = (
    job: Job,
    sessionId: string,
    values: Partial<OrganizationBatchStoredItem>,
  ): Promise<OrganizationBatchJobDTO> =>
    update(job, (previous) => {
      const item = previous.items.find((row) => row.sessionId === sessionId)!
      return {
        jobId: job.jobId,
        items: [{ ...item, ...values }],
        state: 'running',
        isCurrent: () => dependencies.audit.getJob(job.jobId)?.state === 'running',
      }
    })
  const ensureIntent = (job: Job, candidate: Candidate): void => {
    requireCurrent(job)
    if (!eligible(job.workspaceId, candidate.sessionId)) throw new ItemFailure('acceptance', 'stale', false)
    if (!sameFence(candidate.fence, dependencies.store.captureFence(job.workspaceId, candidate.sessionId)))
      throw new ItemFailure('acceptance', 'stale', false)
  }
  const invalidate = (session: Session): void => {
    if (epochs.has(session.id)) epochs.set(session.id, (epochs.get(session.id) ?? 0) + 1)
  }
  if (options.on) {
    releases.push(options.on('session/event', invalidate))
    releases.push(options.on('session/created', invalidate))
    releases.push(options.on('session/disposed', invalidate))
  }
  const cutOf = (observation: SessionObservation, sessionId: string): Cut =>
    Object.freeze({
      header: Object.freeze({ ...observation.header }),
      source: observation.source,
      cursor: Number(observation.cursor),
      inherited: Number(observation.inheritedEventCount),
      ...(observation.revision === undefined ? {} : { revision: observation.revision }),
      ...(dependencies.sessionPersistence === undefined
        ? {}
        : { persistenceIdentity: dependencies.sessionPersistence.identity }),
      epoch: epochs.get(sessionId) ?? 0,
    })
  const synchronousFresh = (sessionId: string, cut: Cut): boolean => {
    if ((epochs.get(sessionId) ?? 0) !== cut.epoch) return false
    const live = dependencies.sessions?.get(SessionId(sessionId))
    if (cut.source === 'live')
      return (
        live !== undefined &&
        sameHeader(live.header, cut.header) &&
        Number(live.seq) === cut.cursor + 1 &&
        Number(live.inheritedEventCount) === cut.inherited
      )
    // A cold id need not be in sessions.get; a newly attached lifecycle is NOT the same cut.
    // Single-Host ownership: every Core writer enters the native index. This is
    // snapshot-at-observed-cut acceptance, NOT a cross-medium transaction/CAS.
    return (
      dependencies.sessions !== undefined &&
      live === undefined &&
      cut.revision !== undefined &&
      (dependencies.sessionPersistence === undefined ||
        cut.persistenceIdentity === dependencies.sessionPersistence.identity)
    )
  }
  const observe = async (job: Job, sessionId: string): Promise<SessionObservation> => {
    requireCurrent(job)
    try {
      return await dependencies.query.observeSession(SessionId(sessionId), {
        projectionMode: 'none',
        signal: job.controller.signal,
      })
    } catch (error) {
      requireCurrent(job)
      if (error instanceof SessionQueryError) {
        if (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw new ItemFailure('input', 'stale', false)
        if (error.code === 'SESSION_QUERY_CORRUPT_SESSION' || error.code === 'SESSION_QUERY_SOURCE_CONFLICT')
          throw new ItemFailure('input', 'invalid-input', false)
      }
      // Transient cold persistence failures stay isolated and need a NEW explicit retry.
      throw new ItemFailure('input', 'unavailable', true)
    }
  }
  const metadataFresh = async (job: Job, sessionId: string, cut: Cut): Promise<boolean> => {
    requireCurrent(job)
    const observation = await observe(job, sessionId)
    try {
      const newer = cutOf(observation, sessionId)
      if (
        newer.source !== cut.source ||
        newer.cursor !== cut.cursor ||
        newer.inherited !== cut.inherited ||
        !sameHeader(newer.header, cut.header) ||
        newer.revision !== cut.revision ||
        newer.persistenceIdentity !== cut.persistenceIdentity ||
        newer.epoch !== cut.epoch
      )
        return false
      if (cut.source === 'prepared') {
        const persistence = dependencies.sessionPersistence
        if (cut.revision === undefined) return false
        if (persistence) {
          // An async public revision check is a last preflight, not an atomic KV acceptance fence.
          const snapshot = await persistence.stat(SessionId(sessionId), { signal: job.controller.signal })
          if (
            !snapshot ||
            snapshot.revision !== cut.revision ||
            !sameHeader(snapshot.header, cut.header) ||
            persistence.identity !== cut.persistenceIdentity
          )
            return false
        }
      }
      return synchronousFresh(sessionId, cut)
    } finally {
      observation[Symbol.dispose]()
    }
  }
  const fold = async (job: Job, observation: SessionObservation): Promise<OrganizationInputState> => {
    let input = createOrganizationInput(
      observation.header,
      Number(observation.inheritedEventCount),
      job.captured.config.maxInputBytes,
    )
    const events = observation.events
    // Full IO and O(log length) cold initialization are explicit; each transition retains bounded data.
    for (let index = 0; index < events.length; index++) {
      if (index % 128 === 0) {
        requireCurrent(job)
        if (index > 0) await new Promise<void>((resolve) => setImmediate(resolve))
      }
      input = reduceOrganizationInput(input, events[index]!)
    }
    requireCurrent(job)
    return input
  }
  const runItem = async (job: Job, candidate: Candidate): Promise<void> => {
    let observation: SessionObservation | undefined
    let stage: OrganizationBatchStage = 'input'
    try {
      ensureIntent(job, candidate)
      await itemUpdate(job, candidate.sessionId, { status: 'reading' })
      requireCurrent(job)
      epochs.set(candidate.sessionId, epochs.get(candidate.sessionId) ?? 0)
      observation = await observe(job, candidate.sessionId)
      const cut = cutOf(observation, candidate.sessionId)
      if (cut.header.id !== candidate.sessionId) throw new ItemFailure('input', 'invalid-input', false)
      const input = await fold(job, observation)
      observation[Symbol.dispose]()
      observation = undefined
      ensureIntent(job, candidate)
      // Navigation-only children and blank roots are not classification tasks.
      if (isNonOrdinaryOrigin(cut.header.origin) || input.humanWatermark === null) {
        await itemUpdate(job, candidate.sessionId, { status: 'unchanged', code: 'keep', retryable: false })
        return
      }
      const route = resolveOrganizationRoute(job.captured.config, input.route ?? undefined)
      const prepared = prepareUnifiedOrganizationInput(input, {
        taxonomy: job.captured.taxonomy,
        titleWanted: false,
        allowCreate: job.captured.policy.allowCreate,
        titleMaxLength: 80,
        maxInputBytes: job.captured.config.maxInputBytes,
        maxOutputBytes: job.captured.config.maxOutputBytes,
      })
      const bytes = Buffer.byteLength(prepared.input, 'utf8')
      const requestId = randomUUID()
      stage = 'audit'
      // Reserve the COMPLETE prepared JSON byte count and attempt durably BEFORE any model preparation/dispatch.
      await update(job, (previous) => {
        ensureIntent(job, candidate)
        if (
          !job.captured.policy.unlimited &&
          (previous.usage.attempts + 1 > job.captured.policy.budget.maxAttempts ||
            previous.usage.inputBytes + bytes > job.captured.policy.budget.maxTotalInputBytes)
        )
          throw new ItemFailure('job', 'budget-exhausted', true)
        const item = previous.items.find((row) => row.sessionId === candidate.sessionId)!
        return {
          jobId: job.jobId,
          items: [{ ...item, status: 'prepared', attempt: item.attempt + 1, inputBytes: bytes, requestId }],
          usage: { attempts: previous.usage.attempts + 1, inputBytes: previous.usage.inputBytes + bytes },
          state: 'running',
          isCurrent: () => current(job),
        }
      })
      stage = 'dispatch'
      const remaining = job.captured.policy.unlimited
        ? job.captured.config.timeoutMs
        : Math.max(1, Math.floor(job.captured.policy.budget.timeoutMs - (now() - job.started)))
      const result = await executeOrganizationRequest(
        {
          ...dependencies.execution,
          audit: {
            persistPreparedRequest: async (value) => {
              ensureIntent(job, candidate)
              await dependencies.execution.audit.persistPreparedRequest(value)
              ensureIntent(job, candidate)
              await itemUpdate(job, candidate.sessionId, { status: 'dispatching' })
              requireCurrent(job)
            },
            persistTerminal: (value) => dependencies.execution.audit.persistTerminal(value),
          },
        },
        {
          ...job.captured.config,
          maxOutputTokens: job.captured.policy.unlimited
            ? job.captured.config.maxOutputTokens
            : Math.min(job.captured.config.maxOutputTokens, job.captured.policy.budget.maxOutputTokens),
          timeoutMs: Math.min(job.captured.config.timeoutMs, remaining),
        },
        {
          id: requestId,
          sessionId: SessionId(candidate.sessionId),
          mainRoute: route,
          prepared,
          signal: job.controller.signal,
        },
      )
      stage = 'acceptance'
      ensureIntent(job, candidate)
      if (!(await metadataFresh(job, candidate.sessionId, cut))) throw new ItemFailure('acceptance', 'stale', false)
      if (record(job).preview) {
        const classification = result.result.classification
        if (classification.status !== 'valid') throw new ItemFailure('parse', 'invalid-output', true)
        if (classification.decision.kind === 'keep' || classification.decision.kind === 'unclassified') {
          await itemUpdate(job, candidate.sessionId, { status: 'unchanged', retryable: false, code: 'keep' })
          return
        }
        const decision = classification.decision
        const taskSetName =
          decision.kind === 'create' ? decision.name : job.captured.taxonomy.find((row) => row.id === decision.id)?.name
        if (!taskSetName) throw new ItemFailure('parse', 'missing-task-set', false)
        const proposal: OrganizationPreviewProposal = Object.freeze({
          sessionId: candidate.sessionId,
          decision: Object.freeze({ ...classification.decision }),
          reason: classification.reason,
          inputSeq: input.humanWatermark ?? prepared.messageSeqs.at(-1)!,
          fence: Object.freeze({ ...candidate.fence }),
          inputFingerprint: organizationAuditFingerprint({
            header: cut.header,
            input: prepared.input,
            inputSeq: input.humanWatermark ?? prepared.messageSeqs.at(-1)!,
          }),
        })
        await itemUpdate(job, candidate.sessionId, { status: 'proposed', proposal, taskSetName, retryable: false })
        return
      }
      const outcome = await acceptance.accept({
        id: requestId,
        workspaceId: job.workspaceId,
        sessionId: candidate.sessionId,
        inputSeq: input.humanWatermark ?? prepared.messageSeqs.at(-1)!,
        originalFence: candidate.fence,
        allowCreate: job.captured.policy.allowCreate,
        response: result,
        signal: job.controller.signal,
        configGeneration: job.captured.generation,
        currentConfigGeneration: () => getConfig().generation,
        isCurrent: () =>
          current(job) && member(job.workspaceId, candidate.sessionId) && synchronousFresh(candidate.sessionId, cut),
      })
      // A commit already started is not rolled back by cancellation. Record its actual acknowledged outcome.
      if (outcome.status === 'applied' || outcome.status === 'unchanged') {
        await itemUpdate(job, candidate.sessionId, {
          status: outcome.status,
          taskSetId: outcome.assignment.taskSetId,
          retryable: false,
        })
      } else if (outcome.status === 'skipped') {
        await itemUpdate(job, candidate.sessionId, {
          status: 'skipped',
          stage: 'acceptance',
          code: outcome.reason,
          retryable: false,
        })
      } else if (outcome.status === 'failed') {
        // Separate audit/assignment units cannot prove absence of a commit. Do not make ambiguous consumption retryable.
        await itemUpdate(job, candidate.sessionId, {
          status: 'failed',
          stage: 'acceptance',
          code: outcome.code,
          retryable: !outcome.assignmentMayHaveCommitted && !outcome.taskSetMayHaveCommitted,
        })
      }
    } catch (error) {
      const failure =
        job.stopped === 'stale'
          ? new ItemFailure('job', 'stale', false)
          : error instanceof ItemFailure
            ? error
            : error instanceof OrganizationExecutionError
              ? new ItemFailure(
                  error.stage,
                  error.code,
                  ['no-route', 'prepare-failed', 'provider-failed', 'timeout'].includes(error.code),
                )
              : new ItemFailure(
                  stage,
                  stage === 'input' ? 'invalid-input' : stage === 'audit' ? 'audit-failed' : 'unavailable',
                  stage !== 'input',
                )
      const value = record(job).items.find((row) => row.sessionId === candidate.sessionId)!
      if (activeStatus(value)) {
        const cancelled = job.stopped === 'cancelled' || closed
        const unknown =
          failure.code === 'audit-failed' && (value.status === 'dispatching' || failure.stage === 'terminal')
        await itemUpdate(
          job,
          candidate.sessionId,
          unknown
            ? { status: 'interrupted', stage: 'dispatch', code: 'unknown-dispatch', retryable: false }
            : cancelled
              ? { status: 'cancelled', stage: 'job', code: 'cancelled', retryable: false }
              : {
                  status: ['locked', 'stale'].includes(failure.code) ? 'skipped' : 'failed',
                  stage: failure.stage,
                  code:
                    job.stopped === 'timeout'
                      ? 'timeout'
                      : job.stopped === 'budget-exhausted'
                        ? 'budget-exhausted'
                        : failure.code,
                  retryable:
                    !['locked', 'stale'].includes(failure.code) &&
                    (job.stopped === 'timeout' || job.stopped === 'budget-exhausted' || failure.retryable),
                },
        )
      }
    } finally {
      observation?.[Symbol.dispose]()
    }
  }
  const finalize = (job: Job): void => {
    if (job.finalizing || job.active > 0 || job.stopped === 'cancelled' || closed) return
    if (job.next < job.candidates.length && job.stopped === undefined) return
    job.finalizing = true
    if (job.timer !== undefined) clearTimeout(job.timer)
    track(
      update(job, (previous) => ({
        jobId: job.jobId,
        items: previous.items.filter(activeStatus).map((item) => ({
          ...item,
          status: job.stopped === 'stale' ? 'skipped' : 'failed',
          stage: 'job',
          code:
            job.stopped === 'timeout'
              ? 'timeout'
              : job.stopped === 'stale'
                ? 'stale'
                : job.stopped === 'budget-exhausted'
                  ? 'budget-exhausted'
                  : 'audit-failed',
          retryable: job.stopped === 'timeout' || job.stopped === 'budget-exhausted',
        })),
        state: 'completed',
        isCurrent: () => !closed && dependencies.audit.getJob(job.jobId)?.state === 'running',
      })).catch(() => {}),
    )
  }
  function schedule(): void {
    if (scheduled || closed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (closed) return
      for (const job of jobs.values()) {
        if (!current(job)) {
          finalize(job)
          continue
        }
        const limit = Math.min(workerLimit, job.captured.policy.readConcurrency, job.captured.policy.modelConcurrency)
        while (workers < workerLimit && job.active < limit && job.next < job.candidates.length && current(job)) {
          const candidate = job.candidates[job.next++]!
          workers++
          job.active++
          const promise = runItem(job, candidate)
            .catch(() => stop(job, 'audit-failed'))
            .finally(() => {
              workers--
              job.active--
              job.work.delete(promise)
              finalize(job)
              schedule()
            })
          job.work.add(promise)
          track(promise)
        }
        finalize(job)
      }
    })
  }
  const enqueueJob = (
    dto: OrganizationBatchJobDTO,
    captured: Captured,
    candidates: readonly Candidate[],
    started: number,
  ): void => {
    if (closed || dto.state !== 'running' || jobs.has(dto.jobId)) return
    const job: Job = {
      jobId: dto.jobId,
      workspaceId: dto.workspaceId,
      captured,
      candidates,
      controller: new AbortController(),
      started,
      work: new Set(),
      next: 0,
      active: 0,
      stopped: undefined,
      writes: Promise.resolve(),
      finalizing: false,
    }
    jobs.set(dto.jobId, job)
    if (!captured.policy.unlimited) {
      job.timer = setTimeout(
        () => stop(job, 'timeout'),
        Math.max(1, captured.policy.budget.timeoutMs - (now() - started)),
      )
      job.timer.unref?.()
    }
    schedule()
  }
  const candidatesFor = async (
    workspaceId: string,
    selection?: readonly string[],
    /** An explicit reclassify may name a Session that already carries a category. */
    allowFiled = false,
  ): Promise<readonly Candidate[]> => {
    // Public lightweight metadata gives cold Sessions the same origin/blank guard
    // as live ones, without activating an Agent or reading an event log here.
    const metadata = (await dependencies.sessionPersistence?.list?.()) ?? []
    available()
    const stored = new Map(metadata.map((row) => [String(row.header.id), row]))
    const entity = isUngroupedScope(workspaceId)
      ? {
          sessionIds:
            selection ?? [...new Set([...ungrouped(), ...stored.keys()])].filter((id) => member(workspaceId, id)),
        }
      : workspace(workspaceId)
    if (!entity) throw new OrganizationBatchError('not-found')
    const selected = selection === undefined ? undefined : new Set(selection)
    const seen = new Set<string>(),
      candidates: Candidate[] = []
    for (const sessionId of entity.sessionIds) {
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      if (selected && !selected.has(sessionId)) continue
      if (!validOrganizationId(sessionId)) throw new OrganizationBatchError('invalid-request')
      const snapshot = stored.get(sessionId)
      if (isNonOrdinaryOrigin(snapshot?.header.origin) || snapshot?.eventCount === 0) continue
      if (!eligible(workspaceId, sessionId)) continue
      if (!allowFiled && !unfiled(workspaceId, sessionId)) continue
      candidates.push(
        Object.freeze({
          sessionId,
          fence: Object.freeze({ ...dependencies.store.captureFence(workspaceId, sessionId) }),
        }),
      )
    }
    return Object.freeze(candidates)
  }
  const capture = (
    workspaceId: string,
    allowCreate: boolean | undefined,
    previous?: Captured,
    choice?: OrganizationBatchModelChoice,
  ): Captured => {
    const value = getConfig()
    if (!value.config.enabled || dependencies.store.snapshot(workspaceId).classificationEnabled === false)
      throw new OrganizationBatchError('unavailable')
    if (previous && value.key !== previous.key) throw new OrganizationBatchError('unavailable')
    if (allowCreate && !value.config.allowCreate) throw new OrganizationBatchError('conflict')
    const policy =
      previous?.policy ??
      captureOrganizationBatchPolicy({
        allowCreate: (allowCreate ?? value.config.allowCreate) && value.config.allowCreate,
        unlimited: true,
        ...(value.config.readConcurrency === undefined ? {} : { readConcurrency: value.config.readConcurrency }),
        ...(value.config.modelConcurrency === undefined ? {} : { modelConcurrency: value.config.modelConcurrency }),
        ...(value.config.budget === undefined ? {} : { budget: value.config.budget }),
      })
    const taxonomy = Object.freeze(
      dependencies.store
        .snapshot(workspaceId)
        .taskSets.map(({ id, name, description }) => Object.freeze({ id, name, description })),
    )
    const model =
      previous?.model ??
      choice ??
      (value.config.provider === undefined && value.config.model === undefined
        ? { route: 'session' as const }
        : { route: 'explicit' as const, provider: value.config.provider, model: value.config.model })
    if (!validOrganizationBatchModelChoice(model)) throw new OrganizationBatchError('invalid-request')
    // Session override must REMOVE a captured global explicit pair, not leave dormant fields behind.
    const { provider: _provider, model: _model, ...base } = value.config
    const config =
      previous?.config ??
      Object.freeze({
        ...base,
        ...(model.route === 'explicit' ? { provider: model.provider, model: model.model } : {}),
      })
    return Object.freeze({
      model: Object.freeze({ ...model }),
      config,
      key: value.key,
      generation: value.generation,
      policy,
      taxonomy,
    })
  }
  const rejoin = (request: OrganizationBatchRequest): OrganizationBatchJobDTO | undefined => {
    const fingerprint = organizationAuditFingerprint(request)
    for (const dto of dependencies.audit.listSafeJobs()) {
      const receipt = dependencies.audit.getJob(dto.jobId)!.receipts.find((row) => row.requestId === request.requestId)
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new OrganizationBatchError('conflict')
        return dto
      }
    }
    return undefined
  }
  const operation = (
    value: unknown,
    action: OrganizationBatchRequest['action'],
    run: (request: OrganizationBatchRequest) => Promise<OrganizationBatchJobDTO>,
  ): Promise<OrganizationBatchJobDTO> => {
    try {
      available()
      const request = parseOrganizationBatchRequest(value)
      if (request.action !== action) throw new OrganizationBatchError('invalid-request')
      if (
        (action === 'batch-start' || action === 'batch-retry') &&
        dependencies.store.snapshot(request.workspaceId).classificationEnabled === false
      )
        throw new OrganizationBatchError('unavailable')
      const fingerprint = organizationAuditFingerprint(request),
        previous = operations.get(request.requestId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new OrganizationBatchError('conflict')
        return previous.promise
      }
      const persisted = rejoin(request)
      if (persisted) return Promise.resolve(persisted)
      if (operations.size >= ORGANIZATION_BATCH_LIMITS.requests) {
        for (const [key, entry] of operations) {
          if (entry.settled) operations.delete(key)
          if (operations.size < ORGANIZATION_BATCH_LIMITS.requests) break
        }
        if (operations.size >= ORGANIZATION_BATCH_LIMITS.requests) throw new OrganizationBatchError('capacity')
      }
      // Publish before callbacks/IO can re-enter; failed client intents are never silently dispatched twice.
      const promise = track(
        Promise.resolve()
          .then(() => run(request))
          .catch((error) => {
            if (error instanceof OrganizationBatchError || error instanceof OrganizationAuditError) throw error
            throw new OrganizationBatchError('unavailable')
          }),
      )
      const entry = { fingerprint, promise, settled: false }
      operations.set(request.requestId, entry)
      // A settled intent keeps its fingerprint for replay until the table needs room.
      void promise.then(
        () => {
          entry.settled = true
        },
        () => {
          entry.settled = true
        },
      )
      return promise
    } catch (error) {
      return Promise.reject(
        error instanceof OrganizationBatchError || error instanceof OrganizationAuditError
          ? error
          : new OrganizationBatchError('invalid-request'),
      )
    }
  }
  const runner: OrganizationBatchRunner = {
    start: (value) =>
      operation(value, 'batch-start', async (parsed) => {
        const request = parsed as OrganizationBatchStartRequest
        const captured = capture(request.workspaceId, request.allowCreate, undefined, request.model)
        const candidates = await candidatesFor(request.workspaceId, request.sessionIds, request.reclassify === true)
        const started = now()
        const dto = await dependencies.audit.startJob({
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          sessionIds: candidates.map((item) => item.sessionId),
          policy: captured.policy,
          model: captured.model,
          requestFingerprint: organizationAuditFingerprint(request),
          ...(request.preview
            ? {
                preview: true as const,
                expectedWorkspaceRevision: dependencies.store.snapshot(request.workspaceId).revision,
              }
            : {}),
          isCurrent: () =>
            !closed &&
            getConfig().key === captured.key &&
            (isUngroupedScope(request.workspaceId) || workspace(request.workspaceId) !== undefined) &&
            dependencies.store.snapshot(request.workspaceId).classificationEnabled !== false,
        })
        // The durable job id and candidates are published BEFORE the first worker starts.
        enqueueJob(dto, captured, candidates, started)
        return dto
      }),
    status: (jobId) => {
      available()
      if (!validOrganizationId(jobId)) throw new OrganizationBatchError('invalid-request')
      return dependencies.audit.listSafeJobs().find((job) => job.jobId === jobId)
    },
    byRequest: async (workspaceId, requestId) => {
      available()
      if (!validOrganizationId(workspaceId) || !validOrganizationId(requestId))
        throw new OrganizationBatchError('invalid-request')
      const pendingOperation = operations.get(requestId)
      if (pendingOperation) {
        const job = await pendingOperation.promise
        return job.workspaceId === workspaceId ? runner.status(job.jobId) : undefined
      }
      return dependencies.audit
        .listSafeJobs(workspaceId)
        .find((job) =>
          dependencies.audit.getJob(job.jobId)?.receipts.some((receipt) => receipt.requestId === requestId),
        )
    },
    list: (workspaceId) => {
      available()
      if (!validOrganizationId(workspaceId)) throw new OrganizationBatchError('invalid-request')
      if (!isUngroupedScope(workspaceId) && !workspace(workspaceId)) throw new OrganizationBatchError('not-found')
      return dependencies.audit.listSafeJobs(workspaceId)
    },
    apply: (value) =>
      operation(value, 'batch-apply', async (parsed) => {
        const request = parsed as OrganizationBatchApplyRequest
        const prior = dependencies.audit.getJob(request.jobId)
        if (!prior || prior.workspaceId !== request.workspaceId) throw new OrganizationBatchError('not-found')
        if (prior.preview && prior.phase === 'applied') return runner.status(prior.jobId)!
        const inFlight = applications.get(prior.jobId)
        if (inFlight) return inFlight.promise
        if (
          !prior.preview ||
          prior.state !== 'completed' ||
          prior.revision !== request.expectedRevision ||
          !prior.expectedWorkspaceRevision ||
          !dependencies.store.applyPreview
        )
          throw new OrganizationBatchError('conflict')
        const controller = new AbortController()
        const promise = track(
          (async () => {
            const operationId = `apply:${prior.jobId}`
            let result = dependencies.store.previewApplyResult?.(prior.workspaceId, operationId)
            if (!result) {
              if (cancelIntents.has(prior.jobId) || retryIntents.has(prior.jobId) || hasPreviewSuccessor(prior.jobId))
                throw new OrganizationBatchError('conflict')
              if (dependencies.store.snapshot(prior.workspaceId).revision !== prior.expectedWorkspaceRevision)
                throw new OrganizationBatchError('conflict')
              const original = jobs.get(prior.jobId)
              const captured =
                original?.captured ?? capture(prior.workspaceId, prior.policy.allowCreate, undefined, prior.model)
              const job: Job = {
                jobId: prior.jobId,
                workspaceId: prior.workspaceId,
                captured,
                candidates: [],
                controller,
                applying: true,
                started: now(),
                next: 0,
                active: 0,
                stopped: undefined,
                work: new Set(),
                writes: Promise.resolve(),
                finalizing: false,
              }
              const proposals = prior.items.flatMap((item) =>
                item.status === 'proposed' && item.proposal ? [item.proposal] : [],
              )
              const cuts = new Map<string, Cut>()
              for (const proposal of proposals) {
                if (!eligible(prior.workspaceId, proposal.sessionId)) throw new OrganizationBatchError('conflict')
                epochs.set(proposal.sessionId, epochs.get(proposal.sessionId) ?? 0)
                const observation = await observe(job, proposal.sessionId)
                try {
                  const cut = cutOf(observation, proposal.sessionId)
                  const input = await fold(job, observation)
                  const prepared = prepareUnifiedOrganizationInput(input, {
                    taxonomy: captured.taxonomy,
                    titleWanted: false,
                    allowCreate: prior.policy.allowCreate,
                    titleMaxLength: 80,
                    maxInputBytes: captured.config.maxInputBytes,
                    maxOutputBytes: captured.config.maxOutputBytes,
                  })
                  const fingerprint = organizationAuditFingerprint({
                    header: cut.header,
                    input: prepared.input,
                    inputSeq: input.humanWatermark ?? prepared.messageSeqs.at(-1)!,
                  })
                  if (fingerprint !== proposal.inputFingerprint || !(await metadataFresh(job, proposal.sessionId, cut)))
                    throw new OrganizationBatchError('conflict')
                  cuts.set(proposal.sessionId, cut)
                } finally {
                  observation[Symbol.dispose]()
                }
              }
              result = await dependencies.store.applyPreview!({
                requestId: operationId,
                workspaceId: prior.workspaceId,
                expectedRevision: prior.expectedWorkspaceRevision,
                proposals,
                allowCreate: prior.policy.allowCreate && getConfig().config.allowCreate,
                isCurrent: () =>
                  current(job) &&
                  proposals.every(
                    (proposal) =>
                      eligible(prior.workspaceId, proposal.sessionId) &&
                      synchronousFresh(proposal.sessionId, cuts.get(proposal.sessionId)!),
                  ),
              })
            }
            // Store receipt is already durable here. Record actual writes even if cancellation
            // arrived after the Store put started; never claim committed assignments were cancelled.
            const applied = new Map(result.applied.map((item) => [item.sessionId, item]))
            const skipped = new Map(result.skipped.map((item) => [item.sessionId, item.reason]))
            return dependencies.audit.updateJob({
              jobId: prior.jobId,
              state: 'completed',
              phase: 'applied',
              items: prior.items
                .filter((item) => item.status === 'proposed')
                .map((item) => {
                  const assignment = applied.get(item.sessionId)
                  return assignment
                    ? {
                        ...item,
                        status: 'applied' as const,
                        taskSetId: assignment.taskSetId,
                        taskSetName: assignment.taskSetName,
                        retryable: false,
                      }
                    : {
                        ...item,
                        status: 'skipped' as const,
                        stage: 'acceptance' as const,
                        code: skipped.get(item.sessionId) ?? 'stale',
                        retryable: false,
                      }
                }),
              isCurrent: () => !closed && dependencies.audit.getJob(prior.jobId)?.state === 'completed',
            })
          })().catch((error) => {
            if (error instanceof OrganizationError && error.code === 'conflict')
              throw new OrganizationBatchError('conflict')
            if (error instanceof ItemFailure && (error.code === 'stale' || error.code === 'locked'))
              throw new OrganizationBatchError('conflict')
            throw error
          }),
        )
        applications.set(prior.jobId, { controller, promise })
        void promise.then(
          () => applications.delete(prior.jobId),
          () => applications.delete(prior.jobId),
        )
        return promise
      }),
    cancel: (value) =>
      operation(value, 'batch-cancel', async (parsed) => {
        const request = parsed as OrganizationBatchCancelRequest,
          prior = dependencies.audit.getJob(request.jobId)
        if (!prior || prior.workspaceId !== request.workspaceId) throw new OrganizationBatchError('not-found')
        if (
          retryIntents.has(prior.jobId) ||
          prior.phase === 'applied' ||
          prior.revision !== request.expectedRevision ||
          (prior.state !== 'running' && !(prior.preview && prior.state === 'completed'))
        )
          throw new OrganizationBatchError('conflict')
        cancelIntents.add(prior.jobId)
        const application = applications.get(request.jobId)
        if (application) {
          application.controller.abort()
          await application.promise.catch(() => undefined)
          if (dependencies.audit.getJob(request.jobId)?.phase === 'applied')
            throw new OrganizationBatchError('conflict')
        }
        const job = jobs.get(request.jobId)
        if (job) {
          // Private intent invalidates stale acceptance EVEN IF the final cancellation write fails.
          stop(job, 'cancelled')
          if (job.timer !== undefined) clearTimeout(job.timer)
          await Promise.all(job.work) // At most the fixed worker pool, not all Sessions.
          await job.writes
        }
        const latest = dependencies.audit.getJob(request.jobId)!
        if (latest.preview && dependencies.store.previewApplyResult?.(latest.workspaceId, `apply:${latest.jobId}`)) {
          // A committed Store receipt wins over a missing outcome-audit write. Never
          // discard saved assignments or label them cancelled; repair the audit first.
          await runner.apply({
            action: 'batch-apply',
            requestId: `restore:${request.requestId}`,
            workspaceId: latest.workspaceId,
            jobId: latest.jobId,
            expectedRevision: latest.revision,
          })
          throw new OrganizationBatchError('conflict')
        }
        return dependencies.audit.cancelJob({ ...request, expectedRevision: latest.revision }, () => !closed)
      }),
    retry: (value) =>
      operation(value, 'batch-retry', async (parsed) => {
        const request = parsed as OrganizationBatchRetryRequest,
          prior = dependencies.audit.getJob(request.jobId)
        if (!prior || prior.workspaceId !== request.workspaceId) throw new OrganizationBatchError('not-found')
        if (prior.revision !== request.expectedRevision || prior.state === 'running' || prior.phase === 'applied')
          throw new OrganizationBatchError('conflict')
        if (
          cancelIntents.has(prior.jobId) ||
          applications.has(prior.jobId) ||
          retryIntents.has(prior.jobId) ||
          (prior.preview &&
            (hasPreviewSuccessor(prior.jobId) ||
              dependencies.store.previewApplyResult?.(prior.workspaceId, `apply:${prior.jobId}`)))
        )
          throw new OrganizationBatchError('conflict')
        // Fence parent Apply synchronously before a child retry can enter durable IO.
        // Full-copy children own the suggestions; superseded parents must not commit later.
        retryIntents.add(prior.jobId)
        try {
          const original = jobs.get(request.jobId)
          // A fresh mount cannot reconstruct the original private route/config policy. Never guess it.
          if (!original) throw new OrganizationBatchError('unavailable')
          const candidates = await candidatesFor(request.workspaceId, request.sessionIds)
          if (candidates.length !== request.sessionIds.length) throw new OrganizationBatchError('conflict')
          const captured = capture(request.workspaceId, prior.policy.allowCreate, original.captured)
          const started = now()
          const dto = await dependencies.audit.retryJob(
            request,
            () =>
              !closed &&
              !applications.has(prior.jobId) &&
              dependencies.store.snapshot(request.workspaceId).classificationEnabled !== false &&
              candidates.every((item) => eligible(request.workspaceId, item.sessionId)),
          )
          enqueueJob(dto, captured, candidates, started)
          return dto
        } finally {
          retryIntents.delete(prior.jobId)
        }
      }),
    dispose: () => {
      if (disposal) return disposal
      closed = true
      for (const release of releases) release()
      for (const application of applications.values()) application.controller.abort()
      for (const job of jobs.values()) {
        if (job.timer !== undefined) clearTimeout(job.timer)
        stop(job, 'cancelled')
      }
      disposal = (async () => {
        // Wait for real owned work, but never forever: a provider that ignores its
        // AbortSignal must not hold unload/HMR open indefinitely.
        const outcome = await drainWithin(pending)
        if (outcome === 'timed-out') {
          epochs.clear()
          return
        }
        for (const job of jobs.values()) await job.writes
        epochs.clear()
      })()
      return disposal
    },
  }
  return Object.freeze(runner)
}
