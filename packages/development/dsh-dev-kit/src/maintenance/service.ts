/**
 * Idle-window Host restart.
 *
 * The service decides, in-process, whether the Host is idle inside the configured
 * window, then asks the restart ladder for the safest available action. Everything
 * irreversible is delegated to an injected runtime, so the decision path stays testable
 * and no test can restart a Host.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { join } from 'node:path'
import type { RestartMethodName, IdleRestartConfig } from './config.js'
import { describeTopology, type LaunchTopology } from './topology.js'
import { describeAction, planRestart, type RestartAction } from './ladder.js'
import {
  evaluateDrain,
  evaluateIdle,
  type DrainReason,
  type IdleReason,
  type IdleSignals,
  type IdleVerdict,
} from './idle.js'
import { decide, type Decision, type DecisionState } from './state.js'
import { localClock } from './window.js'
import { describeTiming, occurrenceWindow, validateTiming, type OccurrenceWindow } from './timing.js'
import { MaintenanceJournal, planIdFor, type MaintenanceRecord } from './journal.js'

const MINUTE = 60_000
/** Delay before the single late loopback probe that follows a boot-time reconciliation. */
const LATE_VERIFY_MS = 5_000
/** Bounded re-probes after boot: long enough to outlast a slow start, short enough to stay cheap. */
const LATE_VERIFY_ATTEMPTS = 12
/** Grace for the HTTP response of a manual restart before the process is replaced. */
const MANUAL_RESTART_DELAY_MS = 150
/**
 * A committed restart that has not replaced the process by now is treated as failed.
 * Without this the plan stays pending forever and every later check returns
 * `wait: plan-pending` until the Host is restarted by hand.
 */
const RESTART_WATCHDOG_MS = 60_000
/**
 * Poll spacing while a manual restart waits for running work to finish. Short enough that the
 * restart follows the last turn within a couple of seconds, cheap enough to keep polling: one
 * tick reads the in-memory Agent and job registries and never touches the OS.
 */
const WAIT_POLL_MS = 2_000
/**
 * An armed wait carried across a reload of this plugin.
 *
 * Reloading a plugin (`fiber.update` → dispose + re-run `apply`) keeps the process but builds a
 * new service instance, so instance state is exactly what a settings write throws away. Module
 * state is not: the module is imported once, so it outlives the instance. It is keyed by the
 * maintenance directory, which is what one Host owns (two Hosts sharing a `DSH_HOME` would share
 * it too), and it dies with the process, which is the semantics a wait wants anyway: after a
 * restart its purpose is already served.
 */
const carriedWaits = new Map<string, Pick<PendingWait, 'armedAt' | 'busy'>>()

/** Everything irreversible or clock-dependent, injected so tests stay inert. */
export interface MaintenanceRuntime {
  now(): number
  topology(): Promise<LaunchTopology>
  /** Which service manager knows the unit; undefined when neither does. */
  scope(unit: string): Promise<'user' | 'system' | undefined>
  identity(): { pid: number; execPath: string; argv: readonly string[]; env: NodeJS.ProcessEnv }
  /** Explicit `false` means the helper could not be started at all. */
  spawn(argv: readonly string[]): boolean | void
  exit(code: number): void
  execve(execPath: string, argv: readonly string[], env: NodeJS.ProcessEnv): boolean
  /** Flush durable Session state before a self-replacement or exit. */
  flush(): Promise<void>
  /** Loopback HTTP status, or undefined when nothing answered. */
  health(): Promise<string | undefined>
  /** The Host zone used when the timing block names none; omitted in tests that pass a zone. */
  hostTimeZone?(): string
}

export type CheckTrigger = 'startup' | 'timer' | 'manual'

/** Outcome of an explicit restart request. */
export type RestartRequestResult =
  | { ok: true; kind: 'restart'; planId: string; action: string }
  | { ok: true; kind: 'waiting'; action: string; reasons: DrainReason[] }
  | {
      ok: false
      code: 'busy'
      reason: string
      /** What made the Host busy, so a caller renders it without owning the vocabulary. */
      busy: IdleReason[]
      /** Whether waiting for that work to finish is a way forward. */
      waitable: boolean
    }
  | { ok: false; code: 'config' | 'refused' | 'plan-failed'; reason: string }

/** What an explicit request asks for; both flags off is a plain "restart now, refuse if busy". */
export interface RestartRequest {
  /** Interrupt running work instead of reporting `busy`. */
  force: boolean
  /** Defer the restart until running turns and background jobs finish. */
  wait: boolean
}

export interface MaintenanceStatus {
  schemaVersion: 1
  enabled: boolean
  dryRun: boolean
  method: RestartMethodName
  configError: string | null
  timing: string
  windowMinutes: number
  window: { open: boolean; occurrenceId: string | null; closesInMs: number | null }
  topology: string | null
  wouldRestartVia: string | null
  idle: { idle: boolean; reasons: string[] } | null
  state: { idleSince: string | null; lastRestartAt: string | null; pendingPlanId: string | null }
  lastCheckAt: string | null
  nextCheckAt: string | null
  lastDecision: { action: string; reason: string } | null
  lastRestart: { planId: string; startedAt: string; status: string } | null
  /**
   * Live, in-memory view of the work a deferred restart would wait for. Unlike `idle` this is
   * always current and always present, so a page can offer the wait without depending on the
   * idle-restart row being enabled or on a check having run.
   */
  drain: { drained: boolean; reasons: DrainReason[] }
  /** A manual restart armed to follow running work, or null when none is waiting. */
  wait: { armedAt: string; action: string; busy: DrainReason[] } | null
}

