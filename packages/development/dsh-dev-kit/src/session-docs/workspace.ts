/**
 * Workspace resolution shared by the viewer and the write-side convention.
 *
 * Both halves must answer "which workspace holds this conversation's `.dsh`
 * tree" the same way, so the file an Agent writes is the file the panel reads.
 * This module owns that answer and nothing else, so neither half has to depend
 * on the other.
 */

/**
 * One workspace record as the viewer reads it.
 *
 * Host 0.3 exposes the workspace root as `path`; Host 0.4 moved it to the
 * workspace's default environment, read through `environments.mainDirectory`.
 */
export interface WorkspaceLike {
  id: string
  path?: string
  defaultEnvironmentId?: string
  sessionIds?: readonly string[]
}

/** Minimal shape of the workspace registry. */
export interface WorkspaceRegistryLike {
  list: () => readonly WorkspaceLike[]
  environments?: { mainDirectory(id: string): string }
}

export interface WorkspaceResolveOptions {
  /** Reports a failed default-environment lookup instead of swallowing it silently. */
  readonly warn?: (message: string) => void
}

const MAX_WORKSPACE_PATH = 4096

/**
 * Same absolute-path guard as the network workspace resolver. Keeping a local
 * copy preserves this module's independence from `network/config`.
 */
function isAbsoluteWorkspacePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_WORKSPACE_PATH || value.includes('\0')) return false
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function workspaceDirectory(
  registry: WorkspaceRegistryLike | undefined,
  workspace: WorkspaceLike,
  warn?: (message: string) => void,
): string | undefined {
  if (isAbsoluteWorkspacePath(workspace.path)) return workspace.path
  const environmentId = workspace.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return undefined
  try {
    const directory = registry?.environments?.mainDirectory(environmentId)
    return isAbsoluteWorkspacePath(directory) ? directory : undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warn?.(`dev-kit: session docs could not resolve default environment ${environmentId}: ${reason}`)
    return undefined
  }
}

/** Minimal shape of the live Session registry. */
export interface SessionsLike {
  get: (id: string) => { header?: { cwd?: string } } | undefined
}

/**
 * Resolve a Session's workspace root.
 *
 * Order matters: the workspace registry is authoritative for registered
 * workspaces, while the Session header cwd covers a Session opened in a
 * directory that was never registered. Both are validated by the caller.
 * @param registry - the workspace registry, when the Host provides one.
 * @param sessions - the live Session registry, when the Host provides one.
 * @param sessionId - the Session whose workspace is wanted.
 * @param options - optional diagnostics for failed environment lookups.
 * @returns the workspace root, or `undefined` when neither source answers.
 */
export function workspaceForSession(
  registry: WorkspaceRegistryLike | undefined,
  sessions: SessionsLike | undefined,
  sessionId: string,
  options?: WorkspaceResolveOptions,
): string | undefined {
  try {
    for (const workspace of registry?.list() ?? []) {
      if (!workspace.sessionIds?.includes(sessionId)) continue
      const directory = workspaceDirectory(registry, workspace, options?.warn)
      if (directory !== undefined) return directory
    }
  } catch {
    // A registry fault falls through to the Session header.
  }
  try {
    return sessions?.get(sessionId)?.header?.cwd
  } catch {
    return undefined
  }
}
