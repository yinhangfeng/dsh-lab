import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdleRestartConfig } from '../../src/maintenance/config.js'
import { IdleRestartService, type MaintenanceRuntime } from '../../src/maintenance/service.js'

/**
 * A committed restart that never takes effect must not wedge the service.
 *
 * Before the watchdog, a failed `execve`, a missing helper or a silent supervisor
 * failure left `pendingPlanId` set forever: every later check answered
 * `wait: plan-pending` and the Agent maintenance claims were never released.
 */

const INSIDE_WINDOW = Date.parse('2026-11-21T03:00:00+08:00')
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), 'dsh-dev-kit-watchdog-'))
  directories.push(created)
  return created
}

interface ClaimAgent {
  status: string
  runMaintenance: ReturnType<typeof vi.fn>
  released(): boolean
}

/** Records whether the maintenance claim the service took was ever released. */
function agent(): ClaimAgent {
  let released = false
  return {
    status: 'idle',
    // The public API returns a promise; the service attaches `.catch` to it.
    runMaintenance: vi.fn((claim: () => Promise<void>) => {
      const held = claim()
      void held.then(() => {
        released = true
      })
      return held
    }),
    released: () => released,
  }
}

function context(agents: ClaimAgent[]): Context {
  const ctx = new Context()
  contexts.push(ctx)
  for (const key of ['sessions', 'agents', 'jobs', 'terminals', 'schedule']) ctx.provide(key)
  ctx.set('sessions', { flush: async () => true })
  ctx.set('agents', { list: () => agents })
  ctx.set('jobs', { list: () => [] })
  ctx.set('terminals', { list: () => [] })
  ctx.set('schedule', { list: async () => ({ tasks: [] }) })
  return ctx
}

function runtime(overrides: Partial<MaintenanceRuntime> = {}): MaintenanceRuntime {
  return {
    now: () => INSIDE_WINDOW,
    topology: async () => ({ kind: 'interactive', parent: 'node' }),
    scope: async () => undefined,
    identity: () => ({
      pid: 4242,
      execPath: '/usr/bin/node',
      argv: ['/usr/bin/node', '/opt/dsh/bin.js', 'web'],
      env: {},
    }),
    spawn: () => true,
    exit: () => {},
    execve: () => true,
    flush: async () => {},
    health: async () => 'tcp :3090 accepting',
    ...overrides,
  }
}

const DEFAULTS = IdleRestartConfig(undefined)
function config(overrides: Partial<IdleRestartConfig> = {}): IdleRestartConfig {
  return {
    ...DEFAULTS,
    enabled: true,
    dryRun: false,
    graceMinutes: 0,
    windowMinutes: 120,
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
    ...overrides,
  }
}

async function build(
  overrides: Partial<MaintenanceRuntime> = {},
  agents: ClaimAgent[] = [agent()],
  settings: Partial<IdleRestartConfig> = {},
) {
  const ctx = context(agents)
  const dir = await directory()
  const service = new IdleRestartService(ctx, () => config(settings), runtime(overrides), dir)
  await service.start()
  return { ctx, service }
}

describe('idle restart watchdog', () => {
  it('withdraws the plan and releases the claim when in-place replacement is unavailable', async () => {
    const subject = agent()
    const { service } = await build({ execve: () => false }, [subject])
    await service.check('manual')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const status = await service.status()
    expect(status.state.pendingPlanId).toBeNull()
    expect(status.lastRestart?.status).toBe('abandoned')
    expect(subject.released()).toBe(true)
  })

  it('withdraws the plan when the supervisor helper cannot be started', async () => {
    const subject = agent()
    const { service } = await build(
      {
        topology: async () => ({ kind: 'systemd-unit', unit: 'dsh.service', scope: 'user' }),
        scope: async () => 'user',
        spawn: () => false,
      },
      [subject],
    )
    await service.check('manual')
    const status = await service.status()
    expect(status.state.pendingPlanId).toBeNull()
    expect(status.lastRestart?.status).toBe('abandoned')
    expect(subject.released()).toBe(true)
  })

  it('abandons a restart that silently never happens', async () => {
    vi.useFakeTimers()
    const subject = agent()
    // `execve` reports success but the process is still here afterwards.
    const { service } = await build({ execve: () => true }, [subject])
    await service.check('manual')
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await service.status()).state.pendingPlanId).not.toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await service.status()).state.pendingPlanId).toBeNull()
    expect(subject.released()).toBe(true)
  })

  it('holds the claim until the watchdog deadline when the process is being replaced', async () => {
    vi.useFakeTimers()
    const subject = agent()
    const exits: number[] = []
    const { service } = await build({ exit: (code) => exits.push(code) }, [subject], { method: 'exit' })
    await service.check('manual')
    await vi.advanceTimersByTimeAsync(1_000)
    // The exit was requested and the claim is still held: a real process is already gone,
    // so nothing must be released while it is being replaced.
    expect(exits).toEqual([1])
    expect(subject.released()).toBe(false)
    expect((await service.status()).state.pendingPlanId).not.toBeNull()
  })

  it('releases the claim on dispose while a restart is pending', async () => {
    vi.useFakeTimers()
    const subject = agent()
    const { service } = await build({ execve: () => true }, [subject])
    await service.check('manual')
    expect((await service.status()).state.pendingPlanId).not.toBeNull()
    service.dispose()
    // The claim resolves through a promise chain; let it settle before asserting.
    await vi.advanceTimersByTimeAsync(0)
    expect(subject.released()).toBe(true)
  })

  it('keeps deciding after an abandoned restart instead of waiting forever', async () => {
    const subject = agent()
    const { service } = await build({ execve: () => false }, [subject])
    await service.check('manual')
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The next check must reach a real decision again, not `plan-pending`.
    const decision = await service.check('manual')
    expect(decision.reason).not.toBe('plan-pending')
  })
})
