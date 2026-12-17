/**
 * Restart ladder.
 *
 * A pure planner: given the classified launch topology it returns the exact action,
 * including the argv a supervisor restart would run. Execution lives in the service so
 * the decision can be unit-tested without touching a process, a unit or a socket.
 */

import type { LaunchTopology } from './topology.js'
import type { RestartMethodName } from './config.js'
import { DESKTOP_RELAUNCH_DELAY_MS, desktopRelaunchArgv, type DesktopRelaunchParams } from './desktop-relaunch.js'

export type RestartAction =
  /** Ask a systemd unit to restart through a helper that escapes this unit's cgroup. */
  | { method: 'systemd'; unit: string; scope: 'user' | 'system'; argv: readonly string[] }
  /** Replace this process image in place; PID and parent are preserved. */
  | { method: 'execve'; argv: readonly string[] }
  /** Exit non-zero so the detected supervisor restarts the Host. */
  | { method: 'exit'; code: number; reason: string }
  /** Relaunch the macOS Desktop app that owns this Host; the helper replaces the whole app. */
  | { method: 'relaunch-app'; app: string; argv: readonly string[] }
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
  /** Optional helper log file inside the maintenance directory. */
  logFile?: string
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

function desktopRelaunchAction(
  input: RestartPlanInput,
  topology: Extract<LaunchTopology, { kind: 'desktop-app' }>,
): RestartAction {
  const params: DesktopRelaunchParams = {
    parentPid: topology.parentPid,
    hostPid: input.pid,
    parentExecutable: topology.parent,
    appBundle: topology.appBundle,
    delayMs: DESKTOP_RELAUNCH_DELAY_MS,
    ...(input.logFile === undefined ? {} : { logFile: input.logFile }),
  }
  return { method: 'relaunch-app', app: topology.appBundle, argv: desktopRelaunchArgv(input.execPath, params) }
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
  if (input.method === 'execve') {
    // In-place replacement would drop the Desktop parent's private IPC handshake: the new
    // Host image waits for a startup credential the shell only delivers once.
    if (input.topology.kind === 'desktop-app') return { method: 'refuse', reason: 'desktop-app-in-place-unsupported' }
    return { method: 'execve', argv: execveArgv(input) }
  }
  if (input.method === 'exit') {
    // The Desktop shell reports an exited Host as a fatal crash; it does not respawn it.
    if (input.topology.kind === 'desktop-app') return { method: 'refuse', reason: 'desktop-app-no-supervisor-respawn' }
    return { method: 'exit', code: 1, reason: 'explicit-exit' }
  }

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
    case 'desktop-app':
      return desktopRelaunchAction(input, topology)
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
    case 'relaunch-app':
      return `relaunch desktop app ${action.app.slice(action.app.lastIndexOf('/') + 1)}`
    case 'refuse':
      return `refuse (${action.reason})`
  }
}