interface JobsLike {
  list(caller?: unknown): readonly { status?: string }[]
}
/** An armed deferred restart: what the status route reports and what a cancel withdraws. */
interface PendingWait {
  armedAt: number
  action: RestartAction
  busy: DrainReason[]
  timer: ReturnType<typeof setTimeout>
}
interface TerminalsLike {
  list(owner: Agent): readonly unknown[]
}
interface ScheduleLike {
  list(request?: unknown): unknown
}

function countRunningAgents(agents: readonly Agent[]): number {
  return agents.filter((agent) => agent.status === 'running').length
}

function countRunningJobs(ctx: Context): number {
  const jobs = ctx.get('jobs') as JobsLike | undefined
  if (jobs === undefined || typeof jobs.list !== 'function') return 0
  try {
    return jobs.list().filter((job) => job.status === 'running' || job.status === 'stopping').length
  } catch {
    return 0
  }
}

function countLiveTerminals(ctx: Context, agents: readonly Agent[]): number {
  const terminals = ctx.get('terminals') as TerminalsLike | undefined
  if (terminals === undefined || typeof terminals.list !== 'function') return 0
  let total = 0
  for (const agent of agents) {
    try {
      total += terminals.list(agent).length
    } catch {
      // Owner-scoped listing may reject for an Agent that owns nothing; that is not a signal.
    }
  }
  return total
}

async function nextScheduledIn(ctx: Context, now: number): Promise<number | null> {
  const schedule = ctx.get('schedule') as ScheduleLike | undefined
  if (schedule === undefined || typeof schedule.list !== 'function') return null
  try {
    const listed = await schedule.list({ limit: 500 })
    const tasks = (listed as { tasks?: unknown } | null)?.tasks
    if (!Array.isArray(tasks)) return null
    let next: number | null = null
    for (const task of tasks) {
      const at = (task as { scheduledAt?: unknown }).scheduledAt
      if (typeof at !== 'string') continue
      const instant = Date.parse(at)
      if (!Number.isFinite(instant) || instant <= now) continue
      if (next === null || instant < next) next = instant
    }
    return next === null ? null : next - now
  } catch {
    return null
  }
}

export class IdleRestartService {
  private state: DecisionState = {
    lastRestartAt: null,
    idleSince: null,
    pendingPlanId: null,
    lastOccurrenceId: null,
  }
  /** `every` and `after` count from when this configuration was first evaluated. */
  private readonly anchor = Date.now()
  private lastRestartDayKey: string | null = null
  private lastDecision: Decision | undefined
  private lastAction: RestartAction | undefined
  private lastWindow: OccurrenceWindow | undefined
  private lastIdle: IdleVerdict | undefined
  private lastCheckAt: number | undefined
  private nextCheckAt: number | undefined
  private topology: LaunchTopology | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private lastRestart: { planId: string; startedAt: string; status: string } | undefined
  /** Committed restart awaiting an effect; released on failure, never on success. */
  private pendingRestart:
    | { planId: string; release: () => void; timer: ReturnType<typeof setTimeout>; graceful: boolean }
    | undefined
  /** Manual restart waiting for running work to finish; cleared when it fires or is cancelled. */
  private pendingWait: PendingWait | undefined
  private stopped = false
  private readonly journal: MaintenanceJournal
  /** Key for the process-wide wait carry: the maintenance directory this service owns. */
  private readonly directory: string

  /**
   * @param readConfig - live configuration reader. The settings form commits volatile
   * values into the running reference, so every decision reads the current values
   * instead of a snapshot taken when the plugin loaded.
   */
  constructor(
    private readonly ctx: Context,
    private readonly readConfig: () => IdleRestartConfig,
    private readonly runtime: MaintenanceRuntime,
    journalDirectory: string,
  ) {
    this.journal = new MaintenanceJournal(journalDirectory)
    this.directory = journalDirectory
  }

  private get config(): IdleRestartConfig {
    return this.readConfig()
  }

  private get configError(): string | undefined {
    return this.validateConfig()
  }

  private validateConfig(): string | undefined {
    return validateTiming(this.config.timing)
  }

  /** Reconcile the previous process, then arm the poll timer when the row is enabled. */
  async start(): Promise<void> {
    // A broken timing block disables the *schedule*; it says nothing about a wait the user asked
    // for by hand, and dropping that silently is exactly the symptom this path exists to fix.
    if (this.configError === undefined) await this.reconcile()
    else this.ctx.logger.warn(`Dev Kit idle restart disabled: ${this.configError}`)
    await this.restoreWait()
    if (this.configError !== undefined) return
    if (this.config.enabled) this.arm()
  }

  /**
   * Re-read configuration after a settings write.
   *
   * A disabled or invalid row stops polling; a changed interval re-arms the timer so the
   * next check reflects the new value instead of the one loaded with the plugin.
   */
  configChanged(): void {
    const error = this.configError
    if (error !== undefined) {
      this.stop()
      this.ctx.logger.warn(`Dev Kit idle restart disabled: ${error}`)
      return
    }
    if (!this.config.enabled) {
      this.stop()
      this.ctx.logger.info('Dev Kit idle restart disabled by settings')
      return
    }
    this.arm()
  }

