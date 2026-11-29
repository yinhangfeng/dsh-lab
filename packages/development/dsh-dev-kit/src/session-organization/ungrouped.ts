/**
 * The reserved scope that holds Sessions no native Workspace claims.
 *
 * Task sets are owned per Workspace, so a Session outside every Workspace had no
 * scope to be filed under and the classified view had to render it flat. The
 * reserved id gives those Sessions a real scope without inventing a Workspace:
 * membership is computed as "in the Session list, in no Workspace".
 */
export const ORGANIZATION_UNGROUPED_SCOPE = '__ungrouped__'

/** True for the reserved scope; a native Workspace id never starts with `__`. */
export function isUngroupedScope(workspaceId: string): boolean {
  return workspaceId === ORGANIZATION_UNGROUPED_SCOPE
}

/** Session ids that no Workspace claims, in catalog order. */
export function ungroupedSessionIds(
  workspaces: readonly { readonly sessionIds: readonly string[] }[],
  sessionIds: readonly string[],
): string[] {
  const claimed = new Set<string>()
  for (const workspace of workspaces) for (const id of workspace.sessionIds) claimed.add(id)
  return sessionIds.filter((id) => !claimed.has(id))
}
