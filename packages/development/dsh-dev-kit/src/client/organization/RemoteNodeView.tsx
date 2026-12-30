import * as React from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBodyProps } from './contracts.ts'
import { fetchRemoteNodeWorkspaces, pullForkFromNode } from '../network-model.ts'
import { browserStorage } from '../sidebar-default.ts'
import { GroupHeader } from './GroupHeader.tsx'
import { WorkspaceHeader } from './WorkspaceHeader.tsx'
import {
  readOrganizationFolds,
  updateOrganizationFolds,
  withCategoryFolded,
  withWorkspaceExpanded,
} from './fold-preference.ts'
import type {
  ForkPresetRoster,
  ForkPullCategoryChoice,
  ForkPullPresetChoice,
  ForkPullResult,
  NetworkRemoteNodeWorkspace,
  NetworkRemoteNodeWorkspaces,
  NetworkRemoteSessionCategory,
  NetworkRemoteSessionSummary,
} from '../../network/types.js'
import css from './remote-node.module.css'
import orgCss from './organization.module.css'

export interface RemoteScopeSelection {
  readonly id: string
  readonly name: string
}

interface SelectedRemote {
  readonly node: RemoteScopeSelection
  readonly workspaceId: string
  readonly session: NetworkRemoteSessionSummary
  readonly categories: readonly NetworkRemoteSessionCategory[]
  readonly presets: ForkPresetRoster
}

type NodeState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: NetworkRemoteNodeWorkspaces }
  | { readonly status: 'failed'; readonly error: string }

type CategoryMode = 'none' | 'existing' | 'create'
type PresetMode = 'source' | 'host-default' | 'set'

interface RemoteGroup {
  readonly key: string
  readonly name: string
  readonly sessions: NetworkRemoteSessionSummary[]
}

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

function workspaceErrorLabel(code: string, t: OrganizationBodyProps['t']): string {
  switch (code) {
    case 'disabled':
      return t('remoteSessionsDisabled')
    case 'node-offline':
      return t('remoteSessionsNodeOffline')
    case 'peer-incompatible':
      return t('remoteSessionsNodeUnavailable')
    case 'invalid-response':
      return t('remoteSessionsNodeError', { reason: code })
    default:
      return t('remoteSessionsNodeError', { reason: code })
  }
}

function groupRemoteSessions(
  sessions: readonly NetworkRemoteSessionSummary[],
  t: OrganizationBodyProps['t'],
): RemoteGroup[] {
  const groups = new Map<string, RemoteGroup>()
  for (const session of sessions) {
    const key = session.category === null ? 'none' : `id:${session.category.id}`
    const name = session.category?.name ?? t('remoteSessionsNoCategory')
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, name, sessions: [] }
      groups.set(key, group)
    }
    group.sessions.push(session)
  }
  return [...groups.values()].sort((left, right) => {
    if (left.key === 'none' || right.key === 'none') return left.key === 'none' ? 1 : -1
    return left.name.localeCompare(right.name) || left.key.localeCompare(right.key)
  })
}

export function RemoteNodeView({
  node,
  query,
  onOpenSession,
  onRefreshLocal,
  t,
}: {
  readonly node: RemoteScopeSelection
  readonly query: string
  readonly onOpenSession: (sessionId: string) => void
  readonly onRefreshLocal: (workspaceId: string) => void
  readonly t: OrganizationBodyProps['t']
}) {
  const [state, setState] = React.useState<NodeState>({ status: 'loading' })
  const [selected, setSelected] = React.useState<SelectedRemote>()
  const requestRef = React.useRef<AbortController>()

  const load = React.useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setState({ status: 'loading' })
    void fetchRemoteNodeWorkspaces(node.id, controller.signal).then((outcome) => {
      if (controller.signal.aborted) return
      if (outcome.ok) setState({ status: 'ready', data: outcome.data })
      else setState({ status: 'failed', error: outcome.error })
    })
  }, [node.id])

  React.useEffect(() => {
    load()
    return () => requestRef.current?.abort()
  }, [load])

  const readyData = state.status === 'ready' ? state.data : undefined
  const displayName = readyData?.node.name ?? node.name

  return (
    <div className={css.view} data-dev-kit="remote-node-view" data-remote-node={node.id}>
      {state.status === 'loading' ? (
        <p className={css.muted} role="status">
          {t('remoteNodeLoading', { node: displayName })}
        </p>
      ) : state.status === 'failed' ? (
        <div className={css.errorRow} role="alert">
          <span className={css.errorText}>{workspaceErrorLabel(state.error, t)}</span>
          <button type="button" className={css.refreshButton} onClick={load}>
            {t('remoteSessionsRetry')}
          </button>
        </div>
      ) : readyData === undefined ? null : !readyData.enabled ? (
        <p className={css.muted}>{t('remoteSessionsDisabled')}</p>
      ) : !readyData.node.compatible ? (
        <p className={css.muted}>{t('remoteSessionsNodeUnavailable')}</p>
      ) : readyData.node.status !== 'online' ? (
        <p className={css.muted} role="status">
          {readyData.node.status === 'unconfigured' ? t('remoteScopeUnconfigured') : t('remoteSessionsNodeOffline')}
        </p>
      ) : readyData.workspaces.length === 0 ? (
        <p className={css.muted}>{t('remoteNodeNoWorkspaces', { node: displayName })}</p>
      ) : (
        readyData.workspaces.map((workspace) => (
          <RemoteWorkspace
            key={workspace.workspaceId}
            nodeId={readyData.node.id}
            workspace={workspace}
            query={query}
            t={t}
            onFork={(session) =>
              setSelected({
                node: { id: readyData.node.id, name: readyData.node.name },
                workspaceId: workspace.workspaceId,
                session,
                categories: workspace.categories,
                presets: readyData.presets,
              })
            }
          />
        ))
      )}
      {selected ? (
        <RemoteForkDialog
          key={`${selected.node.id}:${selected.workspaceId}:${selected.session.sessionId}`}
          workspaceId={selected.workspaceId}
          selected={selected}
          t={t}
          close={() => setSelected(undefined)}
          onForked={(sessionId) => {
            onRefreshLocal(selected.workspaceId)
            onOpenSession(sessionId)
          }}
        />
      ) : null}
    </div>
  )
}