  private arm(): void {
    if (this.stopped) return
    this.stop()
    this.timer = setInterval(
      () => {
        void this.check('timer').catch(() => {
          this.ctx.logger.warn('Dev Kit idle restart check failed')
        })
      },
      Math.max(1, this.config.checkIntervalMinutes) * MINUTE,
    )
    this.timer.unref?.()
  }

  /** Disarm the poll timer; idempotent and safe to call from teardown. */
  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Final teardown: no later timer callback may act. */
  dispose(): void {
    this.stopped = true
    this.stop()
    // Instance state goes; the process-wide carry stays, so a reload finds the wait again.
    this.clearWait()
    if (this.pendingRestart !== undefined) {
      // A Desktop relaunch ends this process through its normal graceful shutdown. That
      // disposal is the restart taking effect, not a reason to withdraw the committed plan.
      if (this.pendingRestart.graceful) this.clearWatchdog()
      else this.abandon(this.pendingRestart.planId, 'disposed')
    }
  }

  /**
   * Reconcile the previous process.
   *
   * A completed journal record still counts against the daily cap: restarting the Host
   * for any other reason must not hand out a second idle restart that day.
   */
  private async reconcile(): Promise<void> {
    const [latest] = await this.journal.recent(1)
    const pending = await this.journal.readPendingPlan()

    const known = [latest?.started_at, pending?.started_at]
      .filter((value): value is string => typeof value === 'string')
      .map((value) => Date.parse(value))
      .filter((value) => Number.isFinite(value))
    if (known.length > 0) {
      const last = Math.max(...known)
      this.state = { ...this.state, lastRestartAt: last }
      this.lastRestartDayKey = localClock(new Date(last), this.config.timing.timeZone).dayKey
    }
    if (latest !== undefined) {
      this.lastRestart = { planId: latest.plan_id, startedAt: latest.started_at, status: latest.status }
    }

    if (pending === undefined) return
    const health = await this.runtime.health().catch(() => undefined)
    const record: MaintenanceRecord = {
      ...pending,
      status: 'completed',
      steps: [
        ...pending.steps,
        {
          kind: 'verify',
          ok: health !== undefined,
          detail: health ?? 'new process is running; nothing accepts connections yet',
          at: new Date(this.runtime.now()).toISOString(),
        },
      ],
    }
    this.lastRestart = { planId: record.plan_id, startedAt: record.started_at, status: record.status }
    await this.journal.completePlan(record).catch(() => {
      this.ctx.logger.warn('Dev Kit idle restart could not record the reconciled plan')
    })
    // The plugin loads before the web server listens, so a failed first probe is expected.
    // One late probe turns "not serving yet" into real evidence without delaying boot.
    if (health === undefined) this.scheduleLateVerify(record, 1)
  }

  /**
   * Re-probe after boot.
   *
   * The plugin loads before the web server listens, so the first probe cannot succeed. A short
   * bounded retry replaces that failing step with real evidence instead of leaving a journal that
   * always claims the restart was never verified.
   */
  private scheduleLateVerify(record: MaintenanceRecord, attempt: number): void {
    const timer = setTimeout(() => {
      void this.runtime
        .health()
        .catch(() => undefined)
        .then(async (detail) => {
          if (detail === undefined) {
            if (attempt < LATE_VERIFY_ATTEMPTS) this.scheduleLateVerify(record, attempt + 1)
            return
          }
          const verified: MaintenanceRecord = {
            ...record,
            // Replace the failed boot probe: one verdict per restart, not a history of retries.
            steps: [
              ...record.steps.filter((step) => step.kind !== 'verify'),
              { kind: 'verify', ok: true, detail, at: new Date(this.runtime.now()).toISOString() },
            ],
          }
          await this.journal.rewriteJournal(verified).catch(() => undefined)
        })
    }, LATE_VERIFY_MS)
    timer.unref?.()
  }

  private async currentTopology(): Promise<LaunchTopology> {
    this.topology ??= await this.runtime.topology()
    return this.topology
  }

  private async gatherSignals(now: number): Promise<IdleSignals> {
    const agents = this.ctx.get('agents')?.list() ?? []
    return {
      runningAgents: countRunningAgents(agents),
      runningJobs: this.config.countJobsAsBusy ? countRunningJobs(this.ctx) : 0,
      liveTerminals: this.config.countTerminalsAsBusy ? countLiveTerminals(this.ctx, agents) : 0,
      nextScheduledInMs: await nextScheduledIn(this.ctx, now),
    }
  }

  /**
   * Only what a deferred restart must outlive, read from memory so it stays cheap enough to poll.
   *
   * `countJobsAsBusy` governs the nightly window's notion of busy, not the promise a wait makes:
   * a background job the user asked to outlive is waited for even when the window ignores jobs.
   */
  private drainSignals(): Pick<IdleSignals, 'runningAgents' | 'runningJobs'> {
    const agents = this.ctx.get('agents')?.list() ?? []
    return { runningAgents: countRunningAgents(agents), runningJobs: countRunningJobs(this.ctx) }
  }

