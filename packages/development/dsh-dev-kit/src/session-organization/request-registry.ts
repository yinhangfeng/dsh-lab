import { drainWithin } from './drain.js'
import { randomUUID } from 'node:crypto'
import type { OrganizationFence } from './types.js'
import type { OrganizationModelRoute } from './execution.js'

export interface OrganizationRequestKey {
  /** Exact Session/lifecycle identity; matching ids on different objects do not share work. */
  readonly owner: object
  readonly workspaceId: string
  readonly watermark: number
  readonly inputDigest: string
  readonly configGeneration: number
  readonly rosterFence: OrganizationFence
  readonly route: OrganizationModelRoute
  readonly attempt: number
  /** Optional embedding-owned fence (exact live Session, source digest, route and budget). */
  readonly isCurrent?: () => boolean
}
export interface OrganizationRequestContext {
  readonly id: string
  readonly key: string
  readonly signal: AbortSignal
  readonly isCurrent: () => boolean
}
export interface OrganizationRequestJob<R> extends OrganizationRequestContext {
  readonly promise: Promise<R>
  /** A waiter cancellation detaches only that waiter; shared group work is not aborted. */
  wait(signal?: AbortSignal): Promise<R>
}
export type OrganizationRegistryCode =
  | 'invalid-key'
  | 'stale'
  | 'expired'
  | 'capacity'
  | 'closed'
  | 'cancelled'
  | 'request-failed'
export class OrganizationRegistryError extends Error {
  constructor(readonly code: OrganizationRegistryCode) {
    super(`organization-registry:${code}`)
  }
}
export interface OrganizationRequestRegistryOptions {
  readonly maxSessions?: number
  readonly maxJobsPerSession?: number
  readonly maxActivePerSession?: number
}
interface OwnedJob<R> {
  readonly public: OrganizationRequestJob<R>
  readonly controller: AbortController
  active: boolean
  readonly generation: number
}
interface Scope<R> {
  readonly owner: object
  readonly jobs: Map<string, OwnedJob<R>>
  generation: number
  latest: OrganizationRequestKey | undefined
  /** Keys whose last job failed: one fresh attempt is allowed without a new phase. */
  retry: Set<string>
  base: string | undefined
  maxAttempt: number
  maxRosterRevision: number
}
interface EvictedSummary {
  readonly watermark: number
  readonly configGeneration: number
  readonly rosterRevision: number
  readonly attempt: number
  readonly key: string
}
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0')
function failure(code: OrganizationRegistryCode): never {
  throw new OrganizationRegistryError(code)
}