function RemoteWorkspace({
  nodeId,
  workspace,
  query,
  onFork,
  t,
}: {
  readonly nodeId: string
  readonly workspace: NetworkRemoteNodeWorkspace
  readonly query: string
  readonly onFork: (session: NetworkRemoteSessionSummary) => void
  readonly t: OrganizationBodyProps['t']
}) {
  const needle = query.trim().toLocaleLowerCase()
  const sessions = React.useMemo(() => {
    if (needle === '') return workspace.sessions
    return workspace.sessions.filter((session) =>
      (session.title || t('remoteSessionsUntitled')).toLocaleLowerCase().includes(needle),
    )
  }, [workspace.sessions, needle, t])
  const groups = React.useMemo(() => groupRemoteSessions(sessions, t), [sessions, t])
  const headerTitle = workspace.title || workspace.sharedId
  // Share the local browser fold record, namespaced per peer/workspace/group so switching
  // nodes never collides with the local list or another peer's same-named workspace.
  const workspaceFoldKey = `remote:${nodeId}:workspace:${workspace.workspaceId}`
  const categoryFoldPrefix = `remote:${nodeId}:category:${workspace.workspaceId}:`
  const initialFolds = React.useRef(readOrganizationFolds(browserStorage()))
  const [expanded, setExpanded] = React.useState(() => initialFolds.current.workspaces[workspaceFoldKey] ?? true)
  const [foldedGroups, setFoldedGroups] = React.useState<ReadonlySet<string>>(
    () =>
      new Set(
        Object.entries(initialFolds.current.categories)
          .filter(([key, folded]) => folded && key.startsWith(categoryFoldPrefix))
          .map(([key]) => key.slice(categoryFoldPrefix.length)),
      ),
  )
  const workspaceContentId = React.useId()
  const toggleWorkspace = (): void => {
    const next = !expanded
    setExpanded(next)
    updateOrganizationFolds((folds) => withWorkspaceExpanded(folds, workspaceFoldKey, next), browserStorage())
  }
  const toggleGroup = (key: string): void => {
    const folded = foldedGroups.has(key)
    const next = !folded
    setFoldedGroups((previous) => {
      const updated = new Set(previous)
      if (next) updated.add(key)
      else updated.delete(key)
      return updated
    })
    updateOrganizationFolds((folds) => withCategoryFolded(folds, `${categoryFoldPrefix}${key}`, next), browserStorage())
  }
  return (
    <section className={css.workspace} data-remote-workspace={workspace.sharedId}>
      <WorkspaceHeader
        name={headerTitle}
        workspaceKey={workspace.workspaceId}
        contentId={workspaceContentId}
        expanded={expanded}
        classificationEnabled={false}
        counts={{ attention: 0, running: 0, total: sessions.length }}
        countsMode="total"
        readOnly
        onToggle={toggleWorkspace}
        onClassificationChange={() => {}}
        active={false}
        canConfigure={false}
        configurable
        classificationConfigurable={false}
        labels={{
          expand: t('expandWorkspace', { name: headerTitle }),
          collapse: t('collapseWorkspace', { name: headerTitle }),
          menu: t('workspaceMenu', { name: headerTitle }),
          newSession: t('newSession'),
          newCategory: t('create'),
          organize: t('organizeUncategorized'),
          classificationOn: t('enableClassification', { name: headerTitle }),
          classificationOff: t('disableClassification', { name: headerTitle }),
          countsDescription: t('remoteNodeSessionCount', { n: sessions.length }),
          editDefaults: t('editWorkspace'),
        }}
      />
      {expanded && (
        <div id={workspaceContentId}>
          {workspace.error !== undefined ? (
            <p className={css.workspaceError} role="alert">
              {workspaceErrorLabel(workspace.error, t)}
            </p>
          ) : sessions.length === 0 ? (
            <p className={css.workspaceEmpty}>{needle !== '' ? t('noMatch') : t('remoteSessionsEmpty')}</p>
          ) : (
            groups.map((group, index) => {
              const folded = foldedGroups.has(group.key)
              const groupContentId = `${workspaceContentId}-group-${index}`
              return (
                <section key={group.key} data-remote-group={group.key}>
                  <GroupHeader
                    name={group.name}
                    expanded={!folded}
                    contentId={groupContentId}
                    groupKey={group.key}
                    counts={{ attention: 0, running: 0, total: group.sessions.length }}
                    countsMode="total"
                    countsDescription={t('remoteNodeSessionCount', { n: group.sessions.length })}
                    enabled
                    disabled={false}
                    canMoveEarlier={false}
                    canMoveLater={false}
                    draggable={false}
                    t={t}
                    onToggle={() => toggleGroup(group.key)}
                    onReorder={() => {}}
                    onDragOver={() => {}}
                    onDrop={() => {}}
                  />
                  {!folded && (
                    <ul id={groupContentId} className={orgCss.rows} aria-label={group.name}>
                      {group.sessions.map((session) => {
                        const title = session.title || t('remoteSessionsUntitled')
                        const updated = formatUpdated(session.updatedAt)
                        const meta = `${t('remoteSessionsUpdated', { time: updated })}${
                          session.forkable ? '' : ` · ${t('remoteSessionsNoTurn')}`
                        }`
                        return (
                          <li
                            key={session.sessionId}
                            className={orgCss.rowItem}
                            data-dev-kit="remote-session-row"
                            data-session-id={session.sessionId}
                          >
                            <div className={css.sessionRow} data-forkable={session.forkable ? '' : undefined}>
                              <span className={css.slot} aria-hidden="true">
                                <span className={css.dot} />
                              </span>
                              <span className={css.sessionTitle} title={title}>
                                {title}
                              </span>
                              <span className={css.sessionMeta} title={meta}>
                                {meta}
                              </span>
                              <button
                                type="button"
                                className={css.forkButton}
                                disabled={!session.forkable}
                                title={!session.forkable ? t('remoteSessionsNoTurn') : t('remoteSessionsForkToLocal')}
                                onClick={() => onFork(session)}
                              >
                                {t('remoteSessionsForkToLocal')}
                              </button>
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </section>
              )
            })
          )}
        </div>
      )}
    </section>
  )
}

function RemoteForkDialog({
  workspaceId,
  selected,
  t,
  close,
  onForked,
}: {
  readonly workspaceId: string
  readonly selected: SelectedRemote
  readonly t: OrganizationBodyProps['t']
  readonly close: () => void
  readonly onForked: (sessionId: string) => void
}) {
  const { node, session, categories, presets } = selected
  const idPrefix = React.useId()
  const sourcePresetId = session.agentPreset
  const localSourcePreset =
    sourcePresetId === null ? undefined : presets.presets.find((preset) => preset.id === sourcePresetId)
  const sourcePresetUsable =
    sourcePresetId === null ||
    (presets.available && localSourcePreset !== undefined && localSourcePreset.broken === undefined)
  const usablePresets = presets.presets.filter((preset) => preset.broken === undefined)
  const sourcePresetName =
    sourcePresetId === null ? t('remoteForkPresetDefault') : (localSourcePreset?.name ?? sourcePresetId)
  const matchingCategories =
    session.category === null
      ? []
      : categories.filter(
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
                  disabled={busy || categories.length === 0}
                  onChange={() => {
                    setCategoryMode('existing')
                    if (categoryId === '' && categories[0] !== undefined) setCategoryId(categories[0].id)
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
                  {categories.map((category) => (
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
                  {!presets.available ? t('remoteForkPresetUnavailable') : t('remoteForkPresetMissing')}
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
                  disabled={busy || !presets.available || usablePresets.length === 0}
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
              <p>{t('remoteForkPathDescription')}</p>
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