  /**
   * Classify the launch topology and plan the safest restart for it.
   *
   * Every path plans at the moment of acting instead of reusing an earlier decision: the topology
   * and the `method` setting can both change while a long turn runs.
   */
  private async planCurrentRestart(): Promise<{
    action: RestartAction
    topology: LaunchTopology
    identity: ReturnType<MaintenanceRuntime['identity']>
  }> {
    const topology = await this.currentTopology()
    const scope = topology.kind === 'systemd-unit' ? await this.runtime.scope(topology.unit) : undefined
    const effectiveTopology: LaunchTopology =
      topology.kind === 'systemd-unit' && scope !== undefined ? { ...topology, scope } : topology
    const identity = this.runtime.identity()
    const action = planRestart({
      topology: effectiveTopology,
      method: this.config.method,
      allowUnknownSupervisor: this.config.allowUnknownSupervisor,
      restartDelaySeconds: this.config.restartDelaySeconds,
      pid: identity.pid,
      execPath: identity.execPath,
      argv: identity.argv,
      logFile: join(this.directory, 'desktop-relaunch.log'),
    })
    this.lastAction = action
    return { action, topology, identity }
  }

  /**
   * One decision step.
   * @param trigger - why the check ran; logged with the decision.
   * @returns the decision taken, after any action it implied.
   */
  async check(trigger: CheckTrigger = 'manual'): Promise<Decision> {
    if (this.configError !== undefined) return { action: 'skip', reason: `config:${this.configError}` }
    if (this.stopped) return { action: 'skip', reason: 'stopped' }
    if (!this.config.enabled) return { action: 'skip', reason: 'disabled' }

    const now = this.runtime.now()
    const topology = await this.currentTopology()
    const signals = await this.gatherSignals(now)
    const window = occurrenceWindow(
      this.config.timing,
      now,
      this.config.windowMinutes,
      this.anchor,
      this.runtime.hostTimeZone?.() ?? '',
    )
    const idle = evaluateIdle(signals, {
      countJobs: this.config.countJobsAsBusy,
      countTerminals: this.config.countTerminalsAsBusy,
      skipIfScheduledWithinMs: this.config.skipIfScheduledWithinMinutes,
    })
    const todayKey = localClock(new Date(now), this.config.timing.timeZone).dayKey
    const stepped = decide({
      now,
      window,
      idle,
      state: this.state,
      policy: {
        graceMs: this.config.graceMinutes * MINUTE,
        cooldownMs: this.config.cooldownMinutes * MINUTE,
        oncePerDay: this.config.oncePerDay,
        timeZone: this.config.timing.timeZone,
      },
      lastRestartDayKey: this.lastRestartDayKey,
      todayKey,
      occurrenceId: window.occurrenceId,
    })

    this.state = stepped.state
    this.lastDecision = stepped.decision
    this.lastWindow = window
    this.lastIdle = idle
    this.lastCheckAt = now
    this.nextCheckAt = now + Math.max(1, this.config.checkIntervalMinutes) * MINUTE

    if (stepped.decision.action !== 'restart') {
      this.ctx.logger.info(`Dev Kit idle restart: ${stepped.decision.action} (${stepped.decision.reason}) [${trigger}]`)
      await this.recordDecision(stepped.decision, window, idle, topology, trigger)
      return stepped.decision
    }
    await this.recordDecision(stepped.decision, window, idle, topology, trigger)
    await this.restart(now, window, signals)
    return stepped.decision
  }

  /** Durable, level-independent decision line; outside-window checks stay quiet. */
  private async recordDecision(
    decision: Decision,
    window: OccurrenceWindow,
    idle: IdleVerdict,
    topology: LaunchTopology,
    trigger: CheckTrigger,
  ): Promise<void> {
    const noteworthy = decision.action !== 'skip' || window.open
    if (!noteworthy) return
    const field = (value: string): string => value.replace(/\s+/g, '_')
    const line = [
      new Date(this.runtime.now()).toISOString(),
      decision.action,
      field(decision.reason),
      `window=${window.open ? 'in' : 'out'}`,
      `minute=${window.minuteOfDay}`,
      `idle=${idle.reasons.length === 0 ? '-' : idle.reasons.join(',')}`,
      `topology=${field(describeTopology(topology))}`,
      `trigger=${trigger}`,
    ].join(' ')
    await this.journal.appendDecision(line).catch(() => {
      this.ctx.logger.warn('Dev Kit idle restart could not append its decision log')
    })
  }

  private async restart(now: number, window: OccurrenceWindow, signals: IdleSignals): Promise<void> {
    const { action, topology, identity } = await this.planCurrentRestart()

    if (action.method === 'refuse') {
      this.ctx.logger.warn(`Dev Kit idle restart refused: ${action.reason} [${describeTopology(topology)}]`)
      return
    }
    if (this.config.dryRun) {
      this.ctx.logger.info(`Dev Kit idle restart dry run: would ${describeAction(action)}`)
      return
    }

    const claims = this.config.holdMaintenance ? await this.claimAgents() : { ok: true, release: () => {} }
    if (!claims.ok) {
      this.ctx.logger.info('Dev Kit idle restart postponed: an Agent started working')
      return
    }

    const plan = await this.writePlan({
      now,
      action,
      topology,
      signals,
      trigger: 'window',
      windowLabel: `${window.occurrenceId ?? 'none'}+${this.config.windowMinutes}m`,
    })
    if (plan === undefined) {
      claims.release()
      return
    }
    this.commitRestartState(plan.plan_id, now, window.occurrenceId, claims.release, action.method === 'relaunch-app')
    this.perform(action, identity, plan.plan_id)
  }

