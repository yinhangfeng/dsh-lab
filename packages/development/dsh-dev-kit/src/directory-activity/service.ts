import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-storage'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {
  AgentDirectories,
  Coverage,
  DirectoryEntry,
  DirectorySnapshot,
  DirectorySummary,
  DirectoryReadOptions,
  ExecutionReceipt,
  SessionSource,
  SourceEvent,
  PathUse,
  RecentDirectory,
} from '../types.js'
import { ActivityCollector, initialActivity, isCwdChangeEvent, type ActivityFact } from './activity.js'
import { executionReceipt, pathApi, record, resolvePath, string, tracksDirectory, type CallInput } from './adapters.js'
import { GitResolver, hostGitWorld, type GitIdentityFence } from './git.js'
import type { BudgetedGitWorld, ProbeBudgetOptions } from './probe-budget.js'
import { CHECKOUT_STATUS_TTL_MS, CheckoutStatusCache } from './git-status.js'

/**
 * Shortest gap between two background Git probe passes for one Session. Together
 * with the budgeted probe rate this bounds how long an observation can sit before
 * it is replaced, which is why it must stay below {@link CHECKOUT_STATUS_TTL_MS}.
 */
const GIT_REFRESH_GATE_MS = 5_000
import { buildDirectoriesFromCache, resolutionKey } from './history.js'
import { ActivityStore, type StoredActivity } from './store.js'
import { WriteCoalescer } from './write-coalescer.js'

/**
 * How long one visible reader's demand keeps a background probe pass running.
 *
 * A client renews at most every 30 s (its demand gate), so a shorter window would
 * cut a long pass off between demands: with the 4 starts/s budget a 17-path pass
 * with due identities needs ~17 s. Each new demand extends the window.
 */
const GIT_DEMAND_WINDOW_MS = 30_000

/** How many observed checkouts the lightweight summary carries for directory picking. */
const RECENT_DIRECTORY_LIMIT = 20

/** Compare two absolute paths the way the platform they belong to does. */
function samePath(left: string, right: string): boolean {
  const api = pathApi(left)
  const a = api.normalize(left),
    b = api.normalize(right)
  return api === win32 ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Newest-first observed checkouts for the directory picker, workspace root excluded:
 * the root is the container, not a repository the user picks commands for.
 */
function recentDirectories(directories: readonly DirectoryEntry[], workspaceRoot: string | null): RecentDirectory[] {
  const seen = new Set<string>()
  const rows: RecentDirectory[] = []
  for (const directory of directories) {
    if (directory.presence !== 'present') continue
    if (workspaceRoot !== null && samePath(directory.path, workspaceRoot)) continue
    const key = pathApi(directory.path).normalize(directory.path)
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({
      path: directory.path,
      lastTime: directory.lastTime ?? 0,
      repo: directory.repo,
      branch: directory.branch,
      ...(directory.written === true ? { written: true as const } : {}),
    })
  }
  return rows
    .sort((a, b) => b.lastTime - a.lastTime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, RECENT_DIRECTORY_LIMIT)
}

export interface ServiceConfig {
  storageBackend: string
  maxIntervals: number
  maxSessions: number
}
export interface ServiceRuntimeOptions {
  now?: () => number
  writeDelayMs?: number
  sourceTtlMs?: number
  cacheSize?: number
  probeBudget?: ProbeBudgetOptions
  /** Live switch for the Git status module; off skips every status probe. */
  gitEnabled?: () => boolean
  /** Start suspended so a disabled module costs nothing, not even a storage open. */
  observing?: boolean
}
interface Bucket {
  collector: ActivityCollector
  view?: AgentDirectories
  dirty: boolean
  failure?: string
  loading: boolean
  pendingEvents: SourceEvent[]
  generation: number
  viewVersion: number
  indexGeneration: number
  durableGeneration: number
  materializedThroughSeq: number
  sourceRevision?: string
  sourceHeaderKey?: string
  sourceIdentity?: symbol
  sourceCheckedAt: number
  observed: boolean
  liveFloor?: number
  warmed: boolean
  /** The collector's whole fact list has been scanned once; later calls take only the delta. */
  scanned: boolean
  initialIndexRequested: boolean
  /** Delta work is waiting for a free pending slot; a completed batch wakes it. */
  deferredIndex?: boolean
  /** A rebuild is scheduled but has not run yet; coalesces a burst of changes. */
  materializeAt?: ReturnType<typeof setTimeout> | undefined
  pending: Map<string, { key: string; path: string; fence?: Promise<GitIdentityFence> }>
  /**
   * The workspace root as published, once its canonical spelling is known.
   *
   * `GitResolver` realpaths every checkout path, so containment against a root left in
   * the operator's spelling is a comparison between a symlink and its target: it fails in
   * both directions, `workspaceOnly` hides the repository the Session is working in, and
   * the workspace row stops matching its own checkout. The typed spelling stays in the
   * collector's state, which is what the source-identity checks compare.
   */
  root: string | null
}
interface Published {
  snapshot: DirectorySnapshot
  body: string
  dependencies: Map<string, number>
  invalid: boolean
  expiresAt: number
}
export class ActivityUnavailable extends Error {}
export class ActivityInitializing extends ActivityUnavailable {}
export class ActivityNotFound extends Error {}
const unknownPath = (use: PathUse) => ({
  path: use.path,
  inputPath: use.inputPath,
  resolved: false,
  presence: 'unresolved' as const,
})
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)

