/**
 * The frame-wide seat that answers a handoff request.
 *
 * The composer button and the Session menu can only publish a request, so this
 * entry owns the dialog's lifetime: it resolves the source Session, keeps the one
 * side conversation while the dialog is open, and performs the delivery. Closing
 * the dialog cancels the generator and leaves no listener behind.
 */
import * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { HandoffDialog, type HandoffConfirmInput, type HandoffTranslate } from './HandoffDialog.tsx'
import {
  NO_TARGETS,
  clearHandoff,
  generatorMessage,
  handoffRequest,
  subscribeHandoff,
  type HandoffDelivery,
  type HandoffExit,
  type HandoffPhase,
} from './model.ts'
import {
  blockedReason,
  clearComposer,
  deliver,
  handoffTargets,
  startGeneration,
  type GenerationHandle,
  type HandoffServices,
} from './runtime.ts'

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
  const [requirement, setRequirement] = React.useState('')
  const [phase, setPhase] = React.useState<HandoffPhase>({ kind: 'editing' })
  const [exit, setExit] = React.useState<HandoffExit>('new')
  const [delivery, setDelivery] = React.useState<HandoffDelivery>('draft')
  const [targetId, setTargetId] = React.useState<string | null>(null)
  /** Bumped whenever the Workspace registry or a category snapshot changes. */
  const [namesVersion, bumpNames] = React.useReducer((count: number) => count + 1, 0)
  const [delivering, setDelivering] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const generation = React.useRef<GenerationHandle>()
  const live = React.useRef(true)
  React.useEffect(
    () => () => {
      live.current = false
      generation.current?.stop()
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
    generation.current?.stop()
    generation.current = undefined
    setSessionId(request.sessionId)
    setRequirement(request.requirement)
    setPhase({ kind: 'editing' })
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
  React.useEffect(() => services.sessions.list.subscribe?.(() => bumpNames()) ?? undefined, [services])
  React.useEffect(() => {
    if (sessionId === undefined || services.classify === undefined) return
    const ids = services.sessions.list.getSnapshot().ids
    return services.classify.watch(ids, bumpNames)
  }, [services, sessionId])

  const close = React.useCallback(() => {
    generation.current?.stop()
    generation.current = undefined
    setSessionId(undefined)
  }, [])

  const run = React.useCallback(
    (text: string) => {
      if (sessionId === undefined) return
      generation.current?.stop()
      setError(undefined)
      setPhase({ kind: 'generating', text: '' })
      generation.current = startGeneration(
        services,
        { sessionId: asSessionId(sessionId), requirement: text },
        {
          onText: (value) => {
            if (live.current) setPhase({ kind: 'generating', text: value })
          },
          onDone: (value) => {
            if (live.current) setPhase({ kind: 'generated', text: value })
          },
          onFailed: (detail) => {
            if (!live.current) return
            // Runtime reasons are codes; the Host's own error text passes through.
            const mapped =
              detail === 'tool-approval'
                ? t('handoffFailedApproval')
                : detail === 'timeout'
                  ? t('handoffFailedTimeout')
                  : detail
            setPhase({ kind: 'failed', text: '', detail: mapped })
          },
        },
      )
    },
    [services, sessionId],
  )

  const stop = React.useCallback(() => {
    const text = phase.kind === 'generating' ? phase.text : ''
    generation.current?.stop()
    generation.current = undefined
    setPhase({ kind: 'failed', text, detail: '' })
  }, [phase])

  const confirm = React.useCallback(
    async (input: HandoffConfirmInput) => {
      if (sessionId === undefined) return
      setDelivering(true)
      setError(undefined)
      const outcome = await deliver(services, {
        sourceId: asSessionId(sessionId),
        exit: input.exit,
        delivery: input.delivery,
        targetId: input.targetId,
        text: input.text,
      })
      if (!live.current) return
      setDelivering(false)
      if (!outcome.ok) {
        setError(t('handoffDeliverFailed'))
        return
      }
      if (input.requirement !== '') void clearComposer(services, asSessionId(sessionId))
      const child = generation.current?.childId()
      generation.current?.stop()
      generation.current = undefined
      if (child !== undefined) void services.workspace.archiveSession(child, { stopActivity: true }).catch(() => {})
      notify(
        outcome.kind === 'existing'
          ? t('handoffDelivered', { name: outcome.name })
          : outcome.kind === 'fork'
            ? t('handoffDeliveredFork')
            : t('handoffDeliveredNew'),
      )
      close()
    },
    [close, notify, services, sessionId, t],
  )

  if (sessionId === undefined) return null
  const blocked = blockedReason(services.sessions, asSessionId(sessionId))
  return (
    <HandoffDialog
      t={t}
      phase={phase}
      exit={exit}
      delivery={delivery}
      targets={targets}
      targetId={targetId}
      initialRequirement={requirement}
      {...(blocked === undefined ? {} : { blocked: t(blocked) })}
      {...(error === undefined ? {} : { error })}
      delivering={delivering}
      onExit={setExit}
      onDelivery={setDelivery}
      onTarget={setTargetId}
      onGenerate={(value) => run(generatorMessage(value))}
      onStop={stop}
      onConfirm={(input) => void confirm(input)}
      onClose={close}
    />
  )
}