  /**
   * Restart on explicit request instead of on an idle window.
   *
   * The window, grace, cooldown, daily cap, `enabled` and `dryRun` do not gate an explicit
   * request: the user asked for this restart. Topology refusals still apply, and running work
   * needs a decision rather than a click that silently interrupts a turn: `force` interrupts it,
   * `wait` defers the restart until it finishes.
   * @param request - `force` accepts interrupting running work; `wait` defers the restart.
   * @returns the accepted plan, the armed wait, or the refusal a caller must show instead.
   */
  async requestRestart(request: RestartRequest): Promise<RestartRequestResult> {
    if (this.configError !== undefined) return { ok: false, code: 'config', reason: this.configError }
    const now = this.runtime.now()
    const { action, topology, identity } = await this.planCurrentRestart()
    if (action.method === 'refuse') return { ok: false, code: 'refused', reason: action.reason }

    // A wait covers turns and background jobs only; open terminals are not work in flight, so
    // they never arm one. When nothing is in flight the wait is already satisfied and falls
    // through to the ordinary immediate path.
    const drain = evaluateDrain(this.drainSignals())
    if (!drain.drained && request.wait) return this.armWait(now, action, drain.reasons)

    const signals = await this.gatherSignals(now)
    const idle = evaluateIdle(signals, {
      countJobs: this.config.countJobsAsBusy,
      countTerminals: this.config.countTerminalsAsBusy,
      skipIfScheduledWithinMs: this.config.skipIfScheduledWithinMinutes,
    })
    if (!idle.idle && !request.force)
      return {
        ok: false,
        code: 'busy',
        reason: idle.reasons.join(','),
        busy: idle.reasons,
        waitable: !drain.drained,
      }

    // The armed wait has to stop polling while this request is in flight, or its own tick could
    // commit a second plan. It is only *retired* once the plan below actually reached disk: a
    // failed write must leave the user's earlier request exactly as it was, not claim a restart
    // that never happened.
    const superseded = this.pendingWait
    this.clearWait()
    const plan = await this.writePlan({
      now,
      action,
      topology,
      signals,
      trigger: 'manual',
      windowLabel: 'manual',
    })
    if (plan === undefined) {
      if (superseded !== undefined) this.resumeWait(superseded)
      return { ok: false, code: 'plan-failed', reason: 'write-ahead-plan' }
    }
    if (superseded !== undefined) {
      this.forgetWait()
      this.journalWait('superseded', 'by-immediate-restart')
    }

    this.commitRestartState(plan.plan_id, now, null, () => {}, action.method === 'relaunch-app')
    // Let the HTTP response leave before the process is replaced or stopped.
    setTimeout(() => {
      this.perform(action, identity, plan.plan_id)
    }, MANUAL_RESTART_DELAY_MS).unref?.()
    return { ok: true, kind: 'restart', planId: plan.plan_id, action: describeAction(action) }
  }

  /**
   * Arm a deferred restart instead of interrupting running work.
   *
   * The wait lives in memory on purpose: a Host that restarts for any other reason has already
   * delivered what the wait asked for, and a persisted wait would fire into a fresh process that
   * has nothing left to wait for.
   * @param now - clock reading the wait is armed at.
   * @param action - the plan computed for this request; re-planned when it fires.
   * @param reasons - the work still running, reported to the caller and the status route.
   */
  private armWait(now: number, action: RestartAction, reasons: readonly DrainReason[]): RestartRequestResult {
    this.clearWait()
    const timer = setTimeout(() => void this.pollWait(), WAIT_POLL_MS)
    timer.unref?.()
    this.pendingWait = { armedAt: now, action, busy: [...reasons], timer }
    this.ctx.logger.info(`Dev Kit manual restart waiting for running work: ${reasons.join(',') || 'none'}`)
    carriedWaits.set(this.directory, { armedAt: now, busy: [...reasons] })
    this.journalWait('wait', reasons.join(',') || '-')
    return { ok: true, kind: 'waiting', action: describeAction(action), reasons: [...reasons] }
  }

  /**
   * Pick the armed wait back up after this plugin is mounted again.
   *
   * Reloading a plugin re-runs `apply` in the same process, which builds a new service instance:
   * instance state is exactly what a settings write throws away, and it used to drop the user's
   * explicit request without a trace. The carry lives at module scope, so it survives that and
   * dies with the process — after a real restart the wait's purpose is already served.
   */
  private async restoreWait(): Promise<void> {
    const carried = carriedWaits.get(this.directory)
    if (carried === undefined) return
    let action: RestartAction
    try {
      ;({ action } = await this.planCurrentRestart())
    } catch {
      // A probe that fails is not a reason to drop the wait, and it must not fail the mount
      // either: the carry stays and the next reload tries again.
      this.ctx.logger.warn('Dev Kit manual restart wait could not be restored yet')
      return
    }
    if (action.method === 'refuse') {
      this.forgetWait()
      this.journalWait('dropped', action.reason.replace(/\s+/g, '_'))
      return
    }
    const timer = setTimeout(() => void this.pollWait(), WAIT_POLL_MS)
    timer.unref?.()
    this.pendingWait = { armedAt: carried.armedAt, action, busy: [...carried.busy], timer }
    this.ctx.logger.info('Dev Kit manual restart wait restored after a plugin reload')
    this.journalWait('restored', 'after-plugin-reload')
  }

