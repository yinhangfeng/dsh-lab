import { drainWithin } from './drain.js'
import { forkBaseTitle, forkParentOf, type ForkCandidate } from './fork-inheritance.js'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {
  SessionTitleProvider,
  SessionTitleProviderRequest,
  SessionTitleProviderResult,
  SessionTitleSnapshot,
} from '@deepseek-ai/dsh-session-title'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  OrganizationAutomaticAcceptance,
  nativeOrganizationTitle,
  type OrganizationAcceptanceAudit,
  type OrganizationAcceptanceOutcome,
  type OrganizationAutomaticStore,
} from './automatic.js'
import {
  executeOrganizationRequest,
  resolveOrganizationRoute,
  OrganizationExecutionError,
  type OrganizationExecutionAudit,
  type OrganizationExecutionConfig,
  type OrganizationExecutionDependencies,
  type OrganizationExecutionResult,
  type OrganizationModelRoute,
} from './execution.js'
import {
  createOrganizationInput,
  isNonOrdinaryOrigin,
  reduceOrganizationInput,
  withOrganizationTitleMessages,
  type OrganizationInputState,
} from './input.js'
import { prepareUnifiedOrganizationInput, type PreparedUnifiedOrganizationInput } from './prompt.js'
import {
  OrganizationRequestRegistry,
  OrganizationRegistryError,
  type OrganizationRequestJob,
  type OrganizationRequestRegistryOptions,
} from './request-registry.js'
import type { OrganizationFence } from './types.js'

export const ORGANIZATION_TITLE_PROVIDER_ID = 'dev-kit-session-organization'
export interface OrganizationCoordinatorConfig extends OrganizationExecutionConfig {
  readonly enabled: boolean
  readonly allowCreate: boolean
  readonly titleMaxLength: number
}
export interface OrganizationCoordinatorDependencies {
  readonly sessions: Pick<Context['sessions'], 'get' | 'list'>
  readonly workspaceRegistry: Pick<Context['workspaceRegistry'], 'get' | 'list'> & {
    /** Archived members take no automatic group work; the batch applies the same rule. */
    readonly archivedSessionIds?: readonly SessionId[] | undefined
  }
  readonly sessionTitle: Pick<Context['sessionTitle'], 'get'>
  readonly llm?: OrganizationExecutionDependencies['llm']
  readonly store: OrganizationAutomaticStore
  /** These ports must already be open, durable and owned by the parent assembly. */
  readonly executionAudit: OrganizationExecutionAudit
  readonly acceptanceAudit: OrganizationAcceptanceAudit
}
export interface OrganizationCoordinatorOptions {
  readonly config: () => OrganizationCoordinatorConfig
  readonly on?: Context['on']
  readonly registry?: OrganizationRequestRegistryOptions
  readonly maxQueuedSessions?: number
  /**
   * True while this module owns the native title provider, which then schedules
   * ordinary prompts itself. Absent or false means self-scheduling: every
   * eligible Session dispatches, because no other owner will do it.
   */
  readonly nativeScheduling?: () => boolean
  readonly report?: (code: OrganizationCoordinatorCode) => void
}
export type OrganizationCoordinatorCode =
  | 'disabled'
  | 'unavailable'
  | 'no-route'
  | 'no-own-human'
  | 'stale'
  | 'capacity'
  | 'invalid-title'
  | 'request-failed'
  /** The ownership drain stopped waiting for work that ignores AbortSignal. */
  | 'drain-timeout'
export class OrganizationCoordinatorError extends Error {
  constructor(readonly code: OrganizationCoordinatorCode) {
    super(`organization-coordinator:${code}`)
  }
}
export type OrganizationCoordinatorGroupResult =
  | OrganizationAcceptanceOutcome
  | { readonly status: 'unavailable'; readonly reason: OrganizationCoordinatorCode }
