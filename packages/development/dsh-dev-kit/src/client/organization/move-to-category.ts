/**
 * One Session's **Move to category** entry in the shared Session menu.
 *
 * The menu is a frame-wide contribution, so it cannot read a Workspace section's props.
 * It reads only what already exists on the Client: the native Workspace registry says
 * which Workspace owns the Session, and the organization controller's *current* snapshot
 * says whether that Workspace runs categories at all. Nothing is fetched here — a menu
 * that opened a request would make the user wait on a network round trip before it could
 * even decide to be present. The dialog answers the click and loads the roster itself.
 */
import type { MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { OrganizationClientController } from '../../session-organization/types.ts'
import type { OrganizationLocaleKey } from './locale.ts'

/** One Workspace row, as far as membership matters: rows own their Sessions. */
export interface WorkspaceRowFace {
  readonly workspaceId: string
  readonly sessionIds: readonly string[]
}

/** The public Workspace registry face (`ctx.workspaces`), read without React. */
export interface WorkspaceListFace {
  readonly list: {
    getSnapshot(): { readonly items: readonly WorkspaceRowFace[] }
  }
}

/** Everything the entry needs; injected so the rule stays testable without a Context. */
export interface MoveToCategoryDeps {
  /** Reads the current per-Workspace organization state; no lease, no request. */
  readonly controller: Pick<OrganizationClientController, 'getSnapshot'>
  /** Late-bound registry: the service may arrive after this plugin applied. */
  readonly workspaces: () => WorkspaceListFace | undefined
  readonly t: (key: OrganizationLocaleKey) => string
  /** Publishes the dialog request for the answered click. */
  readonly request: (sessionId: string) => void
}

/**
 * The Workspace that accounts for a Session.
 *
 * Native membership is the only authority: cwd and repository never invent one, and a
 * Session in no Workspace has no category roster to move it to.
 * @param sessionId - the Session the menu captured.
 * @param workspaces - the current registry snapshot, when the service is present.
 * @returns the owning Workspace id, or undefined.
 */
export function workspaceOf(sessionId: string, workspaces: WorkspaceListFace | undefined): string | undefined {
  const items = workspaces?.list.getSnapshot().items
  if (!items) return
  for (const workspace of items) {
    if (typeof workspace?.workspaceId !== 'string' || !Array.isArray(workspace.sessionIds)) continue
    if (workspace.sessionIds.includes(sessionId)) return workspace.workspaceId
  }
  return
}

/**
 * Resolve the menu actions for one captured Session.
 *
 * The entry is absent when the Session has no Workspace (no roster exists) and when the
 * owning Workspace has categories switched off — a disabled control with no reachable
 * category would be a dead end. A Workspace whose state has not arrived yet keeps the
 * entry: the dialog is the seat that reports a failed read, and hiding the item on a
 * cold cache would make the feature look missing on a slow connection.
 * @param target - the captured Session menu target.
 * @param deps - registry, controller and request sink.
 * @returns zero or one action.
 */
export function moveToCategoryActions(
  target: { readonly sessionId?: unknown } | undefined,
  deps: MoveToCategoryDeps,
): readonly MenuAction[] {
  const sessionId = target?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return []
  const workspaceId = workspaceOf(sessionId, deps.workspaces())
  if (workspaceId === undefined) return []
  const state = deps.controller.getSnapshot(workspaceId)
  // A legacy snapshot omits the flag and means enabled, exactly as the views read it.
  if (state.snapshot?.classificationEnabled === false) return []
  return [
    {
      id: 'move-to-category',
      label: deps.t('moveToCategory'),
      run: () => deps.request(sessionId),
    },
  ]
}