  /**
   * Withdraw an armed deferred restart.
   *
   * Idempotent: cancelling after the wait fired, or when none was armed, reports `false` instead
   * of failing, so a stale page cannot turn "already restarted" into an error.
   * @returns whether an armed wait was withdrawn.
   */
  cancelWait(): boolean {
    // The carry is consulted as well as the timer: between a reload and `restoreWait` nothing is
    // armed in memory, yet the wait is still coming back, and cancelling then has to be final.
    const armed = this.clearWait() || carriedWaits.has(this.directory)
    this.forgetWait()
    if (!armed) return false
    this.ctx.logger.info('Dev Kit manual restart wait cancelled')
    this.journalWait('cancelled', 'by-user')
    return true
  }

  /**
   * Drop the armed wait from memory; the timer is the only thing that can still act on it.
   *
   * The on-disk record is deleted by the callers that end the wait for good, so teardown can
   * keep it for a reload to restore. Deleting it here as fire-and-forget would race a teardown
   * that is already rewriting the directory.
   */
  private clearWait(): boolean {
    const wait = this.pendingWait
    if (wait === undefined) return false
    clearTimeout(wait.timer)
    this.pendingWait = undefined
    return true
  }

  /** Put a detached wait back in charge, after the request that displaced it could not proceed. */
  private resumeWait(wait: PendingWait): void {
    const timer = setTimeout(() => void this.pollWait(), WAIT_POLL_MS)
    timer.unref?.()
    this.pendingWait = { ...wait, timer }
  }

  /** End the wait for good, so a later reload of this plugin cannot resurrect it. */
  private forgetWait(): void {
    carriedWaits.delete(this.directory)
  }

  /**
   * One line about the life of a wait: armed, restored, superseded, dropped, cancelled.
   *
   * Logging must never block or fail the caller, and every ending has to be visible in the
   * decision log — a wait that disappears without a line is indistinguishable from one that was
   * never armed, which is the bug this whole path exists to prevent.
   */
  private journalWait(verb: string, detail: string): void {
    void this.journal
      .appendDecision(`${new Date(this.runtime.now()).toISOString()} ${verb} manual-restart-wait ${detail}`.trim())
      .catch(() => undefined)
  }

  /** Identity check for a wait that may have been withdrawn while an await was in flight. */
  private stillArmed(wait: PendingWait): boolean {
    return this.pendingWait === wait
  }

  private scheduleWaitPoll(): void {
    const wait = this.pendingWait
    if (wait === undefined) return
    clearTimeout(wait.timer)
    const timer = setTimeout(() => void this.pollWait(), WAIT_POLL_MS)
    timer.unref?.()
    wait.timer = timer
  }

  /** One wait tick: keep waiting while work is in flight, restart once it is not. */
  private async pollWait(): Promise<void> {
    const wait = this.pendingWait
    if (wait === undefined || this.stopped) return
    try {
      const drain = evaluateDrain(this.drainSignals())
      if (drain.drained) {
        await this.fireWait()
        return
      }
      wait.busy = [...drain.reasons]
      this.scheduleWaitPoll()
    } catch {
      // A failed read is not evidence that the work finished: try again instead of restarting.
      this.ctx.logger.warn('Dev Kit manual restart wait check failed')
      this.scheduleWaitPoll()
    }
  }

  /**
   * Act on a wait whose work has finished.
   *
   * The ladder is re-planned here instead of reused from arm time: the launch topology and the
   * `method` setting can both change while a long turn runs, and restarting through a stale plan
   * is the failure the ladder exists to prevent.
   */
  private async fireWait(): Promise<void> {
    const wait = this.pendingWait
    if (wait === undefined) return
    const now = this.runtime.now()
    // The wait stays armed through every probe: a probe that fails must leave the restart the
    // user asked for armed for the next tick instead of silently dropping it.
    const { action, topology, identity } = await this.planCurrentRestart()
    if (action.method === 'refuse') {
      this.clearWait()
      this.forgetWait()
      this.ctx.logger.warn(`Dev Kit manual restart wait dropped: ${action.reason}`)
      void this.journal
        .appendDecision(
          `${new Date(now).toISOString()} dropped manual-restart-wait ${action.reason.replace(/\s+/g, '_')}`,
        )
        .catch(() => undefined)
      return
    }
    // The user can withdraw the wait while these probes run. The identity check is what makes a
    // cancel final rather than advisory: without it a cancel would answer "withdrawn" and the
    // restart would still happen.
    if (!this.stillArmed(wait)) return
    // A turn can start between the poll and this point; the maintenance claim is the real gate,
    // and a lost race means the work is still running, so the wait simply continues.
    const claims = this.config.holdMaintenance ? await this.claimAgents() : { ok: true, release: () => {} }
    if (!claims.ok) {
      const drain = evaluateDrain(this.drainSignals())
      this.armWait(now, action, drain.reasons.length > 0 ? drain.reasons : ['agent-running'])
      return
    }
    if (!this.stillArmed(wait)) {
      claims.release()
      return
    }
    // A job can start between the poll and the claim; taking the claim does not cover it.
    const drain = evaluateDrain(this.drainSignals())
    if (!drain.drained) {
      claims.release()
      this.armWait(now, action, drain.reasons)
      return
    }
    const signals = await this.gatherSignals(now)
    if (!this.stillArmed(wait)) {
      claims.release()
      return
    }
    const plan = await this.writePlan({
      now,
      action,
      topology,
      signals,
      trigger: 'manual',
      windowLabel: 'manual-wait',
    })
    if (plan === undefined) {
      claims.release()
      this.clearWait()
      this.forgetWait()
      this.journalWait('dropped', 'plan-unwritable')
      return
    }
    if (!this.stillArmed(wait)) {
      // The plan reached disk before the cancel landed; record it as withdrawn so the next
      // process does not reconcile it into a restart that never happened.
      claims.release()
      await this.recordCancelledPlan(plan)
      return
    }
    this.clearWait()
    this.forgetWait()
    this.commitRestartState(plan.plan_id, now, null, claims.release, action.method === 'relaunch-app')
    this.perform(action, identity, plan.plan_id)
  }

