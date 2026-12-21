import * as React from 'react'
import { Button, IconChevronDownOutlineRegular, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locale.ts'
import type { ForkResult, NetworkNodeView } from '../network/types.js'
import {
  canChooseNode,
  canForkNode,
  nodeOptionLabel,
  notesLabel,
  reasonLabel,
  selectedMenuId,
  selectionPayload,
  selectorLabel,
  statusLabel,
} from './network-model.ts'
import { sharedNetworkStore, useNetworkDiagnostics, useNetworkSession, type NetworkStore } from './network-store.ts'
import { annotateNetworkCallRows } from './network-attribution.ts'
import { findChatRoot } from './outline/dom-anchor.ts'
import css from './NetworkSelector.module.css'

export interface NetworkSelectorProps {
  sessionId: string
  t: Translate
  /** Shared node-state store; tests inject their own instance. */
  store?: NetworkStore
}

/**
 * Session-level execution-node selector.
 *
 * State, polling and Host calls live in the shared `network-store`; this component
 * renders the menu, the cross-node fork dialog and keeps tool-call node badges in
 * sync with the same snapshot.
 */
export function NetworkSelector({ sessionId, t, store }: NetworkSelectorProps) {
  const networkStore = store ?? sharedNetworkStore()
  const snapshot = useNetworkSession(networkStore, sessionId)
  const view = snapshot.view
  const [selectError, setSelectError] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [forkOpen, setForkOpen] = React.useState(false)
  const [forkTarget, setForkTarget] = React.useState<string>()
  const [forkBusy, setForkBusy] = React.useState(false)
  const [forkError, setForkError] = React.useState<string>()
  const [forkResult, setForkResult] = React.useState<ForkResult>()
  const [diagnosticsOpen, setDiagnosticsOpen] = React.useState(false)
  const diagnosticsSnapshot = useNetworkDiagnostics(networkStore, diagnosticsOpen && view?.enabled === true)
  const diagnostics = diagnosticsSnapshot.diagnostics
  const diagnosticsLoading =
    diagnosticsOpen && (diagnosticsSnapshot.status === 'idle' || diagnosticsSnapshot.status === 'loading')
  const diagnosticsError = diagnosticsSnapshot.status === 'failed' ? diagnosticsSnapshot.error : undefined
  const stateRef = React.useRef({ view, t })
  stateRef.current = { view, t }

  React.useEffect(() => {
    setSelectError(undefined)
    setForkOpen(false)
    setForkTarget(undefined)
    setForkError(undefined)
    setForkResult(undefined)
    setDiagnosticsOpen(false)
  }, [sessionId])

  const observedRoot = React.useCallback((): HTMLElement | null => {
    const root = findChatRoot(document)
    if (root !== null) return root
    const flow = document.querySelector<HTMLElement>('[data-chat-flow-kind]')
    return flow?.closest<HTMLElement>('[data-slot]') ?? flow?.parentElement ?? null
  }, [])
  const hasView = view !== undefined

  // Keep per-call node badges in sync with the pushed attribution and new rows.
  React.useEffect(() => {
    if (view) annotateNetworkCallRows(document, view.calls, view.nodes, t, css.callNode, observedRoot() ?? document)
  }, [observedRoot, view, t])

  React.useEffect(() => {
    if (!hasView) return
    const root = observedRoot()
    if (root === null) return
    let frame = 0
    const run = (): void => {
      frame = 0
      const current = stateRef.current
      if (current.view) {
        annotateNetworkCallRows(
          document,
          current.view.calls,
          current.view.nodes,
          current.t,
          css.callNode,
          observedRoot() ?? document,
        )
      }
    }
    const observer = new MutationObserver(() => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(run)
    })
    // Watch only the chat flow, not the whole document body, so unrelated UI churn
    // does not schedule badge reconciliation.
    observer.observe(root, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      if (frame !== 0) window.cancelAnimationFrame(frame)
    }
  }, [hasView, observedRoot, sessionId, t])

  const choose = React.useCallback(
    async (id: string): Promise<void> => {
      if (id === 'diagnostics') {
        setOpen(false)
        setDiagnosticsOpen(true)
        networkStore.refreshDiagnostics()
        return
      }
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
      setSelectError(undefined)
      const result = await networkStore.select(sessionId, payload)
      setBusy(false)
      if (!result.ok) setSelectError(t('networkSelectFailed'))
    },
    [busy, networkStore, sessionId, t, view],
  )

  const returnToLocal = React.useCallback(async (): Promise<void> => {
    if (!view || busy || view.activeNode === view.localNode) return
    setBusy(true)
    setSelectError(undefined)
    const result = await networkStore.select(sessionId, { mode: 'fixed', activeNode: view.localNode })
    setBusy(false)
    if (!result.ok) setSelectError(t('networkSelectFailed'))
  }, [busy, networkStore, sessionId, t, view])

  const submitFork = React.useCallback(async (): Promise<void> => {
    if (!forkTarget || forkBusy) return
    setForkBusy(true)
    setForkError(undefined)
    setForkResult(undefined)
    const result = await networkStore.fork(sessionId, forkTarget)
    setForkBusy(false)
    if (!result.ok || result.result === undefined) {
      setForkError(t('networkForkFailed').replace('{reason}', reasonLabel(result.error ?? 'unavailable', t)))
      return
    }
    setForkResult(result.result)
  }, [forkBusy, forkTarget, networkStore, sessionId, t])

  if (!view) {
    if (snapshot.status !== 'failed') return null
    return (
      <span className={css.notice} role="alert">
        {t('networkLoadFailed')}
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
    ...(view.enabled
      ? [
          { type: 'separator' as const, id: 'network-diagnostics-separator' },
          { id: 'diagnostics', label: t('networkDiagnosticsAction'), disabled: busy },
        ]
      : []),
  ]

  const activeName = view.nodes.find((node) => node.id === view.activeNode)?.name ?? view.activeNode
  const localNodeName = view.nodes.find((node) => node.local)?.name ?? view.localNode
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
  const previousFork =
    forkTarget === undefined
      ? undefined
      : view.forks
          ?.filter((record) => record.targetNode === forkTarget)
          .sort((left, right) => right.createdAt - left.createdAt)[0]
  const loadError = snapshot.status === 'failed' ? t('networkLoadFailed') : undefined
  const error = selectError ?? loadError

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
        {view.enabled && view.activeNode !== view.localNode ? (
          <Button
            data-dev-kit="network-return-local"
            variant="ghost"
            size="sm"
            className={css.returnLocal}
            disabled={busy}
            aria-label={t('networkReturnLocalTitle').replace('{node}', localNodeName)}
            title={t('networkReturnLocalTitle').replace('{node}', localNodeName)}
            onClick={() => void returnToLocal()}
          >
            {t('networkReturnLocal')}
          </Button>
        ) : null}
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
                    role="option"
                    className={css.forkTarget}
                    aria-selected={forkTarget === node.id}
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
          {previousFork ? (
            <p className={css.note} data-dev-kit="network-fork-previous">
              {t('networkForkPrevious')
                .replace('{session}', previousFork.targetSessionId)
                .replace('{time}', new Date(previousFork.createdAt).toLocaleString())}
            </p>
          ) : null}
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
      <Modal
        open={diagnosticsOpen}
        onClose={() => setDiagnosticsOpen(false)}
        title={t('networkDiagnosticsTitle')}
        headless
        className={css.diagnosticsDialog}
      >
        <div className={css.diagnosticsBody} data-dev-kit="network-diagnostics">
          <h2>{t('networkDiagnosticsTitle')}</h2>
          {diagnosticsLoading ? <p className={css.note}>{t('networkDiagnosticsLoading')}</p> : null}
          {diagnosticsError ? (
            <p className={css.forkError} role="alert">
              {t('networkDiagnosticsFailed').replace('{reason}', diagnosticsError)}
            </p>
          ) : null}
          {diagnostics ? (
            <>
              <p>
                {t('networkDiagnosticsNode')
                  .replace('{name}', diagnostics.displayName)
                  .replace('{id}', diagnostics.nodeId)}
              </p>
              <p>{t('networkDiagnosticsAdvertise').replace('{url}', diagnostics.advertiseUrl || '—')}</p>
              {notesLabel(diagnostics.notes, t) ? <p className={css.note}>{notesLabel(diagnostics.notes, t)}</p> : null}
              <section>
                <h3>{t('networkDiagnosticsListener')}</h3>
                <p>
                  {t('networkDiagnosticsListenerState')
                    .replace('{host}', diagnostics.listener.bindHost)
                    .replace('{port}', String(diagnostics.listener.port))}
                  {' · '}
                  {diagnostics.listener.listening
                    ? t('networkDiagnosticsListenerListening')
                    : t('networkDiagnosticsListenerStopped')}
                </p>
                <p>
                  {t('networkDiagnosticsListenerAdvertise').replace('{url}', diagnostics.listener.advertiseUrl || '—')}
                </p>
                <p className={css.note}>
                  {t('networkDiagnosticsAdvertiseSource').replace(
                    '{source}',
                    t(`networkAdvertiseSource_${diagnostics.listener.advertiseSource}` as Parameters<Translate>[0]),
                  )}
                </p>
                {diagnostics.listener.advertiseCandidates.length > 0 ? (
                  <p className={css.note}>
                    {t('networkDiagnosticsAdvertiseCandidates').replace(
                      '{candidates}',
                      diagnostics.listener.advertiseCandidates.join(', '),
                    )}
                  </p>
                ) : null}
                {diagnostics.listener.lastError ? (
                  <p className={css.forkError}>
                    {t('networkDiagnosticsListenerError').replace('{error}', diagnostics.listener.lastError)}
                  </p>
                ) : null}
              </section>
              <section>
                <h3>{t('networkDiagnosticsRelayClient')}</h3>
                <p data-dev-kit-network-diagnostics-relay>
                  {diagnostics.relayClient.connected
                    ? t('networkRelayStatusConnected')
                    : diagnostics.relayClient.lastError?.startsWith('hub-incompatible:')
                      ? t('networkRelayStatusIncompatible')
                      : diagnostics.relayClient.reconnectAttempt > 0 || diagnostics.relayClient.lastError !== null
                        ? t('networkRelayStatusReconnecting')
                        : t('networkRelayStatusDisconnected')}
                  {diagnostics.relayClient.hubUrl ? ` · ${diagnostics.relayClient.hubUrl}` : ''}
                </p>
                {diagnostics.relayClient.lastError ? (
                  <p className={css.forkError}>
                    {t('networkDiagnosticsRelayError').replace('{error}', diagnostics.relayClient.lastError)}
                  </p>
                ) : null}
              </section>
              <section>
                <h3>{t('networkDiagnosticsRelayMembers')}</h3>
                {diagnostics.relayMembers.length === 0 ? (
                  <p className={css.note}>{t('networkDiagnosticsRelayMembersEmpty')}</p>
                ) : (
                  <ul className={css.diagnosticsList}>
                    {diagnostics.relayMembers.map((member) => (
                      <li key={member.nodeId}>
                        <strong>{member.displayName || member.nodeId}</strong> ({member.nodeId}) ·{' '}
                        {Date.now() - member.lastSeen <= 15_000 ? t('networkMemberOnline') : t('networkMemberOffline')}
                        {member.advertiseUrl ? ` · ${member.advertiseUrl}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section>
                <h3>Hub</h3>
                <p>
                  {diagnostics.hub.url
                    ? t('networkDiagnosticsHub').replace('{url}', diagnostics.hub.url)
                    : t('networkDiagnosticsHubDisabled')}
                </p>
                {diagnostics.hub.url ? (
                  <p className={css.note}>
                    {t('networkDiagnosticsHubOk').replace('{count}', String(diagnostics.hub.discoveredCount))}
                  </p>
                ) : null}
                {diagnostics.hub.lastError ? (
                  <p className={css.forkError}>
                    {t('networkDiagnosticsHubError').replace('{error}', diagnostics.hub.lastError)}
                  </p>
                ) : null}
              </section>
              <section>
                <h3>{t('networkDiagnosticsPeers')}</h3>
                {diagnostics.peers.length === 0 ? (
                  <p className={css.note}>{t('networkDiagnosticsNoPeers')}</p>
                ) : (
                  <ul className={css.diagnosticsList}>
                    {diagnostics.peers.map((peer) => (
                      <li key={peer.key}>
                        <strong>{peer.name ?? peer.url}</strong>
                        {peer.name !== null && peer.name !== peer.url ? ` (${peer.nodeId ?? peer.url})` : ''} ·{' '}
                        {statusLabel(peer.status, t)} ·{' '}
                        {t(`networkDiagnosticsTransport_${peer.transport}` as Parameters<Translate>[0])}
                        {peer.lastError ? (
                          <span className={css.forkError}>
                            {' '}
                            · {t('networkDiagnosticsPeerError').replace('{error}', peer.lastError)}
                          </span>
                        ) : (
                          <span className={css.note}> · {t('networkDiagnosticsPeerOk')}</span>
                        )}
                        {peer.lastAttemptAt === null ? (
                          <span className={css.note}> · {t('networkDiagnosticsPeerNever')}</span>
                        ) : null}
                        {typeof peer.protocolVersion === 'number' && peer.protocolVersion > 0 ? (
                          <span className={css.note}>
                            {' '}
                            ·{' '}
                            {t('networkDiagnosticsPeerProtocol')
                              .replace('{protocol}', String(peer.protocolVersion))
                              .replace('{plugin}', peer.pluginVersion ?? 'unknown')}
                          </span>
                        ) : null}
                        {Array.isArray(peer.capabilities) && peer.capabilities.length > 0 ? (
                          <span className={css.note}>
                            {' '}
                            ·{' '}
                            {t('networkDiagnosticsPeerCapabilities').replace(
                              '{capabilities}',
                              peer.capabilities.join(', '),
                            )}
                          </span>
                        ) : null}
                        {peer.compatible === false ? (
                          <span className={css.forkError}>
                            {' '}
                            ·{' '}
                            {t('networkDiagnosticsPeerIncompatible').replace(
                              '{reason}',
                              peer.incompatibleReason ?? 'protocol',
                            )}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {diagnostics.execHost ? (
                <section>
                  <h3>{t('networkDiagnosticsExec')}</h3>
                  <p>
                    {diagnostics.execHost.available
                      ? t('networkDiagnosticsExecReady')
                      : t('networkDiagnosticsExecUnavailable')}
                    {diagnostics.execHost.registeredIds.length > 0
                      ? ` · ${t('networkDiagnosticsExecIds').replace('{ids}', diagnostics.execHost.registeredIds.join(', '))}`
                      : ''}
                    {diagnostics.execHost.retryScheduled ? ` · ${t('networkDiagnosticsExecRetry')}` : ''}
                  </p>
                  {diagnostics.execHost.lastError ? (
                    <p className={css.forkError}>{diagnostics.execHost.lastError}</p>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}
          <div className={css.forkActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={diagnosticsLoading}
              onClick={() => networkStore.refreshDiagnostics()}
            >
              {t('networkDiagnosticsRefresh')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => setDiagnosticsOpen(false)}>
              {t('networkForkCancel')}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}
