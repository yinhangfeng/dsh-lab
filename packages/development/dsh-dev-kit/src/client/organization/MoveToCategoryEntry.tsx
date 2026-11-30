/**
 * The frame-wide seat that answers a **Move to category** click.
 *
 * The Session menu can only publish a request: it has no controller lease and no roster.
 * This entry holds both for exactly as long as the dialog is open — it resolves the owning
 * Workspace from the native registry, leases that Workspace's organization state, and
 * writes the one revision-checked `move`. Closing the dialog releases the lease and leaves
 * no poller behind, so a menu click costs nothing once it is dismissed.
 */
import * as React from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { OrganizationClientController, OrganizationClientState } from '../../session-organization/types.ts'
import { organizationRequestId } from './controller.ts'
import type { ORGANIZATION_NS } from './locale.ts'
import { MoveToCategoryDialog } from './MoveToCategoryDialog.tsx'
import { clearMoveToCategory, moveToCategoryRequest, subscribeMoveToCategory } from './move-to-category-request.ts'
import { workspaceOf, type WorkspaceListFace } from './move-to-category.ts'

export type MoveToCategoryEntryProps = PropsLocale<typeof ORGANIZATION_NS> & {
  readonly controller: OrganizationClientController
  /** Late-bound native Workspace registry; absent on a Host without the service. */
  readonly workspaces: () => WorkspaceListFace | undefined
  /** Localized outcome outside the dialog (the applied move). */
  readonly notify: (text: string) => void
}

/** Stable fallback for the not-yet-resolved case; `useSyncExternalStore` compares by identity. */
const IDLE: OrganizationClientState = Object.freeze({ status: 'loading', pending: false })

interface Target {
  readonly sessionId: string
  readonly workspaceId: string
}

export function MoveToCategoryEntry({ controller, workspaces, notify, t }: MoveToCategoryEntryProps) {
  const request = React.useSyncExternalStore(subscribeMoveToCategory, moveToCategoryRequest, () => undefined)
  const [target, setTarget] = React.useState<Target>()
  // Adopt one request. A Session in no Workspace has no roster, and the menu cannot see
  // that race; retiring the request is the honest outcome rather than an empty dialog.
  React.useEffect(() => {
    if (request === undefined) return
    clearMoveToCategory(request.serial)
    const workspaceId = workspaceOf(request.sessionId, workspaces())
    if (workspaceId !== undefined) setTarget({ sessionId: request.sessionId, workspaceId })
  }, [request, workspaces])
  const workspaceId = target?.workspaceId
  React.useEffect(() => {
    if (workspaceId === undefined) return
    const lease = controller.retain(workspaceId)
    return lease.dispose
  }, [controller, workspaceId])
  const state = React.useSyncExternalStore(
    React.useCallback(
      (listener: () => void) => (workspaceId === undefined ? () => {} : controller.subscribe(workspaceId, listener)),
      [controller, workspaceId],
    ),
    React.useCallback(
      () => (workspaceId === undefined ? IDLE : controller.getSnapshot(workspaceId)),
      [controller, workspaceId],
    ),
    () => IDLE,
  )
  const close = React.useCallback(() => setTarget(undefined), [])
  const retry = React.useCallback(() => {
    if (workspaceId !== undefined) controller.refresh(workspaceId)
  }, [controller, workspaceId])
  const apply = React.useCallback(
    async (taskSetId: string | null) => {
      const snapshot = state.snapshot
      if (target === undefined || snapshot === undefined) return false
      // Same expectation the list's own drag writes: the acknowledged assignment's
      // revision, or 0 when the Session carries none yet.
      const assignment = snapshot.assignments.find((item) => item.sessionId === target.sessionId)
      const moved = await controller.mutate({
        action: 'move',
        requestId: organizationRequestId(),
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        taskSetId,
        expectedAssignmentRevision: assignment?.revision ?? 0,
      })
      if (!moved) return false
      const name = taskSetId === null ? undefined : snapshot.taskSets.find((group) => group.id === taskSetId)?.name
      notify(t('moveToCategoryApplied', { name: name ?? t('uncategorized') }))
      return true
    },
    [controller, notify, state.snapshot, t, target],
  )
  if (target === undefined) return null
  const currentTaskSetId =
    state.snapshot?.assignments.find((item) => item.sessionId === target.sessionId)?.taskSetId ?? null
  return (
    <MoveToCategoryDialog
      snapshot={state.snapshot}
      status={state.status}
      currentTaskSetId={currentTaskSetId}
      onApply={apply}
      onClose={close}
      onRetry={retry}
      t={t}
    />
  )
}
