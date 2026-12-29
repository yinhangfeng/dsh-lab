/**
 * The Agent file tree tab body.
 *
 * The tree itself is better-sidebar's explorer (vendored under `upstream/`, see
 * `scripts/sync-better-sidebar-tree.mjs`). This module is only the caller it
 * expects: expansion comes from the host's per-session set, opening a file goes
 * through the sidebar's editor tab, and the row filter is ours.
 */
import * as React from 'react'
import { element as h } from '../element.ts'
import type { Translate } from '../locale.ts'
import { Button, IconClockOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { VscSparkleCompact } from 'react-icons/vsc'
import { IconButton } from './upstream/client/ui/index.ts'
import { setTreeFilterEnabled, useTreeFilterEnabled } from './filter-pref.ts'
import { agentRowFilter } from './filter.ts'
import { agentMarkerLabel, pathKey, relativeWorkspacePath } from '../directory-model.ts'
import type { ClientSnapshot } from '../directory-types.ts'
import { validSnapshot } from '../directory-validation.ts'
import { treeSnapshotData, type TreeSnapshotData } from './snapshot.ts'
import { gitIndicators } from '../markers.ts'
import css from './agent-tree.module.css'
import explorerCss from './upstream/client/explorer/explorer.module.css'
import { TreePanel } from './upstream/client/explorer/tree-panel.tsx'
import { createOpenInApp } from './upstream/client/explorer/open-in-app.ts'
import {
  openWithSshActive,
  openWithUrl,
  parseOpenWithConfig,
  resolveOpenWithTargets,
} from './upstream/client/explorer/open-with.ts'
import { updatePluginSettings } from './upstream/client/shell/plugin-settings.ts'
import { api } from './upstream/client/shell/api.ts'
import { hostUrl } from '../directory-store.ts'
import type { RpxDirectoryView, RpxView, RpxViewOptions } from './rpx-summary.ts'
import { EMPTY_RPX, RpxBadge, rpxScopeKey, useRpxView } from './rpx-controls.tsx'

/**
 * The slice of better-sidebar's store this body reads.
 *
 * Prefs live on that store, so reading them here is what makes the explorer's
 * own configuration (exclude patterns, custom external editors, the pinned
 * target list) apply to our tab instead of silently not applying.
 */
/** What a checkout row shows: the branch it sits on and its Git state. */
export interface CheckoutMeta {
  path: string
  repo: string
  branch: string | null
  status: unknown
}

export interface SidebarPrefsSource {
  updatePluginSettings?: (
    id: string,
    updater: (blob: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<void>
  subscribe(listener: () => void): () => void
  getSnapshot(): {
    prefs: {
      explorerExclude: readonly string[]
      pluginSettings: Record<string, { openWith?: unknown; openWithPluginTargets?: boolean } | undefined>
    }
  }
}

export interface AgentTreeScope {
  sessionId: string
  cwd?: string | undefined
}

/** Optional read-only directory choice; selection never navigates or changes a Session cwd. */
export interface DirectoryPicker {
  selectedPath?: string | undefined
  onSelect(path: string): void
}

/** The subset of the host's `TabComponentProps` this body reads. */
export interface AgentTreeBodyProps {
  scope: AgentTreeScope
  tab?: { visible?: boolean } | undefined
  visible?: boolean | undefined
  expanded?: string[] | undefined
  revealed?: string[] | undefined
  onToggleDir?: ((path: string) => void) | undefined
  onReferenceFile?: ((path: string, isDir: boolean) => void) | undefined
  /** Optional handoff owned only by this Modal instance, never the desktop tab. */
  navigation?: import('../tree-action-navigation.ts').TreeActionNavigation
  /** Open one file in the sidebar's editor tab. */
  openFile: (path: string) => void
  /** better-sidebar's store: its prefs (exclude list, open-with) live here. */
  sidebarStore: SidebarPrefsSource
  /** The cordis context the open-in-app adapter is built from. */
  ctx: unknown
  /** better-sidebar's registry: file icons and the actions we register. */
  service?: unknown
  t: Translate
  directoryPicker?: DirectoryPicker | undefined
  filterOverride?: boolean
  onFilterChange?: (enabled: boolean) => void
  checkouts?: CheckoutMeta[]
  recentPath?: string
  directoryData?: TreeSnapshotData
  onRetryDirectories?: (() => void) | undefined
  bodyNotice?: React.ReactNode
  /** 可由外层视图共享只读摘要，避免重复请求。 */
  rpxView?: RpxView
  rpxOptions?: RpxViewOptions | undefined
  onRetryRpx?: () => void
  /** Open the RPX sidebar tab for these directories instead of a modal. */
  onOpenRpxTab?: ((sessionId: string, directories: RpxDirectoryView[]) => void) | undefined
}

const noop = (): void => {}

/** How many times a still-initializing snapshot is re-read before giving up. */
const INITIALIZING_ATTEMPTS = 20

/** Raised when the route answered "still building the snapshot"; the caller retries. */
class SnapshotInitializing extends Error {
  /** Seconds the route asked the caller to wait before asking again. */
  readonly retryAfterMs: number
  constructor(retryAfterMs: number) {
    super('directories initializing')
    this.retryAfterMs = retryAfterMs
  }
}

/** One read of the session's snapshot, reduced to its present checkouts. */
async function readCheckouts(sessionId: string, signal: AbortSignal, demandGit: boolean): Promise<TreeSnapshotData> {
  const url = new URL(hostUrl('dev-kit/api/directories'))
  url.searchParams.set('sessionId', sessionId)
  if (demandGit) url.searchParams.set('git', '1')
  const response = await fetch(url.href, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    // The route builds a Session's snapshot on first demand and says so with
    // `X-DevKit-State: initializing` plus `Retry-After`. Failing here left the tab
    // permanently empty for a Session that was simply not indexed yet, because
    // nothing re-read the route until the user pressed retry or reopened the tab.
    if (response.status === 503 && response.headers.get('X-DevKit-State') === 'initializing') {
      const seconds = Number(response.headers.get('Retry-After') ?? '1')
      throw new SnapshotInitializing(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000)
    }
    throw new Error(`directories ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!validSnapshot(body, sessionId)) throw new Error('directories invalid')
  return treeSnapshotData(sessionId, body as ClientSnapshot, 'ready')
}

/**
 * The checkout set the filter keeps, re-read when the tab becomes visible.
 *
 * This bundle is loaded on demand and shares no module state with the always-on
 * client, so it reads the same route the directory menu reads instead of trying
 * to reach that client's store. One request per activation, none while hidden.
 */
function useAgentCheckouts(sessionId: string, visible: boolean, attempt: number): TreeSnapshotData {
  const empty: TreeSnapshotData = { sessionId, status: 'loading', workspaceRoot: null, checkouts: [] }
  const [roots, setRoots] = React.useState<TreeSnapshotData>(empty)
  React.useEffect(() => {
    if (!visible) return
    setRoots({ sessionId, status: 'loading', workspaceRoot: null, checkouts: [] })
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    // An initializing snapshot keeps the tab in `loading` and re-reads after the
    // delay the route named, so a first look at a fresh Session converges instead
    // of needing a manual retry. Bounded so a stuck snapshot still surfaces.
    let remaining = INITIALIZING_ATTEMPTS
    const read = (): void => {
      // Activation reuses the Host's cached reading; only an explicit retry demands Git.
      void readCheckouts(sessionId, controller.signal, attempt > 0)
        .then((data) => {
          if (!controller.signal.aborted) setRoots(data)
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          if (error instanceof SnapshotInitializing && remaining > 0) {
            remaining -= 1
            timer = setTimeout(read, error.retryAfterMs)
            return
          }
          setRoots({ sessionId, status: 'failed', workspaceRoot: null, checkouts: [] })
        })
    }
    read()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId, visible, attempt])
  return roots.sessionId === sessionId ? roots : empty
}

/**
 * Keep a row when it is one of the Agent's checkouts, inside one, or an
 * ancestor of one — ancestors must stay so the checkout remains reachable.
 * Files follow their directory, which is already filtered.
 *
 * Empty and unread snapshots fail closed; the toolbar remains usable.
 */
export function AgentTreeBody(props: AgentTreeBodyProps): React.ReactElement {
  const { scope, openFile, t, sidebarStore, service } = props
  const visible = props.visible !== false && props.tab?.visible !== false
  // Mirror how the built-in explorer reads its configuration: same store, same
  // fields. Anything configured there (exclude patterns, a custom external
  // editor, the pinned target list) therefore applies to this tab as well.
  const readPrefs = React.useCallback(() => sidebarStore.getSnapshot().prefs, [sidebarStore])
  const prefs = React.useSyncExternalStore(
    React.useCallback((listener: () => void) => sidebarStore.subscribe(listener), [sidebarStore]),
    readPrefs,
    readPrefs,
  )
  const exclude = prefs.explorerExclude
  const editorBlob = prefs.pluginSettings['editor']
  const openWithTargets = React.useMemo(
    () => resolveOpenWithTargets(parseOpenWithConfig(editorBlob?.openWith)),
    [editorBlob],
  )
  const openWithConfig = React.useMemo(() => parseOpenWithConfig(editorBlob?.openWith), [editorBlob])
  // The row menu renders its "open in app" section only when BOTH the targets and
  // a handler are present (FileTree:1715) — passing the list alone left the entry
  // missing, which is why the menu had no such row.
  const onOpenWith = React.useCallback(
    (targetId: string, absolute: string): Promise<boolean> => {
      const target = openWithTargets.find((item) => item.id === targetId)
      if (target === undefined) return Promise.resolve(false)
      const pending =
        target.kind === 'reveal'
          ? api.openExternal({ action: 'reveal', path: absolute })
          : (() => {
              const url = openWithUrl(target, absolute, openWithConfig)
              return url === undefined ? Promise.reject(new Error('no-url')) : api.openExternal({ action: 'url', url })
            })()
      return Promise.resolve(pending).then(
        () => true,
        () => false,
      )
    },
    [openWithTargets, openWithConfig],
  )
  const active = React.useRef(true)
  React.useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const [pinError, setPinError] = React.useState(false)
  const onToggleOpenWithPin = React.useCallback(
    (targetId: string): void => {
      const updater = (blob: Record<string, unknown>) => {
        const config = parseOpenWithConfig(blob.openWith)
        const pinned = config.pinned.includes(targetId)
          ? config.pinned.filter((id) => id !== targetId)
          : [...config.pinned, targetId]
        return { ...blob, openWith: { ...config, pinned } }
      }
      if (sidebarStore.updatePluginSettings)
        void sidebarStore.updatePluginSettings('editor', updater).catch(() => {
          if (active.current) setPinError(true)
        })
      else updatePluginSettings(sidebarStore as never, 'editor', updater)
    },
    [sidebarStore],
  )
  // The adapter caches its availability for the life of the instance, so a probe
  // that runs before the remote session answers leaves "open in app" hidden
  // forever. Rebuild it while the answer is still negative.
  const [appAttempt, setAppAttempt] = React.useState(0)
  const openInApp = React.useMemo(
    () => (props.directoryPicker ? undefined : createOpenInApp(props.ctx as never)),
    [props.ctx, appAttempt, props.directoryPicker !== undefined],
  )
  React.useEffect(() => {
    if (!visible || openInApp === undefined || appAttempt >= 3) return
    let alive = true
    const timer = setTimeout(() => {
      void openInApp.probe().then((ok) => {
        if (alive && !ok) setAppAttempt((attempt) => attempt + 1)
      })
    }, 1200)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [openInApp, appAttempt, visible])
  const [attempt, setAttempt] = React.useState(0)
  const read = useAgentCheckouts(
    scope.sessionId,
    visible && props.directoryData === undefined && props.checkouts === undefined,
    attempt,
  )
  const supplied = props.directoryData
  const data: TreeSnapshotData = supplied
    ? supplied.sessionId === scope.sessionId
      ? supplied
      : { sessionId: scope.sessionId, status: 'loading' as const, workspaceRoot: null, checkouts: [] }
    : props.checkouts
      ? {
          sessionId: scope.sessionId,
          status: 'ready' as const,
          workspaceRoot: scope.cwd ?? null,
          checkouts: props.checkouts,
          ...(props.recentPath ? { recentPath: props.recentPath } : {}),
        }
      : read
  const checkouts = data.checkouts
  const [rpxAttempt, setRpxAttempt] = React.useState(0)
  const ownRpx = useRpxView(scope.sessionId, visible && props.rpxView === undefined, props.rpxOptions, rpxAttempt)
  const scopeKey = rpxScopeKey(scope.sessionId, props.rpxOptions)
  const suppliedRpx = props.rpxView
  const rpx =
    props.rpxOptions?.enabled === false
      ? { ...EMPTY_RPX, state: 'disabled' as const }
      : suppliedRpx?.scopeKey !== undefined && suppliedRpx.scopeKey !== scopeKey
        ? EMPTY_RPX
        : (suppliedRpx ?? ownRpx)
  const refreshRpx = props.onRetryRpx ?? (() => setRpxAttempt((value) => value + 1))
  const tabFiltered = useTreeFilterEnabled(scope.sessionId)
  const filtered = props.filterOverride ?? tabFiltered
  const cwd = data.workspaceRoot ?? scope.cwd
  // Nothing used yet means nothing to filter: keep the workspace tree visible instead of
  // an empty panel, and say so on the control rather than hiding the state.
  const filtering = filtered && checkouts.length > 0
  const filter = React.useMemo(() => {
    const recent = filtering ? (agentRowFilter(checkouts.map((row) => row.path)) ?? (() => false)) : undefined
    return props.directoryPicker ? (path: string, isDir: boolean) => isDir && (!recent || recent(path, isDir)) : recent
  }, [filtering, checkouts, props.directoryPicker !== undefined])

  // Same control the panel's own toolbar uses, with `active` carrying the state,
  // so the toggle reads as part of the row instead of a lone checkbox.
  const filterTitle =
    checkouts.length === 0 ? t('agentTreeFilterEmpty') : filtering ? t('agentTreeFilterOn') : t('agentTreeFilterOff')
  const changeFilter = (): void =>
    props.onFilterChange ? props.onFilterChange(!filtered) : setTreeFilterEnabled(scope.sessionId, !filtered)
  const filterToggle = props.directoryPicker
    ? h(
        Button,
        {
          key: 'recent-only',
          variant: 'ghost',
          size: 'sm',
          className: css.pickerFilter,
          'aria-label': `${t('agentTreeFilterLabel')}: ${t(filtering ? 'agentTreeFilterRecent' : 'agentTreeFilterAll')}`,
          'aria-pressed': filtering,
          title: filterTitle,
          disabled: checkouts.length === 0,
          onClick: changeFilter,
        },
        t(filtering ? 'agentTreeFilterRecent' : 'agentTreeFilterAll'),
      )
    : h(IconButton, {
        key: 'recent-only',
        icon: h(IconClockOutlineRegular, { size: 14 }),
        label: t('agentTreeFilterLabel'),
        title:
          checkouts.length === 0
            ? t('agentTreeFilterEmpty')
            : filtering
              ? t('agentTreeFilterOn')
              : t('agentTreeFilterOff'),
        active: filtering,
        disabled: checkouts.length === 0,
        onClick: () =>
          props.onFilterChange ? props.onFilterChange(!filtered) : setTreeFilterEnabled(scope.sessionId, !filtered),
      })

  // Per-checkout metadata for the rows: the branch and Git state the directory
  // menu shows, resolved from the same read that feeds the filter.
  const byPath = React.useMemo(
    () =>
      new Map(
        [...checkouts, ...(data.workspaceMeta ? [data.workspaceMeta] : [])].map((row) => [pathKey(row.path), row]),
      ),
    [checkouts, data.workspaceMeta],
  )
  const rowMeta = React.useCallback(
    (path: string, _isDir?: boolean, chainPaths: readonly string[] = [path]) => {
      const meta = chainPaths.map((link) => byPath.get(pathKey(link))).find((row) => row !== undefined)
      const recent = chainPaths.find(
        (link) => pathKey(link) === pathKey(data.recentPath) && pathKey(link) !== undefined,
      )
      // Pickers mark RPX directories too; a badge click selects that directory there
      // because the Modal has no sidebar tab to open.
      const rpxEntries =
        rpx.state === 'disabled'
          ? []
          : [...new Set(chainPaths)].flatMap((link) => {
              const entry = rpx.byPath.get(link)
              return entry ? [entry] : []
            })
      const rpxEntry = rpxEntries[0]
      if (meta === undefined && recent === undefined && rpxEntry === undefined) return null
      return h(
        'span',
        { className: css.meta, 'data-dev-kit': 'agent-tree-meta' },
        rpxEntry
          ? h(RpxBadge, {
              directory: rpxEntry,
              directories: rpxEntries,
              t,
              onOpen: () =>
                props.directoryPicker
                  ? props.directoryPicker.onSelect(path)
                  : props.onOpenRpxTab?.(scope.sessionId, rpxEntries),
            })
          : null,
        // Metadata stays inline after the name; a bounded branch truncates with
        // its full spelling in the title, without a trailing fixed column.
        meta
          ? h(
              'span',
              {
                className: css.branch,
                title: meta.branch === null ? t('detachedHead') : `@${meta.branch}`,
              },
              meta.branch === null ? t('detachedHead') : `@${meta.branch}`,
            )
          : null,
        meta ? h('span', { className: css.status }, ...gitIndicators(meta.status as never, t)) : null,
        meta?.cwd
          ? h(
              Tooltip,
              { key: 'cwd', label: `${t('currentCwd')}\n${meta.path}`, portal: true, side: 'top', delayMs: 200 },
              h(
                'span',
                { className: css.cwd, 'data-dev-kit': 'agent-tree-cwd', 'data-directory-path': meta.path },
                t('agentTreeCwdBadge'),
              ),
            )
          : null,
        meta?.agents?.length
          ? h(
              'span',
              { key: 'agents', className: css.agents, 'data-dev-kit': 'agent-tree-agents' },
              ...meta.agents.slice(0, 2).map((agent) => {
                const label = agentMarkerLabel(agent as never, t)
                return h(
                  Tooltip,
                  { key: agent.sessionId, label, portal: true, side: 'top', delayMs: 200 },
                  h('span', { className: css.agent, 'data-agent-id': agent.sessionId }, label),
                )
              }),
              meta.agents.length > 2
                ? h('span', { key: 'more', className: css.agentMore }, `+${meta.agents.length - 2}`)
                : null,
            )
          : null,
        recent
          ? h(
              Tooltip,
              {
                label: `${t('agentTreeRecentHint')}\n${data.recentPath}`,
                portal: true,
                side: 'top',
                delayMs: 200,
              },
              h(
                'span',
                {
                  className: css.recent,
                  'data-dev-kit': 'agent-tree-recent',
                  'data-directory-path': data.recentPath,
                  role: 'img',
                  'aria-label': t('agentTreeRecentHint'),
                  tabIndex: 0,
                },
                h(VscSparkleCompact, { size: 12, 'aria-hidden': true, 'data-icon': 'recent-sparkle-compact' }),
              ),
            )
          : null,
      )
    },
    [byPath, data.recentPath, t, rpx, scope.sessionId, scopeKey],
  )

  // With the usage filter on the visible set is small, so reveal the used checkouts
  // themselves: expand only their ancestors inside the workspace, never the checkout
  // contents. Re-runs when the used set changes and never fights a collapsed repo.
  const expandedSignature = React.useRef('')
  React.useEffect(() => {
    if (!filtering || !cwd || props.onToggleDir === undefined) return
    const signature = `${scope.sessionId}\u0000${checkouts.map((row) => row.path).join('\u0000')}`
    if (expandedSignature.current === signature) return
    expandedSignature.current = signature
    const open = new Set((props.expanded ?? []).map((path) => pathKey(path)))
    const ancestors = new Set<string>()
    for (const row of checkouts) {
      const relative = relativeWorkspacePath(row.path, cwd)
      if (relative === undefined) continue
      const parts = relative.split('/').filter(Boolean)
      for (let depth = 1; depth < parts.length; depth++) {
        ancestors.add(`${cwd.replace(/\/+$/, '')}/${parts.slice(0, depth).join('/')}`)
      }
    }
    for (const ancestor of ancestors) if (!open.has(pathKey(ancestor))) props.onToggleDir(ancestor)
  }, [filtering, cwd, checkouts, props.expanded, props.onToggleDir, scope.sessionId])

  const retry = props.onRetryDirectories ?? (() => setAttempt((value) => value + 1))
  /**
   * A snapshot arrived, but its ownership index is incomplete and reports nothing
   * used. `treeSnapshotData` deliberately keeps that out of `ready` so no row claims
   * a never-used task, and the filter stays unavailable — but the workspace itself is
   * known, so replacing the whole panel with a loading line would strand the reader
   * there for good: the Host keeps answering "unchanged" and a loading notice offers
   * no retry. Show it as a hint above the browsable tree instead.
   */
  const inconclusive = data.status === 'loading' && data.workspaceRoot !== null
  const directoryNotice =
    data.status !== 'ready' && !inconclusive
      ? h(
          'div',
          { role: data.status === 'loading' ? 'status' : 'alert', 'data-dev-kit': 'agent-tree-loading' },
          t(data.status === 'loading' ? 'agentTreeLoading' : 'unavailable'),
          data.status === 'loading' ? null : h('button', { type: 'button', onClick: retry }, t('retry')),
        )
      : undefined
  const indexHint = inconclusive
    ? h(
        'div',
        { role: 'status', className: css.indexHint, 'data-dev-kit': 'agent-tree-index-incomplete' },
        t('agentTreeFilterEmpty'),
        h('button', { type: 'button', onClick: retry }, t('retry')),
      )
    : null
  // A failed refresh is not loss of confirmed history. Keep the same tree/level
  // cache and filter; report retry in the toolbar instead of replacing its body.
  const bodyNotice =
    props.bodyNotice ??
    (checkouts.length === 0 ? directoryNotice : undefined) ??
    (cwd === undefined ? h('div', { role: 'status' }, t('agentTreeNoCwd')) : undefined)
  // The filter is applied to the live level cache, not its storage. Activity changes
  // decorate/re-filter rows without remounting the panel, changing sort or expansion.
  const panel = h(TreePanel, {
    key: scope.sessionId,
    full: true,
    bodyNotice,
    sessionId: scope.sessionId,
    cwd,
    expanded: props.expanded ?? [],
    revealed: props.revealed ?? [],
    onToggle: props.onToggleDir ?? noop,
    onOpenFile: props.directoryPicker ? noop : openFile,
    ...(props.directoryPicker ? { directoryPicker: props.directoryPicker } : {}),
    ...(props.navigation && !props.directoryPicker ? { navigation: props.navigation } : {}),
    onReferenceFile: props.directoryPicker ? noop : (props.onReferenceFile ?? noop),
    visible,
    // Same configuration the built-in explorer passes, so a custom external
    // editor or an exclude pattern configured there applies here too.
    exclude,
    ...(!props.directoryPicker
      ? {
          ...(openInApp ? { openInApp } : {}),
          openWithTargets,
          openWithPinned: openWithConfig.pinned,
          openWithSsh: openWithSshActive(openWithConfig),
          onOpenWith,
          onToggleOpenWithPin,
          openWithShowPluginTargets: editorBlob?.openWithPluginTargets === true,
        }
      : {}),
    ...(filter ? { filter } : {}),
    // One refresh button, two readers: the panel's own refresh also re-reads the
    // RPX registrations that decorate these rows, so the toolbar carries no second
    // refresh icon. Disabled RPX has nothing to re-read, so it adds no hook.
    ...(rpx.state === 'disabled' ? {} : { onRefresh: refreshRpx }),
    toolbarExtra: h(
      React.Fragment,
      null,
      filterToggle,
      checkouts.length > 0 ? directoryNotice : null,
      props.directoryPicker && data.status === 'ready' && checkouts.length === 0
        ? h('span', { className: css.pickerHint, role: 'status' }, t('agentTreeFilterEmpty'))
        : null,
      rpx.reason === 'request-failed' && props.directoryPicker === undefined
        ? h('span', { role: 'status', className: css.rpxMuted }, t('agentTreeRpxReadFailed'))
        : null,
      rpx.partial
        ? h(
            'span',
            { role: 'status', className: css.rpxMuted, title: t('agentTreeRpxIncomplete') },
            t('agentTreeRpxReadIncomplete'),
          )
        : null,
      pinError ? h('span', { role: 'alert' }, t('lockFailed')) : null,
    ),
    rowMeta,
    ...(service ? { service } : {}),
  })
  // The vendored component has no reference-availability prop. This scoped,
  // component-owned style is removed on unmount and cannot affect the original explorer.
  return props.directoryPicker || props.onReferenceFile
    ? h(
        'div',
        {
          className: props.directoryPicker ? `${css.view} ${css.pickerView}` : css.view,
          'data-dev-kit': 'agent-tree-view',
        },
        indexHint,
        panel,
      )
    : h(
        'div',
        { className: css.view, 'data-dev-kit': 'agent-tree-view', 'data-dev-kit-reference': 'unavailable' },
        h('style', null, `[data-dev-kit-reference="unavailable"] .${explorerCss.explorerRef}{display:none!important}`),
        indexHint,
        panel,
      )
}
