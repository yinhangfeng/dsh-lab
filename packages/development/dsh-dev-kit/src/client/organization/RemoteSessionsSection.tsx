import * as React from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBodyProps } from './contracts.ts'
import { fetchRemoteWorkspaceSessions, pullForkFromNode } from '../network-model.ts'
import type {
  ForkPullCategoryChoice,
  ForkPullPresetChoice,
  ForkPullResult,
  NetworkRemoteSessionSummary,
  NetworkRemoteWorkspaceNode,
  NetworkRemoteWorkspaceSessions,
} from '../../network/types.js'
import css from './remote-sessions.module.css'

interface SelectedRemote {
  readonly node: NetworkRemoteWorkspaceNode
  readonly session: NetworkRemoteSessionSummary
  readonly data: NetworkRemoteWorkspaceSessions
}

type ListState =
  | { readonly status: 'idle' | 'loading' }
  | { readonly status: 'ready'; readonly data: NetworkRemoteWorkspaceSessions }
  | { readonly status: 'failed'; readonly error: string }

type CategoryMode = 'none' | 'existing' | 'create'
type PresetMode = 'source' | 'host-default' | 'set'

function formatUpdated(updatedAt: number): string {
  try {
    return new Date(updatedAt).toLocaleString(undefined, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

function statusLabel(node: NetworkRemoteWorkspaceNode, t: OrganizationBodyProps['t']): string {
  if (node.status === 'online' && node.compatible) return ''
  if (!node.compatible) return t('remoteSessionsNodeUnavailable')
  return node.status === 'online' ? '' : t('remoteSessionsNodeOffline')
}

export function RemoteSessionsSection({
  workspaceId,
  workspaceName,
  onOpenSession,
  onRefreshLocal,
  t,
}: {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly onOpenSession: (sessionId: string) => void
  readonly onRefreshLocal: (workspaceId: string) => void
  readonly t: OrganizationBodyProps['t']
}) {
  const [open, setOpen] = React.useState(false)
  const [state, setState] = React.useState<ListState>({ status: 'idle' })
  const [selected, setSelected] = React.useState<SelectedRemote>()
  const requestRef = React.useRef<AbortController>()

  const load = React.useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setState({ status: 'loading' })
    void fetchRemoteWorkspaceSessions(workspaceId, controller.signal).then((outcome) => {
      if (controller.signal.aborted) return
      if (outcome.ok) setState({ status: 'ready', data: outcome.data })
      else setState({ status: 'failed', error: outcome.error })
    })
  }, [workspaceId])

  React.useEffect(
    () => () => {
      requestRef.current?.abort()
    },
    [],
  )

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next && state.status !== 'ready') load()
  }

  const readyData = state.status === 'ready' ? state.data : undefined
  const totalSessions =
    readyData === undefined ? undefined : readyData.nodes.reduce((count, node) => count + node.sessions.length, 0)

  return (
    <div className={css.section} data-dev-kit="remote-sessions" aria-label={t('remoteSessionsTitle')}>
      <button
        type="button"
        className={css.toggle}
        data-dev-kit="remote-sessions-toggle"
        aria-expanded={open}
        title={t('remoteSessionsHint')}
        onClick={toggle}
      >
        <span className={css.chevron} data-open={open || undefined} aria-hidden="true">
          ›
        </span>
        <span className={css.toggleLabel}>{t('remoteSessionsTitle')}</span>
        {totalSessions !== undefined && totalSessions > 0 ? <span className={css.count}>{totalSessions}</span> : null}
      </button>
      {open ? (
        <div className={css.panel} data-dev-kit="remote-sessions-panel">
          <div className={css.panelHeader}>
            <span className={css.hint}>{t('remoteSessionsHint')}</span>
            <button type="button" className={css.refreshButton} disabled={state.status === 'loading'} onClick={load}>
              {t('remoteSessionsRefresh')}
            </button>
          </div>
          {readyData === undefined ? (
            state.status === 'failed' ? (
              <div className={css.errorRow} role="alert">
                <span className={css.errorText}>{state.error}</span>
                <button type="button" className={css.refreshButton} onClick={load}>
                  {t('remoteSessionsRetry')}
                </button>
              </div>
            ) : (
              <p className={css.muted} role="status">
                {t('remoteSessionsLoading')}
              </p>
            )
          ) : !readyData.enabled ? (
            <p className={css.muted}>{t('remoteSessionsDisabled')}</p>
          ) : readyData.sharedId === null ? (
            <p className={css.muted}>{t('remoteSessionsNotShared')}</p>
          ) : readyData.nodes.length === 0 ? (
            <p className={css.muted}>{t('remoteSessionsNoNodes')}</p>
          ) : (
            <div className={css.nodes}>
              {readyData.nodes.map((node) => {
                const label = statusLabel(node, t)
                return (
                  <section className={css.node} key={node.id} data-remote-node={node.id}>
                    <header className={css.nodeHeader}>
                      <span
                        className={css.nodeDot}
                        data-status={node.status === 'online' && node.compatible ? 'online' : 'offline'}
                        aria-hidden="true"
                      />
                      <span className={css.nodeName} title={node.name}>
                        {node.name}
                      </span>
                      {label ? <span className={css.nodeStatus}>{label}</span> : null}
                    </header>
                    {node.error ? (
                      <p className={css.nodeNote} role="alert">
                        {t('remoteSessionsNodeError', { reason: node.error })}
                      </p>
                    ) : null}
                    {node.sessions.length === 0 ? (
                      <p className={css.muted}>{t('remoteSessionsEmpty')}</p>
                    ) : (
                      <ul className={css.sessions}>
                        {node.sessions.map((session) => (
                          <li
                            className={css.sessionRow}
                            key={session.sessionId}
                            data-dev-kit="remote-session-row"
                            data-session-id={session.sessionId}
                          >
                            <div className={css.sessionMain}>
                              <span className={css.sessionTitle} title={session.title || t('remoteSessionsUntitled')}>
                                {session.title || t('remoteSessionsUntitled')}
                              </span>
                              <span className={css.sessionMeta}>
                                {session.category?.name ?? t('remoteSessionsNoCategory')}
                                {' · '}
                                {formatUpdated(session.updatedAt)}
                                {!session.forkable ? ` · ${t('remoteSessionsNoTurn')}` : ''}
                              </span>
                            </div>
                            <button
                              type="button"
                              className={css.forkButton}
                              disabled={!session.forkable}
                              title={!session.forkable ? t('remoteSessionsNoTurn') : t('remoteSessionsForkToLocal')}
                              onClick={() => setSelected({ node, session, data: readyData })}
                            >
                              {t('remoteSessionsForkToLocal')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )
              })}
            </div>
          )}
        </div>
      ) : null}
      {selected ? (
        <RemoteForkDialog
          key={`${selected.node.id}:${selected.session.sessionId}`}
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          selected={selected}
          t={t}
          close={() => setSelected(undefined)}
          onForked={(sessionId) => {
            onRefreshLocal(workspaceId)
            onOpenSession(sessionId)
          }}
        />
      ) : null}
    </div>
  )
}

function RemoteForkDialog({
  workspaceId,
  workspaceName,
  selected,
  t,
  close,
  onForked,
}: {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly selected: SelectedRemote
  readonly t: OrganizationBodyProps['t']
  readonly close: () => void
  readonly onForked: (sessionId: string) => void
}) {
  const { node, session, data } = selected
  const idPrefix = React.useId()
  const sourcePresetId = session.agentPreset
  const localSourcePreset =
    sourcePresetId === null ? undefined : data.presets.presets.find((preset) => preset.id === sourcePresetId)
  const sourcePresetUsable =
    sourcePresetId === null ||
    (data.presets.available && localSourcePreset !== undefined && localSourcePreset.broken === undefined)
  const usablePresets = data.presets.presets.filter((preset) => preset.broken === undefined)
  const sourcePresetName =
    sourcePresetId === null ? t('remoteForkPresetDefault') : (localSourcePreset?.name ?? sourcePresetId)
  const matchingCategories =
    session.category === null
      ? []
      : data.categories.filter(
          (category) => category.name.trim().toLowerCase() === session.category?.name.trim().toLowerCase(),
        )
  const matchedCategory = matchingCategories.length === 1 ? matchingCategories[0] : undefined

  const [categoryMode, setCategoryMode] = React.useState<CategoryMode>(
    matchedCategory === undefined ? 'none' : 'existing',
  )
  const [categoryId, setCategoryId] = React.useState(matchedCategory?.id ?? '')
  const [createName, setCreateName] = React.useState(session.category?.name ?? '')
  const [presetMode, setPresetMode] = React.useState<PresetMode | undefined>(() => {
    if (sourcePresetId === null) return 'host-default'
    return sourcePresetUsable ? 'source' : undefined
  })
  const [presetId, setPresetId] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [result, setResult] = React.useState<ForkPullResult>()

  const errorLabel = (code: string): string => {
    switch (code) {
      case 'preset-unavailable':
        return t('remoteForkErrorPreset')
      case 'category-unavailable':
        return t('remoteForkErrorCategory')
      case 'fork-no-completed-turn':
        return t('remoteSessionsNoTurn')
      case 'node-offline':
        return t('remoteSessionsNodeOffline')
      case 'workspace-share-missing':
        return t('remoteSessionsNotShared')
      case 'disabled':
        return t('remoteSessionsDisabled')
      case 'peer-incompatible':
        return t('remoteSessionsNodeUnavailable')
      default:
        return code
    }
  }

  const categoryChoice: ForkPullCategoryChoice =
    categoryMode === 'existing' && categoryId !== ''
      ? { mode: 'existing', taskSetId: categoryId }
      : categoryMode === 'create' && createName.trim() !== ''
        ? { mode: 'create', name: createName.trim() }
        : { mode: 'none' }
  const presetChoice: ForkPullPresetChoice | undefined =
    presetMode === 'source'
      ? { mode: 'source' }
      : presetMode === 'host-default'
        ? { mode: 'host-default' }
        : presetMode === 'set' && presetId !== ''
          ? { mode: 'set', id: presetId }
          : undefined
  const valid =
    presetChoice !== undefined &&
    (categoryMode !== 'existing' || categoryId !== '') &&
    (categoryMode !== 'create' || createName.trim() !== '')

  const submit = async (): Promise<void> => {
    if (!valid || busy || presetChoice === undefined) return
    setBusy(true)
    setError(undefined)
    const outcome = await pullForkFromNode({
      workspaceId,
      sourceNode: node.id,
      sessionId: session.sessionId,
      ...(session.forkSeq === null ? {} : { atSeq: session.forkSeq }),
      category: categoryChoice,
      preset: presetChoice,
    })
    setBusy(false)
    if (!outcome.ok) {
      setError(errorLabel(outcome.error))
      return
    }
    setResult(outcome.result)
    onForked(outcome.result.targetSessionId)
  }

  const closeDialog = (): void => {
    if (!busy) close()
  }

  return (
    <Modal
      open
      onClose={closeDialog}
      closeLabel={t('close')}
      title={t('remoteForkTitle')}
      className={css.dialog}
      contentClassName={css.dialogContent}
      footer={
        result ? (
          <>
            <Button
              onClick={() => {
                onForked(result.targetSessionId)
                close()
              }}
            >
              {t('remoteForkOpen')}
            </Button>
            <Button variant="primary" onClick={closeDialog}>
              {t('remoteForkDone')}
            </Button>
          </>
        ) : (
          <>
            <Button disabled={busy} onClick={closeDialog}>
              {t('remoteForkCancel')}
            </Button>
            <Button variant="primary" disabled={busy || !valid} onClick={() => void submit()}>
              {busy ? t('remoteForkWorking') : t('remoteForkSubmit')}
            </Button>
          </>
        )
      }
    >
      <div className={css.dialogBody} data-dev-kit="remote-fork-dialog">
        {result ? (
          <div className={css.success} role="status">
            <h3 className={css.successTitle}>{t('remoteForkSuccessTitle')}</h3>
            <p className={css.successText}>
              {result.alreadyExisted === true
                ? t('remoteForkAlreadyExisted', { session: result.targetSessionId })
                : t('remoteForkSuccess', { session: result.targetSessionId, node: node.name })}
            </p>
            <dl className={css.facts}>
              <div className={css.fact}>
                <dt>{t('remoteForkWorkspace')}</dt>
                <dd>
                  <code title={result.cwd}>{result.cwd}</code>
                </dd>
              </div>
            </dl>
          </div>
        ) : (
          <>
            <p className={css.description}>{t('remoteForkDescription')}</p>
            <dl className={css.facts}>
              <div className={css.fact}>
                <dt>{t('remoteForkSourceNode')}</dt>
                <dd>{node.name}</dd>
              </div>
              <div className={css.fact}>
                <dt>{t('remoteForkSourceSession')}</dt>
                <dd>{session.title || t('remoteSessionsUntitled')}</dd>
              </div>
              <div className={css.fact}>
                <dt>{t('remoteForkSourceCategory')}</dt>
                <dd>{session.category?.name ?? t('remoteSessionsNoCategory')}</dd>
              </div>
              <div className={css.fact}>
                <dt>{t('remoteForkSourcePreset')}</dt>
                <dd>{sourcePresetName}</dd>
              </div>
              <div className={css.fact}>
                <dt>{t('remoteForkSourceModel')}</dt>
                <dd>
                  {session.route === null
                    ? t('remoteForkNoModel')
                    : `${session.route.provider} / ${session.route.model}`}
                </dd>
              </div>
            </dl>

            <fieldset className={css.fieldset}>
              <legend className={css.legend}>{t('remoteForkCategoryTitle')}</legend>
              {session.category !== null && matchedCategory === undefined ? (
                <p className={css.info}>{t('remoteForkCategoryNoMatch')}</p>
              ) : null}
              <label className={css.option}>
                <input
                  type="radio"
                  name={`${idPrefix}-category`}
                  checked={categoryMode === 'none'}
                  disabled={busy}
                  onChange={() => setCategoryMode('none')}
                />
                <span>{t('remoteForkCategoryNone')}</span>
              </label>
              <label className={css.option}>
                <input
                  type="radio"
                  name={`${idPrefix}-category`}
                  checked={categoryMode === 'existing'}
                  disabled={busy || data.categories.length === 0}
                  onChange={() => {
                    setCategoryMode('existing')
                    if (categoryId === '' && data.categories[0] !== undefined) setCategoryId(data.categories[0].id)
                  }}
                />
                <span>{t('remoteForkCategoryExisting')}</span>
              </label>
              {categoryMode === 'existing' ? (
                <select
                  className={css.select}
                  aria-label={t('remoteForkCategoryExistingPlaceholder')}
                  value={categoryId}
                  disabled={busy}
                  onChange={(event) => setCategoryId(event.target.value)}
                >
                  {categoryId === '' ? <option value="">{t('remoteForkCategoryExistingPlaceholder')}</option> : null}
                  {data.categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              ) : null}
              {session.category !== null ? (
                <label className={css.option}>
                  <input
                    type="radio"
                    name={`${idPrefix}-category`}
                    checked={categoryMode === 'create'}
                    disabled={busy}
                    onChange={() => setCategoryMode('create')}
                  />
                  <span>{t('remoteForkCategoryCreate', { name: session.category.name })}</span>
                </label>
              ) : null}
              {categoryMode === 'create' ? (
                <Input
                  className={css.textInput}
                  value={createName}
                  maxLength={80}
                  disabled={busy}
                  aria-label={t('remoteForkCategoryCreate', { name: createName || '…' })}
                  onChange={(event) => setCreateName(event.target.value)}
                />
              ) : null}
            </fieldset>

            <fieldset className={css.fieldset}>
              <legend className={css.legend}>{t('remoteForkPresetTitle')}</legend>
              {sourcePresetId !== null && !sourcePresetUsable ? (
                <p className={css.warning} role="alert">
                  {!data.presets.available ? t('remoteForkPresetUnavailable') : t('remoteForkPresetMissing')}
                </p>
              ) : null}
              {sourcePresetId !== null ? (
                <label className={css.option}>
                  <input
                    type="radio"
                    name={`${idPrefix}-preset`}
                    checked={presetMode === 'source'}
                    disabled={busy || !sourcePresetUsable}
                    onChange={() => setPresetMode('source')}
                  />
                  <span>
                    {t('remoteForkPresetSource', { name: sourcePresetName })}
                    {localSourcePreset?.broken !== undefined
                      ? ` — ${t('remoteForkPresetBroken', { reason: localSourcePreset.broken })}`
                      : ''}
                  </span>
                </label>
              ) : null}
              <label className={css.option}>
                <input
                  type="radio"
                  name={`${idPrefix}-preset`}
                  checked={presetMode === 'host-default'}
                  disabled={busy}
                  onChange={() => setPresetMode('host-default')}
                />
                <span>{t('remoteForkPresetHostDefault')}</span>
              </label>
              <label className={css.option}>
                <input
                  type="radio"
                  name={`${idPrefix}-preset`}
                  checked={presetMode === 'set'}
                  disabled={busy || !data.presets.available || usablePresets.length === 0}
                  onChange={() => {
                    setPresetMode('set')
                    if (presetId === '' && usablePresets[0] !== undefined) setPresetId(usablePresets[0].id)
                  }}
                />
                <span>{t('remoteForkPresetSet')}</span>
              </label>
              {presetMode === 'set' ? (
                <select
                  className={css.select}
                  aria-label={t('remoteForkPresetChoosePlaceholder')}
                  value={presetId}
                  disabled={busy}
                  onChange={(event) => setPresetId(event.target.value)}
                >
                  {presetId === '' ? <option value="">{t('remoteForkPresetChoosePlaceholder')}</option> : null}
                  {usablePresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name ?? preset.id}
                    </option>
                  ))}
                </select>
              ) : null}
            </fieldset>

            <section className={css.notes}>
              <h3 className={css.notesTitle}>{t('remoteForkPathTitle')}</h3>
              <p>{t('remoteForkPathDescription').replace('this node', workspaceName || 'this node')}</p>
              <p>{t('remoteForkModelNote')}</p>
              <p>{t('remoteForkNoticeNote')}</p>
            </section>

            {error ? (
              <p className={css.errorText} role="alert" data-dev-kit="remote-fork-error">
                {t('remoteForkError', { reason: error })}
              </p>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  )
}