  /**
   * A plan written for a wait the user withdrew must not read as a restart later: the next
   * process would reconcile it and count it against the daily cap.
   */
  private async recordCancelledPlan(record: MaintenanceRecord): Promise<void> {
    const cancelled: MaintenanceRecord = {
      ...record,
      status: 'refused',
      steps: [
        ...record.steps,
        {
          kind: 'abort',
          ok: false,
          detail: 'cancelled-before-commit',
          at: new Date(this.runtime.now()).toISOString(),
        },
      ],
    }
    await this.journal.completePlan(cancelled).catch(() => {
      this.ctx.logger.warn('Dev Kit manual restart wait could not record its withdrawal')
    })
  }

  private async writePlan(input: {
    now: number
    action: RestartAction
    topology: LaunchTopology
    signals: IdleSignals
    trigger: 'window' | 'manual'
    windowLabel: string
  }): Promise<MaintenanceRecord | undefined> {
    const identity = this.runtime.identity()
    const planId = planIdFor(new Date(input.now), identity.pid)
    const record: MaintenanceRecord = {
      plan_id: planId,
      kind: 'idle-restart',
      started_at: new Date(input.now).toISOString(),
      status: 'planned',
      steps: [
        {
          kind: 'decide',
          ok: true,
          detail: `${describeAction(input.action)} [${input.trigger}]`,
          at: new Date(input.now).toISOString(),
        },
      ],
      decision: {
        window: input.windowLabel,
        topology: describeTopology(input.topology),
        action: describeAction(input.action),
        trigger: input.trigger,
        signals: {
          runningAgents: input.signals.runningAgents,
          runningJobs: input.signals.runningJobs,
          liveTerminals: input.signals.liveTerminals,
          nextScheduledInMs: input.signals.nextScheduledInMs,
        },
      },
      pid: identity.pid,
    }
    try {
      await this.journal.writePlan(record)
    } catch {
      this.ctx.logger.warn('Dev Kit idle restart aborted: the write-ahead plan could not be persisted')
      return undefined
    }
    return record
  }

  private commitRestartState(
    planId: string,
    now: number,
    occurrenceId: string | null = null,
    release: () => void = () => {},
    graceful = false,
  ): void {
    this.state = { ...this.state, pendingPlanId: planId, lastRestartAt: now, lastOccurrenceId: occurrenceId }
    this.lastRestartDayKey = localClock(new Date(now), this.config.timing.timeZone).dayKey
    this.lastRestart = { planId, startedAt: new Date(now).toISOString(), status: 'planned' }
    this.armWatchdog(planId, release, graceful)
  }

  /** The process is expected to be replaced; if it survives, undo the commitment. */
  private armWatchdog(planId: string, release: () => void, graceful: boolean): void {
    this.clearWatchdog()
    const timer = setTimeout(() => this.abandon(planId, 'restart-did-not-take-effect'), RESTART_WATCHDOG_MS)
    timer.unref?.()
    this.pendingRestart = { planId, release, timer, graceful }
  }

  private clearWatchdog(): void {
    if (this.pendingRestart === undefined) return
    clearTimeout(this.pendingRestart.timer)
    this.pendingRestart = undefined
  }

  /**
   * A restart that never happened must not hold Agent claims or block every later check.
   * @param planId - the commitment being withdrawn; a newer plan is left untouched.
   * @param reason - stable reason code, logged and journalled.
   */
  private abandon(planId: string, reason: string): void {
    if (this.pendingRestart?.planId !== planId) return
    const { release } = this.pendingRestart
    this.clearWatchdog()
    release()
    this.state = { ...this.state, pendingPlanId: null }
    if (this.lastRestart !== undefined) this.lastRestart = { ...this.lastRestart, status: 'abandoned' }
    this.ctx.logger.warn(`Dev Kit idle restart abandoned: ${reason}`)
    void this.journal
      .appendDecision(`${new Date(this.runtime.now()).toISOString()} abandoned ${reason}`)
      .catch(() => undefined)
  }

