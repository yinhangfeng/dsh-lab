/**
 * Owned drag payload shared by the classified list, its categories and its workspaces.
 * One MIME keeps a single identity fence: every drop re-checks that the payload names this
 * Workspace scope, so a drag from another section can never be applied here.
 */
export const ORGANIZATION_DRAG_MIME = 'application/x-devkit-session-organization'

export type OrganizationDragKind = 'session' | 'category' | 'workspace'

export interface OrganizationDrag {
  readonly kind: OrganizationDragKind
  readonly id: string
  readonly workspaceId: string
}

/** Which half of the target the pointer is over: above it, or below it. */
export type OrganizationDropEdge = 'before' | 'after'

export function writeOrganizationDrag(drag: OrganizationDrag): string {
  return JSON.stringify({ kind: drag.kind, id: drag.id, workspaceId: drag.workspaceId })
}

/**
 * Read one payload for this scope. Anything oversized, malformed, of unknown kind, or owned
 * by another Workspace scope is refused instead of being guessed at.
 */
export function readOrganizationDrag(raw: string, workspaceId: string): OrganizationDrag | undefined {
  if (raw.length > 1024) return
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const item = value as Record<string, unknown>
    if (Object.keys(item).length !== 3) return
    if (item.workspaceId !== workspaceId || typeof item.id !== 'string' || item.id === '') return
    const kind = item.kind
    if (kind !== 'session' && kind !== 'category' && kind !== 'workspace') return
    return { kind, id: item.id, workspaceId }
  } catch {
    return
  }
}

/** Half-row drop edge from a pointer position, matching the native browser's own rule. */
export function organizationDropEdge(rect: { top: number; height: number }, clientY: number): OrganizationDropEdge {
  return clientY > rect.top + rect.height / 2 ? 'after' : 'before'
}

/**
 * Read a Workspace drag. A Workspace payload names its own origin, and dropping it happens
 * in a *different* section, so the scope fence cannot apply here; the caller instead checks
 * that the id matches the drag it started.
 */
export function readWorkspaceDrag(raw: string): OrganizationDrag | undefined {
  if (raw.length > 1024) return
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const item = value as Record<string, unknown>
    if (Object.keys(item).length !== 3 || item.kind !== 'workspace') return
    if (typeof item.id !== 'string' || item.id === '' || typeof item.workspaceId !== 'string') return
    return { kind: 'workspace', id: item.id, workspaceId: item.workspaceId }
  } catch {
    return
  }
}
