import { win32 } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { DirectorySnapshot } from '../types.js'
import { pathApi } from '../directory-activity/adapters.js'
import { COMMAND_LIMITS, type QuickCommand, type RunOutcome, type RunRejection } from './types.js'

/** Only public FS/subprocess seams plus a snapshot reader; nothing here authorizes a path. */
export interface RunWorld {
  fs: Pick<FileSystem, 'resolve' | 'processPath' | 'stat'>
  subprocess: Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>
  snapshot(sessionId: string): Promise<DirectorySnapshot>
}

/** Same scrub as the Git world: never inherit repo-targeting or prompt-enabling Git state. */
const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_COUNT: undefined,
}

function reject(reason: RunRejection): RunOutcome {
  return { status: 'rejected', reason }
}

/** Every directory this Agent was observed using, plus the workspace root and committed cwd. */
export function admittedDirectories(snapshot: DirectorySnapshot, sessionId: string): Set<string> {
  const admitted = new Set<string>()
  if (snapshot.workspaceRoot) admitted.add(snapshot.workspaceRoot)
  for (const agent of snapshot.agents) {
    if (agent.currentCwd) admitted.add(agent.currentCwd)
    for (const directory of agent.directories) admitted.add(directory.path)
    for (const use of agent.unresolvedPaths) admitted.add(use.path)
  }
  const seat = snapshot.agents.find((agent) => agent.sessionId === sessionId)
  if (seat?.currentCwd) admitted.add(seat.currentCwd)
  return admitted
}

/**
 * True when the directory is inside an admitted root (an admitted subdirectory is fine).
 *
 * Separator and case handling follow the platform: a plain `'/'` prefix test made every
 * Windows path fall through to `directory-not-admitted`.
 */
export function inside(path: string, roots: Set<string>): boolean {
  for (const root of roots) {
    const api = pathApi(root)
    const normalize = (value: string): string => (api === win32 ? value.toLowerCase() : value)
    const target = normalize(path),
      base = normalize(root)
    if (target === base) return true
    const relative = api.relative(base, target)
    if (relative !== '' && relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative))
      return true
  }
  return false
}

async function collect(
  world: RunWorld,
  cwd: string,
  argv: readonly string[],
  timeoutMs: number,
): Promise<
  { exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean } | undefined
> {
  let handle
  try {
    handle = world.subprocess.spawn({
      argv,
      cwd,
      env: ENV,
      graceMs: COMMAND_LIMITS.graceMs,
      signal: AbortSignal.timeout(timeoutMs),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: COMMAND_LIMITS.outputBytes },
        stderr: { maxBytes: COMMAND_LIMITS.outputBytes },
      },
    })
  } catch {
    return undefined
  }
  try {
    const outcome = await handle.done
    const stdout = handle.collected.stdout?.readFrom(0),
      stderr = handle.collected.stderr?.readFrom(0)
    return {
      exitCode: typeof outcome.exitCode === 'number' ? outcome.exitCode : null,
      signal: outcome.signal ?? null,
      stdout: stdout?.text ?? '',
      stderr: stderr?.text ?? '',
      truncated: Boolean(stdout?.lossy) || Boolean(stderr?.lossy),
    }
  } catch {
    return undefined
  } finally {
    handle.terminate()
    await handle.waitForExit(AbortSignal.timeout(COMMAND_LIMITS.graceMs)).catch(() => false)
  }
}

/**
 * Run one shell quick command in a directory the Session was actually observed using.
 * Never guesses a repository: an unadmitted, missing or non-Git directory is rejected.
 */
export async function runCommand(
  world: RunWorld,
  sessionId: string,
  command: QuickCommand,
  requested: string,
): Promise<RunOutcome> {
  if (command.kind !== 'shell') return reject('not-a-command')
  if (typeof requested !== 'string' || requested.length === 0 || requested.length > 16_384 || requested.includes('\0'))
    return reject('directory-required')
  let snapshot: DirectorySnapshot
  try {
    snapshot = await world.snapshot(sessionId)
  } catch {
    return reject('not-found')
  }
  let directory: string
  try {
    const resolved = await world.fs.resolve(requested)
    directory = world.fs.processPath(resolved)
  } catch {
    return reject('directory-missing')
  }
  if (!inside(directory, admittedDirectories(snapshot, sessionId))) return reject('directory-not-admitted')
  const info = await world.fs.stat(await world.fs.resolve(directory)).catch(() => undefined)
  if (info?.type !== 'directory') return reject('directory-missing')

  const started = Date.now()
  let git: string
  try {
    git = await world.subprocess.resolveExecutable('git', undefined, AbortSignal.timeout(5_000))
  } catch {
    return reject('not-a-git-repository')
  }
  const toplevel = await collect(
    world,
    directory,
    [git, '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'],
    5_000,
  )
  if (!toplevel || toplevel.exitCode !== 0) return reject('not-a-git-repository')
  const root = toplevel.stdout.trim()
  if (root === '') return reject('not-a-git-repository')

  let shell: string
  try {
    shell = await world.subprocess.resolveExecutable('bash', undefined, AbortSignal.timeout(5_000))
  } catch {
    return reject('invalid-request')
  }
  const outcome = await collect(world, directory, [shell, '-lc', command.body], COMMAND_LIMITS.runMs)
  if (!outcome) return reject('invalid-request')

  const success = outcome.exitCode === 0
  return {
    status: success ? 'success' : 'failure',
    commandId: command.id,
    directory,
    toplevel: root,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    truncated: outcome.truncated,
    durationMs: Date.now() - started,
  }
}
