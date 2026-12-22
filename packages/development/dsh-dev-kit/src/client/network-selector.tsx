import * as React from 'react'
import {
  Button,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconGlobeOutlineRegular,
  Menu,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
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
  selectorTitle,
  statusLabel,
  transportLabel,
} from './network-model.ts'
import { sharedNetworkStore, useNetworkDiagnostics, useNetworkSession, type NetworkStore } from './network-store.ts'
import { annotateNetworkCallRows } from './network-attribution.ts'
import { findChatRoot } from './outline/dom-anchor.ts'
import { useNarrowLayout } from './viewport.ts'
import css from './NetworkSelector.module.css'

const FORK_IMPORT_CAPABILITY = 'fork.import'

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
  const [originOpen, setOriginOpen] = React.useState(false)
  const narrow = useNarrowLayout()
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
    setOriginOpen(false)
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

  const returnToLocal = React.useCallback(async (): Promise<void> => {
    if (!view || busy || view.activeNode === view.localNode) return
    setBusy(true)
    setSelectError(undefined)
    // Returning to this machine must not pin the session when auto mode was active.
    const result = await networkStore.select(
      sessionId,
      view.mode === 'auto'
        ? { mode: 'auto', activeNode: view.localNode }
        : { mode: 'fixed', activeNode: view.localNode },
    )
    setBusy(false)
    if (!result.ok) setSelectError(t('networkSelectFailed'))
  }, [busy, networkStore, sessionId, t, view])

  const choose = React.useCallback(
    async (id: string): Promise<void> => {
      if (id === 'return-local') {
        setOpen(false)
        await returnToLocal()
        return
      }
      if (id === 'diagnostics') {
        setOpen(false)
        setDiagnosticsOpen(true)
        networkStore.refreshDiagnostics()
        return
      }
      if (id === 'origin') {
        setOpen(false)
        setOriginOpen(true)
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
    [busy, networkStore, returnToLocal, sessionId, t, view],
  )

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

  const activeName = view.nodes.find((node) => node.id === view.activeNode)?.name ?? view.activeNode
  const localNodeName = view.nodes.find((node) => node.local)?.name ?? view.localNode
  const forkCandidates = view.nodes.filter(canForkNode)
  const forkCandidateView = view.nodes.filter((node) => !node.local && node.status === 'online')
  const items = [
    ...(view.enabled ? [] : [{ type: 'label' as const, id: 'network-disabled', text: t('networkDisabled') }]),
    { type: 'label' as const, id: 'network-mode', text: t('networkTitle') },
    { id: 'auto', label: t('networkAutoOption'), disabled: !view.enabled },
    ...(view.enabled && view.activeNode !== view.localNode
      ? [
          {
            id: 'return-local',
            label: (
              <span
                data-dev-kit="network-return-local"
                title={t('networkReturnLocalTitle').replace('{node}', localNodeName)}
              >
                {t('networkReturnLocal')}
              </span>
            ),
            icon: <IconChevronLeftOutlineRegular size={12} />,
            disabled: busy,
          },
        ]
      : []),
    { type: 'separator' as const, id: 'network-separator' },
    ...view.nodes.map((node) => {
      const label = (
        <span className={css.nodeOption}>
          <span className={css.nodeOptionName}>
            <span className={css.nodeOptionDot} data-status={node.status} aria-hidden="true" />
            <span className={css.nodeOptionLabelText}>{nodeOptionLabel(node, t)}</span>
          </span>
          {node.workspace ? (
            <span
              className={css.nodeOptionPath}
              title={t('networkWorkspacePathTitle').replace('{path}', node.workspace)}
            >
              {node.workspace}
            </span>
          ) : null}
        </span>
      )
      return {
        id: `node:${node.id}`,
        label,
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
    ...(narrow && view.origin
      ? [
          {
            id: 'origin',
            label: (
              <span data-dev-kit="network-origin-menu">
                {t('networkForkOriginTitle')} · {view.origin.source.nodeName}
              </span>
            ),
            icon: <IconBranchOutlineRegular size={14} />,
          },
        ]
      : []),
  ]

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
              aria-label={selectorTitle(view, t)}
              title={selectorTitle(view, t)}
              aria-haspopup="menu"
              aria-expanded={open}
              disabled={busy}
              onClick={() => setOpen((value) => !value)}
            >
              <span
                className={css.dot}
                data-status={view.nodes.find((node) => node.id === view.activeNode)?.status ?? 'offline'}
              />
              {narrow ? (
                <IconGlobeOutlineRegular size={12} />
              ) : (
                <>
                  <span className={css.label}>{selectorLabel(view, t)}</span>
                  <IconChevronDownOutlineRegular size={12} />
                </>
              )}
            </Button>
          }
          items={items}
          selectedId={selectedMenuId(view)}
          onSelect={(id) => void choose(id)}
          onClose={() => setOpen(false)}
          align="end"
          portal
          listClassName={css.nodeMenu}
        />
        {view.origin && !narrow ? (
          <button
            type="button"
            className={css.originBadge}
            data-dev-kit="network-fork-origin"
            title={t('networkForkOriginBadge').replace('{node}', view.origin.source.nodeName)}
            aria-haspopup="dialog"
            onClick={() => setOriginOpen(true)}
          >
            {t('networkForkOriginBadge').replace('{node}', view.origin.source.nodeName)}
          </button>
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
          {forkResult ? (
            <div className={css.forkSuccess} role="status">
              <div className={css.forkSuccessTitle}>
                <span className={css.forkSuccessIcon} aria-hidden="true">
                  <IconCheckOutlineRegular size={13} />
                </span>
                {t('networkForkSuccessTitle')}
              </div>
              <p className={css.forkSuccessText}>
                {t('networkForkSuccess')
                  .replace('{node}', forkTargetName)
                  .replace('{session}', forkResult.targetSessionId)}
              </p>
              {forkResult.cwd ? (
                <div className={css.forkSuccessMeta}>
                  <span className={css.forkSuccessMetaLabel}>{t('networkForkResultWorkspace')}</span>
                  <code className={css.forkSuccessMetaValue} title={forkResult.cwd}>
                    {forkResult.cwd}
                  </code>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {forkCandidateView.length === 0 ? (
                <p className={css.note}>{t('networkForkNoTargets')}</p>
              ) : (
                <div className={css.forkTargets} role="listbox" aria-label={t('networkForkTitle')}>
                  {forkCandidateView.map((node) => {
                    const enabled = canForkNode(node)
                    const targetStatus =
                      node.transport !== 'none'
                        ? `${statusLabel(node.status, t)} · ${transportLabel(node.transport, t)}`
                        : statusLabel(node.status, t)
                    const unavailableReason = !node.compatible
                      ? t('networkIncompatible')
                      : !node.capabilities.includes(FORK_IMPORT_CAPABILITY)
                        ? t('networkForkNeedsCapability')
                        : t('networkForkNeedsSharedWorkspace')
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
                        <span className={css.forkTargetIndicator} aria-hidden="true">
                          {forkTarget === node.id ? <IconCheckOutlineRegular size={12} /> : null}
                        </span>
                        <span className={css.forkTargetText}>
                          <span className={css.forkTargetHeader}>
                            <span className={css.forkTargetName}>{forkNodeName(node)}</span>
                            <span className={css.forkTargetStatus} data-status={node.status}>
                              {targetStatus}
                            </span>
                          </span>
                          {node.workspace ? (
                            <>
                              <span className={css.forkTargetPathLabel}>{t('networkForkTargetWorkspace')}</span>
                              <code className={css.forkTargetPath} title={node.workspace}>
                                {node.workspace}
                              </code>
                            </>
                          ) : null}
                          {!enabled ? <span className={css.forkTargetUnavailable}>{unavailableReason}</span> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
              {previousFork ? (
                <p className={css.forkPrevious} data-dev-kit="network-fork-previous">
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
            </>
          )}
          <div className={css.forkActions}>
            {forkResult ? (
              <Button variant="primary" size="sm" onClick={() => setForkOpen(false)}>
                {t('networkForkDone')}
              </Button>
            ) : (
              <>
                <Button variant="ghost" size="sm" disabled={forkBusy} onClick={() => setForkOpen(false)}>
                  {t('networkForkCancel')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={forkBusy || forkTarget === undefined}
                  onClick={() => void submitFork()}
                >
                  {forkBusy ? t('networkForkWorking') : t('networkForkSubmit')}
                </Button>
              </>
            )}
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
          <div className={css.diagnosticsHeader}>
            <h2>{t('networkDiagnosticsTitle')}</h2>
            {diagnostics ? (
              <>
                <p className={css.diagnosticsNode}>
                  {t('networkDiagnosticsNode')
                    .replace('{name}', diagnostics.displayName)
                    .replace('{id}', diagnostics.nodeId)}
                </p>
                <p className={css.diagnosticsIdentity}>
                  {t('networkDiagnosticsIdentity')
                    .replace(
                      '{role}',
                      diagnostics.role === 'gateway' ? t('networkRoleGateway') : t('networkRoleMember'),
                    )
                    .replace('{network}', diagnostics.networkId || '—')}
                </p>
                {notesLabel(diagnostics.notes, t) ? (
                  <p className={css.diagnosticsBanner}>{notesLabel(diagnostics.notes, t)}</p>
                ) : null}
              </>
            ) : null}
          </div>
          <div className={css.diagnosticsScroll}>
            {diagnosticsLoading ? <p className={css.diagNote}>{t('networkDiagnosticsLoading')}</p> : null}
            {diagnosticsError ? (
              <p className={css.forkError} role="alert">
                {t('networkDiagnosticsFailed').replace('{reason}', diagnosticsError)}
              </p>
            ) : null}
            {diagnostics ? (
              <>
                <section className={css.diagSection}>
                  <h3>{t('networkDiagnosticsGateway')}</h3>
                  <p className={css.diagStatusLine}>
                    <span
                      className={css.diagStatusDot}
                      data-status={diagnostics.gateway.running ? 'running' : 'stopped'}
                      aria-hidden="true"
                    />
                    <span className={css.diagStatusText}>
                      {t('networkDiagnosticsGatewayState')
                        .replace('{host}', diagnostics.gateway.bindHost)
                        .replace('{port}', String(diagnostics.gateway.port))}
                      {' · '}
                      {diagnostics.gateway.running
                        ? t('networkDiagnosticsGatewayRunning')
                        : t('networkDiagnosticsGatewayStopped')}
                    </span>
                  </p>
                  {diagnostics.gateway.url ? (
                    <p>{t('networkDiagnosticsGatewayUrl').replace('{url}', diagnostics.gateway.url)}</p>
                  ) : null}
                  {diagnostics.gateway.invite ? (
                    <p className={css.diagInvite}>
                      {t('networkDiagnosticsGatewayInvite').replace('{invite}', diagnostics.gateway.invite)}
                    </p>
                  ) : null}
                  {diagnostics.gateway.lastError ? (
                    <p className={css.diagError}>
                      {t('networkDiagnosticsGatewayError').replace('{error}', diagnostics.gateway.lastError)}
                    </p>
                  ) : null}
                  <h4>{t('networkDiagnosticsGatewayMembers')}</h4>
                  {diagnostics.gateway.members.length === 0 ? (
                    <p className={css.diagNote}>{t('networkDiagnosticsGatewayMembersEmpty')}</p>
                  ) : (
                    <ul className={css.diagList}>
                      {diagnostics.gateway.members.map((member) => (
                        <li key={member.nodeId} className={css.diagMember}>
                          <strong>{member.displayName || member.nodeId}</strong> ({member.nodeId}) ·{' '}
                          {t(`networkMemberState_${member.state}` as Parameters<Translate>[0])} ·{' '}
                          {member.online ? t('networkMemberOnline') : t('networkMemberOffline')}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className={css.diagSection}>
                  <h3>{t('networkDiagnosticsClient')}</h3>
                  <p className={css.diagStatusLine} data-dev-kit-network-diagnostics-client>
                    <span
                      className={css.diagStatusDot}
                      data-status={diagnostics.client.state === 'authorized' ? 'online' : 'offline'}
                      aria-hidden="true"
                    />
                    <span className={css.diagStatusText}>
                      {t(`networkClientState_${diagnostics.client.state}` as Parameters<Translate>[0])}
                      {diagnostics.client.gatewayUrl ? ` · ${diagnostics.client.gatewayUrl}` : ''}
                      {diagnostics.client.reconnectAttempt > 0
                        ? ` · ${t('networkDiagnosticsClientReconnect').replace(
                            '{attempt}',
                            String(diagnostics.client.reconnectAttempt),
                          )}`
                        : ''}
                    </span>
                  </p>
                  {diagnostics.client.lastError ? (
                    <p className={css.diagError}>
                      {t('networkDiagnosticsClientError').replace('{error}', diagnostics.client.lastError)}
                    </p>
                  ) : null}
                </section>
                <section className={css.diagSection}>
                  <h3>{t('networkDiagnosticsTransportTitle')}</h3>
                  <p>
                    {t('networkDiagnosticsNatType').replace('{nat}', diagnostics.transport.natType)}
                    {diagnostics.transport.publicEndpoint
                      ? ` · ${t('networkDiagnosticsPublicEndpoint').replace(
                          '{endpoint}',
                          diagnostics.transport.publicEndpoint,
                        )}`
                      : ''}
                  </p>
                  {diagnostics.transport.localEndpoints.length > 0 ? (
                    <div className={css.diagEndpointBlock}>
                      <span className={css.diagNote}>
                        {t('networkDiagnosticsLocalEndpoints').replace('{endpoints}', '').trim()}
                      </span>
                      <div className={css.diagEndpointList}>
                        {diagnostics.transport.localEndpoints.map((endpoint) => (
                          <code key={endpoint} className={css.diagEndpoint}>
                            {endpoint}
                          </code>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {diagnostics.transport.gatewayUdpPorts.length > 0 ? (
                    <p className={css.diagNote}>
                      {t('networkDiagnosticsGatewayUdpPorts').replace(
                        '{ports}',
                        diagnostics.transport.gatewayUdpPorts.join(', '),
                      )}
                    </p>
                  ) : null}
                </section>
                <section className={`${css.diagSection} ${css.diagPeersSection}`}>
                  <h3>{t('networkDiagnosticsPeers')}</h3>
                  {diagnostics.peers.length === 0 ? (
                    <p className={css.diagNote}>{t('networkDiagnosticsNoPeers')}</p>
                  ) : (
                    <ul className={css.diagPeerList}>
                      {diagnostics.peers.map((peer) => (
                        <li key={peer.nodeId} className={css.diagPeer}>
                          <div className={css.diagPeerHead}>
                            <strong className={css.diagPeerName}>{peer.name || peer.nodeId}</strong> (
                            <span className={css.diagPeerId}>{peer.nodeId}</span>) ·{' '}
                            <span className={css.diagPeerBadge} data-status={peer.status}>
                              {statusLabel(peer.status, t)}
                            </span>{' '}
                            ·{' '}
                            <span className={css.diagPeerBadge} data-transport={peer.transport}>
                              {transportLabel(peer.transport, t)}
                            </span>{' '}
                            ·{' '}
                            <span className={css.diagPeerBadge} data-trust-state={peer.trustState}>
                              {t(`networkTrustState_${peer.trustState}` as Parameters<Translate>[0])}
                            </span>
                          </div>
                          <div className={css.diagPeerMeta}>
                            {!peer.lastError && peer.compatible !== false && peer.status === 'online' ? (
                              <span className={css.diagPeerOk}>{t('networkDiagnosticsPeerOk')}</span>
                            ) : null}
                            {peer.rttMs !== null ? (
                              <span className={css.diagPill}>
                                {t('networkDiagnosticsRtt').replace('{ms}', String(peer.rttMs))}
                              </span>
                            ) : null}
                            {peer.lastAttemptAt === null ? (
                              <span className={css.diagPill}>{t('networkDiagnosticsPeerNever')}</span>
                            ) : null}
                            {typeof peer.protocolVersion === 'number' && peer.protocolVersion > 0 ? (
                              <span className={css.diagMetaLine}>
                                {t('networkDiagnosticsPeerProtocol')
                                  .replace('{protocol}', String(peer.protocolVersion))
                                  .replace('{plugin}', peer.pluginVersion ?? 'unknown')}
                              </span>
                            ) : null}
                            {peer.publicKeyFingerprint ? (
                              <span className={css.diagMetaLine}>
                                {t('networkDiagnosticsFingerprint').replace('{fingerprint}', peer.publicKeyFingerprint)}
                              </span>
                            ) : null}
                          </div>
                          {peer.lastError ? (
                            <p className={css.diagError}>
                              {t('networkDiagnosticsPeerError').replace('{error}', peer.lastError)}
                            </p>
                          ) : null}
                          {peer.compatible === false ? (
                            <p className={css.diagError}>
                              {t('networkDiagnosticsPeerIncompatible').replace(
                                '{reason}',
                                peer.incompatibleReason ?? 'protocol',
                              )}
                            </p>
                          ) : null}
                          {peer.capabilities.length > 0 ? (
                            <div className={css.diagCapabilities} data-dev-kit="network-diagnostics-capabilities">
                              <span className={css.diagCapabilitiesLabel}>
                                {t('networkDiagnosticsPeerCapabilities').replace('{capabilities}', '').trim()}
                              </span>
                              <span className={css.diagCapabilityList}>
                                {peer.capabilities.map((capability, index) => (
                                  <span key={`${capability}-${index}`} className={css.diagChip}>
                                    {capability}
                                  </span>
                                ))}
                              </span>
                            </div>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                {diagnostics.execHost ? (
                  <section className={css.diagSection}>
                    <h3>{t('networkDiagnosticsExec')}</h3>
                    <p className={css.diagStatusLine}>
                      <span
                        className={css.diagStatusDot}
                        data-status={diagnostics.execHost.available ? 'available' : 'unavailable'}
                        aria-hidden="true"
                      />
                      <span className={css.diagStatusText}>
                        {diagnostics.execHost.available
                          ? t('networkDiagnosticsExecReady')
                          : t('networkDiagnosticsExecUnavailable')}
                        {diagnostics.execHost.registeredIds.length > 0
                          ? ` · ${t('networkDiagnosticsExecIds').replace(
                              '{ids}',
                              diagnostics.execHost.registeredIds.join(', '),
                            )}`
                          : ''}
                        {diagnostics.execHost.retryScheduled ? ` · ${t('networkDiagnosticsExecRetry')}` : ''}
                      </span>
                    </p>
                    {diagnostics.execHost.lastError ? (
                      <p className={css.diagError}>{diagnostics.execHost.lastError}</p>
                    ) : null}
                  </section>
                ) : null}
              </>
            ) : null}
          </div>
          <div className={css.diagnosticsActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={diagnosticsLoading}
              onClick={() => networkStore.refreshDiagnostics()}
            >
              {t('networkDiagnosticsRefresh')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => setDiagnosticsOpen(false)}>
              {t('close')}
            </Button>
          </div>
        </div>
      </Modal>
      {view.origin ? (
        <Modal
          open={originOpen}
          onClose={() => setOriginOpen(false)}
          title={t('networkForkOriginTitle')}
          closeLabel={t('close')}
          className={css.originDialog}
          footer={
            <Button variant="primary" size="sm" onClick={() => setOriginOpen(false)}>
              {t('close')}
            </Button>
          }
        >
          <div className={css.originBody} data-dev-kit="network-fork-origin-dialog">
            <dl className={css.originFacts}>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginSource')}</dt>
                <dd>{view.origin.source.nodeName}</dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginSession')}</dt>
                <dd>
                  {view.origin.source.title || view.origin.source.sessionId}
                  <span className={css.originMuted}>
                    {' '}
                    · {t('networkForkOriginAt').replace('{seq}', String(view.origin.source.atSeq))}
                  </span>
                </dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginSourceCwd')}</dt>
                <dd>
                  {view.origin.sourceCwd ? <code title={view.origin.sourceCwd}>{view.origin.sourceCwd}</code> : '—'}
                </dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginTargetCwd')}</dt>
                <dd>
                  <code title={view.origin.targetCwd}>{view.origin.targetCwd}</code>
                </dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginCategory')}</dt>
                <dd>{view.origin.sourceCategory ?? '—'}</dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginPreset')}</dt>
                <dd>{view.origin.sourcePreset ?? '—'}</dd>
              </div>
              <div className={css.originRow}>
                <dt>{t('networkForkOriginNotice')}</dt>
                <dd>{view.origin.noticeInjected ? t('networkForkOriginNoticeYes') : t('networkForkOriginNoticeNo')}</dd>
              </div>
            </dl>
            {view.origin.ancestors.length > 0 ? (
              <section className={css.originSection}>
                <h3>{t('networkForkOriginAncestors')}</h3>
                <ol className={css.originList}>
                  {view.origin.ancestors.map((ancestor, index) => (
                    <li key={`${ancestor.nodeId}:${ancestor.sessionId}:${index}`}>
                      <span>{ancestor.title || ancestor.sessionId}</span>
                      <span className={css.originMuted}>
                        {' '}
                        · {ancestor.nodeName} · {t('networkForkOriginAt').replace('{seq}', String(ancestor.atSeq))}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  )
}
