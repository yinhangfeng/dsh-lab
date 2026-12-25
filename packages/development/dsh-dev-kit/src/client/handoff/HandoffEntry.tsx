/**
 * The frame-wide seat that answers a handoff request.
 *
 * A message row can only publish a request, so this entry owns the dialog's
 * lifetime: it resolves the target roster, delivers the text to the chosen
 * Session and closes. There is nothing to generate — the text came from the
 * message the reader picked — so no side conversation is ever created.
 */
import * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { HandoffDialog, type HandoffConfirmInput, type HandoffTranslate } from './HandoffDialog.tsx'
import {
  NO_TARGETS,
  clearHandoff,
  handoffRequest,
  subscribeHandoff,
  type HandoffDelivery,
  type HandoffExit,
} from './model.ts'
import { blockedReason, deliver, handoffTargets, type HandoffServices } from './runtime.ts'

export interface HandoffEntryProps {
  readonly t: HandoffTranslate
  readonly services: HandoffServices
  readonly notify: (text: string) => void
}

/** The branded id the Session services take; the dialog only ever carries strings. */
function asSessionId(id: string): SessionId {
  return id as SessionId
}

export function HandoffEntry({ t, services, notify }: HandoffEntryProps) {
  const request = React.useSyncExternalStore(subscribeHandoff, handoffRequest, () => undefined)
  const [sessionId, setSessionId] = React.useState<string>()
  const [text, setText] = React.useState('')
  const [exit, setExit] = React.useState<HandoffExit>('new')
  const [delivery, setDelivery] = React.useState<HandoffDelivery>('draft')
  const [targetId, setTargetId] = React.useState<string | null>(null)
  /** Bumped whenever the Workspace registry or a category snapshot changes. */
  const [namesVersion, bumpNames] = React.useReducer((count: number) => count + 1, 0)
  const [delivering, setDelivering] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const live = React.useRef(true)
  React.useEffect(
    () => () => {
      live.current = false
    },
    [],
  )
  // Adopt one request. A Session the Session controller no longer lists is not a
  // source; retiring the request is the honest outcome rather than an empty dialog.
  React.useEffect(() => {
    if (request === undefined) return
    clearHandoff(request.serial)
    const row = services.sessions.list.getSnapshot().byId[asSessionId(request.sessionId)]
    if (row === undefined) return
    setSessionId(request.sessionId)
    setText(request.text)
    setExit('new')
    setDelivery('draft')
    setError(undefined)
    setTargetId(null)
  }, [request, services.sessions])

  // Rows carry title / category / Workspace; the names come from the registry, so
  // they are re-read whenever it or a category snapshot moves.
  const targets = React.useMemo(
    () =>
      sessionId === undefined
        ? NO_TARGETS
        : handoffTargets(services.sessions, asSessionId(sessionId), {
            workspace: (id) => services.classify?.workspaceName(id),
            category: (id) => services.classify?.categoryName(id),
          }),
    [services, sessionId, namesVersion],
  )
  // Titles arrive after mount, so the roster re-reads on every list change.
  React.useEffect(() => {
    const unsubscribe = services.sessions.list.subscribe?.(() => bumpNames())
    return () => unsubscribe?.()
  }, [services])
  React.useEffect(() => {
    if (sessionId === undefined || services.classify === undefined) return
    // Re-watch when the roster changes: a new Session may carry a category whose
    // name is not watched yet, and the dialog should not lag one change behind.
    const ids = services.sessions.list.getSnapshot().ids
    return services.classify.watch(ids, bumpNames)
  }, [services, sessionId, namesVersion])

  const close = React.useCallback(() => {
    setSessionId(undefined)
    setError(undefined)
  }, [])

  const confirm = React.useCallback(
    async (input: HandoffConfirmInput) => {
      setDelivering(true)
      setError(undefined)
      const outcome = await deliver(services, {
        exit: input.exit,
        delivery: input.delivery,
        targetId: input.targetId,
        text: input.text,
      })
      if (!live.current) return
      setDelivering(false)
      if (!outcome.ok) {
        setError(
          t(
            outcome.reason === 'missing'
              ? 'handoffDeliverTargetMissing'
              : outcome.reason === 'blocked'
                ? 'handoffDeliverDraftBlocked'
                : outcome.reason === 'rejected'
                  ? 'handoffDeliverRejected'
                  : 'handoffDeliverFailed',
          ),
        )
        return
      }
      notify(outcome.kind === 'existing' ? t('handoffDelivered', { name: outcome.name }) : t('handoffDeliveredNew'))
      close()
    },
    [close, notify, services, t],
  )

  if (sessionId === undefined) return null
  const blocked = blockedReason(services.sessions, asSessionId(sessionId))
  return (
    <HandoffDialog
      t={t}
      text={text}
      exit={exit}
      delivery={delivery}
      targets={targets}
      targetId={targetId}
      {...(blocked === undefined ? {} : { blocked: t(blocked) })}
      {...(error === undefined ? {} : { error })}
      delivering={delivering}
      onExit={(next) => {
        setExit(next)
        if (next === 'new') setDelivery('draft')
      }}
      onDelivery={setDelivery}
      onTarget={setTargetId}
      onConfirm={(input) => void confirm(input)}
      onClose={close}
    />
  )
}
