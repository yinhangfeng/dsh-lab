/**
 * Launch-topology classification.
 *
 * The Host may be started by a systemd unit, a container orchestrator, a supervisor,
 * an interactive shell or something nobody can name. Restarting it is only safe when
 * that owner is known, so classification is a pure function over cheap OS facts: the
 * deciding code never guesses a unit name or a parent process from configuration.
 */

/** Orchestrators that own process lifetime themselves. */
export type OrchestratorName = 'kubernetes' | 'docker' | 'supervisord' | 'pm2'

export type LaunchTopology =
  /** Managed by a systemd unit; the unit name came from this process's own cgroup. */
  | { kind: 'systemd-unit'; unit: string; scope: 'user' | 'system' }
  /** Managed by an orchestrator that restarts on exit. */
  | { kind: 'orchestrator'; supervisor: OrchestratorName }
  /** Started from an interactive shell, tmux or screen: nobody restarts us but us. */
  | { kind: 'interactive'; parent: string }
  /** macOS desktop app: Electron main owns this Host as its Node-mode child. */
  | { kind: 'desktop-app'; parent: string; parentPid: number; appBundle: string }
  /** A parent process exists but its restart semantics are unknown. */
  | { kind: 'unknown-supervisor'; parent: string }
  /** No supervisor at all (orphaned, reparented, or a bare container init). */
  | { kind: 'unsupervised'; parent: string }

export interface TopologyInput {
  /** Raw `/proc/self/cgroup` content. */
  cgroup: string
  env: Readonly<Record<string, string | undefined>>
  /** `/proc/<ppid>/comm`, trimmed; empty when unreadable. */
  parentComm: string
  pid: number
  /** A container marker such as `/.dockerenv` was found. */
  containerized: boolean
  /** Resolved by the caller that can ask a service manager; defaults to `user`. */
  systemdScope?: 'user' | 'system'
  /** `process.platform` of this Host. */
  platform?: string
  /** `process.execPath` of this Host. */
  execPath?: string
  /** Whether this process runs in Electron's Node mode (`process.versions.electron`). */
  electron?: boolean
  /** Absolute parent executable path when the OS exposes it. */
  parentExecutable?: string
  /** Parent pid, recorded on a desktop topology for the relaunch helper. */
  parentPid?: number
}

const SHELL_PARENTS = new Set([
  'bash',
  'zsh',
  'sh',
  'dash',
  'fish',
  'ksh',
  'tcsh',
  'csh',
  'tmux',
  'tmux: server',
  'screen',
  'screen-256c',
])
const INIT_PARENTS = new Set(['systemd', 'init', '1'])

function present(value: string | undefined): boolean {
  return value !== undefined && value !== ''
}

/** Extract a `.service` unit name from the leaf of one cgroup path. */
export function cgroupUnit(cgroup: string): string | undefined {
  const lines = cgroup
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  for (const line of lines.reverse()) {
    const path = line.slice(line.lastIndexOf(':') + 1)
    const leaf = path.slice(path.lastIndexOf('/') + 1)
    if (leaf.endsWith('.service')) return leaf
  }
  return undefined
}

/** Whether the leaf cgroup is a scope rather than a service unit. */
export function cgroupIsScope(cgroup: string): boolean {
  const lines = cgroup
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  for (const line of lines.reverse()) {
    const path = line.slice(line.lastIndexOf(':') + 1)
    if (path.slice(path.lastIndexOf('/') + 1).endsWith('.scope')) return true
  }
  return false
}

/** Extract the macOS `.app` bundle that owns an executable under `Contents/MacOS`. */
export function macosAppBundle(executable: string): string | undefined {
  const marker = '.app/Contents/MacOS/'
  const index = executable.indexOf(marker)
  if (index <= 0) return undefined
  return executable.slice(0, index + '.app'.length)
}

/**
 * Classify who owns this process.
 * @param input - gathered OS facts; no I/O happens here.
 * @returns the topology the restart ladder acts on.
 */
export function classifyTopology(input: TopologyInput): LaunchTopology {
  const { env } = input
  if (present(env.KUBERNETES_SERVICE_HOST)) return { kind: 'orchestrator', supervisor: 'kubernetes' }
  if (present(env.SUPERVISOR_ENABLED) || present(env.SUPERVISOR_PROCESS_NAME))
    return { kind: 'orchestrator', supervisor: 'supervisord' }
  if (present(env.pm_id) || present(env.PM2_HOME)) return { kind: 'orchestrator', supervisor: 'pm2' }
  if (input.containerized || present(env.container)) return { kind: 'orchestrator', supervisor: 'docker' }

  const unit = cgroupUnit(input.cgroup)
  if (unit !== undefined) return { kind: 'systemd-unit', unit, scope: input.systemdScope ?? 'user' }

  const parent = input.parentComm === '' ? 'unknown' : input.parentComm
  // A packaged macOS Desktop Host is spawned by the Electron main process with the same
  // executable. The shell owns the child, authenticates it over IPC and does not respawn an
  // exited Host, so it is neither an interactive parent nor an unknown supervisor.
  if (
    input.platform === 'darwin' &&
    input.electron === true &&
    env.ELECTRON_RUN_AS_NODE === '1' &&
    input.execPath !== undefined &&
    input.execPath !== '' &&
    input.parentExecutable === input.execPath &&
    typeof input.parentPid === 'number' &&
    input.parentPid > 1
  ) {
    const appBundle = macosAppBundle(input.parentExecutable)
    if (appBundle !== undefined) {
      return { kind: 'desktop-app', parent: input.parentExecutable, parentPid: input.parentPid, appBundle }
    }
  }
  if (SHELL_PARENTS.has(parent)) return { kind: 'interactive', parent }
  if (INIT_PARENTS.has(parent)) return { kind: 'unsupervised', parent }
  return { kind: 'unknown-supervisor', parent }
}

/** Stable one-line description for logs and the status snapshot. */
export function describeTopology(topology: LaunchTopology): string {
  switch (topology.kind) {
    case 'systemd-unit':
      return `systemd ${topology.scope} unit ${topology.unit}`
    case 'orchestrator':
      return `orchestrator ${topology.supervisor}`
    case 'interactive':
      return `interactive shell ${topology.parent}`
    case 'desktop-app':
      return `desktop app ${topology.appBundle.slice(topology.appBundle.lastIndexOf('/') + 1)}`
    case 'unknown-supervisor':
      return `unknown supervisor ${topology.parent}`
    case 'unsupervised':
      return `unsupervised (parent ${topology.parent})`
  }
}