  /**
   * @param planId - commitment to withdraw when the action could not be started at all.
   */
  private perform(
    action: RestartAction,
    identity: { execPath: string; argv: readonly string[]; env: NodeJS.ProcessEnv },
    planId: string,
  ): void {
    if (action.method === 'systemd') {
      // Only an explicit false is a failure: a runtime that reports nothing is not failing.
      if (this.runtime.spawn(action.argv) === false) {
        this.abandon(planId, 'restart-helper-unavailable')
        return
      }
      this.ctx.logger.info(`Dev Kit idle restart: ${describeAction(action)}`)
      return
    }
    if (action.method === 'refuse') {
      this.abandon(planId, 'restart-refused')
      return
    }
    void this.runtime
      .flush()
      .catch(() => undefined)
      .then(() => {
        if (action.method === 'exit') {
          this.ctx.logger.info(`Dev Kit idle restart: ${describeAction(action)}`)
          this.runtime.exit(action.code)
          return
        }
        if (action.method === 'relaunch-app') {
          // The helper owns the app-level shutdown and relaunch; this Host stays alive until
          // its Desktop parent exits and the IPC disconnect triggers the normal Host teardown.
          if (this.runtime.spawn(action.argv) === false) {
            this.ctx.logger.warn('Dev Kit idle restart refused: the desktop relaunch helper could not be started')
            this.abandon(planId, 'restart-helper-unavailable')
            return
          }
          this.ctx.logger.info(`Dev Kit idle restart: ${describeAction(action)}`)
          return
        }
        if (!this.runtime.execve(identity.execPath, action.argv, identity.env)) {
          this.ctx.logger.warn('Dev Kit idle restart refused: in-place replacement is unavailable on this runtime')
          this.abandon(planId, 'in-place-replacement-unavailable')
        }
      })
  }

  /** Hold one maintenance claim per live Agent so queued input survives the restart. */
  private async claimAgents(): Promise<{ ok: boolean; release: () => void }> {
    const releases: (() => void)[] = []
    const drop = (): void => {
      for (const release of releases) release()
    }
    for (const agent of this.ctx.get('agents')?.list() ?? []) {
      if (agent.status === 'running') {
        drop()
        return { ok: false, release: () => {} }
      }
      let release: (() => void) | undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      try {
        // The claim is taken synchronously; new input queues in the inbox instead of
        // starting a turn, and the durable inbox delivers it after the restart.
        void agent.runMaintenance(() => held).catch(() => undefined)
      } catch {
        drop()
        return { ok: false, release: () => {} }
      }
      if (release !== undefined) releases.push(release)
    }
    return { ok: true, release: drop }
  }

  /**
   * Snapshot for the status route and tool.
   *
   * The launch topology is classified on first read and cached, so a freshly restarted Host can
   * explain what it would do before its first scheduled check. The planned action is derived
   * from that topology without probing a service manager, which keeps a page read cheap. An
   * armed deferred restart is reported too, so the page can show it and offer to withdraw it.
   */
  async status(): Promise<MaintenanceStatus> {
    const now = this.runtime.now()
    const window =
      this.lastWindow ??
      (this.configError === undefined
        ? occurrenceWindow(
            this.config.timing,
            now,
            this.config.windowMinutes,
            this.anchor,
            this.runtime.hostTimeZone?.() ?? '',
          )
        : { open: false, occurrenceId: null, closesInMs: null, minuteOfDay: 0 })
    const topology = await this.currentTopology().catch(() => undefined)
    const identity = this.runtime.identity()
    const planned =
      this.lastAction ??
      (topology === undefined
        ? undefined
        : planRestart({
            topology,
            method: this.config.method,
            allowUnknownSupervisor: this.config.allowUnknownSupervisor,
            restartDelaySeconds: this.config.restartDelaySeconds,
            pid: identity.pid,
            execPath: identity.execPath,
            argv: identity.argv,
          }))
    const wouldRestartVia = planned === undefined ? null : describeAction(planned)
    // Read live rather than from the last check: the idle-restart row can be disabled, in which
    // case no check ever runs and `lastIdle` would stay null forever.
    const drain = evaluateDrain(this.drainSignals())
    return {
      schemaVersion: 1,
      enabled: this.config.enabled,
      dryRun: this.config.dryRun,
      method: this.config.method,
      configError: this.configError ?? null,
      timing: describeTiming(this.config.timing),
      windowMinutes: this.config.windowMinutes,
      window: { open: window.open, occurrenceId: window.occurrenceId, closesInMs: window.closesInMs },
      topology: topology === undefined ? null : describeTopology(topology),
      wouldRestartVia,
      idle: this.lastIdle === undefined ? null : { idle: this.lastIdle.idle, reasons: [...this.lastIdle.reasons] },
      state: {
        idleSince: this.state.idleSince === null ? null : new Date(this.state.idleSince).toISOString(),
        lastRestartAt: this.state.lastRestartAt === null ? null : new Date(this.state.lastRestartAt).toISOString(),
        pendingPlanId: this.state.pendingPlanId,
      },
      lastCheckAt: this.lastCheckAt === undefined ? null : new Date(this.lastCheckAt).toISOString(),
      nextCheckAt: this.nextCheckAt === undefined ? null : new Date(this.nextCheckAt).toISOString(),
      lastDecision:
        this.lastDecision === undefined ? null : { action: this.lastDecision.action, reason: this.lastDecision.reason },
      lastRestart: this.lastRestart === undefined ? null : { ...this.lastRestart },
      drain: { drained: drain.drained, reasons: [...drain.reasons] },
      wait:
        this.pendingWait === undefined
          ? null
          : {
              armedAt: new Date(this.pendingWait.armedAt).toISOString(),
              action: describeAction(this.pendingWait.action),
              busy: [...this.pendingWait.busy],
            },
    }
  }
}