export interface OrganizationCoordinatorHandle {
  /** Exposed, NOT registered here. Parent replaces the old provider only after readiness. */
  readonly provider: SessionTitleProvider
  /** Registers owned observers, not a Native title provider. Idempotent. */
  readonly start: () => void
  /** Invalidates synchronously; resolves after the old requests/acceptance consumers drain. */
  readonly changedConfig: () => Promise<void>
  readonly classifySession: (session: Session) => Promise<OrganizationCoordinatorGroupResult>
  /** Bounded projection, useful for read-only diagnostics. Never derives Session history. */
  readonly inputFor: (session: Session) => OrganizationInputState | undefined
  readonly dispose: () => Promise<void>
}
interface CapturedInput {
  readonly generation: number
  readonly configGeneration: number
  readonly configKey: string
  readonly config: OrganizationCoordinatorConfig
  readonly route: OrganizationModelRoute
  readonly workspaceId: string
  readonly watermark: number
  readonly digest: string
  readonly prepared: PreparedUnifiedOrganizationInput
  readonly originalFence: OrganizationFence
  readonly groupWanted: boolean
  job?: OrganizationRequestJob<OrganizationExecutionResult>
  group?: Promise<OrganizationAcceptanceOutcome>
}
interface Sidecar {
  input: OrganizationInputState
  /** Public logged route, separate when the getter/Native request supplies no event seq. */
  route: OrganizationModelRoute | null
  /** Only events observed after enabling this coordinator can trigger automatic groups. */
  readonly futureSeq: number
  generation: number
  configGeneration: number
  captured?: CapturedInput
  disposed: boolean
}
const sameRoute = (left: OrganizationModelRoute | null | undefined, right: OrganizationModelRoute | null | undefined) =>
  left?.provider === right?.provider && left?.model === right?.model
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const configKey = (value: OrganizationCoordinatorConfig): string =>
  JSON.stringify([
    value.enabled,
    value.allowCreate,
    value.titleMaxLength,
    value.maxInputBytes,
    value.maxOutputBytes,
    value.maxOutputTokens,
    value.timeoutMs,
    value.provider ?? null,
    value.model ?? null,
  ])
function safeCode(error: unknown): OrganizationCoordinatorCode {
  if (error instanceof OrganizationCoordinatorError) return error.code
  if (error instanceof OrganizationExecutionError && error.code === 'no-route') return 'no-route'
  if (error instanceof OrganizationRegistryError)
    return error.code === 'capacity' ? 'capacity' : error.code === 'request-failed' ? 'request-failed' : 'stale'
  return 'unavailable'
}

/**
 * Unified auxiliary business owner. The shared request and the group consumer outlive
 * a Native caller's private wait signal; only Core may accept/append a Native title.
 * No Agent, cold history, credentials, profile, timers or provider replacement is owned here.
 */
