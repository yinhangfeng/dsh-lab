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
  /** Tool calls the generator reached for, so the dialog can show its run. */
  const [trace, setTrace] = React.useState<readonly string[]>([])
  const [exit, setExit] = React.useState<HandoffExit>('new')
  const [delivery, setDelivery] = React.useState<HandoffDelivery>('draft')
  const [targetId, setTargetId] = React.useState<string | null>(null)
  /** Bumped whenever the Workspace registry or a category snapshot changes. */
  const [namesVersion, bumpNames] = React.useReducer((count: number) => count + 1, 0)
  const [delivering, setDelivering] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const generation = React.useRef<GenerationHandle>()
  const live = React.useRef(true)
  /**
   * Drop the generator and archive its conversation.
   *
   * A generator forked from a side source is an ordinary child, so it is listed
   * like any Session: every path that abandons one — close, stop, unmount, a
   * regenerate that replaces it — has to archive it, not only a successful
   * delivery. Delivery failure is the one exception, and it keeps the generator
   * because the reader may retry.
   */
  const reap = React.useCallback(() => {
    const child = generation.current?.childId()
    generation.current?.stop()
    generation.current = undefined
    if (child !== undefined) void services.workspace.archiveSession(child, { stopActivity: true }).catch(() => {})
  }, [services])
  React.useEffect(
    () => () => {
      live.current = false
      reap()
    },
    [reap],
  )
  // Adopt one request. A Session the Session controller no longer lists is not a
  // source; retiring the request is the honest outcome rather than an empty dialog.
  React.useEffect(() => {
    if (request === undefined) return
    clearHandoff(request.serial)
    const row = services.sessions.list.getSnapshot().byId[asSessionId(request.sessionId)]
    if (row === undefined) return
    reap()
    setSessionId(request.sessionId)
    setRequirement(request.requirement)
    setPhase({ kind: 'editing' })
    setExit('new')
    setDelivery('draft')
    setError(undefined)
    setTargetId(null)
  }, [request, reap, services.sessions])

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
    const ids = services.sessions.list.getSnapshot().ids
    return services.classify.watch(ids, bumpNames)
  }, [services, sessionId])

  const close = React.useCallback(() => {
    reap()
    setSessionId(undefined)
  }, [reap])

  const run = React.useCallback(
    (text: string) => {
      if (sessionId === undefined) return
      // Regenerate forks a fresh generator, so the previous one is spent.
      reap()
      setError(undefined)
      setTrace([])
      setPhase({ kind: 'generating', text: '' })
      generation.current = startGeneration(
        services,
        { sessionId: asSessionId(sessionId), requirement: text },
        {
          onText: (value) => {
            if (live.current) setPhase({ kind: 'generating', text: value })
          },
          onTrace: (tools) => {
            if (live.current) setTrace(tools)
          },
          onDone: (value) => {
            if (live.current) setPhase({ kind: 'generated', text: value })
          },
          onFailed: (detail) => {
            if (!live.current) return
            // Runtime reasons are codes; the Host's own error text passes through.
            const named = detail.startsWith('tool-approval:') ? detail.slice('tool-approval:'.length) : ''
            const mapped =
              named !== ''
                ? t('handoffFailedApprovalNamed', { names: named })
                : detail === 'tool-approval'
                  ? t('handoffFailedApproval')
                  : detail === 'timeout'
                    ? t('handoffFailedTimeout')
                    : detail
            setPhase({ kind: 'failed', text: '', detail: mapped })
          },
        },
      )
    },
    [reap, services, sessionId],
  )

  const stop = React.useCallback(() => {
    const text = phase.kind === 'generating' ? phase.text : ''
    // A stopped generator is never resumed: the next attempt forks again.
    reap()
    setPhase({ kind: 'failed', text, detail: '' })
  }, [phase, reap])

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
      reap()
      notify(
        outcome.kind === 'existing'
          ? t('handoffDelivered', { name: outcome.name })
          : outcome.kind === 'fork'
            ? t('handoffDeliveredFork')
            : t('handoffDeliveredNew'),
      )
      close()
    },
    [close, notify, reap, services, sessionId, t],
  )

  if (sessionId === undefined) return null
  const blocked = blockedReason(services.sessions, asSessionId(sessionId))
  return (
    <HandoffDialog
      t={t}
      phase={phase}
      trace={trace}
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
