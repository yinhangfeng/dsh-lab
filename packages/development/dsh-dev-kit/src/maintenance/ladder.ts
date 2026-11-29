/**
 * Restart ladder.
 *
 * A pure planner: given the classified launch topology it returns the exact action,
 * including the argv a supervisor restart would run. Execution lives in the service so
 * the decision can be unit-tested without touching a process, a unit or a socket.
 */

import type { LaunchTopology } from './topology.js'
import type { RestartMethodName } from './config.js'

export type RestartAction =
  /** Ask a systemd unit to restart through a helper that escapes this unit's cgroup. */
  | { method: 'systemd'; unit: string; scope: 'user' | 'system'; argv: readonly string[] }
  /** Replace this process image in place; PID and parent are preserved. */
  | { method: 'execve'; argv: readonly string[] }
  /** Exit non-zero so the detected supervisor restarts the Host. */
  | { method: 'exit'; code: number; reason: string }
  /** Do nothing and say why; never a silent no-op. */
  | { method: 'refuse'; reason: string }

export interface RestartPlanInput {
  topology: LaunchTopology
  method: RestartMethodName
  allowUnknownSupervisor: boolean
  restartDelaySeconds: number
  pid: number
  /** `process.execPath`. */
  execPath: string
  /** `process.argv`, including the runtime and the script path. */
  argv: readonly string[]
}

/** Build the supervisor-restart argv that keeps the helper outside this cgroup. */
export function systemdRestartArgv(
  unit: string,
  scope: 'user' | 'system',
  delaySeconds: number,
  pid: number,
): string[] {
  const manager = scope === 'user' ? ['--user'] : []
  const target = scope === 'user' ? ['systemctl', '--user', 'restart', unit] : ['systemctl', 'restart', unit]
  // `--scope` makes systemd-run place the helper in its own transient scope, so the
  // SIGTERM that stops this unit cannot kill the systemctl that performs the restart.
  const runner =
    delaySeconds > 0
      ? [
          'systemd-run',
          ...manager,
          '--quiet',
          '--collect',
          `--on-active=${delaySeconds}`,
          `--unit=dsh-idle-restart-${pid}`,
          ...target,
        ]
      : ['systemd-run', ...manager, '--quiet', '--scope', '--collect', ...target]
  return runner
}

function execveArgv(input: RestartPlanInput): string[] {
  // argv[0] is the runtime; re-running argv[1..] reproduces the original launch.
  return [input.execPath, ...input.argv.slice(1)]
}

/**
 * Decide how to restart, or refuse.
 * @param input - topology, policy switches and the current process identity.
 * @returns the action to execute, or a refusal with a stable reason code.
 */
export function planRestart(input: RestartPlanInput): RestartAction {
  if (input.method === 'off') return { method: 'refuse', reason: 'method-off' }
  // A PID 1 Host has no parent to restart it and no in-place replacement that keeps
  // the container's child tree coherent.
  if (input.pid === 1) return { method: 'refuse', reason: 'pid-one' }

  if (input.method === 'systemd') {
    if (input.topology.kind !== 'systemd-unit') return { method: 'refuse', reason: 'not-a-systemd-unit' }
    const { unit, scope } = input.topology
    return {
      method: 'systemd',
      unit,
      scope,
      argv: systemdRestartArgv(unit, scope, input.restartDelaySeconds, input.pid),
    }
  }
  if (input.method === 'execve') return { method: 'execve', argv: execveArgv(input) }
  if (input.method === 'exit') return { method: 'exit', code: 1, reason: 'explicit-exit' }

  const topology = input.topology
  switch (topology.kind) {
    case 'systemd-unit':
      return {
        method: 'systemd',
        unit: topology.unit,
        scope: topology.scope,
        argv: systemdRestartArgv(topology.unit, topology.scope, input.restartDelaySeconds, input.pid),
      }
    case 'orchestrator':
      return { method: 'exit', code: 1, reason: `supervisor-${topology.supervisor}` }
    case 'interactive':
    case 'unsupervised':
      return { method: 'execve', argv: execveArgv(input) }
    case 'unknown-supervisor':
      return input.allowUnknownSupervisor
        ? { method: 'execve', argv: execveArgv(input) }
        : { method: 'refuse', reason: `unknown-supervisor:${topology.parent}` }
  }
}

/** One-line description of a planned action for logs and the status snapshot. */
export function describeAction(action: RestartAction): string {
  switch (action.method) {
    case 'systemd':
      return `systemd restart ${action.unit} (${action.scope})`
    case 'execve':
      return 'execve self-replacement'
    case 'exit':
      return `exit ${action.code} for ${action.reason}`
    case 'refuse':
      return `refuse (${action.reason})`
  }
}