/** Raw durability, identity work and published read models have independent scheduling. */
export class DirectoryActivityService extends Service {
  private store!: ActivityStore
  private readonly abort = new AbortController()
  private readonly buckets = new Map<string, Bucket>()
  private readonly resolver: GitResolver
  private readonly checkoutStatus: CheckoutStatusCache
  private readonly world: BudgetedGitWorld
  private readonly writer: WriteCoalescer
  private readonly now: () => number
  private readonly sourceTtlMs: number
  private readonly cacheSize: number
  private ready: Promise<void>
  private readyFailed = false
  private initialized = false
  private closing = false
  /**
   * The directory-menu module switch. While false the observer keeps no buckets
   * and ignores session events, so a disabled module performs no work at all;
   * re-enabling rehydrates from the persisted index and the Session log.
   */
  private observing = true
  private observationEpoch = 0
  private readonly gitEnabled: () => boolean
  private readonly removed = new Set<string>()
  private readonly hydrations = new Map<string, Promise<Bucket>>()
  private readonly builds = new Map<string, Promise<void>>()
  private readonly indexes = new Map<string, Promise<void>>()
  private readonly retiredTasks = new Set<Promise<unknown>>()
  private readonly metadata = new Map<string, Promise<void>>()
  private readonly metadataAt = new Map<string, number>()
  /**
   * When each checkout's identity was last re-resolved.
   *
   * A refresh used to re-resolve the identity of every visible checkout, which costs six
   * `git rev-parse`/`symbolic-ref` calls against one `git status`. Identity (repository,
   * git dir, kind) only changes when the checkout is replaced or moved, while the status
   * probe already reports the branch and its oid, so status is refreshed on every pass and
   * identity on this slower gate.
   */
  private readonly identityAt = new Map<string, number>()
  private readonly detailCheckedAt = new Map<string, number>()
  private readonly demands = new Map<string, number>()
  private readonly published = new Map<string, Published>()
  private readonly encodings = new WeakMap<DirectorySnapshot, string>()
  private readonly summaries = new Map<string, { version: number; value: DirectorySummary }>()
  private readonly liveCalls = new Map<string, Map<string, CallInput>>()
  private readonly liveCwds = new Map<string, string | null>()
  /** Learned realpaths, keyed by the spelling a Session or the operator used. */
  private readonly canonicals = new Map<string, string>()
  private pendingCount = 0
  private readonly earlyReceipts: Array<{
    source: SessionSource
    receipt: import('../types.js').ExecutionReceipt
    headerKey: string
  }> = []
  constructor(
    ctx: Context,
    private readonly config: ServiceConfig,
    runtime: ServiceRuntimeOptions = {},
  ) {
    super(ctx, 'devKit')
    this.now = runtime.now ?? Date.now
    this.observing = runtime.observing !== false
    this.gitEnabled = runtime.gitEnabled ?? (() => true)
    this.sourceTtlMs = runtime.sourceTtlMs ?? 5000
    this.cacheSize = runtime.cacheSize ?? 8
    this.world = hostGitWorld(ctx.fs, ctx.subprocess, this.abort.signal, runtime.probeBudget)
    this.resolver = new GitResolver(this.world, 512, 2000, { now: this.now })
    this.checkoutStatus = new CheckoutStatusCache(this.world, 512, CHECKOUT_STATUS_TTL_MS, { now: this.now })
    this.writer = new WriteCoalescer(
      (id) => this.persist(id),
      runtime.writeDelayMs ?? 1000,
      (id) => {
        const bucket = this.buckets.get(id)
        if (bucket) {
          this.fail(bucket, 'storage-unavailable')
        }
      },
    )
    this.ready = this.initialize()
    ctx.on('session/event', (session, event) => {
      if (!this.observing || this.closing || this.removed.has(session.id)) return
      if (!this.liveCwds.has(session.id) && this.liveCwds.size >= this.config.maxSessions) return
      const data = record(event.data)
      if (!this.liveCwds.has(session.id))
        this.liveCwds.set(session.id, ctx.get('workingDirectory')?.get(session) ?? session.header.cwd ?? null)
      const knownCwd = this.liveCwds.get(session.id)
      if (isCwdChangeEvent(event.type) && string(data.cwd)) this.liveCwds.set(session.id, data.cwd as string)
      const liveCwd = this.liveCwds.get(session.id)
      // A shell speaks its own spelling of the directory it stands in. Learn the physical
      // one before a reader compares it against a checkout path.
      if (liveCwd && liveCwd !== knownCwd)
        this.background(session.id, async () => {
          if (!(await this.learn([liveCwd]))) return
          const bucket = this.buckets.get(session.id)
          if (!bucket) return
          // A cwd spelling only changes read models; directory attribution stays put.
          bucket.dirty = true
          this.invalidate(session.id)
        })
      if ((event.type as string) === 'tool/call' || (event.type as string) === 'tool/ptc-dispatch-start') {
        const id = string(data.subCallId) ?? string(data.callId),
          name = string(data.name)
        let args: unknown = data.arguments
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args)
          } catch {
            args = {}
          }
        }
        if (id && name) {
          const calls = this.liveCalls.get(session.id) ?? new Map<string, CallInput>()
          calls.set(id, {
            callId: id,
            rootCallId: string(data.rootCallId) ?? id,
            name,
            args,
            cwd: this.liveCwds.get(session.id) ?? null,
            sourceSeq: event.seq,
            time: event.time,
          })
          if (calls.size > 512) calls.delete(calls.keys().next().value!)
          this.liveCalls.set(session.id, calls)
        }
      }
      const bucket = this.buckets.get(session.id)
      if (bucket && !this.acceptLive(bucket, session)) return
      if (!bucket || bucket.loading || event.seq > bucket.collector.state.throughSeq + 1) {
        const source: SessionSource = {
          sessionId: session.id,
          workspaceRoot: session.header.cwd ?? null,
          inheritedEventCount: session.inheritedEventCount,
          sourceThroughSeq: session.seq - 1,
          events: [],
        }
        const current = bucket ?? (this.initialized ? this.bucket(session.id, source) : undefined)
        if (current) {
          current.liveFloor ??= event.seq
          if (current.pendingEvents.length < 4096) current.pendingEvents.push(event)
          else current.failure = 'live-event-buffer-overflow'
          current.generation++
          this.invalidate(session.id)
        }
        this.background(session.id, async () => {
          const loaded = await this.hydrate(session.id, true)
          loaded.liveFloor ??= event.seq
          await this.warm(loaded)
          this.queueIndex(loaded)
        })
        return
      }
      if (event.seq <= bucket.collector.state.throughSeq) return
      bucket.liveFloor ??= event.seq
      const version = bucket.collector.indexVersion
      bucket.collector.accept(event)
      this.changed(bucket, version !== bucket.collector.indexVersion)
      if (version !== bucket.collector.indexVersion) this.collectWork(bucket, false)
    })
    ctx.on('tools/result', (exec, result) => {
      if (!this.observing) return undefined
      this.witness(exec, result)
      return undefined
    })
    ctx.on('session/flush', async (session) => {
      if (!this.observing) return
      await this.flush(session.id)
    })
    ctx.on('session/disposed', (session) => {
      this.liveCwds.delete(session.id)
      this.liveCalls.delete(session.id)
    })
    ctx.effect(() => async () => {
      this.closing = true
      // Preserve scalar facts from a buffered source gap, without pretending that
      // the missing prefix was processed. The authoritative log can replay it later.
      for (const [id, bucket] of this.buckets) {
        const cwd = this.liveCwds.get(id)
        if (cwd !== undefined) bucket.collector.state.currentCwd = cwd
        for (const event of bucket.pendingEvents)
          bucket.collector.state.sourceThroughSeq = Math.max(bucket.collector.state.sourceThroughSeq, event.seq)
        this.writer.mark(id)
      }
      this.abort.abort()
      this.world.dispose()
      await this.ready.catch(() => {})
      // Probe callbacks cannot write after closing. Raw flush is not behind any Git mutex.
      await this.writer.close()
      await Promise.allSettled([
        ...this.hydrations.values(),
        ...this.indexes.values(),
        ...this.retiredTasks,
        ...this.metadata.values(),
        ...this.builds.values(),
      ])
      if (this.store) await this.store.close()
    })
  }
  async start(): Promise<void> {
    if (this.closing) throw new ActivityUnavailable('Directory observer is closing')
    if (this.readyFailed) {
      this.readyFailed = false
      this.ready = this.initialize()
    }
    try {
      await this.ready
    } catch (error) {
      // Keep the instance retryable: the caller keeps this service registered, so the
      // next request retries initialization instead of creating a second instance.
      this.readyFailed = true
      throw error
    }
  }
  /**
   * Suspend or resume observation. A suspended observer holds no buckets and
   * ignores Session events, so its runtime cost is a single boolean check; the
   * persisted index stays on disk for the next resume.
   */
  setObserving(on: boolean): void {
    if (this.observing === on) return
    this.observing = on
    if (on) return
    this.observationEpoch++
    for (const tasks of [this.indexes, this.hydrations, this.builds, this.metadata]) {
      for (const task of tasks.values()) {
        this.retiredTasks.add(task)
        void task.finally(() => this.retiredTasks.delete(task)).catch(() => {})
      }
      tasks.clear()
    }
    // Retire queued work before dropping its owner. In-flight resolution may finish,
    // but its next path and its finally callback must never act on a resumed bucket.
    for (const bucket of this.buckets.values()) {
      this.cancelMaterialize(bucket)
      this.pendingCount -= bucket.pending.size
      bucket.pending.clear()
      bucket.deferredIndex = false
    }
    this.buckets.clear()
    this.published.clear()
    this.summaries.clear()
    this.liveCalls.clear()
    this.liveCwds.clear()
    this.demands.clear()
  }
  /** The current switch, for routes that must answer without waking the observer. */
  get isObserving(): boolean {
    return this.observing
  }
  private async initialize(): Promise<void> {
    if (this.closing) throw new ActivityUnavailable('Directory observer is closing')
    const backend = this.ctx.storage.backend.get(this.config.storageBackend)
    if (!backend.kv) throw new ActivityUnavailable('Storage backend lacks KV support')
    const unit = await backend.kv.open({
      name: 'dev_kit',
      version: 1,
      tables: ['sessions'],
      hasGlobal: false,
      layout: 'per-record',
    })
    if (this.closing) {
      await unit.close().catch(() => {})
      throw new ActivityUnavailable('Directory observer is closing')
    }
    const store = new ActivityStore(unit, this.config.maxSessions)
    try {
      await store.load()
    } catch (error) {
      // Same-name units may not be reopened while the prior one is open. Closing the
      // unit here keeps a failed load retryable instead of leaking it across retries.
      await unit.close().catch(() => {})
      throw error
    }
    if (this.closing) {
      await unit.close().catch(() => {})
      throw new ActivityUnavailable('Directory observer is closing')
    }
    this.store = store
    // Reconciliation is demand-driven header/stat work, not a startup scan of every log.
    this.initialized = true
    for (const pending of this.earlyReceipts.splice(0)) {
      const bucket = this.bucket(pending.source.sessionId, pending.source)
      if (
        bucket.collector.state.workspaceRoot !== pending.source.workspaceRoot ||
        bucket.collector.state.inheritedEventCount !== pending.source.inheritedEventCount ||
        (bucket.sourceHeaderKey && bucket.sourceHeaderKey !== pending.headerKey)
      ) {
        this.fail(bucket, 'source-conflict')
        continue
      }
      if (bucket.collector.state.throughSeq >= 0 && !bucket.sourceHeaderKey) {
        this.fail(bucket, 'source-conflict')
        continue
      }
      bucket.sourceHeaderKey = pending.headerKey
      bucket.collector.acceptReceipt(pending.receipt)
      this.changed(bucket)
    }
  }
  private background(id: string, action: () => Promise<unknown>): void {
    if (this.closing || !this.observing) return
    const epoch = this.observationEpoch
    void this.ready
      .then(() => (this.closing || !this.observing || this.observationEpoch !== epoch ? undefined : action()))
      .catch(() => {
        if (this.closing || !this.observing || this.observationEpoch !== epoch) return
        const bucket = this.buckets.get(id)
        if (bucket) {
          this.fail(bucket, 'observation-unavailable')
        }
        this.ctx.logger.warn('Dev Kit directory observation is temporarily unavailable')
      })
  }
  private bucket(id: string, source?: SessionSource): Bucket {
    const existing = this.buckets.get(id)
    if (existing) return existing
    if (this.buckets.size >= this.config.maxSessions) throw new ActivityUnavailable('Session capacity reached')
    const saved = this.store.get(id)
    if (!source && !saved) throw new ActivityNotFound('Session not observed')
    const state = saved ? structuredClone(saved.state) : initialActivity(source!)
    const collector = new ActivityCollector(state, Math.min(20_000, Math.max(this.config.maxIntervals * 2, 512)))
    if (saved) {
      // A restart loses runtime capture fences. Never resolve a previously unbound write
      // under whatever repository happens to occupy its path after the crash.
      const cache = (state.resolutions ??= {})
      for (const fact of [...(state.retainedFacts ?? []), ...state.facts])
        for (const use of fact.paths)
          if (
            fact.status === 'confirmed' &&
            !cache[resolutionKey(fact, use.path)] &&
            (use.written ||
              fact.supplemental ||
              (saved.materializedThroughSeq !== undefined && saved.materializedThroughSeq >= fact.sourceSeq))
          )
            collector.saveResolution(resolutionKey(fact, use.path), use, unknownPath(use))
    }
    const bucket: Bucket = {
      collector,
      root: this.canonicalSync(state.workspaceRoot),
      ...(saved?.view ? { view: structuredClone(saved.view) } : {}),
      dirty:
        !saved?.view || state.throughSeq > (saved?.materializedThroughSeq ?? saved?.view?.coverage.throughSeq ?? -1),
      loading: false,
      pendingEvents: [],
      generation: 0,
      viewVersion: 0,
      indexGeneration: 0,
      durableGeneration: 0,
      materializedThroughSeq: saved?.materializedThroughSeq ?? saved?.view?.coverage.throughSeq ?? -1,
      ...(saved?.sourceHeaderKey ? { sourceHeaderKey: saved.sourceHeaderKey } : {}),
      sourceCheckedAt: -Infinity,
      observed: false,
      warmed: false,
      scanned: false,
      initialIndexRequested: false,
      materializeAt: undefined,
      pending: new Map(),
    }
    this.buckets.set(id, bucket)
    return bucket
  }
  private invalidate(id: string): void {
    this.summaries.delete(id)
    for (const value of this.published.values()) if (value.dependencies.has(id)) value.invalid = true
  }
  private changed(bucket: Bucket, index = true): void {
    bucket.generation++
    if (index) {
      bucket.dirty = true
      bucket.indexGeneration++
    }
    this.invalidate(bucket.collector.state.sessionId)
    this.writer.mark(bucket.collector.state.sessionId)
  }
  private headerKey(
    header: { id: unknown; cwd?: string | undefined; createdAt?: number | undefined; parentSession?: unknown },
    inherited: number,
  ): string {
    return digest([header.id, header.cwd ?? null, header.createdAt ?? null, header.parentSession ?? null, inherited])
  }
  /**
   * The canonical spelling of a path already learned, or the path itself.
   *
   * Read models are built synchronously, so they can only consult what a background pass
   * has already learned. A miss reads as the typed spelling, which is what every consumer
   * did before: the value converges on the next build instead of blocking the build.
   */
  private canonicalSync(path: string | null | undefined): string | null {
    if (path === null || path === undefined) return null
    return this.canonicals.get(path) ?? path
  }
  /**
   * Learn the realpath of paths this service treats as identities.
   *
   * Learned through the same execution world `GitResolver` uses, so a sandboxed or remote
   * host maps the root exactly like the checkout paths it is compared against. A path the
   * backend refuses to resolve (a denial, an I/O fault) keeps its spelling for this pass
   * and is *not* remembered — identity stays unproven rather than collapsing to a parent,
   * a sibling, or no root at all, and a later pass can still prove it.
   *
   * A pure memo: entries are never evicted. Each one is a pair of short paths, so the table
   * grows with the distinct spellings the process has seen and dies with the process;
   * evicting instead would let a live root fall back to its spelling under memory pressure.
   * @returns whether any path turned out to name a different directory.
   */
  private async learn(paths: Array<string | null>): Promise<boolean> {
    let changed = false
    for (const path of paths) {
      if (path === null || this.canonicals.has(path)) continue
      let value: string
      try {
        value = await this.world.canonical(path)
      } catch {
        // Never cached: a failed resolve is not evidence of another directory, and caching
        // the spelling would outlive the fault (a restored permission, a mounted volume).
        continue
      }
      this.canonicals.set(path, value)
      if (value !== path) changed = true
    }
    return changed
  }
  /** Adopt a newly learned root for this bucket; a change costs one view rebuild. */
  private adoptRoot(bucket: Bucket): void {
    const value = this.canonicalSync(bucket.collector.state.workspaceRoot)
    if (bucket.root === value) return
    bucket.root = value
    bucket.dirty = true
    this.invalidate(bucket.collector.state.sessionId)
  }
  private acceptLive(
    bucket: Bucket,
    session: {
      id: unknown
      header?: { id: unknown; cwd?: string | undefined; createdAt?: number | undefined; parentSession?: unknown }
      inheritedEventCount?: number
    },
  ): boolean {
    if (!session.header || String(session.id) !== bucket.collector.state.sessionId) return true
    const state = bucket.collector.state,
      cut = session.inheritedEventCount ?? state.inheritedEventCount
    if (
      state.workspaceRoot !== (session.header.cwd ?? null) ||
      state.inheritedEventCount !== cut ||
      (bucket.sourceHeaderKey && bucket.sourceHeaderKey !== this.headerKey(session.header, cut))
    ) {
      this.fail(bucket, 'source-conflict')
      return false
    }
    return true
  }
  private fail(bucket: Bucket, reason?: string, sameSourceVerified = false): void {
    if (bucket.failure === 'source-conflict' && reason !== 'source-conflict' && !sameSourceVerified) return
    if (bucket.failure === reason) return
    if (reason) bucket.failure = reason
    else delete bucket.failure
    bucket.generation++
    this.invalidate(bucket.collector.state.sessionId)
  }
  private async sourceStat(id: string, bucket?: Bucket): Promise<boolean> {
    const persistence = this.ctx.sessionPersistence,
      identity = persistence.identity,
      epoch = this.observationEpoch,
      owner = bucket ?? this.buckets.get(id)
    const generation = owner?.generation
    const owns = () =>
      !this.closing &&
      this.observing &&
      this.observationEpoch === epoch &&
      this.ctx.sessionPersistence.identity === identity &&
      this.buckets.get(id) === owner
    const assertCurrent = () => {
      if (!owns()) throw new ActivityUnavailable('Directory source observation was retired')
    }
    assertCurrent()
    const snapshot = await persistence.stat(SessionId(id), { signal: this.abort.signal })
    assertCurrent()
    if (!snapshot) {
      const changed = () => this.ctx.sessions.get(SessionId(id)) || (owner && generation !== owner.generation)
      if (changed()) return true
      const removed = await this.store.remove(id, () => owns() && !changed())
      assertCurrent()
      // A same-owner event during deletion keeps the Session alive. The store
      // restores its durable cut, then this flush records the owner's newer state.
      if (!removed || changed()) {
        if (owner) {
          this.writer.mark(id)
          await this.writer.flush(id)
          assertCurrent()
        }
        return true
      }
      this.removed.add(id)
      this.writer.forget(id)
      const current = this.buckets.get(id)
      if (current) {
        this.pendingCount -= current.pending.size
        current.pending.clear()
      }
      this.buckets.delete(id)
      this.invalidate(id)
      return false
    }
    if (bucket) {
      const revision = snapshot.revision as string | undefined
      const changed =
        bucket.observed &&
        (bucket.sourceIdentity !== identity ||
          (revision !== undefined && bucket.sourceRevision !== undefined && bucket.sourceRevision !== revision))
      const behind = snapshot.eventCount !== undefined && snapshot.eventCount > bucket.collector.state.throughSeq + 1
      bucket.sourceCheckedAt = this.now()
      bucket.sourceIdentity = identity
      if (revision !== undefined) bucket.sourceRevision = revision
      if (changed || behind) {
        bucket.observed = false
        this.fail(bucket, 'source-pending')
      } else if (['source-unavailable', 'observation-unavailable', 'source-pending'].includes(bucket.failure ?? ''))
        this.fail(bucket)
    }
    return true
  }
  private async hydrate(id: string, force = false): Promise<Bucket> {
    const epoch = this.observationEpoch
    await this.ready
    if (!this.observing || this.observationEpoch !== epoch)
      throw new ActivityUnavailable('Directory observation was retired')
    if (this.removed.has(id)) throw new ActivityNotFound('Source Session was removed')
    const pending = this.hydrations.get(id)
    if (pending) return pending
    const task = (async () => {
      let current = this.buckets.get(id) ?? (this.store.get(id) ? this.bucket(id) : undefined)
      const live = this.ctx.sessions.get(SessionId(id))
      if (current && live && !this.acceptLive(current, live)) throw new ActivityUnavailable('Source identity conflict')
      if (current && current.sourceIdentity !== this.ctx.sessionPersistence.identity) current.observed = false
      if (!force && current && current.observed && live && current.collector.state.throughSeq >= live.seq - 1) {
        current.sourceCheckedAt = this.now()
        return current
      }
      if (!force && current && current.observed && !live && this.now() - current.sourceCheckedAt < this.sourceTtlMs)
        return current
      try {
        if (!live && !(await this.sourceStat(id, current))) throw new ActivityNotFound('Source Session was removed')
        if (!force && current?.observed && !live) return current
      } catch (error) {
        if (!this.observing || this.observationEpoch !== epoch || (current && this.buckets.get(id) !== current))
          throw error
        if (error instanceof ActivityNotFound) throw error
        if (current) {
          this.fail(current, 'source-unavailable')
          current.sourceCheckedAt = this.now()
          return current
        }
        throw new ActivityUnavailable('Source Session is unavailable')
      }
      if (!this.observing || this.observationEpoch !== epoch)
        throw new ActivityUnavailable('Directory observation was retired')
      current = await this.readSource(id)
      return current
    })()
    this.hydrations.set(id, task)
    try {
      return await task
    } finally {
      if (this.hydrations.get(id) === task) this.hydrations.delete(id)
    }
  }
  private async readSource(id: string): Promise<Bucket> {
    const persistence = this.ctx.sessionPersistence,
      identity = persistence.identity,
      epoch = this.observationEpoch
    const stamp = await persistence.stat(SessionId(id), { signal: this.abort.signal })
    if (!stamp && !this.ctx.sessions.get(SessionId(id))) throw new ActivityNotFound('Source Session was removed')
    const observation = await this.ctx.sessionQuery.observeSession(SessionId(id), {
      signal: this.abort.signal,
      projectionMode: 'none',
    })
    try {
      if (this.closing || !this.observing || this.observationEpoch !== epoch)
        throw new ActivityUnavailable('Directory observation was retired')
      const source: SessionSource = {
        sessionId: id,
        workspaceRoot: observation.header.cwd ?? null,
        inheritedEventCount: observation.inheritedEventCount,
        sourceThroughSeq: observation.cursor,
        events: [],
      }
      const bucket = this.bucket(id, source),
        state = bucket.collector.state
      const headerKey = this.headerKey(observation.header, observation.inheritedEventCount)
      const bindingChanged = bucket.sourceHeaderKey !== headerKey
      if (
        String(observation.header.id) !== id ||
        state.workspaceRoot !== source.workspaceRoot ||
        state.inheritedEventCount !== source.inheritedEventCount ||
        observation.cursor < state.throughSeq ||
        (bucket.sourceHeaderKey && bucket.sourceHeaderKey !== headerKey)
      ) {
        this.fail(bucket, 'source-conflict')
        throw new ActivityUnavailable('Source identity changed; existing directory history was preserved')
      }
      bucket.sourceHeaderKey = headerKey
      bucket.sourceIdentity = identity
      if (stamp?.revision !== undefined) bucket.sourceRevision = stamp.revision as string
      bucket.loading = true
      const previous = state.throughSeq
      state.sourceThroughSeq = Math.max(state.sourceThroughSeq, observation.cursor)
      const events = observation.events
      if (state.lastActivityTime === undefined) {
        state.lastActivityTime = 0
        for (const event of events)
          if (event.seq >= state.inheritedEventCount && Number.isFinite(event.time) && event.time >= 0)
            state.lastActivityTime = Math.max(state.lastActivityTime, event.time)
      }
      if (state.throughSeq >= 0 && bucket.collector.calls.size === 0) {
        let cwd = state.workspaceRoot
        for (const event of events.slice(0, state.throughSeq + 1)) {
          const data = record(event.data)
          if (isCwdChangeEvent(event.type) && string(data.cwd)) cwd = data.cwd as string
          if (event.seq < state.inheritedEventCount) continue
          if ((event.type as string) !== 'tool/call' && (event.type as string) !== 'tool/ptc-dispatch-start') continue
          const callId = string(data.subCallId) ?? string(data.callId),
            name = string(data.name)
          if (!callId || !name) continue
          let args: unknown = data.arguments
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args)
            } catch {
              args = {}
            }
          }
          bucket.collector.calls.set(callId, {
            callId,
            rootCallId: string(data.rootCallId) ?? callId,
            name,
            args,
            cwd,
            sourceSeq: event.seq,
            time: event.time,
          })
          if (bucket.collector.calls.size > 512)
            bucket.collector.calls.delete(bucket.collector.calls.keys().next().value!)
        }
      }
      for (const event of events.slice(state.throughSeq + 1)) bucket.collector.accept(event)
      for (const event of bucket.pendingEvents.sort((a, b) => a.seq - b.seq)) bucket.collector.accept(event)
      bucket.collector.settle(new Set([...bucket.pending.values()].map((work) => work.key)))
      bucket.pendingEvents = []
      // Identity joins use the physical path; the log's own spelling stays in the state,
      // which is what the source-identity checks above compare.
      await this.learn([state.workspaceRoot, this.liveCwds.get(id) ?? state.currentCwd])
      this.adoptRoot(bucket)
      bucket.loading = false
      bucket.observed = true
      bucket.sourceCheckedAt = this.now()
      if (state.throughSeq !== previous || !bucket.view) this.changed(bucket)
      else if (bindingChanged) this.changed(bucket, false)
      if (bucket.failure) this.fail(bucket, undefined, true)
      // Historic writes without their capture-time fence remain unknown. Read facts can
      // initialize on explicit foreground demand, but are not retried on every GET.
      const cache = (state.resolutions ??= {})
      for (const fact of [...(state.retainedFacts ?? []), ...state.facts])
        for (const use of fact.paths)
          if (
            use.written &&
            !cache[resolutionKey(fact, use.path)] &&
            !bucket.pending.has(resolutionKey(fact, use.path))
          )
            bucket.collector.saveResolution(resolutionKey(fact, use.path), use, unknownPath(use))
      return bucket
    } finally {
      observation[Symbol.dispose]()
    }
  }
  private witness(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
    const session = exec.agent?.session
    if (!session || this.closing || (!tracksDirectory(exec.name) && !/^subagent(?:_.*)?$/.test(exec.name))) return
    let bucket = this.buckets.get(session.id)
    if (bucket && !this.acceptLive(bucket, session)) return
    const call = this.liveCalls.get(session.id)?.get(exec.callId) ?? bucket?.collector.calls.get(exec.callId)
    if (!call) {
      if (bucket) bucket.failure = 'unpaired-execution'
      this.background(session.id, async () => {
        await this.hydrate(session.id, true)
      })
      return
    }
    if (!this.initialized) {
      if (this.earlyReceipts.length < 512)
        this.earlyReceipts.push({
          source: {
            sessionId: session.id,
            workspaceRoot: session.header.cwd ?? null,
            inheritedEventCount: session.inheritedEventCount,
            sourceThroughSeq: session.seq - 1,
            events: [],
          },
          headerKey: this.headerKey(session.header, session.inheritedEventCount),
          receipt: executionReceipt(
            { ...call, args: exec.arguments, rootCallId: exec.rootCallId },
            {
              isError: result.isError,
              ...(!result.isError ? { value: result.value } : {}),
              ...(result.meta !== undefined ? { meta: result.meta } : {}),
            },
          ),
        })
      return
    }
    bucket ??= this.bucket(session.id, {
      sessionId: session.id,
      workspaceRoot: session.header.cwd ?? null,
      inheritedEventCount: session.inheritedEventCount,
      sourceThroughSeq: session.seq - 1,
      events: [],
    })
    bucket.liveFloor ??= call.sourceSeq
    const receipt = executionReceipt(
      { ...call, args: exec.arguments, rootCallId: exec.rootCallId },
      {
        isError: result.isError,
        ...(!result.isError
          ? { value: result.value }
          : result.error.info?.code
            ? { errorCode: result.error.info.code }
            : {}),
        ...(result.meta !== undefined ? { meta: result.meta } : {}),
      },
    )
    const version = bucket.collector.indexVersion
    if (tracksDirectory(exec.name)) bucket.collector.acceptReceipt(receipt)
    const value = !result.isError ? record(result.value) : {},
      args = record(exec.arguments)
    if (value.kind === 'activation' && string(value.subagentId) && /^subagent(?:_.*)?$/.test(call.name)) {
      const start = string(args.cwd),
        startCwd = start ? resolvePath(start, call.cwd) : call.cwd
      bucket.collector.own({
        sessionId: value.subagentId as string,
        label: value.subagentId as string,
        relation: 'subagent',
        sourceSeq: call.sourceSeq,
        ...(startCwd ? { startCwd } : {}),
      })
    }
    this.liveCalls.get(session.id)?.delete(exec.callId)
    this.changed(bucket, version !== bucket.collector.indexVersion)
    if (version !== bucket.collector.indexVersion) this.collectWork(bucket, true)
  }
  private collectWork(bucket: Bucket, liveWrite: boolean): void {
    if (this.closing || !this.observing || this.buckets.get(bucket.collector.state.sessionId) !== bucket) return
    bucket.deferredIndex = false
    const state = bucket.collector.state,
      cache = (state.resolutions ??= {})
    // The collector already indexes receipts for its own lookups. Building a second
    // map here answered one lookup with a full catalog scan on every call.
    const receiptFor = (key: string): ExecutionReceipt | undefined =>
      // Only `call:` facts ever matched; supplemental keys compared false every time.
      key.startsWith('call:') ? bucket.collector.receiptByCallId(key.slice('call:'.length)) : undefined
    /** @returns false once the bounded batch is full and the caller must stop. */
    const consider = (fact: ActivityFact): boolean => {
      if (fact.status !== 'confirmed') return true
      for (const use of fact.paths) {
        const key = resolutionKey(fact, use.path)
        if (use.identityOmitted || cache[key]) continue
        const pending = bucket.pending.get(key)
        if (pending) {
          if (use.written && !pending.fence) {
            if (liveWrite) pending.fence = this.resolver.captureIdentity(use)
            else bucket.collector.saveResolution(key, use, unknownPath(use))
          }
          continue
        }
        const receipt = receiptFor(fact.key)
        if (!liveWrite && receipt && ['write', 'edit', 'apply_patch'].includes(receipt.tool)) {
          bucket.collector.saveResolution(key, use, unknownPath(use))
          continue
        }
        if (use.written && !liveWrite) {
          bucket.collector.saveResolution(key, use, unknownPath(use))
          continue
        }
        if (bucket.pending.size >= 512 || this.pendingCount >= 4096) {
          // This is backpressure, not lost history: the outbox resumes when slots free.
          if (!bucket.failure) this.fail(bucket, 'index-budget-exceeded')
          return false
        }
        bucket.pending.set(key, {
          key: fact.key,
          path: use.path,
          ...(use.written ? { fence: this.resolver.captureIdentity(use) } : {}),
        })
        this.pendingCount++
      }
      return true
    }
    // The first call after a bucket is built covers every fact once; afterwards the
    // collector hands out only changed facts, so this cost follows the event rather
    // than the session's total fact count.
    if (!bucket.scanned) {
      bucket.scanned = true
      // Seed once, then use the same resumable outbox as live traffic. allFacts()
      // clears the delta, so stopping a direct full scan used to lose its tail.
      for (const fact of bucket.collector.allFacts()) bucket.collector.retouch(fact)
    }
    for (;;) {
      const fact = bucket.collector.nextTouched()
      if (fact === undefined) break
      // A full batch cannot take anything else this round: keep this fact and stop,
      // instead of re-walking the rest of the delta on every event.
      if (!consider(fact)) {
        bucket.collector.retouch(fact)
        bucket.deferredIndex = true
        break
      }
    }
    if (!bucket.deferredIndex && !bucket.pending.size && bucket.failure === 'index-budget-exceeded') this.fail(bucket)
    this.queueIndex(bucket)
  }
  private async warm(bucket: Bucket): Promise<void> {
    if (bucket.warmed || this.closing || bucket.liveFloor === undefined) return
    bucket.warmed = true
    const cwd = this.liveCwds.get(bucket.collector.state.sessionId) ?? bucket.collector.state.currentCwd
    if (cwd) {
      await this.resolver.resolveFresh({ path: cwd, inputPath: cwd, evidence: 'execution-directory' })
      // Seed the canonical spelling through `learn` rather than copying the resolver's
      // answer: an unresolved probe reports the typed spelling, which must not be cached.
      if (await this.learn([cwd])) bucket.dirty = true
      this.summaries.delete(bucket.collector.state.sessionId)
    }
  }
  private queueIndex(bucket: Bucket): void {
    const id = bucket.collector.state.sessionId
    if (
      this.closing ||
      !this.observing ||
      this.buckets.get(id) !== bucket ||
      !bucket.pending.size ||
      this.indexes.has(id)
    )
      return
    const task = (async () => {
      // Only this bounded pending batch is processed. Failed historic paths are not requeued.
      const batch = [...bucket.pending.entries()]
      for (const [key, work] of batch) {
        if (this.closing || !this.observing || this.buckets.get(id) !== bucket) break
        const fact = bucket.collector.factByKey(work.key)
        const use = fact?.paths.find((item) => item.path === work.path)
        if (fact && use) {
          const fenceAtStart = work.fence
          let result
          try {
            result = fenceAtStart
              ? await this.resolver.resolveCaptured(use, await fenceAtStart)
              : await this.resolver.resolveFresh(use)
          } catch {
            result = unknownPath(use)
          }
          // A path-only/read task cannot mint write authority if canonical proof arrived
          // while its lookup was pending. Recheck under the captured mutation fence.
          const latestFact = bucket.collector.factByKey(work.key)
          const currentUse = latestFact?.paths.find((item) => item.path === work.path)
          if (!currentUse) {
            if (bucket.pending.delete(key)) this.pendingCount--
            continue
          }
          if (currentUse.written && !fenceAtStart)
            result = work.fence
              ? await this.resolver.resolveCaptured(currentUse, await work.fence)
              : unknownPath(currentUse)
          if (!this.closing && this.buckets.get(id) === bucket) {
            const cache = (bucket.collector.state.resolutions ??= {})
            if (!cache[key]) bucket.collector.saveResolution(key, currentUse, result)
            bucket.collector.markResolved()
            bucket.dirty = true
            this.changed(bucket)
          }
        }
        if (bucket.pending.delete(key)) this.pendingCount--
      }
      if (!this.closing) this.scheduleMaterialize(bucket)
    })()
    this.indexes.set(id, task)
    void task
      .finally(() => {
        if (this.indexes.get(id) === task) this.indexes.delete(id)
        this.retiredTasks.delete(task)
        if (this.closing || !this.observing) return
        const current = this.buckets.get(id)
        if (current && !current.pending.size && !current.deferredIndex && current.failure === 'index-budget-exceeded')
          this.fail(current)
        if (current?.pending.size) this.queueIndex(current)
        // Free global slots also wake other Sessions blocked by the shared budget.
        // This is one bounded pass over active buckets, not a fact-history rescan.
        for (const waiting of this.buckets.values())
          if (waiting.deferredIndex && waiting.pending.size < 512 && this.pendingCount < 4096)
            this.collectWork(waiting, false)
      })
      .catch(() => {
        this.fail(bucket, 'index-unavailable')
      })
  }
  private async settleFacts(bucket: Bucket): Promise<void> {
    const id = bucket.collector.state.sessionId,
      cut = new Set(bucket.pending.keys())
    while (!this.closing && [...cut].some((key) => bucket.pending.has(key))) {
      this.queueIndex(bucket)
      const task = this.indexes.get(id)
      if (!task) break
      await task
    }
  }
  /**
   * Rebuild the published view from the live state.
   *
   * The build is synchronous and only reads the resolution cache, so nothing can change
   * the state between reading it and publishing the view. That removes the snapshot copy
   * this used to take on every change — measured at 44.5 ms of a 61.6 ms rebuild on a
   * 10,000-fact session — and with it the two-pass retry the copy existed to recover from.
   */
  private materialize(bucket: Bucket): void {
    this.cancelMaterialize(bucket)
    const id = bucket.collector.state.sessionId
    if (!bucket.dirty && bucket.view) return
    if (this.closing || this.buckets.get(id) !== bucket) return
    const state = bucket.collector.state
    // A restored index can carry a higher cut than the one rebuilt here; never move back.
    if (state.throughSeq < bucket.materializedThroughSeq) return
    bucket.view = buildDirectoriesFromCache(state, this.config.maxIntervals, bucket.view, {
      workspaceRoot: bucket.root,
      currentCwd: this.canonicalSync(state.currentCwd),
    })
    bucket.viewVersion++
    bucket.dirty = false
    if (!bucket.pending.size && !bucket.deferredIndex)
      bucket.materializedThroughSeq = Math.max(bucket.materializedThroughSeq, state.throughSeq)
    this.invalidate(id)
    this.writer.mark(id)
  }
  /**
   * Ask for a rebuild without paying for one per event.
   *
   * A tool-heavy burst changes the index several times inside one polling window;
   * the reader can only observe the last result, so one rebuild serves them all.
   */
  private scheduleMaterialize(bucket: Bucket): void {
    const id = bucket.collector.state.sessionId
    if (this.closing || this.buckets.get(id) !== bucket) return
    if (bucket.materializeAt !== undefined) return
    const timer = setTimeout(() => {
      bucket.materializeAt = undefined
      this.materialize(bucket)
    }, MATERIALIZE_COALESCE_MS)
    // Unreferenced so a pending rebuild never holds the process open, and `materialize`
    // refuses once closing, so teardown needs no explicit timer cleanup.
    timer.unref?.()
    bucket.materializeAt = timer
  }
  /** Drop a pending rebuild; called when something needs the view now. */
  private cancelMaterialize(bucket: Bucket): void {
    if (bucket.materializeAt === undefined) return
    clearTimeout(bucket.materializeAt)
    bucket.materializeAt = undefined
  }
  private async persist(id: string): Promise<void> {
    await this.ready
    const bucket = this.buckets.get(id)
    if (!bucket || this.removed.has(id)) return
    // Compact once per coalesced durability checkpoint, never inline per event.
    // Pending carriers retain their frozen write proof until the worker consumes it.
    const protectedKeys = new Set([...bucket.pending.values()].map((work) => work.key))
    if (bucket.collector.settle(protectedKeys)) {
      bucket.dirty = true
      bucket.indexGeneration++
      this.collectWork(bucket, false)
    }
    // A pending rebuild would otherwise persist a view older than the state beside it,
    // and `materializedThroughSeq` would claim coverage the stored view does not have.
    this.materialize(bucket)
    const generation = bucket.generation
    const captured: StoredActivity = structuredClone({
      schemaVersion: 1 as const,
      state: bucket.collector.state,
      ...(bucket.view ? { view: bucket.view } : {}),
      materializedThroughSeq: bucket.materializedThroughSeq,
      ...(bucket.sourceHeaderKey ? { sourceHeaderKey: bucket.sourceHeaderKey } : {}),
    })
    try {
      await this.store.put(captured)
      bucket.durableGeneration = generation
      if (bucket.failure === 'storage-unavailable') {
        delete bucket.failure
        this.invalidate(id)
      }
    } catch {
      this.fail(bucket, 'storage-unavailable')
      throw new ActivityUnavailable('Derived history could not be persisted')
    }
  }
  async flush(id: string): Promise<void> {
    await this.ready
    // `persist` rebuilds before capturing, and a dirty bucket always has a pending
    // write, so flushing here would only repeat that build.
    await this.writer.flush(id)
  }
  /** Explicit bounded initialization/refresh barrier for tools/tests, never called inline by GET. */
  async prepare(
    id: string,
    options: { refreshGit?: boolean; enrichNew?: boolean; summaryOnly?: boolean } = {},
  ): Promise<void> {
    const root = await this.hydrate(id)
    if (options.enrichNew) {
      await this.warm(root)
      this.collectWork(root, false)
      await this.settleFacts(root)
    }
    if (!options.summaryOnly && !root.initialIndexRequested) {
      root.initialIndexRequested = true
      this.collectWork(root, false)
    }
    this.materialize(root)
    if (options.summaryOnly) {
      this.summaries.delete(id)
      return
    }
    const queue = [...root.collector.state.ownership],
      seen = new Set([id])
    for (let i = 0; i < queue.length && seen.size < 128; i++) {
      const owner = queue[i]!
      if (seen.has(owner.sessionId)) continue
      if (owner.startOnly) {
        if (options.enrichNew && owner.startCwd)
          await this.resolver.resolveFresh({
            path: owner.startCwd,
            inputPath: owner.startCwd,
            evidence: 'provider-start',
          })
        continue
      }
      seen.add(owner.sessionId)
      try {
        const child = await this.hydrate(owner.sessionId)
        if (!child.initialIndexRequested) {
          child.initialIndexRequested = true
          this.collectWork(child, false)
        }
        if (options.enrichNew) {
          this.collectWork(child, false)
          await this.settleFacts(child)
        }
        this.materialize(child)
        queue.push(...child.collector.state.ownership)
      } catch {
        /* An unavailable child is explicitly represented in the cached read. */
      }
    }
    this.detailCheckedAt.set(id, this.now())
    const cached = this.published.get(id)
    if (!cached || cached.invalid || this.now() >= cached.expiresAt) this.publish(id)
    if (options.refreshGit) await this.refreshMetadata(id)
  }
  private ensure(id: string, detail = true): void {
    if (this.closing || !this.observing) return
    const epoch = this.observationEpoch
    const key = `${id}:${detail ? 'detail' : 'summary'}`
    if (this.builds.has(key)) return
    const task = this.prepare(id, { summaryOnly: !detail })
    this.builds.set(key, task)
    void task
      .catch((error) => {
        if (this.closing || !this.observing || this.observationEpoch !== epoch) return
        if (error instanceof ActivityNotFound) this.removed.add(id)
        else {
          const bucket = this.buckets.get(id)
          if (bucket) {
            this.fail(bucket, 'source-unavailable')
          }
        }
      })
      .finally(() => {
        if (this.builds.get(key) === task) this.builds.delete(key)
      })
  }
  private unavailable(id: string, relation: AgentDirectories['relation'], label: string): AgentDirectories {
    return {
      sessionId: id,
      label,
      relation,
      currentCwd: null,
      coverage: {
        status: 'unavailable',
        throughSeq: -1,
        sourceThroughSeq: -1,
        inheritedEventCount: 0,
        truncated: false,
        unknownExecutions: 0,
        unresolvedPaths: 0,
        notes: ['source-unavailable'],
      },
      directories: [],
      history: [],
      unresolvedPaths: [],
      latestDirectoryIds: [],
    }
  }
  private overlay(bucket: Bucket, relation: AgentDirectories['relation'], label?: string): AgentDirectories {
    const state = bucket.collector.state,
      base = bucket.view ?? this.unavailable(state.sessionId, relation, label ?? state.sessionId.slice(0, 12))
    const pending = bucket.dirty || bucket.pending.size > 0
    const cut = pending ? bucket.materializedThroughSeq : state.throughSeq
    const cov: Coverage = {
      ...base.coverage,
      throughSeq: cut,
      sourceThroughSeq: Math.max(state.sourceThroughSeq, state.throughSeq),
      notes: [
        ...new Set([
          ...base.coverage.notes,
          ...(pending ? ['index-pending'] : []),
          ...(bucket.failure ? [bucket.failure] : []),
        ]),
      ],
    }
    if (pending || bucket.failure || cov.throughSeq < cov.sourceThroughSeq) cov.status = 'partial'
    return {
      ...base,
      label: label ?? base.label,
      relation,
      // Published, not stored: the state keeps the log's spelling for identity checks.
      currentCwd: this.canonicalSync(state.currentCwd),
      lastActivityTime: state.lastActivityTime ?? 0,
      coverage: cov,
    }
  }
  private publish(id: string): Published {
    const root = this.buckets.get(id)
    if (!root?.view) throw new ActivityInitializing('Directory index is initializing')
    const seat = this.overlay(root, 'seat'),
      agents = [seat],
      dependencies = new Map([[id, root.generation + root.viewVersion]])
    const queue = [...root.collector.state.ownership],
      seen = new Set([id])
    for (let i = 0; i < queue.length && agents.length < 128; i++) {
      const owner = queue[i]!
      if (seen.has(owner.sessionId) || this.removed.has(owner.sessionId)) continue
      seen.add(owner.sessionId)
      const child = this.buckets.get(owner.sessionId)
      if (owner.startOnly) {
        const external = this.unavailable(owner.sessionId, owner.relation, owner.label)
        external.coverage.status = 'start-only'
        external.coverage.notes = ['only-start-directory-visible']
        if (owner.startCwd) {
          external.startCwd = owner.startCwd
          const known = this.resolver.cachedIdentity(owner.startCwd)
          if (known) {
            external.latestDirectoryIds = [known.id]
          }
          if (known)
            external.directories = [
              { ...known, firstSourceSeq: owner.sourceSeq, lastSourceSeq: owner.sourceSeq, uses: 0, lastTime: 0 },
            ]
        }
        agents.push(external)
      } else if (child) {
        dependencies.set(owner.sessionId, child.generation + child.viewVersion)
        agents.push(this.overlay(child, owner.relation, owner.label))
        queue.push(...child.collector.state.ownership)
      } else {
        dependencies.set(owner.sessionId, -1)
        agents.push(this.unavailable(owner.sessionId, owner.relation, owner.label))
      }
    }
    const gitStatus: NonNullable<DirectorySnapshot['gitStatus']> = {},
      checkouts = new Map<string, { id: string; presence: string }>()
    for (const agent of agents) for (const directory of agent.directories) checkouts.set(directory.path, directory)
    let expiresAt = Infinity
    for (const [path, directory] of [...checkouts].slice(0, 16)) {
      const value =
        directory.presence === 'present'
          ? this.checkoutStatus.peek(path, directory.id)
          : { state: 'unknown' as const, checkedAt: 0 }
      gitStatus[path] = value
      if (value.state !== 'unknown' && !value.stale)
        expiresAt = Math.min(expiresAt, value.checkedAt + (value.state === 'non-git' ? 2000 : CHECKOUT_STATUS_TTL_MS))
    }
    if (root.root && !checkouts.has(root.root)) {
      const value = this.checkoutStatus.peek(root.root)
      gitStatus[root.root] = value
      if (value.state !== 'unknown' && !value.stale)
        expiresAt = Math.min(expiresAt, value.checkedAt + (value.state === 'non-git' ? 2000 : CHECKOUT_STATUS_TTL_MS))
    }
    const snapshot: DirectorySnapshot = {
      schemaVersion: 1,
      sessionId: id,
      workspaceRoot: root.root,
      agents,
      gitStatus,
      revision: '',
      coverage: {
        ...seat.coverage,
        status: agents.some((agent) => agent.coverage.status !== 'complete') ? 'partial' : seat.coverage.status,
        // A quarantined or evicted record is derived-index loss the reader must be able
        // to see, even though it never stops the plugin from loading.
        notes: [...new Set([...seat.coverage.notes, ...this.storeDiagnostics()])],
      },
    }
    // A pathological index must degrade, not make the client reject the whole snapshot:
    // trim the oldest history first, because the directory index is what the menu renders.
    if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES) trimSnapshot(snapshot)
    snapshot.revision = digest({
      ...snapshot,
      gitStatus: Object.fromEntries(
        Object.entries(gitStatus).map(([path, value]) => [
          path,
          { state: value.state, tracking: value.tracking, stale: value.stale },
        ]),
      ),
    })
    const body = JSON.stringify(snapshot),
      value: Published = { snapshot, body, dependencies, invalid: false, expiresAt }
    this.encodings.set(snapshot, body)
    this.published.delete(id)
    this.published.set(id, value)
    if (this.published.size > this.cacheSize) this.published.delete(this.published.keys().next().value!)
    return value
  }
  /** Bounded, stable notes describing derived-index loss at load time. */
  private storeDiagnostics(): string[] {
    const skipped = this.store?.skipped ?? []
    if (skipped.length === 0) return []
    const invalid = skipped.filter((entry) => entry.startsWith('invalid:')).length
    const evicted = skipped.length - invalid
    return [
      ...(invalid > 0 ? [`index-records-dropped:${invalid}`] : []),
      ...(evicted > 0 ? [`index-records-evicted:${evicted}`] : []),
    ]
  }
  /**
   * One background Git probe pass.
   *
   * `renew` probes every path even when the cache still answers, so the reader's
   * pass replaces an observation before it expires. Without it the pass is purely
   * cache-driven, its cadence collapses onto the readability TTL, and every entry
   * spends the tail of each cycle as `unknown` — the Git badge blinks off and on.
   * The explicit `prepare` barrier keeps the cache-driven behaviour: it is a
   * caller-driven snapshot, not the recurring pass.
   */
  private async refreshMetadata(id: string, options: { renew?: boolean } = {}): Promise<void> {
    // The Git status module owns these probes; off means no subprocess at all.
    if (!this.gitEnabled() || !this.observing || this.closing) return
    const epoch = this.observationEpoch
    const current = this.metadata.get(id)
    if (current) return current
    const task = (async () => {
      const cached = this.published.get(id)
      if (!cached) return
      // Probe data must not alias a published (and pre-encoded) snapshot row.
      const paths = new Map<string, { id?: string; presence: string }>()
      for (const agent of cached.snapshot.agents)
        for (const directory of agent.directories)
          paths.set(directory.path, { id: directory.id, presence: directory.presence })
      if (cached.snapshot.workspaceRoot && !paths.has(cached.snapshot.workspaceRoot))
        paths.set(cached.snapshot.workspaceRoot, { presence: 'present' })
      let completed = true
      for (const [path, info] of [...paths].slice(0, 17)) {
        if (
          this.closing ||
          !this.observing ||
          this.observationEpoch !== epoch ||
          this.now() > (this.demands.get(id) ?? Infinity)
        ) {
          completed = false
          break
        }
        // Capture view references before the stat can yield. Another Session sharing
        // this checkout may publish a newer observation while the read is pending.
        // Capture references only: row lookups remain conditional on a metadata change.
        const observedViews = new Map([...this.buckets.values()].map((bucket) => [bucket, bucket.view] as const))
        // Presence is one stat and catches a removed checkout without spawning Git.
        const previousPresence = info.presence
        if (info.id) info.presence = await this.resolver.presence(path)
        if (!this.observing || this.observationEpoch !== epoch) return
        const identityDue = this.now() - (this.identityAt.get(path) ?? -Infinity) >= IDENTITY_REFRESH_GATE_MS
        if (info.id && (identityDue || info.presence !== previousPresence)) {
          for (const bucket of this.buckets.values()) {
            const view = observedViews.get(bucket)
            if (!view || bucket.view !== view) continue
            const directory = view.directories.find((item) => item.id === info.id && item.path === path)
            if (!directory) continue
            if (identityDue) this.identityAt.set(path, this.now())
            const refreshed = identityDue
              ? await this.resolver.refresh(directory)
              : { ...directory, presence: info.presence as typeof directory.presence }
            // A late result cannot overwrite a rebuilt view or a replaced bucket.
            if (this.closing || this.buckets.get(bucket.collector.state.sessionId) !== bucket || bucket.view !== view)
              continue
            bucket.view = {
              ...bucket.view!,
              directories: bucket.view!.directories.map((item) =>
                item.id === directory.id && item.path === directory.path ? { ...item, ...refreshed } : item,
              ),
            }
            bucket.viewVersion++
            this.invalidate(bucket.collector.state.sessionId)
            info.presence = refreshed.presence
          }
        }
        // Renew ahead of expiry: this pass runs on its own gate, and a cache-driven
        // probe would let the entry lapse before the next pass could replace it.
        // A demand arrives at least the refresh gate apart, so any reading older than
        // that gate is renewed: an explicit refresh probes as soon as the gate allows.
        if (!this.observing || this.observationEpoch !== epoch) return
        if (info.presence === 'present')
          await this.checkoutStatus.read(path, info.id, options.renew ? { maxAgeMs: GIT_REFRESH_GATE_MS } : {})
      }
      if (!this.closing && this.observing && this.observationEpoch === epoch) {
        // A truncated pass leaves the gate open so the next demand continues the work.
        if (completed) this.metadataAt.set(id, this.now())
        cached.invalid = true
        this.publish(id)
      }
    })()
    this.metadata.set(id, task)
    try {
      await task
    } finally {
      if (this.metadata.get(id) === task) this.metadata.delete(id)
    }
  }
  async snapshot(id: string, options: DirectoryReadOptions = {}): Promise<DirectorySnapshot> {
    if (this.removed.has(id)) throw new ActivityNotFound('Source Session was removed')
    if (!this.observing) throw new ActivityNotFound('Directory module is off')
    if (!this.initialized) throw new ActivityInitializing('Directory index is initializing')
    const root = this.buckets.get(id)
    let cached = this.published.get(id)
    if (root?.failure === 'source-conflict') throw new ActivityUnavailable('Source identity conflict')
    if (!root?.view) {
      if (!root && !this.store.get(id) && !this.ctx.sessions.get(SessionId(id)) && !(await this.sourceStat(id)))
        throw new ActivityNotFound('Source Session was removed')
      this.ensure(id)
      throw new ActivityInitializing('Directory index is initializing')
    }
    if (!cached || cached.invalid || this.now() >= cached.expiresAt) cached = this.publish(id)
    if (this.now() - (this.detailCheckedAt.get(id) ?? -Infinity) >= this.sourceTtlMs) this.ensure(id)
    if (options.refreshGit) {
      this.demands.set(id, this.now() + GIT_DEMAND_WINDOW_MS)
      if (this.now() - (this.metadataAt.get(id) ?? -Infinity) >= GIT_REFRESH_GATE_MS && !this.metadata.has(id))
        this.background(id, () => this.refreshMetadata(id, { renew: true }))
    }
    return cached.snapshot
  }
  encode(snapshot: DirectorySnapshot): string {
    return this.encodings.get(snapshot) ?? JSON.stringify(snapshot)
  }
  async summary(id: string): Promise<DirectorySummary> {
    if (this.removed.has(id)) throw new ActivityNotFound('Source Session was removed')
    if (!this.observing) throw new ActivityNotFound('Directory module is off')
    if (!this.initialized)
      return {
        schemaVersion: 1,
        sessionId: id,
        state: 'loading',
        workspaceRoot: null,
        currentCwd: null,
        checkoutRoot: null,
        recent: [],
        revision: digest(['loading', id]),
      }
    const bucket = this.buckets.get(id) ?? (this.store.get(id) ? this.bucket(id) : undefined)
    if (!bucket) {
      if (!this.ctx.sessions.get(SessionId(id)) && !(await this.sourceStat(id)))
        throw new ActivityNotFound('Source Session was removed')
      this.ensure(id, false)
      return {
        schemaVersion: 1,
        sessionId: id,
        state: 'loading',
        workspaceRoot: null,
        currentCwd: null,
        checkoutRoot: null,
        recent: [],
        revision: digest(['loading', id]),
      }
    }
    if (this.now() - bucket.sourceCheckedAt >= this.sourceTtlMs) this.ensure(id, false)
    const version = bucket.generation + bucket.viewVersion,
      previous = this.summaries.get(id)
    if (previous?.version === version) return previous.value
    const state = bucket.collector.state,
      // The shell's own spelling names the same directory as the checkout's realpath;
      // compare identities, not text, or the cwd marker lands on no row at all.
      cwd = this.canonicalSync(this.liveCwds.get(id) ?? state.currentCwd)
    const candidates = (bucket.view?.directories ?? [])
      .filter(
        (directory) =>
          directory.presence === 'present' &&
          cwd &&
          (cwd === directory.path || cwd.startsWith(directory.path + '/') || cwd.startsWith(directory.path + '\\')),
      )
      .sort((a, b) => b.path.length - a.path.length)
    const root = candidates[0],
      checkoutRoot =
        root && !candidates.some((other) => other.path === root.path && other.id !== root.id) ? root.path : null
    const value: DirectorySummary = {
      schemaVersion: 1,
      sessionId: id,
      state: bucket.failure
        ? 'unavailable'
        : bucket.observed || this.ctx.sessions.get(SessionId(id))
          ? 'ready'
          : 'loading',
      workspaceRoot: bucket.root,
      currentCwd: cwd,
      checkoutRoot,
      recent: recentDirectories(bucket.view?.directories ?? [], bucket.root),
      revision: '',
    }
    value.revision = digest(value)
    this.summaries.set(id, { version, value })
    return value
  }
  get metrics() {
    return {
      ...this.world.ledger,
      pendingFacts: this.pendingCount,
      pendingWrites: this.writer.pending,
      published: this.published.size,
      hydrations: this.hydrations.size,
    }
  }
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    devKit: DirectoryActivityService
  }
}

