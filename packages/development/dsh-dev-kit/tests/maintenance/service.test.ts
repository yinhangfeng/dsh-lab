import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdleRestartConfig } from '../../src/maintenance/config.js'
import { DESKTOP_RELAUNCH_DELAY_MS, DESKTOP_RELAUNCH_SCRIPT } from '../../src/maintenance/desktop-relaunch.js'
import { IdleRestartService, type MaintenanceRuntime } from '../../src/maintenance/service.js'
import type { LaunchTopology } from '../../src/maintenance/topology.js'
import { MaintenanceJournal } from '../../src/maintenance/journal.js'

const INSIDE_WINDOW = Date.parse('2026-11-21T03:00:00+08:00')
const DESKTOP_TOPOLOGY: LaunchTopology = {
  kind: 'desktop-app',
  parent: '/Applications/Acme.app/Contents/MacOS/Acme',
  parentPid: 777,
  appBundle: '/Applications/Acme.app',
}

const contexts: Context[] = []
const directories: string[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  // Decision lines are appended fire-and-forget, so a write can still be landing while the
  // fixture is removed; retrying is the honest fix, not slowing the log path down.
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

/** Wait for a decision line: the log is written off the critical path, so it lands late. */
async function expectDecision(dir: string, text: string): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await decisions(dir)).toContain(text)
    },
    { timeout: 3_000 },
  )
}

/** The decision log is the only place a wait's life is recorded; assert against it directly. */
async function decisions(dir: string): Promise<string> {
  return readFile(join(dir, 'idle-restart.log'), 'utf8').catch(() => '')
}

async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), 'dsh-idle-restart-service-'))
  directories.push(created)
  return created
}

interface FakeRuntime extends MaintenanceRuntime {
  spawned: string[][]
  exits: number[]
  execves: string[][]
  flushes: number
  setNow(value: number): void
}

function runtime(overrides: Partial<MaintenanceRuntime> = {}): FakeRuntime {
  let clock = INSIDE_WINDOW
  const spawned: string[][] = []
  const exits: number[] = []
  const execves: string[][] = []
  const fake: FakeRuntime = {
    spawned,
    exits,
    execves,
    flushes: 0,
    now: () => clock,
    topology: async () => ({ kind: 'systemd-unit', unit: 'dsh.service', scope: 'user' }),
    scope: async () => 'user',
    identity: () => ({
      pid: 4242,
      execPath: '/usr/bin/node',
      argv: ['/usr/bin/node', '/opt/dsh/bin.js', 'web'],
      env: { HOME: '/home/u' },
    }),
    spawn: (argv) => {
      spawned.push([...argv])
    },
    exit: (code) => {
      exits.push(code)
    },
    execve: (_execPath, argv) => {
      execves.push([...argv])
      return true
    },
    flush: async () => {
      fake.flushes += 1
    },
    health: async () => 'tcp :3080 accepting',
    setNow: (value) => {
      clock = value
    },
    ...overrides,
  }
  return fake
}

interface FakeAgents {
  status: string
  runMaintenance: ReturnType<typeof vi.fn>
}
function agent(status = 'idle', behaviour: 'hold' | 'throw' = 'hold'): FakeAgents {
  return {
    status,
    runMaintenance: vi.fn(() => {
      if (behaviour === 'throw') throw new Error('busy')
      return new Promise(() => {})
    }),
  }
}

function context(
  options: {
    agents?: FakeAgents[]
    jobs?: { status: string }[]
    terminals?: number
    schedule?: { scheduledAt: string }[]
  } = {},
): Context {
  const ctx = new Context()
  contexts.push(ctx)
  for (const key of ['sessions', 'agents', 'jobs', 'terminals', 'schedule']) ctx.provide(key)
  const agents = options.agents ?? []
  ctx.set('sessions', { flush: async () => true })
  ctx.set('agents', { list: () => agents })
  ctx.set('jobs', { list: () => options.jobs ?? [] })
  ctx.set('terminals', { list: () => Array.from({ length: options.terminals ?? 0 }, () => ({})) })
  ctx.set('schedule', { list: async () => ({ tasks: options.schedule ?? [] }) })
  return ctx
}

const DEFAULTS = IdleRestartConfig(undefined)

function config(overrides: Partial<IdleRestartConfig> = {}): IdleRestartConfig {
  return {
    ...DEFAULTS,
    enabled: true,
    dryRun: false,
    graceMinutes: 0,
    timing: {
      kind: 'daily',
      time: '02:00',
      weekdays: [],
      expression: '',
      everySeconds: 86_400,
      at: '',
      afterSeconds: 3600,
      timeZone: 'Asia/Shanghai',
    },
    windowMinutes: 120,
    ...overrides,
  }
}

