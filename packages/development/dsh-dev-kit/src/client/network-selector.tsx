import * as React from 'react'
import { Button, IconChevronDownOutlineRegular, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locale.ts'
import type { ForkResult, NetworkStateResponse, NetworkNodeView } from '../network/types.js'
import { hostUrl } from './directory-store.ts'
import {
  canChooseNode,
  canForkNode,
  networkForkUrl,
  networkStateUrl,
  nodeOptionLabel,
  notesLabel,
  parseForkResult,
  parseNetworkState,
  selectedMenuId,
  selectionPayload,
  selectorLabel,
} from './network-model.ts'
import { annotateNetworkCallRows } from './network-attribution.ts'
import css from './NetworkSelector.module.css'

const POLL_MS = 4000

export interface NetworkSelectorProps {
  sessionId: string
  t: Translate
}

/**
 * Session-level execution-node selector.
 *
 * It reads the Host's current selection and configured nodes, and posts one of two
 * explicit choices: automatic (the agent may call `switch_machine`) or a fixed node.
 * Offline peers stay visible with their status and cannot be picked. The same state
 * drives tool-call node badges and the cross-node fork dialog.
 */
export function NetworkSelector({ sessionId, t }: NetworkSelectorProps) {
  const [view, setView] = React.useState<NetworkStateResponse>()
  const [error, setError] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [forkOpen, setForkOpen] = React.useState(false)
  const [forkTarget, setForkTarget] = React.useState<string>()
  const [forkBusy, setForkBusy] = React.useState(false)
  const [forkError, setForkError] = React.useState<string>()
  const [forkResult, setForkResult] = React.useState<ForkResult>()
  const latest = React.useRef(sessionId)
  latest.current = sessionId
  const stateRef = React.useRef({ view, t })
  stateRef.current = { view, t }

  const load = React.useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      try {
        const response = await window.fetch(networkStateUrl(sessionId), {
          headers: { Accept: 'application/json' },
          ...(signal === undefined ? {} : { signal }),
        })
        if (response.status === 404) {
          if (latest.current === sessionId) {
            setView(undefined)
            setError(undefined)
          }
          return
        }
        if (!response.ok) throw new Error('load')
        const parsed = parseNetworkState(await response.json())
        if (!parsed) throw new Error('load')
        if (latest.current !== sessionId) return
        setView(parsed)
        setError(undefined)
      } catch {
        if (signal?.aborted || latest.current !== sessionId) return
        setError(t('networkLoadFailed'))
      }
    },
    [sessionId, t],
  )

  React.useEffect(() => {
    const controller = new AbortController()
    setView(undefined)
    setError(undefined)
    setForkOpen(false)
    setForkTarget(undefined)
    setForkError(undefined)
    setForkResult(undefined)
    void load(controller.signal)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(controller.signal)
    }, POLL_MS)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load(controller.signal)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  // Keep per-call node badges in sync with the polled attribution and new rows.
  React.useEffect(() => {
    const current = stateRef.current
    if (current.view) {
      annotateNetworkCallRows(document, current.view.calls, current.view.nodes, current.t, css.callNode)
    }
  }, [view, t])

  React.useEffect(() => {
    let frame = 0
    const run = (): void => {
      frame = 0
      const current = stateRef.current
      if (current.view) {
        annotateNetworkCallRows(document, current.view.calls, current.view.nodes, current.t, css.callNode)
      }
    }
    const observer = new MutationObserver(() => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(run)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      if (frame !== 0) window.cancelAnimationFrame(frame)
    }
  }, [])

  const choose = React.useCallback(
    async (id: string): Promise<void> => {
      if (id === 'fork') {
        setOpen(false)
        setForkError(undefined)
        setForkResult(undefined)
        const candidates = view?.nodes.filter(canForkNode) ?? []
        setForkTarget((previous) =>
          previous !== undefined && candidates.some((node) => node.id === previous) ? previous : candidates[0]?.id,
        )
        setForkOpen(true)
        return
      }
      const payload = selectionPayload(id)
      if (!payload || busy) return
      setOpen(false)
      if (view && payload.mode === 'fixed' && payload.activeNode === view.activeNode && view.mode === 'fixed') return
      setBusy(true)
      setError(undefined)
      try {
        const response = await window.fetch(hostUrl('dev-kit/api/network'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ sessionId, ...payload }),
        })
        if (!response.ok) throw new Error('save')
        const parsed = parseNetworkState(await response.json())
        if (!parsed) throw new Error('save')
        if (latest.current === sessionId) setView(parsed)
      } catch {
        if (latest.current === sessionId) setError(t('networkSelectFailed'))
      } finally {
        setBusy(false)
      }
    },
    [busy, sessionId, t, view],
  )

  const submitFork = React.useCallback(async (): Promise<void> => {
    if (!forkTarget || forkBusy) return
    setForkBusy(true)
    setForkError(undefined)
    setForkResult(undefined)
    try {
      const response = await window.fetch(networkForkUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ sessionId, targetNode: forkTarget }),
      })
      const payload: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const reason =
          typeof payload === 'object' && payload !== null && typeof (payload as { error?: unknown }).error === 'string'
            ? String((payload as { error: string }).error)
            : 'unavailable'
        throw new Error(reason)
      }
      const parsed = parseForkResult(payload)
      if (!parsed) throw new Error('invalid-response')
      if (latest.current !== sessionId) return
      setForkResult(parsed)
    } catch (failure) {
      if (latest.current !== sessionId) return
      setForkError(
        t('networkForkFailed').replace('{reason}', failure instanceof Error ? failure.message : 'unavailable'),
      )
    } finally {
      setForkBusy(false)
    }
  }, [forkBusy, forkTarget, sessionId, t])

  if (!view) {
    if (!error) return null
    return (
      <span className={css.notice} role="alert">
        {error}
      </span>
    )
  }

  const forkCandidates = view.nodes.filter(canForkNode)
  const forkCandidateView = view.nodes.filter((node) => !node.local && node.status === 'online')
  const items = [
    ...(view.enabled ? [] : [{ type: 'label' as const, id: 'network-disabled', text: t('networkDisabled') }]),
    { type: 'label' as const, id: 'network-mode', text: t('networkTitle') },
    { id: 'auto', label: t('networkAutoOption'), disabled: !view.enabled },
    { type: 'separator' as const, id: 'network-separator' },
    ...view.nodes.map((node) => {
      const name = nodeOptionLabel(node, t)
      return {
        id: `node:${node.id}`,
        label: node.workspace ? `${name} · ${node.workspace}` : name,
        disabled: !canChooseNode(node),
      }
    }),
    { type: 'separator' as const, id: 'network-fork-separator' },
    {
      id: 'fork',
      label: t('networkForkAction'),
      disabled: !view.enabled || forkCandidates.length === 0,
    },
  ]

  const activeName = view.nodes.find((node) => node.id === view.activeNode)?.name ?? view.activeNode
  const shareNote =
    !view.workspaceLinked && view.activeNode !== view.localNode
      ? t('networkWorkspaceMissing').replace('{node}', activeName)
      : ''
  const notes = notesLabel(view.notes, t)
  const forkNodeName = (node: NetworkNodeView): string => node.name
  const forkTargetName =
    forkResult !== undefined
      ? (view.nodes.find((node) => node.id === forkResult.targetNode)?.name ?? forkResult.targetNode)
      : ''

  return (
    <>
      <span className={css.wrap} data-dev-kit="network-selector">
        <Menu
          open={open}
          anchor={
            <Button
              variant="ghost"
              size="sm"
              className={css.trigger}
              aria-label={selectorLabel(view, t)}
              aria-haspopup="menu"
              aria-expanded={open}
              disabled={busy}
              onClick={() => setOpen((value) => !value)}
            >
              <span
                className={css.dot}
                data-status={view.nodes.find((node) => node.id === view.activeNode)?.status ?? 'offline'}
              />
              <span className={css.label}>{selectorLabel(view, t)}</span>
              <IconChevronDownOutlineRegular size={12} />
            </Button>
          }
          items={items}
          selectedId={selectedMenuId(view)}
          onSelect={(id) => void choose(id)}
          onClose={() => setOpen(false)}
          align="end"
          portal
          compact
        />
        {error ? (
          <span className={css.notice} role="alert" title={error}>
            {error}
          </span>
        ) : shareNote ? (
          <span className={css.note} title={shareNote}>
            {shareNote}
          </span>
        ) : notes ? (
          <span className={css.note} title={notes}>
            {notes}
          </span>
        ) : null}
      </span>
      <Modal
        open={forkOpen}
        onClose={() => {
          if (!forkBusy) setForkOpen(false)
        }}
        title={t('networkForkTitle')}
        headless
        className={css.forkDialog}
      >
        <div className={css.forkBody} data-dev-kit="network-fork-dialog">
          <h2>{t('networkForkTitle')}</h2>
          <p className={css.forkDescription}>{t('networkForkDescription')}</p>
          {forkCandidateView.length === 0 ? (
            <p className={css.note}>{t('networkForkNoTargets')}</p>
          ) : (
            <div className={css.forkTargets} role="listbox" aria-label={t('networkForkTitle')}>
              {forkCandidateView.map((node) => {
                const enabled = canForkNode(node)
                return (
                  <button
                    key={node.id}
                    type="button"
                    className={css.forkTarget}
                    aria-pressed={forkTarget === node.id}
                    disabled={!enabled || forkBusy}
                    onClick={() => setForkTarget(node.id)}
                  >
                    <span className={css.forkTargetText}>
                      <span className={css.forkTargetName}>{forkNodeName(node)}</span>
                      <span className={css.forkTargetPath}>
                        {node.workspace ? node.workspace : t('networkForkNeedsSharedWorkspace')}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {forkError ? (
            <p className={css.forkError} role="alert">
              {forkError}
            </p>
          ) : null}
          {forkResult ? (
            <p className={css.forkSuccess} role="status">
              {t('networkForkSuccess')
                .replace('{node}', forkTargetName)
                .replace('{session}', forkResult.targetSessionId)}
            </p>
          ) : null}
          <div className={css.forkActions}>
            <Button variant="ghost" size="sm" disabled={forkBusy} onClick={() => setForkOpen(false)}>
              {t('networkForkCancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={forkBusy || forkTarget === undefined || forkResult !== undefined}
              onClick={() => void submitFork()}
            >
              {forkBusy ? t('networkForkWorking') : t('networkForkSubmit')}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}
