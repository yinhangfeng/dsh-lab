/** Composer-only acknowledgement of the shared, Host-owned completion reminder. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconCheckCircleOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ORGANIZATION_NS } from './locale.ts'
import { isOrdinaryOrganizationSession, isSubagentOrganizationSession, sessionTitleOf } from './model.ts'
import type { TaskStateController, TaskStateSnapshot } from './task-state-controller.ts'
import type { SessionStatusSelector } from '../session-status.ts'
import css from './completion-button.module.css'

export type CompletionButtonProps = Pick<
  PropsRuntime<'conversation.input.left'>,
  'sessionId' | 'useSession' | 'useSessions' | 'useWorkspaces'
> &
  PropsLocale<typeof ORGANIZATION_NS> & {
    readonly states: TaskStateController
    readonly visible?: boolean
    /** Synthesized from the injected `hooks.sessionStatus` observable; see `session-status.ts`. */
    readonly useSessionStatus: SessionStatusSelector
  }

const documentVisible = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'visible'
const subscribeVisibility = (listener: () => void): (() => void) => {
  if (typeof document === 'undefined') return () => {}
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}
const serverVisible = (): boolean => false
const finished = (snapshot: TaskStateSnapshot, sessionId: string): boolean => {
  const state = snapshot.states.get(sessionId)
  return snapshot.status === 'ready' && (state === 'unviewed' || state === 'unacknowledged')
}

export function CompletionButton({
  sessionId,
  useSession,
  useSessions,
  useSessionStatus,
  useWorkspaces,
  states,
  visible = true,
  t,
}: CompletionButtonProps) {
  const session = useSession((value) => value)
  const sessions = useSessions((value) => value)
  const statuses = useSessionStatus((value) => value)
  const workspaces = useWorkspaces((value) => value)
  const pageVisible = useSyncExternalStore(subscribeVisibility, documentVisible, serverVisible)
  const summary = sessions.byId[sessionId]
  const eligible =
    visible &&
    pageVisible &&
    session.sessionId === sessionId &&
    session.openState === 'open' &&
    !session.blank &&
    !session.removed &&
    !session.subagent &&
    sessions.phase === 'ready' &&
    sessions.ids.includes(sessionId) &&
    summary !== undefined &&
    !summary.blank &&
    isOrdinaryOrganizationSession(summary) &&
    workspaces.phase === 'ready' &&
    workspaces.state !== 'error' &&
    !workspaces.archivedSessionIds.includes(sessionId)
  const status = statuses.get(sessionId)
  const busy =
    session.running ||
    (status?.running ?? summary?.running) === true ||
    status?.pendingInteraction !== undefined ||
    Object.values(sessions.byId).some(
      (child) =>
        isSubagentOrganizationSession(child) &&
        child.parentId === sessionId &&
        (statuses.get(child.id)?.running ?? child.running) === true,
    )
  const canAcknowledge = eligible && !busy
  const subscribeStates = useCallback(
    (listener: () => void) => (eligible ? states.subscribe(listener) : () => {}),
    [eligible, states],
  )
  const snapshot = useSyncExternalStore(subscribeStates, states.getSnapshot, states.getSnapshot)
  useEffect(() => {
    if (!eligible) return
    const lease = states.retain()
    return () => lease.dispose()
  }, [eligible, sessionId, states])

  // A committed scope/visibility epoch fences late writes, including A → B → A.
  // The synchronous pending ref closes the gap before React disables the button.
  const epoch = useMemo(() => ({}), [eligible, sessionId, states])
  const currentEpoch = useRef<object | null>(null)
  const pendingRef = useRef<object | null>(null)
  const live = useRef({ sessionId, canAcknowledge })
  live.current = { sessionId, canAcknowledge }
  const [feedback, setFeedback] = useState<{ epoch: object; pending: boolean; failed: boolean } | null>(null)
  useLayoutEffect(() => {
    currentEpoch.current = epoch
    return () => {
      if (currentEpoch.current === epoch) currentEpoch.current = null
      if (pendingRef.current === epoch) pendingRef.current = null
    }
  }, [epoch])

  const acknowledge = async (): Promise<void> => {
    const capturedId = sessionId
    if (
      currentEpoch.current !== epoch ||
      pendingRef.current === epoch ||
      live.current.sessionId !== capturedId ||
      !live.current.canAcknowledge ||
      !documentVisible() ||
      !finished(states.getSnapshot(), capturedId)
    )
      return
    pendingRef.current = epoch
    setFeedback({ epoch, pending: true, failed: false })
    let success = false
    try {
      success = await states.acknowledge(capturedId)
    } catch {
      // A controller refusal or rejected transport preserves the reminder for retry.
    }
    if (currentEpoch.current !== epoch || live.current.sessionId !== capturedId) return
    pendingRef.current = null
    if (!documentVisible() || !live.current.canAcknowledge) {
      setFeedback(null)
      return
    }
    setFeedback({ epoch, pending: false, failed: !success })
  }

  if (!canAcknowledge || !finished(snapshot, sessionId)) return null
  const label = t('markDone', { name: summary ? sessionTitleOf(summary) || t('untitled') : t('newSession') })
  const failed = feedback?.epoch === epoch && feedback.failed
  return (
    <Tooltip label={failed ? t('markDoneFailed') : `${label}. ${t('markDoneHint')}`} portal side="top">
      <Button
        variant="ghost"
        size="sm"
        className={css.button}
        aria-label={label}
        disabled={feedback?.epoch === epoch && feedback.pending}
        onClick={() => void acknowledge()}
        icon={<IconCheckCircleOutlineRegular size={16} />}
      />
    </Tooltip>
  )
}