export function createOrganizationCoordinator(
  dependencies: OrganizationCoordinatorDependencies,
  options: OrganizationCoordinatorOptions,
): OrganizationCoordinatorHandle {
  if (
    typeof dependencies.executionAudit?.persistPreparedRequest !== 'function' ||
    typeof dependencies.executionAudit?.persistTerminal !== 'function' ||
    typeof dependencies.acceptanceAudit?.persistOutcome !== 'function'
  )
    throw new OrganizationCoordinatorError('unavailable')
  const registry = new OrganizationRequestRegistry<OrganizationExecutionResult>(options.registry)
  const acceptance = new OrganizationAutomaticAcceptance(dependencies.store, dependencies.acceptanceAudit)
  const sidecars = new WeakMap<Session, Sidecar>()
  const queued = new Map<Session, Sidecar>()
  const active = new Set<Promise<unknown>>()
  const releases: Array<() => void> = []
  const queueLimit = options.maxQueuedSessions ?? options.registry?.maxSessions ?? 64
  if (!sequence(queueLimit) || queueLimit < 1) throw new OrganizationCoordinatorError('capacity')
  let generation = 0,
    started = false,
    closed = false,
    scheduled = false
  let disposal: Promise<void> | undefined
  let membership = new Map<string, string>()
  const report = (error: unknown): void => {
    try {
      options.report?.(safeCode(error))
    } catch {
      // Diagnostics neither mutate resources nor change request ownership.
    }
  }
  const track = <T>(promise: Promise<T>): Promise<T> => {
    active.add(promise)
    void promise.then(
      () => active.delete(promise),
      () => active.delete(promise),
    )
    return promise
  }
  const enabled = (): boolean => {
    try {
      return !closed && options.config().enabled === true
    } catch {
      return false
    }
  }
  const live = (session: Session): boolean => !closed && dependencies.sessions.get(session.id) === session
  const stateFor = (session: Session, firstObservedSeq = Number(session.seq)): Sidecar => {
    let state = sidecars.get(session)
    if (!state) {
      // Do not replace an unknown inherited cut with zero. No history bootstrap here.
      const cut = sequence(session.inheritedEventCount) ? Number(session.inheritedEventCount) : undefined
      const input = createOrganizationInput(session.header, cut)
      state = {
        input: { ...input, truncated: input.truncated || firstObservedSeq > 0 },
        route: null,
        futureSeq: firstObservedSeq,
        generation: 0,
        configGeneration: generation,
        disposed: false,
      }
      sidecars.set(session, state)
    }
    if (state.configGeneration !== generation) {
      state.configGeneration = generation
      state.generation++
      delete state.captured
    }
    return state
  }
  const invalidate = (session: Session, state: Sidecar): void => {
    state.generation++
    delete state.captured
    registry.invalidate(session)
  }
  const refreshMembership = (): void => {
    const next = new Map<string, string>()
    for (const workspace of dependencies.workspaceRegistry.list()) {
      for (const id of workspace.sessionIds) {
        // Ambiguous accounting is unavailable, never a guessed cwd/global scope.
        if (next.has(id)) next.set(id, '')
        else next.set(id, workspace.id)
      }
    }
    membership = next
  }
  const currentMembership = (session: Session, workspaceId: string): boolean => {
    const workspace = dependencies.workspaceRegistry.get(
      workspaceId as Parameters<Context['workspaceRegistry']['get']>[0],
    )
    return workspace !== undefined && workspace.sessionIds.includes(session.id)
  }
  const current = (session: Session, state: Sidecar, captured: CapturedInput): boolean => {
    try {
      return (
        live(session) &&
        enabled() &&
        !state.disposed &&
        sidecars.get(session) === state &&
        state.captured === captured &&
        state.generation === captured.generation &&
        generation === captured.configGeneration &&
        configKey(options.config()) === captured.configKey &&
        state.input.humanWatermark === captured.watermark &&
        sameRoute(resolveOrganizationRoute(captured.config, state.route ?? undefined), captured.route) &&
        currentMembership(session, captured.workspaceId)
      )
    } catch {
      return false
    }
  }
  const setRoute = (session: Session, state: Sidecar, route: OrganizationModelRoute): void => {
    if (sameRoute(state.route, route)) return
    state.route = { ...route }
    invalidate(session, state)
  }
  const capture = (
    session: Session,
    state: Sidecar,
    native?: SessionTitleProviderRequest,
    /** An explicit reclassify asks again even though the Session is already settled. */
    forceGroup = false,
  ): CapturedInput => {
    if (!enabled()) throw new OrganizationCoordinatorError('disabled')
    if (!live(session) || state.disposed) throw new OrganizationCoordinatorError('stale')
    const config = Object.freeze({ ...options.config() })
    if (typeof config.allowCreate !== 'boolean' || typeof config.enabled !== 'boolean')
      throw new OrganizationCoordinatorError('unavailable')
    // Native provides an exact logged route; a sidecar reads the public fold only on
    // a scheduling turn and only if no live header has been observed since enabling.
    if (native?.route) {
      if (state.route && !sameRoute(state.route, native.route)) throw new OrganizationCoordinatorError('stale')
      setRoute(session, state, native.route)
    } else if (state.route === null) {
      const logged = session.requestHeader()?.config
      if (logged) setRoute(session, state, logged)
    }
    const route = resolveOrganizationRoute(config, state.route ?? undefined)
    const workspaceId = membership.get(session.id)
    if (!workspaceId || !currentMembership(session, workspaceId)) throw new OrganizationCoordinatorError('unavailable')
    const workspaceSnapshot = dependencies.store.snapshot(workspaceId)
    const classificationWanted = workspaceSnapshot.classificationEnabled !== false
    const title: SessionTitleSnapshot | undefined = native?.currentTitle ?? dependencies.sessionTitle.get(session)
    if (!classificationWanted && title?.source.kind === 'user') throw new OrganizationCoordinatorError('disabled')
    const assignment = dependencies.store.assignment(workspaceId, session.id)
    const archived = dependencies.workspaceRegistry.archivedSessionIds?.includes(session.id) === true
    // Automatic grouping stops at the first decision. A Session that already names a
    // task set — placed by the model or by the user — is settled; re-deciding it on
    // every later prompt would silently undo a manual move. Only an explicit
    // reclassify (classifySession) asks again, and it skips this capture entirely.
    // An archived Session is settled by definition: its history is closed, so a later
    // message must not file it into a category, and an explicit reclassify agrees.
    const groupWanted =
      classificationWanted &&
      !archived &&
      !isNonOrdinaryOrigin(state.input.origin) &&
      (forceGroup || (assignment?.taskSetId ?? null) === null)
    const previous = state.captured
    // Same logical generation has ONE captured input. Native canonical enrichment
    // must not start a second call after a pinned sidecar began the same watermark.
    if (
      previous &&
      previous.generation === state.generation &&
      previous.configGeneration === generation &&
      previous.configKey === configKey(config) &&
      sameRoute(previous.route, route) &&
      (previous.job !== undefined || previous.prepared.options.classificationWanted === groupWanted)
    )
      return previous
    if (native) {
      const own = state.input.ownHumanWatermark
      const canonical = withOrganizationTitleMessages(state.input, native.messages)
      const last = canonical.recent.at(-1)?.seq ?? canonical.first?.seq
      // A delayed Native revision must not dispatch old text under the newer
      // live watermark merely because canonical supplementation retains its max.
      if (state.input.humanWatermark !== null && (last === undefined || last < state.input.humanWatermark))
        throw new OrganizationCoordinatorError('stale')
      state.input = {
        ...canonical,
        // Canonical historical input is context, not a newly observed own prompt.
        ownHumanWatermark: own,
      }
    }
    const watermark = state.input.humanWatermark
    if (watermark === null) throw new OrganizationCoordinatorError('no-own-human')
    const originalFence = Object.freeze({ ...dependencies.store.captureFence(workspaceId, session.id) })
    const prepared = prepareUnifiedOrganizationInput(state.input, {
      taxonomy: workspaceSnapshot.taskSets,
      classificationWanted: groupWanted,
      ...(assignment === undefined ? {} : { assignment }),
      ...(title === undefined ? {} : { currentTitle: title }),
      // Output preparation is shared even when title is pinned. Only the Native
      // consumer decides whether that channel is wanted/acceptable.
      titleWanted: true,
      allowCreate: config.allowCreate,
      titleMaxLength: config.titleMaxLength,
      maxInputBytes: config.maxInputBytes,
      maxOutputBytes: config.maxOutputBytes,
    })
    const captured: CapturedInput = {
      generation: state.generation,
      configGeneration: generation,
      configKey: configKey(config),
      config,
      route,
      workspaceId,
      watermark,
      // Routing/source epoch is a logical-input fence even when the explicit
      // auxiliary pair and bounded text stay unchanged after a primary-route edit.
      digest: createHash('sha256')
        .update(prepared.system)
        .update('\0')
        .update(prepared.input)
        .update('\0')
        .update(JSON.stringify([state.generation, state.route?.provider ?? null, state.route?.model ?? null]))
        .digest('hex'),
      prepared,
      originalFence,
      groupWanted: groupWanted && state.input.ownHumanWatermark !== null,
    }
    state.captured = captured
    return captured
  }
  const getOrStart = (session: Session, state: Sidecar, captured: CapturedInput) => {
    if (captured.job) return captured.job
    const llm = dependencies.llm
    if (!llm) throw new OrganizationCoordinatorError('unavailable')
    let executionStarted = false
    const job = registry.getOrStart(
      {
        owner: session,
        workspaceId: captured.workspaceId,
        watermark: captured.watermark,
        inputDigest: captured.digest,
        configGeneration: captured.configGeneration,
        rosterFence: captured.originalFence,
        route: captured.route,
        attempt: 0,
        // Manual group/roster edits fence group acceptance, NOT the Native title.
        isCurrent: () => current(session, state, captured),
      },
      (shared) => {
        // A workspace off between capture and dispatch downgrades ONLY the category
        // channel. Do not invalidate a Native title or claim the provider was stopped.
        const classificationDisabled = dependencies.store.snapshot(captured.workspaceId).classificationEnabled === false
        if (classificationDisabled && dependencies.sessionTitle.get(session)?.source.kind === 'user')
          throw new OrganizationCoordinatorError('disabled')
        const prepared =
          classificationDisabled && captured.prepared.options.classificationWanted !== false
            ? prepareUnifiedOrganizationInput(state.input, {
                ...captured.prepared.options,
                classificationWanted: false,
              })
            : captured.prepared
        executionStarted = true
        return executeOrganizationRequest({ llm, audit: dependencies.executionAudit }, captured.config, {
          id: shared.id,
          sessionId: session.id,
          mainRoute: captured.route,
          prepared,
          signal: shared.signal,
        })
      },
    )
    captured.job = job
    track(job.promise)
    // The registry can cancel a published job before invoking its executor. In
    // that case only, persist an undispatched terminal record; started execution
    // owns its own exact prepared/terminal audit and must never be double-audited.
    void track(
      job.promise.catch(async () => {
        if (!executionStarted)
          await dependencies.executionAudit.persistTerminal(
            Object.freeze({
              id: job.id,
              preparedAcknowledged: false,
              status: 'cancelled',
              stage: 'input',
              code: 'cancelled',
            }),
          )
      }),
    ).catch(report)
    if (captured.groupWanted) {
      captured.group = track(
        job.promise.then((response) =>
          acceptance.accept({
            id: job.id,
            workspaceId: captured.workspaceId,
            sessionId: session.id,
            inputSeq: captured.watermark,
            originalFence: captured.originalFence,
            allowCreate: captured.config.allowCreate,
            response,
            signal: job.signal,
            configGeneration: captured.configGeneration,
            currentConfigGeneration: () => generation,
            isCurrent: () => job.isCurrent() && current(session, state, captured),
          }),
        ),
      )
      void captured.group.catch(report)
    }
    return job
  }
  const classify = async (session: Session): Promise<OrganizationCoordinatorGroupResult> => {
    try {
      if (!enabled()) throw new OrganizationCoordinatorError('disabled')
      if (isNonOrdinaryOrigin(session.header.origin)) return { status: 'skipped', reason: 'keep' }
      const state = stateFor(session)
      if (state.input.ownHumanWatermark === null) throw new OrganizationCoordinatorError('no-own-human')
      refreshMembership()
      const workspaceId = membership.get(session.id)
      if (!workspaceId) throw new OrganizationCoordinatorError('unavailable')
      if (dependencies.store.snapshot(workspaceId).classificationEnabled === false)
        return { status: 'skipped', reason: 'stale' }
      // Join the work this generation already started for a group. A capture that
      // asked only for a title cannot answer an explicit reclassify, and `capture`
      // would hand its finished job back instead of asking again, so that one is
      // dropped and rebuilt with the group channel on.
      const current = state.captured
      const joinable = current !== undefined && current.generation === state.generation && current.groupWanted
      if (!joinable) invalidate(session, state)
      const captured = joinable ? current : capture(session, state, undefined, true)
      getOrStart(session, state, captured)
      // A title-only capture never acquires classification work later merely
      // because the workspace was re-enabled at the same human watermark.
      return captured.group ? await captured.group : { status: 'skipped', reason: 'keep' }
    } catch (error) {
      report(error)
      return { status: 'unavailable', reason: safeCode(error) }
    }
  }
  const queueAutomatic = (session: Session, state: Sidecar): void => {
    if (!enabled() || state.disposed || isNonOrdinaryOrigin(session.header.origin)) return
    if (!queued.has(session) && queued.size >= queueLimit) {
      report(new OrganizationCoordinatorError('capacity'))
      return
    }
    queued.set(session, state)
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const batch = [...queued]
      queued.clear()
      if (!enabled()) return
      // With the native title provider in place it schedules ordinary prompts, so
      // this queue stays a pinned-title fallback. Without it — the slot is owned by
      // another provider — every eligible Session must dispatch from here instead.
      const nativeScheduling = options.nativeScheduling?.() === true
      const eligible = batch.filter(([owner, state]) => {
        try {
          return (
            live(owner) &&
            !state.disposed &&
            state.input.ownHumanWatermark !== null &&
            (!nativeScheduling || dependencies.sessionTitle.get(owner)?.source.kind === 'user')
          )
        } catch (error) {
          report(error)
          return false
        }
      })
      if (eligible.length === 0) return
      try {
        refreshMembership()
      } catch (error) {
        report(error)
        return
      }
      for (const [owner, sidecar] of eligible) {
        try {
          // Dispatch after the append callbacks unwind; capture re-checks the
          // workspace gate, so a disabled scope or locked row still skips here.
          const workspaceId = membership.get(owner.id)
          if (!workspaceId || dependencies.store.snapshot(workspaceId).classificationEnabled === false) continue
          // This fallback exists only to obtain the group work the Native scheduler
          // will not start for a user-titled Session; a settled Session needs none,
          // and a title-only call for a pinned title would be spent for nothing.
          if ((dependencies.store.assignment(workspaceId, owner.id)?.taskSetId ?? null) !== null) continue
          getOrStart(owner, sidecar, capture(owner, sidecar))
        } catch (error) {
          report(error)
        }
      }
    })
  }
  /**
   * File a fork where its source lives.
   *
   * The Host records no lineage for an ordinary fork, so the child's numbered title
   * is the only trace; fork-inheritance.ts turns it into a parent. An inherited
   * category is a normal assignment, so the automatic classifier treats the fork as
   * settled and never revisits it.
   */
  const inheritForkGroup = (session: Session, state: Sidecar): boolean => {
    try {
      // The seeded check runs first: it is one header read on the common path, while
      // the membership refresh below scans every Workspace.
      if (session.header.isSeeded !== true) return false
      refreshMembership()
      const workspaceId = membership.get(session.id)
      if (!workspaceId) return false
      if (dependencies.store.assignment(workspaceId, session.id) !== undefined) return false
      const title = state.input.title?.title
      if (title === undefined) return false
      const base = forkBaseTitle(title)
      if (base === undefined) return false
      const candidates: ForkCandidate[] = []
      for (const id of dependencies.workspaceRegistry.get(WorkspaceId(workspaceId))?.sessionIds ?? []) {
        const other = dependencies.sessions.get(id)
        if (other === undefined) continue
        const otherTitle = dependencies.sessionTitle.get(other)?.title
        if (otherTitle === undefined) continue
        candidates.push({ id, title: otherTitle, isSeeded: other.header.isSeeded === true })
      }
      const parentId = forkParentOf(candidates, session.id, base)
      if (parentId === undefined) return false
      const inherited = dependencies.store.assignment(workspaceId, parentId)?.taskSetId ?? null
      if (inherited === null) return false
      void dependencies.store
        .assignAutomatic({
          workspaceId,
          sessionId: session.id,
          taskSetId: inherited,
          inputSeq: 0,
          reason: '',
          fence: dependencies.store.captureFence(workspaceId, session.id),
          isCurrent: () => !closed && !state.disposed,
        })
        .catch(() => undefined)
      return true
    } catch {
      /* Inheritance improves the default; it is never a precondition for observing. */
      return false
    }
  }
  const observe = (session: Session, event: SessionEvent): void => {
    if (!enabled() || !live(session) || isNonOrdinaryOrigin(session.header.origin)) return
    // Irrelevant events do not allocate or touch a sidecar. Fixed reducer slots
    // bound all content/surface work; no registry/workspace/history reads here.
    if (
      event.type !== 'user/message' &&
      event.type !== 'assistant/message' &&
      event.type !== 'request/header' &&
      (event.type as string) !== 'session/title' &&
      (event.type as string) !== 'agent-preset/selected' &&
      (event.surfaceOp === undefined || event.surfaceOp === 'append')
    )
      return
    const state = stateFor(session, Number(event.seq))
    if (state.disposed) return
    const previous = state.input
    const previousRoute = state.route
    const reduced = reduceOrganizationInput(previous, event)
    // An observed real own future event is the only automatic group trigger.
    const own =
      event.type === 'user/message' &&
      event.data.source.kind === 'user' &&
      event.seq >= state.futureSeq &&
      session.isOwnSeq(event.seq) &&
      reduced.humanWatermark === event.seq &&
      previous.humanWatermark !== reduced.humanWatermark
    state.input =
      reduced.ownHumanWatermark !== previous.ownHumanWatermark && !own
        ? { ...reduced, ownHumanWatermark: previous.ownHumanWatermark }
        : reduced
    if (event.type === 'request/header') state.route = state.input.route
    const replaced = event.surfaceOp !== undefined && event.surfaceOp !== 'append'
    if (replaced || previous.humanWatermark !== state.input.humanWatermark || !sameRoute(previousRoute, state.route))
      invalidate(session, state)
    // The fork service renames a child to the source's title plus a free fork number;
    // that rename is the only lineage a plugin can read.
    const inherited = (event.type as string) === 'session/title' && inheritForkGroup(session, state)
    // Rename can happen after Native scheduling but before provider invocation.
    // A pre-existing shared capture is reused; a pin itself never aborts group work.
    // A fork that just inherited a category is settled, so it asks for nothing.
    if (
      !inherited &&
      (own || ((event.type as string) === 'session/title' && state.input.title?.source.kind === 'user'))
    )
      queueAutomatic(session, state)
  }
  const start = (): void => {
    if (started || closed) return
    started = true
    try {
      refreshMembership()
      for (const session of dependencies.sessions.list()) {
        if (!isNonOrdinaryOrigin(session.header.origin)) stateFor(session)
      }
      if (!options.on) return
      releases.push(options.on('session/event', observe))
      releases.push(
        options.on('session/created', (session) => {
          if (!isNonOrdinaryOrigin(session.header.origin)) stateFor(session)
        }),
      )
      releases.push(
        options.on('session/disposed', (session) => {
          const state = sidecars.get(session)
          if (state) state.disposed = true
          queued.delete(session)
          registry.disposeSession(session)
        }),
      )
      releases.push(
        options.on('llm/stream', (request: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
          // Constant-work identity filter; return the original stream untouched.
          if (enabled() && request.sessionId !== undefined && isAgentLoopRequest(request)) {
            const session = dependencies.sessions.get(request.sessionId)
            const state = session === undefined ? undefined : sidecars.get(session)
            // Do not guess an unlogged route or treat auxiliary purpose as LOOP identity.
            if (session && state && sameRoute(state.route, request)) queueAutomatic(session, state)
          }
          return next()
        }),
      )
    } catch (error) {
      for (const release of releases.splice(0)) release()
      started = false
      throw new OrganizationCoordinatorError(safeCode(error))
    }
  }
  const drain = async (): Promise<void> => {
    // Bounded for the same reason as the registry: a provider ignoring AbortSignal
    // must not keep a plugin toggle pending forever.
    if ((await drainWithin(active)) === 'timed-out') report('drain-timeout')
  }
  const provider: SessionTitleProvider = Object.freeze({
    id: ORGANIZATION_TITLE_PROVIDER_ID as SessionTitleProvider['id'],
    automatic: 'all-prompts',
    generate: (request: SessionTitleProviderRequest): Promise<SessionTitleProviderResult> =>
      track(
        (async () => {
          try {
            if (!enabled()) throw new OrganizationCoordinatorError('disabled')
            refreshMembership()
            const state = stateFor(request.session)
            const captured = capture(request.session, state, request)
            const job = getOrStart(request.session, state, captured)
            // Native caller cancellation only detaches this wait; shared execution
            // and independent automatic group acceptance retain their own lifetime.
            const response = await job.wait(request.signal)
            const nativeTitle = request.currentTitle ?? dependencies.sessionTitle.get(request.session)
            const kind = nativeTitle?.source.kind
            const result = nativeOrganizationTitle(
              response,
              kind === 'fallback' || kind === 'provider',
              request.signal,
              () => job.isCurrent(),
            )
            if (!result) throw new OrganizationCoordinatorError('invalid-title')
            return result
          } catch (error) {
            const code = safeCode(error)
            // Automatic work has no UI of its own: a capacity/audit/provider failure
            // must still be visible in the Host log as a closed-vocabulary code.
            report(code)
            throw new OrganizationCoordinatorError(code)
          }
        })(),
      ),
  })
  return Object.freeze({
    provider,
    start,
    changedConfig: () => {
      generation++
      queued.clear()
      registry.invalidateAll()
      return drain()
    },
    classifySession: (session: Session) => track(classify(session)),
    inputFor: (session: Session) => sidecars.get(session)?.input,
    dispose: () => {
      if (disposal) return disposal
      closed = true
      generation++
      queued.clear()
      membership.clear()
      for (const release of releases.splice(0)) release()
      const stopped = registry.close()
      disposal = Promise.all([stopped, drain()]).then(() => undefined)
      return disposal
    },
  })
}