/** Process-local deduplication and cancellation ownership, independent of any Cordis Context. */
export class OrganizationRequestRegistry<R> {
  private readonly scopes = new Map<object, Scope<R>>()
  private readonly evicted = new WeakMap<object, EvictedSummary>()
  private readonly disposed = new WeakSet<object>()
  private readonly active = new Set<Promise<unknown>>()
  private readonly maxSessions: number
  private readonly maxJobs: number
  private readonly maxActive: number
  private closing = false
  private closePromise: Promise<void> | undefined
  constructor(options: OrganizationRequestRegistryOptions = {}) {
    this.maxSessions = options.maxSessions ?? 64
    this.maxJobs = options.maxJobsPerSession ?? 32
    this.maxActive = options.maxActivePerSession ?? 4
    if (![this.maxSessions, this.maxJobs, this.maxActive].every((value) => integer(value) && value > 0))
      failure('capacity')
  }
  private validated(value: OrganizationRequestKey): OrganizationRequestKey {
    if (
      !value.owner ||
      (typeof value.owner !== 'object' && typeof value.owner !== 'function') ||
      !text(value.workspaceId) ||
      !text(value.inputDigest) ||
      !text(value.route?.provider) ||
      !text(value.route?.model) ||
      ![
        value.watermark,
        value.configGeneration,
        value.attempt,
        value.rosterFence?.rosterRevision,
        value.rosterFence?.assignmentRevision,
        value.rosterFence?.assignmentIntent,
        value.rosterFence?.rosterIntent,
      ].every(integer) ||
      (value.isCurrent !== undefined && typeof value.isCurrent !== 'function')
    )
      failure('invalid-key')
    return Object.freeze({
      ...value,
      rosterFence: Object.freeze({ ...value.rosterFence }),
      route: Object.freeze({ ...value.route }),
    })
  }
  private strings(spec: OrganizationRequestKey): { base: string; key: string } {
    const base = JSON.stringify([
      spec.workspaceId,
      spec.watermark,
      spec.inputDigest,
      spec.configGeneration,
      spec.rosterFence.rosterRevision,
      spec.rosterFence.assignmentRevision,
      spec.rosterFence.assignmentIntent,
      spec.rosterFence.rosterIntent,
      spec.route.provider,
      spec.route.model,
    ])
    return { base, key: JSON.stringify([base, spec.attempt]) }
  }
  private current(spec: OrganizationRequestKey): boolean {
    try {
      return !this.closing && !this.disposed.has(spec.owner) && (spec.isCurrent?.() ?? true)
    } catch {
      return false
    }
  }
  private scope(spec: OrganizationRequestKey, key: string): Scope<R> {
    let scope = this.scopes.get(spec.owner)
    if (scope) {
      this.scopes.delete(spec.owner)
      this.scopes.set(spec.owner, scope)
      return scope
    }
    const summary = this.evicted.get(spec.owner)
    if (
      summary &&
      (key === summary.key ||
        (spec.watermark <= summary.watermark &&
          spec.configGeneration <= summary.configGeneration &&
          spec.rosterFence.rosterRevision <= summary.rosterRevision &&
          spec.attempt <= summary.attempt))
    )
      failure('expired')
    if (this.scopes.size >= this.maxSessions) {
      const candidate = [...this.scopes.values()].find((item) => [...item.jobs.values()].every((job) => !job.active))
      if (!candidate) failure('capacity')
      if (candidate.latest)
        this.evicted.set(candidate.owner, {
          watermark: candidate.latest.watermark,
          configGeneration: candidate.latest.configGeneration,
          rosterRevision: candidate.maxRosterRevision,
          attempt: candidate.maxAttempt,
          key: this.strings(candidate.latest).key,
        })
      candidate.generation++
      this.scopes.delete(candidate.owner)
    }
    scope = {
      owner: spec.owner,
      jobs: new Map(),
      generation: 0,
      latest: undefined,
      retry: new Set(),
      base: undefined,
      maxAttempt: summary?.attempt ?? 0,
      maxRosterRevision: summary?.rosterRevision ?? 0,
    }
    this.scopes.set(spec.owner, scope)
    return scope
  }
  getOrStart(
    specification: OrganizationRequestKey,
    run: (context: OrganizationRequestContext) => Promise<R>,
  ): OrganizationRequestJob<R> {
    if (this.closing) failure('closed')
    const spec = this.validated(specification)
    if (this.disposed.has(spec.owner) || !this.current(spec)) failure('stale')
    const { base, key } = this.strings(spec)
    const scope = this.scope(spec, key)
    const existing = scope.jobs.get(key)
    if (existing) {
      if (!existing.public.isCurrent()) failure('stale')
      return existing.public
    }
    // A failed job releases its key once: the same prompt must be able to dispatch
    // again instead of replaying the cached rejection forever.
    const retryable = scope.retry.delete(key)
    if (
      !retryable &&
      scope.latest &&
      (spec.watermark < scope.latest.watermark ||
        spec.configGeneration < scope.latest.configGeneration ||
        (base === scope.base && spec.attempt <= scope.latest.attempt))
    )
      failure('stale')
    const changed = base !== scope.base || spec.attempt !== scope.latest?.attempt
    const newerPhase =
      scope.latest !== undefined &&
      (spec.watermark > scope.latest.watermark || spec.configGeneration > scope.latest.configGeneration)
    if (changed) {
      scope.generation++
      for (const [oldKey, old] of scope.jobs) {
        old.controller.abort(new OrganizationRegistryError('stale'))
        // Retain same-phase tombstones: reverting a route/digest/attempt must not dispatch an old key again.
        if (!old.active && newerPhase) scope.jobs.delete(oldKey)
      }
    }
    if (
      scope.jobs.size >= this.maxJobs ||
      [...scope.jobs.values()].filter((job) => job.active).length >= this.maxActive
    )
      failure('capacity')
    scope.base = base
    scope.latest = spec
    scope.maxAttempt = Math.max(scope.maxAttempt, spec.attempt)
    scope.maxRosterRevision = Math.max(scope.maxRosterRevision, spec.rosterFence.rosterRevision)
    const generation = scope.generation,
      controller = new AbortController(),
      id = randomUUID()
    let resolve!: (result: R) => void, reject!: (error: unknown) => void
    const promise = new Promise<R>((yes, no) => {
      resolve = yes
      reject = no
    })
    const isCurrent = (): boolean =>
      !controller.signal.aborted &&
      this.scopes.get(spec.owner) === scope &&
      scope.generation === generation &&
      this.current(spec)
    const job: OrganizationRequestJob<R> = Object.freeze({
      id,
      key,
      signal: controller.signal,
      isCurrent,
      promise,
      wait: (signal?: AbortSignal) => {
        if (!isCurrent()) return Promise.reject(new OrganizationRegistryError('stale'))
        if (signal?.aborted) return Promise.reject(new OrganizationRegistryError('cancelled'))
        return new Promise<R>((yes, no) => {
          let settled = false
          const finish = (value: R | undefined, error?: OrganizationRegistryError): void => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', cancelled)
            if (error) no(error)
            else if (!isCurrent()) no(new OrganizationRegistryError('stale'))
            else yes(value as R)
          }
          const cancelled = (): void => finish(undefined, new OrganizationRegistryError('cancelled'))
          signal?.addEventListener('abort', cancelled, { once: true })
          void promise.then(
            (value) => finish(value),
            (error) =>
              finish(
                undefined,
                error instanceof OrganizationRegistryError ? error : new OrganizationRegistryError('request-failed'),
              ),
          )
        })
      },
    })
    const owned: OwnedJob<R> = { public: job, controller, active: true, generation }
    // Publish before any user operation or asynchronous preparation can re-enter.
    scope.jobs.set(key, owned)
    let retryableFailure = false
    const work = Promise.resolve().then(async () => {
      try {
        if (!isCurrent()) failure('stale')
        const value = await run(job)
        if (!isCurrent()) failure('stale')
        resolve(value)
      } catch (error) {
        // Only a genuine execution failure is retryable; a fence/closed rejection
        // must keep the key retired so a superseded request cannot resurrect.
        retryableFailure = !(
          error instanceof OrganizationRegistryError &&
          (error.code === 'stale' || error.code === 'closed')
        )
        reject(
          error instanceof OrganizationRegistryError
            ? error
            : new OrganizationRegistryError(controller.signal.aborted ? 'stale' : 'request-failed'),
        )
      } finally {
        owned.active = false
        // A failed or cancelled job is not an answer: drop it so the next request
        // starts fresh work instead of replaying a cached rejection forever.
        if (retryableFailure) {
          // A real failure may be retried once; an aborted/stale job stays fenced so
          // a superseded request can never dispatch again.
          scope.jobs.delete(key)
          scope.retry.add(key)
        } else if (controller.signal.aborted) {
          scope.jobs.delete(key)
        } else if (
          scope.latest &&
          (scope.latest.watermark > spec.watermark || scope.latest.configGeneration > spec.configGeneration)
        ) {
          scope.jobs.delete(key)
        }
      }
    })
    this.active.add(work)
    void work.then(
      () => this.active.delete(work),
      () => this.active.delete(work),
    )
    // A detached request may have no waiters, but its cached rejection remains inspectable.
    void promise.catch(() => {})
    return job
  }
  invalidate(owner: object): void {
    const scope = this.scopes.get(owner)
    if (!scope) return
    scope.generation++
    for (const job of scope.jobs.values()) job.controller.abort(new OrganizationRegistryError('stale'))
  }
  disposeSession(owner: object): void {
    this.disposed.add(owner)
    this.invalidate(owner)
  }
  invalidateAll(): void {
    for (const owner of this.scopes.keys()) this.invalidate(owner)
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.invalidateAll()
    this.closePromise = (async () => {
      // Bounded: one provider ignoring AbortSignal must not block the owner's unload.
      if ((await drainWithin(this.active)) === 'timed-out') {
        this.scopes.clear()
        return
      }
      this.scopes.clear()
    })()
    return this.closePromise
  }
}
