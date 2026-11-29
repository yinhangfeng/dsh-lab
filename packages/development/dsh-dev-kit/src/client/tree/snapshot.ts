/** Plain data shared by the main bundle and the on-demand explorer. No UI/store identities cross bundles. */
import { aggregateRecentDirectories, currentCwdTargets, pathKey } from '../directory-model.ts'
import type { ClientSnapshot, DirectoryStatus } from '../directory-types.ts'

/** One row's decorations: identity plus the markers the directory list also shows. */
export interface TreeCheckoutMeta {
  path: string
  repo: string
  branch: string | null
  status: unknown
  /** The seat Session's own shell stands here. */
  cwd?: boolean
  /** Agents that used this directory: only informative when more than one agent ran. */
  agents?: { sessionId: string; label: string; relation: string }[]
}

export interface TreeSnapshotData {
  sessionId: string
  status: DirectoryStatus
  workspaceRoot: string | null
  checkouts: TreeCheckoutMeta[]
  recentPath?: string
  /** Workspace decorations are independent of the usage filter and MRU list. */
  workspaceMeta?: TreeCheckoutMeta
}

export function treeSnapshotData(
  sessionId: string,
  snapshot: ClientSnapshot | undefined,
  status: DirectoryStatus,
  options: { workspaceOnly?: boolean; gitStatus?: boolean; agentMarkers?: boolean } = {},
): TreeSnapshotData {
  // A changed scope must not reuse another Session's cached snapshot, even for one paint.
  const current = snapshot?.sessionId === sessionId ? snapshot : undefined
  const rows = aggregateRecentDirectories(current, options)
  const workspace = current?.agents
    .flatMap((agent) => agent.directories)
    .find(
      (row) =>
        row.presence === 'present' &&
        pathKey(row.path) !== undefined &&
        pathKey(row.path) === pathKey(current.workspaceRoot),
    )
  // A single agent's name says nothing a row does not already show; the markers only
  // earn their space once a subagent or teammate also touched the directory.
  const showAgents = options.agentMarkers !== false && (current?.agents.length ?? 0) > 1
  const workspaceAgents = !showAgents
    ? undefined
    : current?.agents
        .filter((agent) =>
          agent.directories.some((row) => row.presence === 'present' && pathKey(row.path) === pathKey(workspace?.path)),
        )
        .map((agent) => ({ sessionId: agent.sessionId, label: agent.label, relation: agent.relation }))
  // The seat's own cwd target: a checkout key, or 'workspace' for the bucket root.
  const cwdTarget = current ? currentCwdTargets(current).get(sessionId) : undefined
  const markers = (row: (typeof rows)[number]): Pick<TreeCheckoutMeta, 'agents'> | object =>
    showAgents
      ? {
          agents: row.markerAgents.map(({ sessionId, label, relation }) => ({ sessionId, label, relation })),
        }
      : {}
  return {
    ...(workspace
      ? {
          workspaceMeta: {
            path: workspace.path,
            repo: workspace.repo,
            branch: workspace.branch,
            status: options.gitStatus === false ? undefined : current?.gitStatus?.[workspace.path],
            ...(cwdTarget === 'workspace' ? { cwd: true } : {}),
            ...(workspaceAgents ? { agents: workspaceAgents } : {}),
          },
        }
      : {}),
    sessionId,
    // Only a genuinely empty incomplete index is unresolved. MRU excludes the
    // workspace root (and filtered-out roots), so empty rows are not empty history.
    // Keep the workspace fallback usable when historical directories are known.
    status: current
      ? status === 'ready' &&
        !current.agents.some((agent) => agent.directories.length > 0) &&
        current.coverage.status !== 'complete'
        ? 'loading'
        : status
      : status === 'ready'
        ? 'loading'
        : status,
    workspaceRoot: current?.workspaceRoot ?? null,
    // History membership is not live filesystem availability. TreePanel still renders
    // only real FS entries; a deleted root gets no synthetic row or runner-up badge.
    checkouts: rows.map((row) => ({
      path: row.path,
      repo: row.repo,
      branch: row.branch,
      status: options.gitStatus === false ? undefined : current?.gitStatus?.[row.path],
      ...(row.key === cwdTarget ? { cwd: true } : {}),
      ...markers(row),
    })),
    // Exactly the original MRU first row, never pin/cwd/composer leading or a surviving runner-up.
    ...(rows[0] ? { recentPath: rows[0].path } : {}),
  }
}
