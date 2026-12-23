import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { OrganizationSnapshot, SessionAssignment } from '../../session-organization/types.ts'

/** Derived indices belong to immutable wire snapshots, not retained native Session instances. */
const assignments = new WeakMap<OrganizationSnapshot, ReadonlyMap<string, SessionAssignment>>()
export function organizationAssignments(
  snapshot: OrganizationSnapshot | undefined,
): ReadonlyMap<string, SessionAssignment> {
  if (!snapshot) return EMPTY_ASSIGNMENTS
  let index = assignments.get(snapshot)
  if (!index) {
    index = new Map(snapshot.assignments.map((item) => [item.sessionId, item]))
    assignments.set(snapshot, index)
  }
  return index
}
const EMPTY_ASSIGNMENTS: ReadonlyMap<string, SessionAssignment> = new Map()

/**
 * The Session's own durable title, trimmed; empty while the Host has projected none.
 *
 * This is `summary.title`, never `summary.displayTitle`: the latter is a *label* that falls
 * back to the project directory's basename and then to the raw id, so an untitled Session
 * would read as its Workspace's folder name. The official browser makes the same split —
 * it projects `title` into the row and localizes the empty case as "Untitled".
 */
export function sessionTitleOf(summary: { readonly title?: string | undefined }): string {
  return summary.title?.trim() ?? ''
}

/**
 * Whether a Session is an ordinary root row the official sidebar lists.
 * Subagent children and side conversations stay out of the native root list
 * and are reachable only through their parent Session's own UI.
 */
export function isOrdinaryOrganizationSession(summary: { readonly origin?: string | undefined } | undefined): boolean {
  return summary !== undefined && summary.origin !== 'subagent' && summary.origin !== 'side'
}

/** Only a subagent child counts as a running child of its parent in sidebar rows. */
export function isSubagentOrganizationSession(summary: { readonly origin?: string | undefined }): boolean {
  return summary.origin === 'subagent'
}
interface NativeCatalog {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummary>>
}
const catalogs = new WeakMap<NativeCatalog, ReadonlyMap<string, SessionSummary>>()
export function organizationCatalog(snapshot: NativeCatalog): ReadonlyMap<string, SessionSummary> {
  let index = catalogs.get(snapshot)
  if (!index) {
    index = new Map(snapshot.ids.flatMap((id) => (snapshot.byId[id] ? [[id, snapshot.byId[id]] as const] : [])))
    catalogs.set(snapshot, index)
  }
  return index
}

/** Native membership is the grouping authority; cwd/repository never invents a Workspace. */
export function organizationWorkspaceMembers(
  workspaces: readonly { readonly workspaceId: string; readonly sessionIds: readonly string[] }[],
  catalog: ReadonlyMap<string, SessionSummary>,
): { byWorkspace: ReadonlyMap<string, readonly SessionSummary[]>; ungrouped: readonly SessionSummary[] } {
  const claimed = new Set<string>(),
    byWorkspace = new Map<string, readonly SessionSummary[]>()
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      if (claimed.has(id)) continue
      claimed.add(id)
      const summary = catalog.get(id)
      // Addressed subagents and side conversations belong to their native parent UI, not root rows.
      if (summary && isOrdinaryOrganizationSession(summary)) members.push(summary)
    }
    byWorkspace.set(workspace.workspaceId, members)
  }
  return {
    byWorkspace,
    ungrouped: [...catalog.values()].filter(
      (item) => !claimed.has(item.id) && !item.blank && isOrdinaryOrganizationSession(item),
    ),
  }
}