/**
 * How long a rebuild waits for more changes before running.
 *
 * Visible detail is polled about every 2.5 s, so a rebuild inside this window is
 * never observable, while a burst of tool calls would otherwise rebuild the whole
 * view once per event.
 */
const MATERIALIZE_COALESCE_MS = 250

/**
 * How often a visible checkout's identity is re-resolved.
 *
 * Every detail pass refreshes the status of each visible checkout (one `git status`), but
 * re-resolving the identity costs six more Git calls and answers a question that only
 * changes when the checkout is replaced or moved. Presence is still checked every pass, and
 * a replaced repository shows an unknown status until this gate lets the identity catch up.
 */
const IDENTITY_REFRESH_GATE_MS = 300_000

/** Wire budget for one detail snapshot; the client refuses anything larger. */
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024

/**
 * Shrink a snapshot that exceeded the wire budget.
 * @param snapshot - mutated in place: oldest history first, then unresolved rows.
 */
function trimSnapshot(snapshot: DirectorySnapshot): void {
  for (let pass = 0; pass < 8; pass++) {
    for (const agent of snapshot.agents) agent.history = agent.history.slice(-Math.max(1, agent.history.length >> 1))
    if (Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES) break
    for (const agent of snapshot.agents) agent.unresolvedPaths = agent.unresolvedPaths.slice(0, 32)
    if (Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_SNAPSHOT_BYTES) break
  }
  snapshot.coverage.notes = [...new Set([...snapshot.coverage.notes, 'payload-trimmed'])]
  snapshot.coverage.status = snapshot.coverage.status === 'complete' ? 'partial' : snapshot.coverage.status
}
