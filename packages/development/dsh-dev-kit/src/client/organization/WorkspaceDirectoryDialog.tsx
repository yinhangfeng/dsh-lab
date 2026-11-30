import * as React from 'react'
import {
  Button,
  Checkbox,
  IconChevronRightOutlineRegular,
  IconFolderCloseRegular,
  IconPlusOutlineRegular,
  Input,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { OrganizationBodyProps } from './contracts.ts'
import css from './workspace-directory.module.css'

/** Narrow public DirectoryListing shape; do not inherit any from an unavailable transitive declaration. */
export interface WorkspaceDirectoryListing {
  path: string
  home: string
  crumbs: { name: string; path: string; hidden: boolean }[]
  entries: { name: string; path: string; hidden: boolean }[]
  truncated: boolean
}

export interface WorkspaceDirectoryActions {
  open: (
    signal: AbortSignal,
  ) => Promise<{ kind: 'browse'; listing: WorkspaceDirectoryListing } | { kind: 'native'; path: string | null }>
  list: (path?: string, signal?: AbortSignal) => Promise<WorkspaceDirectoryListing>
  createDirectory: UiWorkspace['createDirectory']
  createWorkspace: (path: string) => Promise<void>
}

type Pending = 'open' | 'list' | 'mkdir' | 'create'
type DirectoryError = 'read' | 'mkdir' | 'create'
interface DialogState {
  listing: WorkspaceDirectoryListing | null
  path: string
  nativePath: string | null
  showHidden: boolean
  folderEditor: boolean
  folderName: string
  invalidName: boolean
  pending: Pending | null
  error: DirectoryError | null
}
interface Request {
  epoch: number
  controller: AbortController
  actions: WorkspaceDirectoryActions
}

/** Owned directory UI; the caller alone supplies the native/browse protocol and Host writes. */
export function WorkspaceDirectoryDialog({
  actions,
  onClose,
  t,
}: {
  actions: WorkspaceDirectoryActions
  onClose: () => void
  t: OrganizationBodyProps['t']
}) {
  const id = React.useId()
  const [state, setState] = React.useState<DialogState>({
    listing: null,
    path: '',
    nativePath: null,
    showHidden: false,
    folderEditor: false,
    folderName: '',
    invalidName: false,
    pending: 'open',
    error: null,
  })
  // Synchronous state and request seats reject duplicate clicks and handlers from an older render.
  const currentState = React.useRef(state)
  const lifetime = React.useRef({ live: false, epoch: 0, request: null as Request | null })
  const latest = React.useRef({ actions, onClose })
  latest.current = { actions, onClose }

  const update = (patch: Partial<DialogState>) => {
    const next = { ...currentState.current, ...patch }
    currentState.current = next
    setState(next)
  }
  const invalidate = () => {
    const owner = lifetime.current
    owner.live = false
    owner.epoch++
    const request = owner.request
    owner.request = null
    request?.controller.abort()
  }
  const close = () => {
    if (!lifetime.current.live) return
    invalidate()
    latest.current.onClose()
  }
  const isCurrent = (request: Request) => {
    const owner = lifetime.current
    return (
      owner.live && owner.epoch === request.epoch && owner.request === request && !request.controller.signal.aborted
    )
  }
  const begin = (pending: Pending): Request | null => {
    const owner = lifetime.current
    if (!owner.live || owner.request) return null
    const request: Request = {
      epoch: ++owner.epoch,
      controller: new AbortController(),
      actions: latest.current.actions,
    }
    owner.request = request
    update({ pending, error: null })
    return request
  }
  const finish = (request: Request) => {
    if (!isCurrent(request)) return
    lifetime.current.request = null
    update({ pending: null })
  }
  const showListing = (listing: WorkspaceDirectoryListing) => {
    update({ listing, path: listing.path, nativePath: null, folderEditor: false, folderName: '', invalidName: false })
  }
  const adopt = async (request: Request, path: string) => {
    // Native results, mkdir results and reads must pass the fence before any Workspace write.
    if (!isCurrent(request)) return
    update({ pending: 'create', error: null })
    try {
      await request.actions.createWorkspace(path)
      if (isCurrent(request)) close()
    } catch {
      if (isCurrent(request)) update({ error: 'create' })
    }
    // createWorkspace has no cancellation/rollback contract. Closing only withdraws owned follow-up UI.
  }
  const open = async () => {
    const request = begin('open')
    if (!request) return
    update({ listing: null, path: '', nativePath: null, folderEditor: false, folderName: '', invalidName: false })
    try {
      const result = await request.actions.open(request.controller.signal)
      if (!isCurrent(request)) return
      if (result.kind === 'browse') showListing(result.listing)
      else if (result.path === null) close()
      else {
        update({ nativePath: result.path })
        await adopt(request, result.path)
      }
    } catch {
      if (isCurrent(request)) update({ error: 'read' })
    } finally {
      finish(request)
    }
  }

  React.useEffect(() => {
    lifetime.current.live = true
    void open()
    // A StrictMode replay gets a new epoch; the first open cannot adopt into the replayed lifetime.
    return invalidate
  }, [])

  const browse = async (path?: string) => {
    const request = begin('list')
    if (!request) return
    update({ path: path ?? '', folderEditor: false, folderName: '', invalidName: false })
    try {
      const listing = await request.actions.list(path, request.controller.signal)
      if (isCurrent(request)) showListing(listing)
    } catch {
      if (isCurrent(request)) update({ error: 'read' })
    } finally {
      finish(request)
    }
  }
  const directoryReady = (snapshot: DialogState) =>
    snapshot.listing !== null && snapshot.path === snapshot.listing.path && snapshot.error !== 'read'
  const listingUsable = (snapshot: DialogState) => directoryReady(snapshot) && snapshot.error !== 'mkdir'
  const openSelected = async () => {
    const snapshot = currentState.current
    if (!listingUsable(snapshot) || snapshot.folderEditor || !snapshot.listing) return
    const request = begin('create')
    if (!request) return
    try {
      // A failed registration is retryable, but a failed read or a different path draft never is.
      await adopt(request, snapshot.listing.path)
    } finally {
      finish(request)
    }
  }
  const createFolder = async () => {
    const snapshot = currentState.current
    // A mkdir failure keeps the successfully read parent usable for a same-name or edited-name retry.
    if (!snapshot.folderEditor || !directoryReady(snapshot) || !snapshot.listing || lifetime.current.request) return
    const name = snapshot.folderName.trim()
    if (name === '' || name === '.' || name === '..' || /[/\\]/.test(name)) {
      if (lifetime.current.live) update({ invalidName: true })
      return
    }
    const request = begin('mkdir')
    if (!request) return
    try {
      const path = await request.actions.createDirectory(snapshot.listing.path, name)
      if (!isCurrent(request)) return
      update({ pending: 'list', path, folderEditor: false, folderName: '', invalidName: false })
      try {
        const listing = await request.actions.list(path, request.controller.signal)
        if (isCurrent(request)) showListing(listing)
      } catch {
        if (isCurrent(request)) update({ error: 'read' })
      }
    } catch {
      if (isCurrent(request)) update({ error: 'mkdir' })
    } finally {
      finish(request)
    }
  }
  const edit = (patch: Partial<DialogState>) => {
    if (lifetime.current.live && !lifetime.current.request) update(patch)
  }
  const busy = state.pending !== null
  const usable = listingUsable(state)
  const entries = state.listing?.entries.filter((entry) => state.showHidden || !entry.hidden) ?? []
  const errorKey =
    state.error === 'read'
      ? 'workspaceDirectoryReadFailed'
      : state.error === 'mkdir'
        ? 'workspaceDirectoryCreateFolderFailed'
        : 'addWorkspaceFailed'

  return (
    <Modal
      open
      title={t('workspaceDirectoryTitle')}
      closeLabel={t('cancel')}
      onClose={close}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <div className={css.footer}>
          <Button onClick={close}>{t('cancel')}</Button>
          {state.error && (
            <Button variant="outline" disabled={busy} onClick={() => void open()}>
              {t('workspaceDirectoryRetry')}
            </Button>
          )}
          {state.listing && (
            <Button
              variant="primary"
              disabled={busy || !usable || state.folderEditor}
              onClick={() => void openSelected()}
            >
              {t('workspaceDirectoryOpen')}
            </Button>
          )}
        </div>
      }
    >
      <div className={css.body} aria-busy={busy}>
        {state.listing && (
          <>
            <form
              className={css.pathField}
              onSubmit={(event) => {
                event.preventDefault()
                void browse(currentState.current.path || undefined)
              }}
            >
              <label className={css.label} htmlFor={`${id}-path`}>
                {t('workspaceDirectoryPath')}
              </label>
              <div className={css.inputRow}>
                <Input
                  id={`${id}-path`}
                  className={css.pathInput}
                  data-modal-autofocus
                  value={state.path}
                  disabled={busy}
                  title={state.path}
                  onChange={(event) => edit({ path: event.currentTarget.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
                  }}
                />
                <Button type="submit" variant="outline" disabled={busy}>
                  {t('workspaceDirectoryBrowse')}
                </Button>
              </div>
            </form>
            <nav aria-label={t('workspaceDirectoryPath')}>
              <ol className={css.crumbs}>
                {state.listing.crumbs.map((crumb, index) => (
                  <li key={crumb.path} className={css.crumb}>
                    <Button
                      size="sm"
                      className={css.crumbButton}
                      title={crumb.path}
                      aria-current={crumb.path === state.listing?.path ? 'location' : undefined}
                      disabled={busy}
                      onClick={() => void browse(crumb.path)}
                    >
                      <span className={css.ellipsis}>{crumb.name}</span>
                    </Button>
                    {index < state.listing!.crumbs.length - 1 && (
                      <IconChevronRightOutlineRegular size={14} className={css.separator} />
                    )}
                  </li>
                ))}
              </ol>
            </nav>
            <div className={css.toolbar}>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void browse(currentState.current.listing?.home)}
              >
                {t('workspaceDirectoryHome')}
              </Button>
              <Button
                size="sm"
                icon={<IconPlusOutlineRegular size={16} />}
                disabled={busy || !usable || state.folderEditor}
                onClick={() => edit({ folderEditor: true, folderName: '', invalidName: false })}
              >
                {t('workspaceDirectoryNewFolder')}
              </Button>
              <Checkbox
                className={css.hiddenControl}
                checked={state.showHidden}
                disabled={busy}
                label={t('workspaceDirectoryShowHidden')}
                onChange={(showHidden) => edit({ showHidden })}
              />
            </div>
            {state.folderEditor && (
              <form
                className={css.folderField}
                onSubmit={(event) => {
                  event.preventDefault()
                  void createFolder()
                }}
              >
                <label className={css.label} htmlFor={`${id}-folder`}>
                  {t('workspaceDirectoryFolderName')}
                </label>
                <div className={css.inputRow}>
                  <Input
                    id={`${id}-folder`}
                    className={css.pathInput}
                    value={state.folderName}
                    disabled={busy}
                    aria-invalid={state.invalidName}
                    aria-describedby={state.invalidName ? `${id}-invalid-name` : undefined}
                    onChange={(event) => edit({ folderName: event.currentTarget.value, invalidName: false })}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
                    }}
                  />
                  <Button type="submit" variant="outline" disabled={busy || !directoryReady(state)}>
                    {t('workspaceDirectoryCreateFolder')}
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => edit({ folderEditor: false, folderName: '', invalidName: false })}
                  >
                    {t('cancel')}
                  </Button>
                </div>
                {state.invalidName && (
                  <p id={`${id}-invalid-name`} className={css.error} role="alert">
                    {t('workspaceDirectoryInvalidName')}
                  </p>
                )}
              </form>
            )}
            <ul className={css.entries} aria-label={t('workspaceDirectoryBrowse')}>
              {entries.map((entry) => (
                <li key={entry.path}>
                  <Button
                    className={css.entry}
                    icon={<IconFolderCloseRegular size={16} />}
                    title={entry.path}
                    disabled={busy}
                    onClick={() => void browse(entry.path)}
                  >
                    <span className={css.entryName}>{entry.name}</span>
                    <IconChevronRightOutlineRegular size={16} className={css.separator} />
                  </Button>
                </li>
              ))}
              {entries.length === 0 && !busy && !state.error && (
                <li className={css.empty}>{t('workspaceDirectoryEmpty')}</li>
              )}
            </ul>
            {state.listing.truncated && <p className={css.hint}>{t('workspaceDirectoryTruncated')}</p>}
          </>
        )}
        {state.nativePath && (
          <p className={css.nativePath} title={state.nativePath}>
            {state.nativePath}
          </p>
        )}
        {busy && (
          <p className={css.hint} role="status">
            {t(state.pending === 'create' || state.pending === 'mkdir' ? 'busy' : 'workspaceDirectoryLoading')}
          </p>
        )}
        {state.error && (
          <p className={css.error} role="alert">
            {t(errorKey)}
          </p>
        )}
      </div>
    </Modal>
  )
}