function service(
  ctx: Context,
  fake: FakeRuntime,
  dir: string,
  overrides: Partial<IdleRestartConfig> = {},
): IdleRestartService {
  // Live reader: the settings form commits volatile values into this reference.
  let current = config(overrides)
  const created = new IdleRestartService(ctx, () => current, fake, dir)
  return Object.assign(created, {
    /** Simulate a settings write that the Loader committed into the running config. */
    reconfigure(next: Partial<IdleRestartConfig>) {
      current = { ...current, ...next }
    },
  })
}

describe('IdleRestartService', () => {
  it('reports a disabled configuration without restarting', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory(), { enabled: false })
    const status = await subject.status()
    expect(status.enabled).toBe(false)
    expect(status.topology).toBe('systemd user unit dsh.service')
    expect(status.timing).toBe('daily 02:00 Asia/Shanghai')
    expect(status.window).toMatchObject({ open: true })
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'disabled' })
    expect(fake.spawned).toEqual([])
  })

  it('skips outside the window', async () => {
    const fake = runtime({ now: () => Date.parse('2026-11-21T12:00:00+08:00') })
    const subject = service(context(), fake, await directory())
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'outside-window' })
    expect(fake.spawned).toEqual([])
  })

  it('waits while an Agent is running', async () => {
    const fake = runtime()
    const subject = service(context({ agents: [agent('running')] }), fake, await directory())
    await expect(subject.check()).resolves.toEqual({ action: 'wait', reason: 'busy:agent-running' })
    expect(fake.spawned).toEqual([])
  })

  it('counts jobs, terminals and imminent deliveries as activity', async () => {
    const fake = runtime()
    const soon = new Date(INSIDE_WINDOW + 60_000).toISOString()
    const busy = service(
      context({
        agents: [agent('idle')],
        jobs: [{ status: 'running' }],
        terminals: 1,
        schedule: [{ scheduledAt: soon }],
      }),
      fake,
      await directory(),
    )
    await expect(busy.check()).resolves.toEqual({
      action: 'wait',
      reason: 'busy:jobs-running,terminals-live,schedule-imminent',
    })

    const quiet = service(
      context({ agents: [agent('idle')], jobs: [{ status: 'running' }], terminals: 1 }),
      fake,
      await directory(),
      {
        countJobsAsBusy: false,
        countTerminalsAsBusy: false,
      },
    )
    await expect(quiet.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
  })

  it('restarts a systemd Host through a scope helper and writes the plan first', async () => {
    const dir = await directory()
    const fake = runtime()
    const subject = service(context(), fake, dir)
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })

    expect(fake.spawned).toHaveLength(1)
    const argv = fake.spawned[0]!
    expect(argv.slice(0, 5)).toEqual(['systemd-run', '--user', '--quiet', '--scope', '--collect'])
    expect(argv.slice(5)).toEqual(['systemctl', '--user', 'restart', 'dsh.service'])

    const plans = await readdir(join(dir, 'plans'))
    expect(plans).toHaveLength(1)
    const journal = new MaintenanceJournal(dir)
    await expect(journal.readPendingPlan()).resolves.toMatchObject({
      kind: 'idle-restart',
      status: 'planned',
      pid: 4242,
    })

    const status = await subject.status()
    expect(status.wouldRestartVia).toBe('systemd restart dsh.service (user)')
    expect(status.state.pendingPlanId).not.toBeNull()
    expect(status.state.lastRestartAt).toBe(new Date(INSIDE_WINDOW).toISOString())

    // The plan is unreconciled, so the next tick must not restart again.
    await expect(subject.check()).resolves.toEqual({ action: 'wait', reason: 'plan-pending' })
    expect(fake.spawned).toHaveLength(1)
  })

  it('only logs in dry-run mode', async () => {
    const dir = await directory()
    const fake = runtime()
    const subject = service(context(), fake, dir, { dryRun: true })
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
    expect(fake.spawned).toEqual([])
    // No write-ahead plan was written; only the durable decision log exists.
    await expect(readdir(join(dir, 'plans')).catch(() => [])).resolves.toEqual([])
    const log = await readFile(join(dir, 'idle-restart.log'), 'utf8')
    expect(log).toContain('restart idle-window window=in')
    expect((await subject.status()).wouldRestartVia).toBe('systemd restart dsh.service (user)')
  })

  it('refuses an unknown supervisor without touching the process', async () => {
    const fake = runtime({ topology: async () => ({ kind: 'unknown-supervisor', parent: 'acme' }) })
    const subject = service(context(), fake, await directory())
    await subject.check()
    expect(fake.spawned).toEqual([])
    expect(fake.exits).toEqual([])
    expect(fake.execves).toEqual([])
    expect((await subject.status()).wouldRestartVia).toBe('refuse (unknown-supervisor:acme)')
  })

  it('replaces the image in place for an interactive Host after flushing sessions', async () => {
    const fake = runtime({ topology: async (): Promise<LaunchTopology> => ({ kind: 'interactive', parent: 'bash' }) })
    const subject = service(context(), fake, await directory())
    await subject.check()
    expect(fake.flushes).toBe(1)
    expect(fake.execves).toEqual([['/usr/bin/node', '/opt/dsh/bin.js', 'web']])
  })

  it('exits for an orchestrator-managed Host', async () => {
    const fake = runtime({ topology: async () => ({ kind: 'orchestrator', supervisor: 'kubernetes' }) })
    const subject = service(context(), fake, await directory())
    await subject.check()
    expect(fake.exits).toEqual([1])
  })

  it('relaunches the owning macOS Desktop app through a detached helper after flushing sessions', async () => {
    const dir = await directory()
    const fake = runtime({ topology: async () => DESKTOP_TOPOLOGY })
    const subject = service(context(), fake, dir)
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
    await vi.waitFor(() => expect(fake.spawned).toHaveLength(1))
    expect(fake.flushes).toBe(1)
    expect(fake.execves).toEqual([])
    expect(fake.exits).toEqual([])
    const argv = fake.spawned[0]!
    expect(argv.slice(0, 3)).toEqual(['/usr/bin/node', '-e', DESKTOP_RELAUNCH_SCRIPT])
    expect(JSON.parse(argv[3]!)).toEqual({
      parentPid: 777,
      hostPid: 4242,
      parentExecutable: '/Applications/Acme.app/Contents/MacOS/Acme',
      appBundle: '/Applications/Acme.app',
      delayMs: DESKTOP_RELAUNCH_DELAY_MS,
      logFile: join(dir, 'desktop-relaunch.log'),
    })
    const status = await subject.status()
    expect(status.topology).toBe('desktop app Acme.app')
    expect(status.wouldRestartVia).toBe('relaunch desktop app Acme.app')
    await expect(new MaintenanceJournal(dir).readPendingPlan()).resolves.toMatchObject({
      kind: 'idle-restart',
      status: 'planned',
      decision: {
        topology: 'desktop app Acme.app',
        action: 'relaunch desktop app Acme.app',
        trigger: 'window',
      },
    })
  })

  it('abandons a Desktop relaunch when the detached helper cannot be started', async () => {
    const fake = runtime({ topology: async () => DESKTOP_TOPOLOGY, spawn: () => false })
    const subject = service(context(), fake, await directory())
    await subject.check()
    await vi.waitFor(async () => {
      expect((await subject.status()).lastRestart?.status).toBe('abandoned')
    })
    expect(fake.flushes).toBe(1)
    expect(fake.execves).toEqual([])
    expect(fake.exits).toEqual([])
    expect((await subject.status()).state.pendingPlanId).toBeNull()
  })

  it('keeps a committed Desktop relaunch pending across the graceful disposal that takes it down', async () => {
    const dir = await directory()
    const fake = runtime({ topology: async () => DESKTOP_TOPOLOGY })
    const subject = service(context(), fake, dir)
    await subject.check()
    await vi.waitFor(() => expect(fake.spawned).toHaveLength(1))
    await expectDecision(dir, 'restart idle-window')
    // The Desktop parent exits, so this Host runs its normal plugin teardown before exiting.
    subject.dispose()
    const status = await subject.status()
    expect(status.lastRestart?.status).toBe('planned')
    expect(status.state.pendingPlanId).not.toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await decisions(dir)).not.toContain('abandoned disposed')
    // The next Host boot reconciles the still-pending plan into a completed restart.
    const next = service(context(), runtime({ topology: async () => DESKTOP_TOPOLOGY }), dir)
    await next.start()
    const nextStatus = await next.status()
    expect(nextStatus.state.pendingPlanId).toBeNull()
    expect(nextStatus.lastRestart?.status).toBe('completed')
    next.dispose()
  })

  it('accepts an explicit Desktop restart through the relaunch action', async () => {
    const fake = runtime({ topology: async () => DESKTOP_TOPOLOGY })
    const subject = service(context(), fake, await directory())
    await expect(subject.requestRestart({ force: true, wait: false })).resolves.toMatchObject({
      ok: true,
      kind: 'restart',
      action: 'relaunch desktop app Acme.app',
    })
    await vi.waitFor(() => expect(fake.spawned).toHaveLength(1))
  })

  it('postpones when an Agent cannot be claimed', async () => {
    const dir = await directory()
    const fake = runtime()
    const subject = service(context({ agents: [agent('idle', 'throw')] }), fake, dir)
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
    expect(fake.spawned).toEqual([])
    await expect(readdir(join(dir, 'plans')).catch(() => [])).resolves.toEqual([])
  })

  it('holds and releases a maintenance claim around the restart', async () => {
    const claims: FakeAgents[] = [agent('idle'), agent('idle')]
    const fake = runtime()
    const subject = service(context({ agents: claims }), fake, await directory(), { holdMaintenance: true })
    await subject.check()
    for (const held of claims) expect(held.runMaintenance).toHaveBeenCalledTimes(1)
    expect(fake.spawned).toHaveLength(1)
  })

  it('rejects an invalid timing block without arming the timer', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory(), {
      timing: {
        kind: 'daily',
        time: 'nope',
        weekdays: [],
        expression: '',
        everySeconds: 86_400,
        at: '',
        afterSeconds: 3600,
        timeZone: '',
      },
    })
    expect((await subject.status()).configError).toBe('invalid-time:nope')
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'config:invalid-time:nope' })
    await subject.start()
    expect(fake.spawned).toEqual([])
  })

  it('rejects an invalid zone and an unusable cron expression', async () => {
    const dir = await directory()
    expect(
      (
        await service(context(), runtime(), dir, {
          timing: {
            kind: 'daily',
            time: '02:00',
            weekdays: [],
            expression: '',
            everySeconds: 86_400,
            at: '',
            afterSeconds: 3600,
            timeZone: 'Mars/Olympus',
          },
        }).status()
      ).configError,
    ).toBe('invalid-time-zone:Mars/Olympus')
    expect(
      (
        await service(context(), runtime(), dir, {
          timing: {
            kind: 'cron',
            time: '02:00',
            weekdays: [],
            expression: '0 2 * *',
            everySeconds: 86_400,
            at: '',
            afterSeconds: 3600,
            timeZone: '',
          },
        }).status()
      ).configError,
    ).toContain('invalid-cron')
  })

  it('reconciles a plan left by the previous process and keeps the daily cap', async () => {
    const dir = await directory()
    const journal = new MaintenanceJournal(dir)
    const startedAt = new Date(INSIDE_WINDOW - 60_000).toISOString()
    await journal.writePlan({
      plan_id: 'dsh-idle-restart-previous',
      kind: 'idle-restart',
      started_at: startedAt,
      status: 'planned',
      steps: [{ kind: 'decide', ok: true, detail: 'systemd restart dsh.service (user)', at: startedAt }],
      pid: 1111,
    })

    const fake = runtime()
    const subject = service(context(), fake, dir)
    await subject.start()

    await expect(journal.readPendingPlan()).resolves.toBeUndefined()
    const [record] = await journal.recent()
    expect(record).toMatchObject({ plan_id: 'dsh-idle-restart-previous', status: 'completed' })
    expect(record?.steps.at(-1)).toMatchObject({ kind: 'verify', ok: true, detail: 'tcp :3080 accepting' })

    const status = await subject.status()
    expect(status.lastRestart).toMatchObject({ planId: 'dsh-idle-restart-previous', status: 'completed' })
    expect(status.state.lastRestartAt).toBe(startedAt)

    // Same local day as the reconciled restart: the daily cap wins.
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'already-restarted-today' })
    expect(fake.spawned).toEqual([])
    subject.dispose()
  })

  it('keeps the daily cap across a restart that left no pending plan', async () => {
    const dir = await directory()
    const journal = new MaintenanceJournal(dir)
    const startedAt = new Date(INSIDE_WINDOW - 120_000).toISOString()
    await journal.completePlan({
      plan_id: 'dsh-idle-restart-earlier',
      kind: 'idle-restart',
      started_at: startedAt,
      status: 'completed',
      steps: [],
      pid: 999,
    })
    const fake = runtime()
    const subject = service(context(), fake, dir)
    await subject.start()
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'already-restarted-today' })
    expect(fake.spawned).toEqual([])
    expect((await subject.status()).lastRestart).toMatchObject({ planId: 'dsh-idle-restart-earlier' })
    subject.dispose()
  })

  it('replaces a failed boot probe with a verified restart once the Host listens', async () => {
    const dir = await directory()
    const journal = new MaintenanceJournal(dir)
    const startedAt = new Date(INSIDE_WINDOW - 60_000).toISOString()
    await journal.writePlan({
      plan_id: 'p-late',
      kind: 'idle-restart',
      started_at: startedAt,
      status: 'planned',
      steps: [],
    })
    let probes = 0
    const fake = runtime({
      health: async () => {
        probes += 1
        return probes === 1 ? undefined : 'tcp :3080 accepting'
      },
    })
    const subject = service(context(), fake, dir)
    await subject.start()
    const [first] = await journal.recent()
    expect(first?.steps.at(-1)).toMatchObject({ kind: 'verify', ok: false })
    await vi.waitFor(
      async () => {
        const [record] = await journal.recent()
        expect(record?.steps.filter((step) => step.kind === 'verify')).toEqual([
          expect.objectContaining({ ok: true, detail: 'tcp :3080 accepting' }),
        ])
      },
      { timeout: 8_000 },
    )
    subject.dispose()
  })

  it('records a failed loopback verification when the new Host is not serving yet', async () => {
    const dir = await directory()
    const journal = new MaintenanceJournal(dir)
    const startedAt = new Date(INSIDE_WINDOW - 60_000).toISOString()
    await journal.writePlan({
      plan_id: 'p1',
      kind: 'idle-restart',
      started_at: startedAt,
      status: 'planned',
      steps: [],
    })
    const subject = service(context(), runtime({ health: async () => undefined }), dir)
    await subject.start()
    subject.dispose()
    const [record] = await journal.recent()
    expect(record?.steps.at(-1)).toMatchObject({ kind: 'verify', ok: false })
  })

  it('follows a live settings write: disabling stops polling, re-enabling re-arms', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory(), { enabled: false })
    await subject.check()
    expect(fake.spawned).toEqual([])

    // The settings form writes volatile values into the running reference; the service
    // re-reads them, so a later check acts without reloading the plugin.
    ;(subject as unknown as { reconfigure(next: Partial<IdleRestartConfig>): void }).reconfigure({ enabled: true })
    subject.configChanged()
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
    expect(fake.spawned).toHaveLength(1)
  })

  it('stops acting when a settings write disables the row', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory())
    ;(subject as unknown as { reconfigure(next: Partial<IdleRestartConfig>): void }).reconfigure({ enabled: false })
    subject.configChanged()
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'disabled' })
    expect(fake.spawned).toEqual([])
  })

  it('reports an invalid settings write instead of restarting', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory())
    ;(subject as unknown as { reconfigure(next: Partial<IdleRestartConfig>): void }).reconfigure({
      timing: {
        kind: 'daily',
        time: '25:00',
        weekdays: [],
        expression: '',
        everySeconds: 86_400,
        at: '',
        afterSeconds: 3600,
        timeZone: '',
      },
    })
    subject.configChanged()
    expect((await subject.status()).configError).toBe('invalid-time:25:00')
    await expect(subject.check()).resolves.toEqual({ action: 'skip', reason: 'config:invalid-time:25:00' })
    expect(fake.spawned).toEqual([])
  })

  it('restarts on explicit request outside the window and ignores dry run', async () => {
    const dir = await directory()
    const fake = runtime({ now: () => Date.parse('2026-11-21T12:00:00+08:00') })
    const subject = service(context(), fake, dir, { dryRun: true, enabled: false })
    const result = await subject.requestRestart({ force: false, wait: false })
    expect(result).toMatchObject({ ok: true, action: 'systemd restart dsh.service (user)' })
    // The manual path is the user's explicit intent: no window, no dry run, plan still written.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fake.spawned).toHaveLength(1)
    // The process would die here, so the intent is still a pending plan, not a journal entry.
    const pending = await new MaintenanceJournal(dir).readPendingPlan()
    expect(pending?.decision?.trigger).toBe('manual')
  })

  it('refuses a manual restart while work is running unless forced', async () => {
    const dir = await directory()
    const fake = runtime()
    const subject = service(context({ agents: [agent('running')] }), fake, dir)
    await expect(subject.requestRestart({ force: false, wait: false })).resolves.toEqual({
      ok: false,
      code: 'busy',
      reason: 'agent-running',
      busy: ['agent-running'],
      waitable: true,
    })
    await expect(readdir(join(dir, 'plans')).catch(() => [])).resolves.toEqual([])

    const forced = await subject.requestRestart({ force: true, wait: false })
    expect(forced.ok).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fake.spawned).toHaveLength(1)
  })

  it('defers a manual restart to the end of running work and reports the wait', async () => {
    vi.useFakeTimers()
    const dir = await directory()
    const fake = runtime()
    const running = agent('running')
    const subject = service(context({ agents: [running] }), fake, dir)
    try {
      const armed = await subject.requestRestart({ force: false, wait: true })
      expect(armed).toEqual({
        ok: true,
        kind: 'waiting',
        action: 'systemd restart dsh.service (user)',
        reasons: ['agent-running'],
      })
      // Nothing is written yet: the plan belongs to the moment the restart is committed.
      await expect(readdir(join(dir, 'plans')).catch(() => [])).resolves.toEqual([])
      expect((await subject.status()).wait).toMatchObject({ busy: ['agent-running'] })

      // Still running: the wait holds instead of restarting on a guess.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fake.spawned).toEqual([])
      expect((await subject.status()).wait).toMatchObject({ busy: ['agent-running'] })

      running.status = 'idle'
      await vi.advanceTimersByTimeAsync(2_000)
      // The write-ahead plan is a real file write; let it land before asserting the effect.
      await vi.waitFor(() => expect(fake.spawned).toHaveLength(1))
      expect((await subject.status()).wait).toBeNull()
      const pending = await new MaintenanceJournal(dir).readPendingPlan()
      expect(pending?.decision).toMatchObject({ trigger: 'manual', window: 'manual-wait' })
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('withdraws an armed wait without restarting, and withdraws nothing twice', async () => {
    vi.useFakeTimers()
    const fake = runtime()
    const running = agent('running')
    const dir = await directory()
    const subject = service(context({ agents: [running] }), fake, dir)
    try {
      await subject.requestRestart({ force: false, wait: true })
      expect(subject.cancelWait()).toBe(true)
      expect((await subject.status()).wait).toBeNull()
      running.status = 'idle'
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fake.spawned).toEqual([])
      // Cancelling again is not an error: there is simply nothing left to withdraw.
      expect(subject.cancelWait()).toBe(false)
      vi.useRealTimers()
      await expectDecision(dir, 'cancelled manual-restart-wait by-user')
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('lets an immediate restart supersede an armed wait', async () => {
    vi.useFakeTimers()
    const fake = runtime()
    const running = agent('running')
    const dir = await directory()
    const subject = service(context({ agents: [running] }), fake, dir)
    try {
      await subject.requestRestart({ force: false, wait: true })
      await expect(subject.requestRestart({ force: true, wait: false })).resolves.toMatchObject({
        ok: true,
        kind: 'restart',
      })
      expect((await subject.status()).wait).toBeNull()
      await vi.advanceTimersByTimeAsync(200)
      expect(fake.spawned).toHaveLength(1)
      // The withdrawn wait must not fire a second restart later.
      running.status = 'idle'
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fake.spawned).toHaveLength(1)
      vi.useRealTimers()
      await expectDecision(dir, 'superseded manual-restart-wait by-immediate-restart')
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('drops a wait whose plan is refused at the moment it fires', async () => {
    vi.useFakeTimers()
    const fake = runtime()
    const running = agent('running')
    const subject = service(context({ agents: [running] }), fake, await directory())
    try {
      await subject.requestRestart({ force: false, wait: true })
      // The method can change while a long turn runs; the ladder is re-planned, not replayed.
      ;(subject as unknown as { reconfigure(next: Partial<IdleRestartConfig>): void }).reconfigure({ method: 'off' })
      running.status = 'idle'
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fake.spawned).toEqual([])
      expect((await subject.status()).wait).toBeNull()
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps waiting when a turn starts before the maintenance claim is taken', async () => {
    vi.useFakeTimers()
    const fake = runtime()
    const racing = agent('running')
    racing.runMaintenance.mockImplementation(() => {
      throw new Error('busy')
    })
    const subject = service(context({ agents: [racing] }), fake, await directory())
    try {
      await subject.requestRestart({ force: false, wait: true })
      racing.status = 'idle'
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fake.spawned).toEqual([])
      // The claim is the real gate; losing it means the work is still running.
      expect((await subject.status()).wait).toMatchObject({ busy: ['agent-running'] })
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps waiting when the probe before the restart fails', async () => {
    vi.useFakeTimers()
    let probes = 0
    const fake = runtime({
      scope: async () => {
        probes += 1
        if (probes > 1) throw new Error('probe-failed')
        return 'user'
      },
    })
    const running = agent('running')
    const subject = service(context({ agents: [running] }), fake, await directory())
    try {
      await subject.requestRestart({ force: false, wait: true })
      running.status = 'idle'
      await vi.advanceTimersByTimeAsync(2_000)
      // A failed read is not evidence that the work finished.
      expect(fake.spawned).toEqual([])
      expect((await subject.status()).wait).not.toBeNull()
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('never arms a wait on work that cannot finish by waiting', async () => {
    const fake = runtime()
    const subject = service(context({ agents: [agent('idle')], terminals: 1 }), fake, await directory())
    // An open terminal is busy for a restart, but it is not a task that will end on its own.
    await expect(subject.requestRestart({ force: false, wait: true })).resolves.toEqual({
      ok: false,
      code: 'busy',
      reason: 'terminals-live',
      busy: ['terminals-live'],
      waitable: false,
    })
    expect((await subject.status()).wait).toBeNull()
    subject.dispose()
  })

  it('reports live drain state even when the schedule is off', async () => {
    const fake = runtime()
    const running = agent('running')
    const subject = service(context({ agents: [running] }), fake, await directory(), { enabled: false })
    // `idle` is only written by a check, and a disabled row never runs one; the drain verdict is
    // what lets a page offer the wait anyway.
    const before = await subject.status()
    expect(before.idle).toBeNull()
    expect(before.drain).toEqual({ drained: false, reasons: ['agent-running'] })
    await expect(subject.requestRestart({ force: false, wait: true })).resolves.toMatchObject({
      ok: true,
      kind: 'waiting',
    })
    running.status = 'idle'
    expect((await subject.status()).drain).toEqual({ drained: true, reasons: [] })
    subject.dispose()
  })

  it('lets a cancel that lands mid-probe win over the restart', async () => {
    vi.useFakeTimers()
    let gated = false
    let release!: (value: 'user') => void
    const gate = new Promise<'user'>((resolve) => {
      release = resolve
    })
    const fake = runtime({ scope: async () => (gated ? gate : 'user') })
    const holding = agent('running')
    const subject = service(context({ agents: [holding] }), fake, await directory())
    try {
      await subject.requestRestart({ force: false, wait: true })
      // The restart is already in flight and parked on a service-manager probe when the cancel
      // arrives. Answering "withdrawn" and then restarting anyway is the bug this covers.
      gated = true
      holding.status = 'idle'
      await vi.advanceTimersByTimeAsync(2_000)
      expect(subject.cancelWait()).toBe(true)
      release('user')
      // The maintenance claim is taken synchronously once the probe returns, so this settles
      // without waiting for the plan write.
      for (let tick = 0; tick < 20; tick++) await Promise.resolve()
      expect(holding.runMaintenance).not.toHaveBeenCalled()
      expect(fake.spawned).toEqual([])
      expect((await subject.status()).wait).toBeNull()
    } finally {
      subject.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps an armed wait across a reload of this plugin', async () => {
    const dir = await directory()
    const fake = runtime()
    const holding = agent('running')
    const first = service(context({ agents: [holding] }), fake, dir)
    await first.requestRestart({ force: false, wait: true })
    // A reload tears the plugin down without replacing the process: the user's request must
    // survive it, or reopening the panel silently shows a plain "Restart now".
    first.dispose()
    const second = service(context({ agents: [holding] }), fake, dir)
    await second.start()
    try {
      expect((await second.status()).wait).toMatchObject({ busy: ['agent-running'] })
      // Restoring silently would leave an operator unable to tell it apart from a wait that
      // was never armed in this process.
      await expectDecision(dir, 'restored manual-restart-wait after-plugin-reload')
    } finally {
      second.dispose()
    }
  })

  it('keeps the carry per maintenance directory', async () => {
    const fake = runtime()
    const holding = agent('running')
    const first = service(context({ agents: [holding] }), fake, await directory())
    await first.requestRestart({ force: false, wait: true })
    first.dispose()
    // Another maintenance directory is another Host's wait; it must not inherit this one.
    const other = service(context({ agents: [holding] }), fake, await directory())
    await other.start()
    try {
      expect((await other.status()).wait).toBeNull()
    } finally {
      other.dispose()
    }
  })

  it('restores a wait even while the schedule row is invalid', async () => {
    const dir = await directory()
    const fake = runtime()
    const holding = agent('running')
    const first = service(context({ agents: [holding] }), fake, dir)
    await first.requestRestart({ force: false, wait: true })
    first.dispose()
    // A broken timing expression disables the schedule, not a restart the user asked for by hand.
    const broken = service(context({ agents: [holding] }), fake, dir, {
      timing: {
        kind: 'daily',
        time: '25:00',
        weekdays: [],
        expression: '',
        everySeconds: 86_400,
        at: '',
        afterSeconds: 3600,
        timeZone: '',
      },
    })
    await broken.start()
    try {
      expect((await broken.status()).wait).toMatchObject({ busy: ['agent-running'] })
    } finally {
      broken.dispose()
    }
  })

  it('keeps the wait when the restore probe fails, and never fails the mount', async () => {
    const dir = await directory()
    const fake = runtime()
    const holding = agent('running')
    const first = service(context({ agents: [holding] }), fake, dir)
    await first.requestRestart({ force: false, wait: true })
    first.dispose()
    const flaky = service(
      context({ agents: [holding] }),
      runtime({
        scope: async () => {
          throw new Error('service manager unavailable')
        },
      }),
      dir,
    )
    // A probe that cannot answer is not evidence that the wait should be dropped.
    await expect(flaky.start()).resolves.toBeUndefined()
    expect((await flaky.status()).wait).toBeNull()
    flaky.dispose()
    // The carry survives, so a later reload with a working probe restores it.
    const healed = service(context({ agents: [holding] }), fake, dir)
    await healed.start()
    try {
      expect((await healed.status()).wait).toMatchObject({ busy: ['agent-running'] })
    } finally {
      healed.dispose()
    }
  })

  it('does not resurrect a wait the user withdrew', async () => {
    const dir = await directory()
    const fake = runtime()
    const holding = agent('running')
    const first = service(context({ agents: [holding] }), fake, dir)
    await first.requestRestart({ force: false, wait: true })
    expect(first.cancelWait()).toBe(true)
    first.dispose()
    const second = service(context({ agents: [holding] }), fake, dir)
    await second.start()
    try {
      expect((await second.status()).wait).toBeNull()
    } finally {
      second.dispose()
    }
  })

  it('counts a running background job as work to wait for', async () => {
    const fake = runtime()
    const subject = service(context({ jobs: [{ status: 'running' }] }), fake, await directory())
    await expect(subject.requestRestart({ force: false, wait: true })).resolves.toMatchObject({
      ok: true,
      kind: 'waiting',
      reasons: ['jobs-running'],
    })
    subject.dispose()
  })

  it('reports ladder and configuration refusals for a manual restart', async () => {
    const unknown = service(
      context(),
      runtime({ topology: async () => ({ kind: 'unknown-supervisor', parent: 'acme' }) }),
      await directory(),
    )
    await expect(unknown.requestRestart({ force: true, wait: false })).resolves.toEqual({
      ok: false,
      code: 'refused',
      reason: 'unknown-supervisor:acme',
    })

    const off = service(context(), runtime(), await directory(), { method: 'off' })
    await expect(off.requestRestart({ force: true, wait: false })).resolves.toMatchObject({
      ok: false,
      code: 'refused',
      reason: 'method-off',
    })

    const broken = service(context(), runtime(), await directory(), {
      timing: {
        kind: 'daily',
        time: 'nope',
        weekdays: [],
        expression: '',
        everySeconds: 86_400,
        at: '',
        afterSeconds: 3600,
        timeZone: '',
      },
    })
    await expect(broken.requestRestart({ force: true, wait: false })).resolves.toMatchObject({
      ok: false,
      code: 'config',
    })
  })

  it('waits for the grace period before restarting', async () => {
    const fake = runtime()
    const subject = service(context(), fake, await directory(), { graceMinutes: 10 })
    await expect(subject.check()).resolves.toEqual({ action: 'wait', reason: 'grace' })
    expect(fake.spawned).toEqual([])
    fake.setNow(INSIDE_WINDOW + 11 * 60_000)
    await expect(subject.check()).resolves.toEqual({ action: 'restart', reason: 'idle-window' })
    expect(fake.spawned).toHaveLength(1)
  })
})
