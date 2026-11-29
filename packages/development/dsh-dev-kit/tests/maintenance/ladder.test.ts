import { describe, expect, it } from 'vitest'
import { describeAction, planRestart, systemdRestartArgv, type RestartPlanInput } from '../../src/maintenance/ladder.js'
import type { LaunchTopology } from '../../src/maintenance/topology.js'

const SYSTEMD: LaunchTopology = { kind: 'systemd-unit', unit: 'dsh.service', scope: 'user' }

function input(overrides: Partial<RestartPlanInput> = {}): RestartPlanInput {
  return {
    topology: SYSTEMD,
    method: 'auto',
    allowUnknownSupervisor: false,
    restartDelaySeconds: 0,
    pid: 4242,
    execPath: '/usr/bin/node',
    argv: ['/usr/bin/node', '/opt/dsh/lib/bin.js', 'web', '--port', '3080'],
    ...overrides,
  }
}

describe('systemdRestartArgv', () => {
  it('escapes the unit cgroup with a transient scope', () => {
    expect(systemdRestartArgv('dsh.service', 'user', 0, 42)).toEqual([
      'systemd-run',
      '--user',
      '--quiet',
      '--scope',
      '--collect',
      'systemctl',
      '--user',
      'restart',
      'dsh.service',
    ])
  })

  it('uses a transient timer when a delay is configured', () => {
    expect(systemdRestartArgv('dsh.service', 'user', 5, 42)).toEqual([
      'systemd-run',
      '--user',
      '--quiet',
      '--collect',
      '--on-active=5',
      '--unit=dsh-idle-restart-42',
      'systemctl',
      '--user',
      'restart',
      'dsh.service',
    ])
  })

  it('targets the system manager for a system unit', () => {
    expect(systemdRestartArgv('dsh.service', 'system', 0, 42)).toEqual([
      'systemd-run',
      '--quiet',
      '--scope',
      '--collect',
      'systemctl',
      'restart',
      'dsh.service',
    ])
  })
})

describe('planRestart', () => {
  it('refuses when the method is off', () => {
    expect(planRestart(input({ method: 'off' }))).toEqual({ method: 'refuse', reason: 'method-off' })
  })

  it('refuses as PID 1', () => {
    expect(planRestart(input({ pid: 1 }))).toEqual({ method: 'refuse', reason: 'pid-one' })
  })

  it('honours an explicit systemd method only on a systemd unit', () => {
    expect(planRestart(input({ method: 'systemd' })).method).toBe('systemd')
    expect(planRestart(input({ method: 'systemd', topology: { kind: 'interactive', parent: 'bash' } }))).toEqual({
      method: 'refuse',
      reason: 'not-a-systemd-unit',
    })
  })

  it('honours explicit execve and exit methods', () => {
    expect(planRestart(input({ method: 'execve' }))).toEqual({
      method: 'execve',
      argv: ['/usr/bin/node', '/opt/dsh/lib/bin.js', 'web', '--port', '3080'],
    })
    expect(planRestart(input({ method: 'exit' }))).toEqual({ method: 'exit', code: 1, reason: 'explicit-exit' })
  })

  it('restarts a systemd unit through the supervisor', () => {
    const action = planRestart(input())
    expect(action.method).toBe('systemd')
    if (action.method !== 'systemd') throw new Error('expected systemd')
    expect(action.unit).toBe('dsh.service')
    expect(action.scope).toBe('user')
    expect(action.argv).toContain('--scope')
  })

  it('exits for a detected orchestrator', () => {
    expect(planRestart(input({ topology: { kind: 'orchestrator', supervisor: 'kubernetes' } }))).toEqual({
      method: 'exit',
      code: 1,
      reason: 'supervisor-kubernetes',
    })
  })

  it('replaces the image in place when nobody supervises the Host', () => {
    for (const topology of [
      { kind: 'interactive', parent: 'bash' },
      { kind: 'unsupervised', parent: 'init' },
    ] as const) {
      const action = planRestart(input({ topology }))
      expect(action.method).toBe('execve')
      if (action.method !== 'execve') throw new Error('expected execve')
      expect(action.argv[0]).toBe('/usr/bin/node')
      expect(action.argv.slice(1)).toEqual(['/opt/dsh/lib/bin.js', 'web', '--port', '3080'])
    }
  })

  it('refuses an unknown supervisor unless explicitly allowed', () => {
    const topology: LaunchTopology = { kind: 'unknown-supervisor', parent: 'doubao' }
    expect(planRestart(input({ topology }))).toEqual({ method: 'refuse', reason: 'unknown-supervisor:doubao' })
    expect(planRestart(input({ topology, allowUnknownSupervisor: true })).method).toBe('execve')
  })
})

describe('describeAction', () => {
  it('describes every action', () => {
    expect(describeAction({ method: 'systemd', unit: 'dsh.service', scope: 'user', argv: [] })).toBe(
      'systemd restart dsh.service (user)',
    )
    expect(describeAction({ method: 'execve', argv: [] })).toBe('execve self-replacement')
    expect(describeAction({ method: 'exit', code: 1, reason: 'supervisor-pm2' })).toBe('exit 1 for supervisor-pm2')
    expect(describeAction({ method: 'refuse', reason: 'pid-one' })).toBe('refuse (pid-one)')
  })
})
