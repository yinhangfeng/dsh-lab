import * as React from 'react'
import {
  AnimatedRows,
  Button,
  Checkbox,
  IconCloseFillRegular,
  Input,
  Menu,
  Modal,
  Tooltip,
  IconArchiveCheckOutlineRegular,
  IconArchiveOffOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronsUpDownOutlineRegular,
  IconClockOutlineRegular,
  IconQueueOutlineRegular,
  IconSearchOutlineRegular,
  IconSlidersTwoOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionTaskState } from '../../session-organization/task-state-types.ts'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '../session-status.ts'
import {
  ORGANIZATION_LIMITS,
  validTaskSetDraft,
  validWorkspaceDefaults,
  type OrganizationClientState,
  type OrganizationMutation,
  type OrganizationSnapshot,
  type TaskSet,
  type WorkspaceDefaults,
} from '../../session-organization/types.ts'
import { PresetPicker, type PresetPickerLabels } from './PresetPicker.tsx'
import type { OrganizationPresetsController } from './presets-controller.ts'
import { entryFields } from './entry-template.ts'
import { organizationRequestId } from './controller.ts'
import {
  defaultSharedId,
  loadWorkspaceShares,
  saveWorkspaceShare,
  validSharedIdInput,
  type WorkspaceLinkedNode,
  type WorkspaceSharedIdOption,
} from './workspace-share.ts'
import { mainViewHolds, useSessionEngagement, watchedSessionOf } from './engagement.ts'
import { useRevealRow } from './reveal.ts'
import { browserStorage } from '../sidebar-default.ts'
import {
  readAttentionSort,
  writeAttentionSort,
  readOrganizationSort,
  writeOrganizationSort,
  type OrganizationSort,
} from './sort-preference.ts'
import {
  readOrganizationFolds,
  updateOrganizationFolds,
  withCategoryFolded,
  withWorkspaceExpanded,
} from './fold-preference.ts'
import { SessionRow } from './SessionRow.tsx'
import { RemoteNodeView, type RemoteScopeSelection } from './RemoteNodeView.tsx'
import { fetchRemoteScope } from '../network-model.ts'
import type { NetworkRemoteScopeNode } from '../../network/types.js'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { STATE_PRIORITY, taskStateOf, type OrganizationRow as Row, type PendingKind } from './row-state.ts'
import { FlatSessions } from './FlatSessions.tsx'
import { StateCounts } from './StateCounts.tsx'
import { GroupHeader } from './GroupHeader.tsx'
import {
  ORGANIZATION_DRAG_MIME,
  organizationDropEdge,
  readOrganizationDrag,
  readWorkspaceDrag,
  writeOrganizationDrag,
  type OrganizationDrag,
  type OrganizationDropEdge,
} from './drag.ts'
import {
  isOrdinaryOrganizationSession,
  isSubagentOrganizationSession,
  organizationAssignments,
  organizationCatalog,
  organizationWorkspaceMembers,
  sessionTitleOf,
} from './model.ts'
import { rememberedSessionTitle, recordSessionTitles } from './title-memory.ts'
import { WorkspaceHeader } from './WorkspaceHeader.tsx'
import { WorkspaceAdd } from './WorkspaceAdd.tsx'
import type { WorkspaceHeaderCounts } from './WorkspaceHeader.tsx'
import {
  ORGANIZATION_SECONDARY,
  ORGANIZATION_TOOLBAR,
  type EntryTemplate,
  type EntryTemplateOutcome,
  type OrganizationBodyProps,
  type OrganizationSecondaryProps,
} from './contracts.ts'
import type { OrganizationLocaleKey } from './locale.ts'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { clearReclassify, reclassifyRequest, subscribeReclassify } from './reclassify-request.ts'
import css from './organization.module.css'

/** The shared menu's Workspace target; the Host's workspace package declares this kind. */
type WorkspaceMenuTarget = Extract<ContextMenuTarget, { kind: 'workspace' }>

export function organizationMessage(state: OrganizationClientState): OrganizationLocaleKey | undefined {
  // A write in flight is not announced here: these mutations settle in one round trip, and the
  // list already reports the truth through `aria-busy` and disabled controls. Only outcomes that
  // need the reader's attention (a failure, a conflict, a limit) reach the status line.
  if (state.error === 'conflict') return 'conflict'
  if (state.error === 'name-exists') return 'nameExists'
  if (state.error === 'not-found') return 'notFound'
  if (state.error === 'input-limit' || state.error === 'capacity') return 'limit'
  if (state.error === 'cancelled') return 'cancelled'
  if (state.status !== 'ready') return state.status
  return undefined
}
function useOrganization(controller: OrganizationBodyProps['controller'], workspaceId: string) {
  const subscribe = React.useCallback(
    (notify: () => void) => controller.subscribe(workspaceId, notify),
    [controller, workspaceId],
  )
  const read = React.useCallback(() => controller.getSnapshot(workspaceId), [controller, workspaceId])
  return React.useSyncExternalStore(subscribe, read, read)
}
function useVisible() {
  const subscribe = React.useCallback((notify: () => void) => {
    document.addEventListener('visibilitychange', notify)
    return () => document.removeEventListener('visibilitychange', notify)
  }, [])
  const read = () => document.visibilityState === 'visible'
  return React.useSyncExternalStore(subscribe, read, () => false)
}

/** Default extension reads existing snapshots only: no retain, projection refresh or Session activation. */
export function OrganizationSecondary({ sessionId, workspaceId, controller, t }: OrganizationSecondaryProps) {
  const state = useOrganization(controller, workspaceId)
  const assignment = organizationAssignments(state.snapshot).get(sessionId)
  return (
    <span className={css.secondaryText}>
      {assignment?.reason && <span title={t('reason', { reason: assignment.reason })}>{assignment.reason}</span>}
    </span>
  )
}
/** Owned projection of the verified public WorkspaceView membership contract. */
interface WorkspaceView {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly SessionId[]
}

/** Read the kind defensively: the snapshot is a public face, not our type. */
/**
 * Running direct children of one Session. Counted from the same immutable summaries the
 * list already holds — the root list must not read a live Session projection — with each
 * child's live status winning over its summary, as the official rows do.
 */
function runningSubagentCount(
  catalog: ReadonlyMap<string, SessionSummary>,
  statuses: SessionStatusSnapshot,
  parentId: string,
): number {
  let count = 0
  for (const summary of catalog.values()) {
    if (!isSubagentOrganizationSession(summary) || summary.parentId !== parentId) continue
    if ((statuses.get(summary.id as SessionId)?.running ?? summary.running) === true) count++
  }
  return count
}

function pendingKindOf(status: { readonly pendingInteraction?: unknown } | undefined): PendingKind | undefined {
  const kind = (status?.pendingInteraction as { readonly kind?: unknown } | undefined)?.kind
  return kind === 'approval' || kind === 'plan-review' || kind === 'question' ? kind : undefined
}
/**
 * Host content search beside the local title filter. The list keeps its grouping, so a
 * content hit contributes nothing but its id: the row still renders in the category it was
 * filed into. The debounce matches the official browser's, and every keystroke aborts the
 * previous request instead of letting a stale result win.
 */
const CONTENT_SEARCH_DEBOUNCE_MS = 250
/** Edge band, top speed and staleness for dragging a row toward an off-screen category. */
const DRAG_SCROLL_EDGE_PX = 48
const DRAG_SCROLL_MAX_PX = 18
const DRAG_SCROLL_STALE_MS = 900
/** How long a dragged row must rest on a folded category before it opens under the pointer. */
const DRAG_SPRING_OPEN_MS = 400
const NO_HITS: ReadonlySet<string> = new Set()
interface ContentSearchState {
  readonly needle: string
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'
  readonly ids: ReadonlySet<string>
  readonly hasMore: boolean
  readonly limit: number
}
const IDLE_CONTENT_SEARCH: ContentSearchState = {
  needle: '',
  status: 'idle',
  ids: NO_HITS,
  hasMore: false,
  limit: 0,
}
type Dialog =
  | { kind: 'create'; rosterRevision: number }
  | { kind: 'edit' | 'delete'; group: TaskSet; rosterRevision: number; revision: string }
  /** Workspace-wide entry defaults; independent of the category roster and its switch. */
  | { kind: 'workspace-defaults'; defaults: WorkspaceDefaults | undefined; revision: string }

/** Active-body lease gates all owned fetches; native Browser remains outside this subtree. */
/** The independent attention seat never declares or renders the category body's child slots. */
export function AttentionBody(props: Omit<OrganizationBodyProps, 'renderSlot' | '__renders'>) {
  return <OrganizationBody {...props} attentionFirst renderSlot={() => null} />
}

export function OrganizationBody(props: OrganizationBodyProps & { readonly attentionFirst?: boolean }) {
  // Independent tab bodies share the list composition and data controllers. Each
  // occurrence closes only a target it opened, never a sibling's current popup.
  const menuTarget = React.useRef<ContextMenuTarget>()
  const rememberMenu = React.useCallback(
    (target: ContextMenuTarget) => {
      menuTarget.current = target
      props.rememberMenu(target)
    },
    [props.rememberMenu],
  )
  const closeOwnedMenu = React.useCallback(() => {
    if (menuTarget.current !== undefined) props.closeOwnedMenu(menuTarget.current)
    menuTarget.current = undefined
  }, [props.closeOwnedMenu])
  const ownedProps = { ...props, rememberMenu, closeOwnedMenu }
  const flat = props.attentionFirst === true
  const {
    wide,
    active,
    states: statesController,
    useDetails,
    useSectionScroller,
    useWorkspaces,
    useSessions,
    useSessionStatus,
    t,
  } = props
  const taskStates = React.useSyncExternalStore(
    statesController.subscribe,
    statesController.getSnapshot,
    statesController.getSnapshot,
  )
  const { bindScrollerRef } = useSectionScroller()
  /**
   * Desktop drag cannot reach a category that is scrolled out of view: HTML5 drag does not
   * scroll anything by itself. Holding a dragged row near the list's top or bottom edge
   * scrolls the seat, faster the closer the pointer is to the edge.
   */
  const scrollerElement = React.useRef<HTMLElement | null>(null)
  const dragPointer = React.useRef<{ y: number; at: number } | undefined>(undefined)
  const dragScrollFrame = React.useRef(0)
  const bindScroller = React.useCallback(
    (element: HTMLElement | null) => {
      scrollerElement.current = element
      bindScrollerRef(element)
    },
    [bindScrollerRef],
  )
  const dragScrollStep = React.useCallback(() => {
    dragScrollFrame.current = 0
    const element = scrollerElement.current
    const pointer = dragPointer.current
    if (!element || pointer === undefined) return
    // A pointer that stopped reporting is no longer hovering the list; stop rather than
    // scrolling on a stale coordinate.
    if (Date.now() - pointer.at > DRAG_SCROLL_STALE_MS) return
    const rect = element.getBoundingClientRect()
    const fromTop = pointer.y - rect.top
    const fromBottom = rect.bottom - pointer.y
    const band = Math.min(DRAG_SCROLL_EDGE_PX, rect.height / 2)
    // A seat with no measurable height (an unlaid-out host) has no edges to scroll from.
    if (band <= 0) return
    const speed = (distance: number): number => Math.ceil((distance / band) * DRAG_SCROLL_MAX_PX)
    const delta = fromTop < band ? -speed(band - fromTop) : fromBottom < band ? speed(band - fromBottom) : 0
    if (delta !== 0) {
      const before = element.scrollTop
      element.scrollTop = before + delta
      // A seat already at its end must not keep a frame loop alive.
      if (element.scrollTop === before) return
    }
    dragScrollFrame.current = window.requestAnimationFrame(dragScrollStep)
  }, [])
  const trackDragPointer = React.useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      dragPointer.current = { y: event.clientY, at: Date.now() }
      if (dragScrollFrame.current === 0) dragScrollFrame.current = window.requestAnimationFrame(dragScrollStep)
    },
    [dragScrollStep],
  )
  const stopDragScroll = React.useCallback(() => {
    dragPointer.current = undefined
    if (dragScrollFrame.current !== 0) window.cancelAnimationFrame(dragScrollFrame.current)
    dragScrollFrame.current = 0
  }, [])
  React.useEffect(() => stopDragScroll, [stopDragScroll])
  const workspaces = useWorkspaces((value) => value)
  const sessions = useSessions((value) => value)
  const statuses = useSessionStatus((value) => value)
  const details = useDetails((value) => value),
    visible = useVisible()
  const enabled = wide && active && visible
  const [sort, setSort] = React.useState<OrganizationSort>(() =>
    flat ? readAttentionSort(browserStorage()) : readOrganizationSort(browserStorage()),
  )
  const chooseSort = React.useCallback(
    (next: OrganizationSort) => {
      setSort(next)
      if (flat) writeAttentionSort(next, browserStorage())
      else writeOrganizationSort(next, browserStorage())
    },
    [flat],
  )
  const [flatCounts, setFlatCounts] = React.useState<WorkspaceHeaderCounts>()
  const publishFlatCounts = React.useCallback((next: WorkspaceHeaderCounts) => {
    setFlatCounts((previous) =>
      previous &&
      previous.attention === next.attention &&
      previous.running === next.running &&
      previous.total === next.total
        ? previous
        : next,
    )
  }, [])
  const [archivedFilter, setArchivedFilter] = React.useState<ArchivedFilter>('default')
  const [query, setQuery] = React.useState('')
  /** The archive the native toast would offer to undo; it expires on its own. */
  const [undoArchive, setUndoArchive] = React.useState<{ sessionId: string; title: string }>()
  const [scopeNode, setScopeNode] = React.useState<RemoteScopeSelection>()
  const [scopeNodes, setScopeNodes] = React.useState<readonly NetworkRemoteScopeNode[]>([])
  // The switcher only exists while the node network is enabled. Until the lookup succeeds it
  // stays hidden, so a disabled network (or an unavailable route) never leaves a dead menu.
  const [scopeState, setScopeState] = React.useState<{ loading: boolean; enabled: boolean }>({
    loading: false,
    enabled: false,
  })
  const scopeRequest = React.useRef<AbortController>()
  const loadRemoteScope = React.useCallback(() => {
    scopeRequest.current?.abort()
    const controller = new AbortController()
    scopeRequest.current = controller
    setScopeState((previous) => ({ ...previous, loading: true }))
    void fetchRemoteScope(controller.signal).then((outcome) => {
      if (controller.signal.aborted) return
      if (outcome.ok && outcome.data.enabled) {
        setScopeNodes(outcome.data.nodes)
        setScopeState({ loading: false, enabled: true })
      } else {
        setScopeNodes([])
        setScopeState({ loading: false, enabled: false })
      }
    })
  }, [])
  React.useEffect(() => () => scopeRequest.current?.abort(), [])
  React.useEffect(() => {
    if (flat || !wide || !active || !visible) return
    loadRemoteScope()
    const refresh = (): void => {
      if (document.visibilityState !== 'hidden') loadRemoteScope()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [flat, wide, active, visible, loadRemoteScope])
  const remoteScopeActive = scopeNode !== undefined
  React.useEffect(() => {
    if (scopeNode === undefined || scopeState.enabled) return
    setScopeNode(undefined)
    setQuery('')
    setContent(IDLE_CONTENT_SEARCH)
  }, [scopeNode, scopeState.enabled])
  React.useEffect(() => {
    if (undoArchive === undefined) return
    const timer = window.setTimeout(() => setUndoArchive(undefined), 6000)
    return () => window.clearTimeout(timer)
  }, [undoArchive])
  const [content, setContent] = React.useState<ContentSearchState>(IDLE_CONTENT_SEARCH)
  // The injected search arrives as a fresh closure on every composition pass; keeping it in
  // a ref means a re-render never re-runs a search for the same needle.
  const searchSessions = React.useRef(props.onSearchSessions)
  searchSessions.current = props.onSearchSessions
  React.useEffect(() => {
    const needle = query.trim()
    if (!enabled || needle === '' || remoteScopeActive || searchSessions.current === undefined) {
      setContent(IDLE_CONTENT_SEARCH)
      return
    }
    const controller = new AbortController()
    // Match the native browser: the Host picks its bounded hit set for the active archive
    // filter, not for hidden rows this view would then drop locally.
    const archivedSearch = archivedFilter === 'default' ? 'exclude' : archivedFilter === 'show' ? 'include' : 'only'
    setContent({ needle, status: 'loading', ids: NO_HITS, hasMore: false, limit: 0 })
    const timer = window.setTimeout(() => {
      void searchSessions.current?.(needle, controller.signal, archivedSearch).then(
        (result) => {
          if (controller.signal.aborted) return
          setContent({
            needle,
            status: result.available ? 'ready' : 'unavailable',
            ids: new Set(result.ids),
            hasMore: result.hasMore,
            limit: result.limit,
          })
        },
        (reason: unknown) => {
          if (controller.signal.aborted) return
          // Title matching still works, so a failed content search degrades instead of
          // emptying the list; the reason stays in the console for diagnosis.
          console.warn('session content search failed:', reason)
          setContent({ needle, status: 'failed', ids: NO_HITS, hasMore: false, limit: 0 })
        },
      )
    }, CONTENT_SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [query, enabled, archivedFilter, remoteScopeActive])
  React.useEffect(() => {
    if (!enabled) return
    return statesController.retain().dispose
  }, [statesController, enabled])
  React.useEffect(() => {
    if (!enabled) closeOwnedMenu()
    return closeOwnedMenu
  }, [enabled, closeOwnedMenu])
  const catalog = organizationCatalog(sessions)
  // Remember every name this catalog delivered, and forget the Sessions it no longer holds. The
  // Client empties its per-Session projection stores on every reconnect, so without this a whole
  // page of names would drop back to placeholders for one list round trip and only refill after.
  // This lives here rather than in one section: only the catalog sees every Workspace's members.
  React.useEffect(() => {
    recordSessionTitles([...catalog.values()].map((summary) => [summary.id, sessionTitleOf(summary)] as const))
  }, [catalog])
  const membership = React.useMemo(
    () => organizationWorkspaceMembers(workspaces.items, catalog),
    [workspaces.items, catalog],
  )
  const ungroupedState = useOrganization(props.controller, UNGROUPED_SCOPE)
  const [workspaceDrag, setWorkspaceDrag] = React.useState<string>()
  const [workspaceDrop, setWorkspaceDrop] = React.useState<{ id: string; edge: OrganizationDropEdge }>()
  const dragRef = React.useRef<OrganizationDrag>()
  const clearWorkspaceDrag = React.useCallback(() => {
    setWorkspaceDrag(undefined)
    setWorkspaceDrop(undefined)
    dragRef.current = undefined
  }, [])
  const ungroupedAssignments = organizationAssignments(ungroupedState.snapshot)
  const hasUngrouped = membership.ungrouped.length > 0
  React.useEffect(() => {
    // The reserved scope is leased only while its bucket is actually on screen.
    if (!enabled || !hasUngrouped || flat) return
    return props.controller.retain(UNGROUPED_SCOPE).dispose
  }, [props.controller, enabled, hasUngrouped, flat])
  const archived = React.useMemo(() => new Set(workspaces.archivedSessionIds), [workspaces.archivedSessionIds]),
    pinned = React.useMemo(() => new Set(workspaces.pinnedSessionIds), [workspaces.pinnedSessionIds])
  const rows: ReadonlyMap<string, Row> = React.useMemo(
    () =>
      new Map(
        [...catalog.values()].filter(isOrdinaryOrganizationSession).map((summary) => {
          const status = statuses.get(summary.id)
          return [
            summary.id,
            {
              summary,
              pendingKind: pendingKindOf(status),
              failed: status?.completionFailed === true,
              runningSubagents: runningSubagentCount(catalog, statuses, summary.id),
              status: status?.pendingInteraction
                ? 'pending'
                : (status?.running ?? summary.running)
                  ? 'running'
                  : status?.completionUnread
                    ? 'unread'
                    : 'idle',
              archived: archived.has(summary.id),
              pinned: pinned.has(summary.id),
            },
          ] as const
        }),
      ),
    [catalog, statuses, archived, pinned],
  )
  const flatScopes = React.useMemo(
    () => [
      ...workspaces.items.map((workspace: WorkspaceView) => ({
        id: workspace.workspaceId,
        sessionIds: (membership.byWorkspace.get(workspace.workspaceId) ?? []).map((summary) => summary.id),
      })),
      ...(membership.ungrouped.length
        ? [{ id: UNGROUPED_SCOPE, sessionIds: membership.ungrouped.map((summary) => summary.id) }]
        : []),
    ],
    [workspaces.items, membership],
  )
  if (!wide) return null
  /**
   * Workspace order lives in the public registry, which the official browser also renders.
   * Dropping a header writes that one order through `insertBefore`, so both views agree.
   */
  const workspaceDragFor = (targetId: string) => {
    const registry = props.onReorderWorkspace
    const marker = workspaceDrop?.id === targetId && workspaceDrag !== targetId ? workspaceDrop.edge : undefined
    const ids = workspaces.items.map((item: WorkspaceView) => item.workspaceId)
    return {
      ...(marker === undefined ? {} : { dropEdge: marker }),
      draggable: registry !== undefined,
      ...(registry === undefined
        ? {}
        : {
            onDragStart: (event: React.DragEvent<HTMLElement>) => {
              const payload: OrganizationDrag = { kind: 'workspace', id: targetId, workspaceId: targetId }
              dragRef.current = payload
              setWorkspaceDrag(targetId)
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData(ORGANIZATION_DRAG_MIME, writeOrganizationDrag(payload))
            },
            onDragEnd: clearWorkspaceDrag,
          }),
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        if (registry === undefined || dragRef.current?.kind !== 'workspace') return
        if (!event.dataTransfer.types.includes(ORGANIZATION_DRAG_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        setWorkspaceDrop({ id: targetId, edge: organizationDropEdge(rect, event.clientY) })
      },
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        event.preventDefault()
        const payload = readWorkspaceDrag(event.dataTransfer.getData(ORGANIZATION_DRAG_MIME))
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        const edge = organizationDropEdge(rect, event.clientY)
        const dragged = dragRef.current?.kind === 'workspace' ? dragRef.current.id : undefined
        clearWorkspaceDrag()
        if (registry === undefined) return
        if (payload?.kind !== 'workspace' || payload.id !== dragged || payload.id === targetId) return
        const without = ids.filter((id: string) => id !== payload.id)
        const at = without.indexOf(targetId)
        if (at === -1) return
        void registry(payload.id, without[at + (edge === 'after' ? 1 : 0)])
      },
    }
  }
  // A result for a newer needle than the one on screen is not a match yet.
  const contentMatches = content.needle === query.trim() ? content.ids : NO_HITS
  const contentRows =
    contentMatches.size === 0
      ? 0
      : [...rows.values()].filter(
          (row) =>
            contentMatches.has(row.summary.id) && !row.summary.blank && archivedVisible(archivedFilter, row.archived),
        ).length
  const searchNotice =
    query.trim() === '' || content.status === 'idle'
      ? undefined
      : content.status === 'loading'
        ? t('searchPending')
        : content.status === 'failed' || content.status === 'unavailable'
          ? t('searchFailed')
          : contentRows === 0
            ? undefined
            : content.hasMore && content.limit > 0
              ? t('searchHasMore', { n: content.limit })
              : t('searchContentHits', { n: contentRows })
  // A page load reaches here with an empty roster for a frame or two: the Client answers the
  // workspace list and the Session list separately, and their summaries arrive after. Until the
  // Session list has answered once, an empty tree means "not yet", never "nothing to show".
  const rosterPending = sessions.phase === 'pending' && rows.size === 0
  return (
    <section
      ref={bindScroller}
      className={css.scroller}
      aria-label={t(flat ? 'attentionSection' : 'title')}
      data-organization-sort={sort}
      data-organization-presentation={flat ? 'attention' : 'categories'}
      onDragOver={trackDragPointer}
      onDragEnd={stopDragScroll}
      onDrop={stopDragScroll}
    >
      {/* The seat, not the header, carries the pin: the toolbar slot can be replaced by a
          composition that renders its own header, and the pinned band must not depend on it. */}
      <div className={css.toolbarSeat}>
        <OrganizationToolbar
          enabled={enabled}
          sort={sort}
          attentionFirst={flat}
          counts={flatCounts}
          archivedFilter={archivedFilter}
          query={query}
          onSort={chooseSort}
          onArchivedFilter={setArchivedFilter}
          onQuery={setQuery}
          useWorkspaceAddAvailable={props.useWorkspaceAddAvailable}
          workspaceDirectory={props.workspaceDirectory}
          nodeScope={
            flat || !scopeState.enabled
              ? undefined
              : {
                  selected: scopeNode ?? null,
                  nodes: scopeNodes,
                  loading: scopeState.loading,
                  onOpen: loadRemoteScope,
                  onSelect: (next) => {
                    if ((next?.id ?? null) !== (scopeNode?.id ?? null)) {
                      setQuery('')
                      setContent(IDLE_CONTENT_SEARCH)
                    }
                    setScopeNode(next ?? undefined)
                  },
                }
          }
          t={t}
        />
      </div>
      {/* Search runs beside the pinned band, so its own state scrolls away with the list
          instead of pushing the toolbar or the Workspace row around. */}
      {searchNotice !== undefined && !remoteScopeActive && (
        <p className={css.searchStatus} role="status" data-search-status="">
          {searchNotice}
        </p>
      )}
      <div className={css.workspaceTree}>
        {flat ? (
          <FlatSessions
            {...ownedProps}
            attentionFirst
            countsReady={workspaces.phase !== 'pending' && sessions.phase !== 'pending'}
            onCountsChange={publishFlatCounts}
            emptyState={
              workspaces.phase === 'pending' || rosterPending
                ? 'loading'
                : workspaces.state === 'error'
                  ? 'failed'
                  : 'emptySessions'
            }
            enabled={enabled}
            rows={rows}
            scopes={flatScopes}
            taskStates={taskStates.states}
            sort={sort}
            archivedFilter={archivedFilter}
            query={query}
            contentMatches={contentMatches}
            onArchived={(sessionId, title) => setUndoArchive({ sessionId, title })}
            renderRenameDialog={(target, close) =>
              props.onRenameSession && (
                <SessionRenameDialog
                  key={target.sessionId}
                  target={target}
                  onRename={props.onRenameSession}
                  onClose={close}
                  t={t}
                />
              )
            }
          />
        ) : scopeNode !== undefined ? (
          <RemoteNodeView
            key={scopeNode.id}
            node={scopeNode}
            query={query}
            onOpenSession={props.onOpenSession}
            onRefreshLocal={(workspaceId) => {
              props.controller.refresh(workspaceId)
            }}
            t={t}
          />
        ) : rosterPending ? (
          <p className={css.notice} role="status">
            {t('loadingCategories')}
          </p>
        ) : (
          <>
            {workspaces.items.map((workspace: WorkspaceView) => (
              <WorkspaceOrganization
                key={workspace.workspaceId}
                {...ownedProps}
                workspaceDrag={workspaceDragFor(workspace.workspaceId)}
                workspace={workspace}
                rows={(membership.byWorkspace.get(workspace.workspaceId) ?? []).map((summary) => rows.get(summary.id)!)}
                enabled={enabled}
                toolbarActive={active && visible}
                details={details}
                sort={sort}
                archivedFilter={archivedFilter}
                query={query}
                contentMatches={contentMatches}
                onArchived={(sessionId, title) => setUndoArchive({ sessionId, title })}
                taskStates={taskStates.states}
                onAcknowledge={(id) => void statesController.acknowledge(id)}
              />
            ))}
            {workspaces.phase !== 'pending' && membership.ungrouped.length > 0 && (
              <OrganizationList
                {...ownedProps}
                enabled={enabled}
                toolbarActive={active && visible}
                details={false}
                state={ungroupedState}
                scopeId={UNGROUPED_SCOPE}
                // The bucket owns its own assignments, exactly like a Workspace does.
                rows={membership.ungrouped.map((summary) => {
                  const row = rows.get(summary.id)!
                  return { ...row, assignment: ungroupedAssignments.get(summary.id) }
                })}
                sort={sort}
                archivedFilter={archivedFilter}
                query={query}
                contentMatches={contentMatches}
                onArchived={(sessionId, title) => setUndoArchive({ sessionId, title })}
                taskStates={taskStates.states}
                onRefresh={() => props.controller.refresh(UNGROUPED_SCOPE)}
                onMutate={(operation) => props.controller.mutate(operation)}
                blankIds={[]}
                onAcknowledge={(id) => void statesController.acknowledge(id)}
              />
            )}
          </>
        )}
      </div>
      {/* The native archive notice with its undo, pinned to the bottom of the list so it stays
          reachable while the reader keeps scrolling. */}
      {undoArchive !== undefined && (
        <div className={css.undoBar} role="status">
          <span className={css.undoText}>{t('archivedUndo', { name: undoArchive.title })}</span>
          <button
            type="button"
            className={css.undoButton}
            onClick={() => {
              const target = undoArchive
              setUndoArchive(undefined)
              // The native undo path only warns: the row stays archived and the archived
              // filter still shows it, so nothing is lost by not raising a second notice.
              void props.onUnarchiveSession?.(target.sessionId).catch((reason: unknown) => {
                console.warn('session unarchive rejected:', reason)
              })
            }}
          >
            {t('undo')}
          </button>
        </div>
      )}
      {!flat &&
        !remoteScopeActive &&
        query.trim() &&
        ![...rows.values()].some(
          (row) =>
            !row.summary.blank &&
            isOrdinaryOrganizationSession(row.summary) &&
            archivedVisible(archivedFilter, row.archived) &&
            (contentMatches.has(row.summary.id) ||
              (sessionTitleOf(row.summary) || t('untitled'))
                .toLocaleLowerCase()
                .includes(query.trim().toLocaleLowerCase())),
        ) && <p className={css.notice}>{t('noMatch')}</p>}
      {!flat && !remoteScopeActive && !workspaces.items.length && !membership.ungrouped.length && (
        <p className={css.notice}>
          {t(workspaces.phase === 'pending' ? 'loading' : workspaces.state === 'error' ? 'failed' : 'noWorkspace')}
        </p>
      )}
    </section>
  )
}

/**
 * Must match the Host's reserved scope (`session-organization/ungrouped.ts`); the
 * two halves ship in separate bundles, so the value is repeated rather than imported.
 */
const UNGROUPED_SCOPE = '__ungrouped__'

/** Same three archive filters as the official browser; `default` hides archived rows. */
type ArchivedFilter = 'default' | 'show' | 'only'
const ARCHIVED_IDS = { default: 'hide-archived', show: 'show-archived', only: 'only-archived' } as const
const archivedVisible = (filter: ArchivedFilter, archived: boolean): boolean =>
  filter === 'default' ? !archived : filter === 'only' ? archived : true
/**
 * The name a row carries now: the Host's durable title, else the one this page already delivered.
 * The row, the title filter and the drag/reorder announcements all read this, so a projection
 * refetch cannot make a listed Session unfindable or anonymous for the length of one round trip.
 */
const deliveredName = (summary: SessionSummary): string =>
  sessionTitleOf(summary) || rememberedSessionTitle(summary.id) || ''
function WorkspaceOrganization(
  props: Omit<ListProps, 'state' | 'onRefresh' | 'onMutate' | 'blankIds'> & { workspace: WorkspaceView },
) {
  const state = useOrganization(props.controller, props.workspace.workspaceId)
  React.useEffect(() => {
    if (!props.enabled) return
    return props.controller.retain(props.workspace.workspaceId).dispose
  }, [props.controller, props.workspace.workspaceId, props.enabled])
  const assignments = organizationAssignments(state.snapshot)
  const rows = React.useMemo(
    () => props.rows.map((row) => ({ ...row, assignment: assignments.get(row.summary.id) })),
    [props.rows, assignments],
  )
  return (
    <OrganizationList
      {...props}
      state={state}
      rows={rows}
      blankIds={rows.filter((row) => row.summary.blank && !row.archived).map((row) => row.summary.id)}
      onRefresh={() => props.controller.refresh(props.workspace.workspaceId)}
      onMutate={(operation) => props.controller.mutate(operation)}
    />
  )
}

function OrganizationToolbar({
  enabled,
  attentionFirst = false,
  counts,
  sort,
  archivedFilter,
  query,
  onSort,
  onArchivedFilter,
  onQuery,
  useWorkspaceAddAvailable,
  workspaceDirectory,
  nodeScope,
  t,
}: {
  enabled: boolean
  attentionFirst?: boolean
  counts?: WorkspaceHeaderCounts | undefined
  sort: OrganizationSort
  archivedFilter: ArchivedFilter
  query: string
  onSort: (value: OrganizationSort) => void
  onArchivedFilter: (value: ArchivedFilter) => void
  onQuery: (value: string) => void
  useWorkspaceAddAvailable: OrganizationBodyProps['useWorkspaceAddAvailable']
  workspaceDirectory: OrganizationBodyProps['workspaceDirectory']
  nodeScope?: NodeScopeSwitcherProps | undefined
  t: OrganizationBodyProps['t']
}) {
  const [expanded, setExpanded] = React.useState(false)
  const input = React.useRef<HTMLInputElement>(null),
    button = React.useRef<HTMLButtonElement>(null)
  const close = () => {
    setExpanded(false)
    onQuery('')
    requestAnimationFrame(() => button.current?.focus())
  }
  return (
    <>
      <header className={css.sectionHeader} data-expanded={expanded ? '' : undefined}>
        <span className={css.sectionLabel} data-hidden={expanded ? '' : undefined}>
          {attentionFirst ? (
            <StateCounts counts={counts} t={t} />
          ) : nodeScope ? (
            <WorkspaceScopeSwitcher {...nodeScope} t={t} />
          ) : (
            t('workspacesSection')
          )}
        </span>
        <div className={css.searchSlot} data-expanded={expanded ? '' : undefined}>
          <div className={css.search} data-expanded={expanded ? '' : undefined}>
            <Tooltip label={t('search')} side="bottom" delayMs={500} portal disabled={expanded}>
              <button
                ref={button}
                type="button"
                className={css.searchButton}
                aria-label={t('search')}
                aria-expanded={expanded}
                disabled={!enabled}
                onClick={() => {
                  setExpanded(true)
                  requestAnimationFrame(() => input.current?.focus())
                }}
              >
                <IconSearchOutlineRegular size={14} />
              </button>
            </Tooltip>
            <input
              ref={input}
              className={css.searchInput}
              type="text"
              value={query}
              disabled={!enabled}
              tabIndex={expanded ? 0 : -1}
              aria-label={t('search')}
              aria-hidden={expanded ? undefined : true}
              placeholder={nodeScope?.selected ? t('remoteScopeSearchPlaceholder') : t('searchPlaceholder')}
              onChange={(event) => onQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  close()
                }
              }}
            />
            <button type="button" className={css.clearButton} aria-label={t('clearSearch')} onClick={close}>
              <IconCloseFillRegular size={14} />
            </button>
          </div>
        </div>
        {nodeScope?.selected ? null : (
          <div className={css.headerActions} data-hidden={expanded ? '' : undefined}>
            <ViewOptions
              sort={sort}
              archivedFilter={archivedFilter}
              disabled={!enabled}
              onSort={onSort}
              onArchivedFilter={onArchivedFilter}
              t={t}
            />
            <WorkspaceAdd
              enabled={enabled}
              useWorkspaceAddAvailable={useWorkspaceAddAvailable}
              workspaceDirectory={workspaceDirectory}
              t={t}
            />
          </div>
        )}
      </header>
    </>
  )
}

export { ORGANIZATION_DRAG_MIME }
export { readOrganizationDrag } from './drag.ts'

interface NodeScopeSwitcherProps {
  readonly selected: RemoteScopeSelection | null
  readonly nodes: readonly NetworkRemoteScopeNode[]
  readonly loading: boolean
  readonly onOpen: () => void
  readonly onSelect: (node: RemoteScopeSelection | null) => void
}

const LOCAL_SCOPE_ID = '__local__'

function scopeNodeStatus(
  node: NetworkRemoteScopeNode,
  t: OrganizationBodyProps['t'],
): { readonly status: 'online' | 'offline' | 'unavailable'; readonly label: string } {
  if (!node.compatible) return { status: 'unavailable', label: t('remoteSessionsNodeUnavailable') }
  if (node.status === 'online') return { status: 'online', label: t('remoteScopeOnline') }
  if (node.status === 'unconfigured') return { status: 'offline', label: t('remoteScopeUnconfigured') }
  return { status: 'offline', label: t('remoteSessionsNodeOffline') }
}

/** The classified header's title doubles as the local/peer node scope switcher. */
function WorkspaceScopeSwitcher({
  selected,
  nodes,
  loading,
  onOpen,
  onSelect,
  t,
}: NodeScopeSwitcherProps & { readonly t: OrganizationBodyProps['t'] }) {
  const [open, setOpen] = React.useState(false)
  const current = selected?.name ?? t('scopeLocal')
  const label = t('scopeSwitchAria', { node: current })
  const items: MenuEntry[] = [
    {
      id: LOCAL_SCOPE_ID,
      label: t('scopeLocal'),
      icon: <span className={css.scopeDot} data-status="self" aria-hidden="true" />,
    },
    ...(loading && nodes.length === 0
      ? [{ type: 'label' as const, id: 'scope-loading', text: t('remoteScopeLoading') }]
      : []),
    ...(!loading && nodes.length === 0
      ? [{ type: 'label' as const, id: 'scope-empty', text: t('remoteScopeEmpty') }]
      : []),
    ...nodes.map((node): MenuEntry => {
      const status = scopeNodeStatus(node, t)
      return {
        id: node.id,
        icon: <span className={css.scopeDot} data-status={status.status} aria-hidden="true" />,
        label: (
          <span
            className={css.scopeOption}
            title={!node.compatible && node.reason !== undefined && node.reason !== '' ? node.reason : undefined}
          >
            <span className={css.scopeOptionName}>{node.name}</span>
            <span className={css.scopeOptionMeta}>
              {status.label} · {t('remoteScopeWorkspaceCount', { n: node.sharedWorkspaceCount })}
            </span>
          </span>
        ),
      }
    }),
  ]
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      align="start"
      dense
      portal
      selectedIds={[selected?.id ?? LOCAL_SCOPE_ID]}
      items={items}
      onSelect={(id) => {
        setOpen(false)
        if (id === LOCAL_SCOPE_ID) {
          onSelect(null)
          return
        }
        const node = nodes.find((item) => item.id === id)
        if (node !== undefined) onSelect({ id: node.id, name: node.name })
      }}
      anchor={
        <button
          type="button"
          className={css.scopeTrigger}
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => {
            if (!open) onOpen()
            setOpen((value) => !value)
          }}
        >
          <span className={css.scopeName}>{t('workspacesSection')}</span>
          <span className={css.scopeSeparator} aria-hidden="true">
            ·
          </span>
          <span className={css.scopeCurrent}>{current}</span>
          <IconChevronDownOutlineRegular className={css.scopeChevron} size={12} aria-hidden="true" />
        </button>
      }
    />
  )
}

/** Ordering and archived filter, mirroring the official view-options menu. */
function ViewOptions({
  sort,
  archivedFilter,
  disabled,
  onSort,
  onArchivedFilter,
  t,
}: {
  sort: OrganizationSort
  archivedFilter: ArchivedFilter
  disabled: boolean
  onSort: (value: OrganizationSort) => void
  onArchivedFilter: (value: ArchivedFilter) => void
  t: OrganizationBodyProps['t']
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      align="end"
      dense
      portal
      selectedIds={[sort, ARCHIVED_IDS[archivedFilter]]}
      items={[
        { type: 'label' as const, id: 'order-by', text: t('sort') },
        { id: 'manual', label: t('sortManual'), icon: <IconChevronsUpDownOutlineRegular size={14} /> },
        { id: 'recent', label: t('sortRecent'), icon: <IconClockOutlineRegular size={14} /> },
        { id: 'state', label: t('sortState'), icon: <IconClockOutlineRegular size={14} /> },
        { type: 'separator' as const, id: 'archived-separator' },
        { type: 'label' as const, id: 'filter-by', text: t('filterSessions') },
        { id: 'hide-archived', label: t('hideArchived'), icon: <IconArchiveOffOutlineRegular size={14} /> },
        { id: 'show-archived', label: t('showArchived'), icon: <IconQueueOutlineRegular size={14} /> },
        { id: 'only-archived', label: t('onlyArchived'), icon: <IconArchiveCheckOutlineRegular size={14} /> },
      ]}
      onSelect={(id) => {
        if (id === 'manual' || id === 'recent' || id === 'state') onSort(id)
        else if (id === 'hide-archived') onArchivedFilter('default')
        else if (id === 'show-archived') onArchivedFilter('show')
        else if (id === 'only-archived') onArchivedFilter('only')
        setOpen(false)
      }}
      anchor={
        <Tooltip label={t('viewOptions')} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('viewOptions')}
            aria-expanded={open}
            disabled={disabled}
            onClick={() => setOpen((value) => !value)}
          >
            <IconSlidersTwoOutlineRegular />
          </button>
        </Tooltip>
      }
    />
  )
}

/** Quiet borderless workspace context: the Menu and keyboard behavior stay native. */

/** `state` orders each category by waiting → unseen/unhandled → running → other. */
export type { OrganizationSort } from './sort-preference.ts'

/** How long a waiting report stays suppressed while the Host catches up, in ms. */
const WAITING_REPORT_RETRY_MS = 15_000

/** How long a missing title still counts as an in-flight projection after the list mounts. */
const TITLE_SETTLE_MS = 1200

/** Session rows one category shows before it adds its own "show more" row. */
export const CATEGORY_PREVIEW_ROWS = 10

/**
 * Highest preview an attention-bearing row raises by itself. A Session deep in a long
 * category that is running, waiting or unread still stays visible, but one such row must
 * not unfold the whole list: past this index the reader asks for the rest explicitly.
 */
export const CATEGORY_PREVIEW_AUTO_MAX = 50

/**
 * Smallest preview that covers every row the reader must not have to ask for: running,
 * waiting for input, carrying a running subagent, holding an unread completion, the Session
 * the main view is showing, or the row the keyboard just moved to.
 *
 * The Session in front is the one row that is neither attention nor capped. A reader reaches
 * one without touching this list — a page load, a fork, a menu elsewhere — and then has no way
 * to unfold the category that hides it, so its position has to be honoured however deep it
 * sorts. Attention past {@link CATEGORY_PREVIEW_AUTO_MAX} keeps waiting for "show more".
 */
function requiredPreview(rows: readonly Row[], attention: (row: Row) => boolean, current?: string): number {
  let index = 0
  let required = 0
  for (const row of rows) {
    index += 1
    if (row.summary.id === current) {
      required = index
      continue
    }
    if (index <= CATEGORY_PREVIEW_AUTO_MAX && attention(row)) required = index
  }
  return required
}

const EMPTY_COUNTS: WorkspaceHeaderCounts = Object.freeze({ running: 0, attention: 0, total: 0 })

/**
 * Changes that settle the list without motion. Folding belongs here: category headers are
 * sticky and must never become transform targets, so a fold re-lays out the whole list at
 * once. Gliding only the session rows would leave every header below detached from its own
 * rows for the length of the animation, which reads as the whole list moving at random.
 */
export function organizationListResetKey(
  workspaceId: string,
  classificationEnabled: boolean,
  sort: OrganizationSort,
  archivedFilter: ArchivedFilter,
  query: string,
  folded: ReadonlySet<string>,
): string {
  return JSON.stringify([workspaceId, classificationEnabled, sort, archivedFilter, query, [...folded].sort()])
}

/**
 * Header totals for one scope: what needs the user, what is executing, and how much the scope
 * holds. Unfiled blanks do not count; an explicitly filed blank does. The archived filter decides
 * the rest — asking to see
 * archived rows adds them to all three numbers, so a header always describes what the list can
 * show. The search box deliberately stays out of it: typing narrows rows, not the scope.
 * `attention` merges the waiting prompt with both completion reminders (unviewed and the
 * already-opened, unhandled one), so opening a Session cannot hide it.
 */
/** An explicitly filed blank is already a row; ordinary unfiled blanks stay hidden. */
function filedBlank(row: Row): boolean {
  return row.summary.blank && row.assignment?.source === 'manual' && row.assignment.taskSetId !== null
}
function scopeCounts(
  rows: readonly Row[],
  taskStates: ReadonlyMap<string, SessionTaskState>,
  archivedFilter: ArchivedFilter,
): WorkspaceHeaderCounts {
  let running = 0,
    attention = 0,
    total = 0
  for (const row of rows) {
    if ((row.summary.blank && !filedBlank(row)) || !archivedVisible(archivedFilter, row.archived)) continue
    total++
    const state = taskStateOf(row, taskStates)
    if (state === 'running') running++
    else if (state !== 'idle') attention++
  }
  return { running, attention, total }
}

type ListProps = OrganizationBodyProps & {
  workspace?: WorkspaceView
  /** Scope used when there is no Workspace object, i.e. the reserved bucket. */
  scopeId?: string
  state: OrganizationClientState
  rows: readonly Row[]
  details: boolean
  enabled: boolean
  toolbarActive: boolean
  onRefresh: () => void
  onMutate: (operation: OrganizationMutation) => Promise<boolean>
  /** Host-owned task markers for the rows and their group headers. */
  taskStates: ReadonlyMap<string, SessionTaskState>
  onAcknowledge: (sessionId: string) => void
  onStartSession: (
    workspaceId: string,
    template?: EntryTemplate,
    signal?: AbortSignal,
  ) => Promise<EntryTemplateOutcome | undefined>
  /** Report a live approval/input block so the Host can persist `waiting`. */
  onReportWaiting: (sessionId: string, waiting: boolean) => void
  /** Tell the Host this Session was opened (`unviewed` → `unacknowledged`). */
  onViewSession: (sessionId: string) => void
  /** Claim, or drop, the engagement the Host reads when a turn ends. */
  onEngageSession: (sessionId: string | null) => void
  /** Absent when the Host cannot rename, which leaves every row title inert. */
  onRenameSession?: ((sessionId: string, title: string) => Promise<void>) | undefined
  /** The row's own archive and pin buttons; absent when the Workspace service is unavailable. */
  onArchiveSession?: ((sessionId: string) => Promise<'archived' | 'busy' | 'failed'>) | undefined
  onStopAndArchiveSession?: ((sessionId: string) => Promise<boolean>) | undefined
  onUnarchiveSession?: ((sessionId: string) => Promise<void>) | undefined
  onPinSession?: ((sessionId: string) => Promise<void>) | undefined
  onUnpinSession?: ((sessionId: string) => Promise<void>) | undefined
  /** Report an archive so the view can offer the same undo the native toast offers. */
  onArchived: (sessionId: string, title: string) => void
  /** Blank Sessions already in this workspace; a new id means one was just created. */
  blankIds: readonly string[]
  /** Drag bag for this section's own header; absent for the synthetic bucket. */
  workspaceDrag?: Record<string, unknown> | undefined
  sort: OrganizationSort
  archivedFilter: ArchivedFilter
  query: string
  /** Session ids the Host matched in message content for the current search. */
  contentMatches: ReadonlySet<string>
}
function OrganizationList({
  workspace,
  scopeId,
  state,
  rows,
  details,
  enabled,
  toolbarActive,
  wide,
  t,
  presets,
  renderSlot,
  renderFactorySlot,
  useContextMenu,
  useSessionAccess,
  useContextMenuOpener,
  onOpenSession,
  rememberMenu,
  onRefresh,
  onMutate,
  sort,
  archivedFilter,
  query,
  contentMatches,
  closeOwnedMenu,
  taskStates,
  onAcknowledge,
  onStartSession,
  onStartCategorySession,
  onReportWaiting,
  onViewSession,
  onEngageSession,
  onRenameSession,
  onArchiveSession,
  onStopAndArchiveSession,
  onUnarchiveSession,
  onPinSession,
  onUnpinSession,
  onArchived,
  workspaceDrag,
  resolveWorkspaceMenu,
}: ListProps) {
  const snapshot = state.snapshot
  const workspaceId = workspace?.workspaceId ?? scopeId ?? ''
  const workspaceName = workspace ? workspace.title || workspace.path : t('ungroupedSessions')
  // Entry template: each field independently prefers the category and falls back to the
  // Workspace default. Two configured prompts are never concatenated.
  const entryTemplateOf = (group: TaskSet | undefined): EntryTemplate | undefined => {
    const defaults = snapshot?.defaults
    const prompt = group?.prompt ?? defaults?.prompt
    const agentPreset = group?.agentPreset ?? defaults?.agentPreset
    // Nothing configured anywhere: call the Host exactly as before this feature existed.
    if (prompt === undefined && agentPreset === undefined) return undefined
    return {
      ...(prompt === undefined ? {} : { prompt }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
    }
  }
  const [entryNotice, setEntryNotice] = React.useState<string>()
  const categoryCreation = React.useRef<AbortController>()
  const [categoryStarting, setCategoryStarting] = React.useState(false)
  React.useEffect(() => {
    if (!enabled || !toolbarActive) categoryCreation.current?.abort()
    if (categoryCreation.current?.signal.aborted) setCategoryStarting(false)
    return () => categoryCreation.current?.abort()
  }, [enabled, toolbarActive, workspaceId])
  const startSession = (workspace: string, template: EntryTemplate | undefined, taskSetId?: string): void => {
    // connectWorkspace coalesces concurrent blanks. Block a second category click for
    // this entire transaction, not just the later HTTP write, so two categories cannot
    // race to file the same blank. A workspace-header start supersedes the old intent.
    if (taskSetId !== undefined && categoryCreation.current && !categoryCreation.current.signal.aborted) return
    categoryCreation.current?.abort()
    const request = new AbortController()
    categoryCreation.current = request
    setEntryNotice(undefined)
    if (taskSetId !== undefined) setCategoryStarting(true)
    void (async () => {
      try {
        const outcome =
          taskSetId === undefined
            ? await (template === undefined
                ? onStartSession(workspace)
                : onStartSession(workspace, template, request.signal))
            : await onStartCategorySession(workspace, taskSetId, template, request.signal)
        if (request.signal.aborted) return
        const messages: string[] = []
        const promptOutcome = typeof outcome === 'object' ? outcome.promptOutcome : outcome
        if (typeof outcome === 'object') messages.push(t('entryPresetMissing', { name: outcome.presetFallback }))
        if (promptOutcome === 'kept') messages.push(t('entryPromptKept'))
        else if (promptOutcome === 'failed') messages.push(t('entryPromptFailed'))
        else if (promptOutcome === 'category-failed') messages.push(t('entryCategoryFailed'))
        if (messages.length > 0) setEntryNotice(messages.join(' '))
      } catch {
        if (!request.signal.aborted)
          setEntryNotice(t(taskSetId === undefined ? 'entryPromptFailed' : 'entryCategoryFailed'))
      } finally {
        if (categoryCreation.current === request) {
          categoryCreation.current = undefined
          if (!request.signal.aborted) setCategoryStarting(false)
        }
      }
    })()
  }
  const classificationEnabled = !!snapshot && snapshot.classificationEnabled !== false
  const disabled = !enabled || (workspaceId !== '' && (state.status !== 'ready' || state.pending || !snapshot))
  // Fold state is this browser's preference: read once on mount, then only explicit
  // toggles write it back.
  const initialFolds = React.useRef(readOrganizationFolds(browserStorage()))
  const [workspaceExpanded, setWorkspaceExpanded] = React.useState(
    () => initialFolds.current.workspaces[workspaceId || 'ungrouped'] ?? true,
  )
  const workspaceContentId = React.useId()
  const [dialog, setDialog] = React.useState<Dialog>()
  /** The row whose title was double-clicked; it owns the draft until the dialog settles. */
  const [renameTarget, setRenameTarget] = React.useState<{ sessionId: string; title: string }>()
  /** A Session the Host refused to archive because it is still working. */
  const [archiveTarget, setArchiveTarget] = React.useState<{ sessionId: string; title: string }>()
  const toggleArchive = (row: Row): void => {
    const sessionId = row.summary.id
    const title = sessionTitleOf(row.summary) || t('untitled')
    if (row.archived) {
      void onUnarchiveSession?.(sessionId).catch(() => setAnnouncement(t('archiveFailed')))
      return
    }
    void onArchiveSession?.(sessionId).then(
      (result) => {
        if (result === 'archived') onArchived(sessionId, title)
        // The Host names the work it would stop; asking first is the native behaviour.
        else if (result === 'busy') setArchiveTarget({ sessionId, title })
        else setAnnouncement(t('archiveFailed'))
      },
      () => setAnnouncement(t('archiveFailed')),
    )
  }
  const togglePin = (row: Row): void => {
    const call = row.pinned ? onUnpinSession : onPinSession
    void call?.(row.summary.id).catch(() => setAnnouncement(t('pinFailed')))
  }
  /** Category whose description is open for reading; it owns no edit state. */
  const [info, setInfo] = React.useState<TaskSet>()
  const [drag, setDrag] = React.useState<OrganizationDrag>()
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(
    () =>
      new Set(
        Object.entries(initialFolds.current.categories)
          .filter(([, folded]) => folded)
          .map(([key]) => key),
      ),
  )
  /**
   * Categories opened by hovering them while a row is dragged. They are not the reader's
   * fold choice: the whole set is dropped when the drag ends, so a drop leaves the list
   * exactly as it was folded.
   */
  const [springOpen, setSpringOpen] = React.useState<ReadonlySet<string>>(new Set())
  const springTimer = React.useRef(0)
  const springTarget = React.useRef<string | undefined>(undefined)
  const cancelSpringOpen = React.useCallback(() => {
    if (springTimer.current !== 0) window.clearTimeout(springTimer.current)
    springTimer.current = 0
    springTarget.current = undefined
  }, [])
  /**
   * Spring-loaded folder: resting a dragged row on a folded category opens that one
   * category after {@link DRAG_SPRING_OPEN_MS}. Dragging no longer unfolds the whole tree,
   * which used to move every row out from under the pointer.
   */
  const scheduleSpringOpen = React.useCallback(
    (key: string, folded: boolean) => {
      if (!folded) {
        cancelSpringOpen()
        return
      }
      if (springTarget.current === key) return
      cancelSpringOpen()
      springTarget.current = key
      springTimer.current = window.setTimeout(() => {
        springTimer.current = 0
        setSpringOpen((previous) => (previous.has(key) ? previous : new Set(previous).add(key)))
      }, DRAG_SPRING_OPEN_MS)
    },
    [cancelSpringOpen],
  )
  /**
   * Groups the reader opened on purpose. An empty category starts folded, so opening one has
   * to be remembered somewhere other than `collapsed`, or the default would immediately win
   * again on the next render.
   */
  const [opened, setOpened] = React.useState<ReadonlySet<string>>(
    () =>
      new Set(
        Object.entries(initialFolds.current.categories)
          .filter(([, folded]) => !folded)
          .map(([key]) => key),
      ),
  )
  /** Persist one explicit choice, merging whatever another Workspace already stored. */
  const persistFolds = React.useCallback(
    (update: (folds: ReturnType<typeof readOrganizationFolds>) => ReturnType<typeof readOrganizationFolds>) => {
      updateOrganizationFolds(update, browserStorage())
    },
    [],
  )
  const [batchOpen, setBatchOpen] = React.useState(false)
  const listElement = React.useRef<HTMLElement>(null)
  const batchMenuTrigger = React.useRef<HTMLButtonElement>()
  const batchFocusEpoch = React.useRef(0)
  // Batch candidates are native roots, not the search/archive-filtered visible rows.
  const batchSessionIds = React.useMemo(
    () =>
      rows
        .filter(
          (row) =>
            isOrdinaryOrganizationSession(row.summary) &&
            !row.summary.blank &&
            !row.archived &&
            (row.assignment?.taskSetId ?? null) === null &&
            row.assignment?.locked !== true,
        )
        .map((row) => row.summary.id),
    [rows],
  )
  const unclassified = batchSessionIds.length
  // One Session's "reclassify now" arrives from the shared Session menu. A section only
  // answers for a Session it lists, so the Workspace that owns the row opens the dialog.
  const reclassify = React.useSyncExternalStore(subscribeReclassify, reclassifyRequest, () => undefined)
  const [reclassifyId, setReclassifyId] = React.useState<string>()
  React.useEffect(() => {
    if (!enabled || !toolbarActive || reclassify === undefined) return
    if (!rows.some((row) => row.summary.id === reclassify.sessionId) || !snapshot) return
    if (!classificationEnabled) {
      setReclassifyId(undefined)
      setRefusal('classificationDisabled')
      setAnnouncement(t('classificationDisabled'))
      clearReclassify(reclassify.serial)
      return
    }
    setReclassifyId(reclassify.sessionId)
    clearReclassify(reclassify.serial)
  }, [reclassify, rows, enabled, toolbarActive, snapshot, classificationEnabled, t])
  const scopedSessionIds = reclassifyId === undefined ? undefined : [reclassifyId]

  const [dropTarget, setDropTarget] = React.useState<{ key: string; edge: OrganizationDropEdge }>()
  const [announcement, setAnnouncement] = React.useState('')
  /** Visible refusal (the aria status is not enough on a phone): cleared after a moment. */
  const [refusal, setRefusal] = React.useState<OrganizationLocaleKey | undefined>(undefined)
  /** Category that just asked for a new Session; the blank Session lands there. */
  /**
   * Per-category rows the reader asked to see on top of the automatic preview. `0` is the
   * automatic preview itself, so a fold drops back to it without recomputing anything.
   */
  const [previewMore, setPreviewMore] = React.useState<Readonly<Record<string, number>>>({})
  /** Short first-load window in which a missing title is still a pending projection. */
  const [titlesSettled, setTitlesSettled] = React.useState(false)
  const epoch = React.useRef(0)
  const openBatch = () => {
    batchFocusEpoch.current++
    // The launching menu item disappears before Modal can restore focus. Keep our
    // own WorkspaceHeader menu trigger, never a native/foreign sidebar element.
    batchMenuTrigger.current =
      listElement.current?.querySelector<HTMLButtonElement>(
        'header[data-workspace-key] button[aria-haspopup="menu"]',
      ) ?? undefined
    setBatchOpen(true)
  }
  const changeBatchOpen = (next: boolean) => {
    const focusEpoch = ++batchFocusEpoch.current
    setBatchOpen(next)
    if (!next) {
      const generation = epoch.current
      const trigger = batchMenuTrigger.current
      requestAnimationFrame(() => {
        if (enabled && generation === epoch.current && focusEpoch === batchFocusEpoch.current && trigger?.isConnected)
          trigger.focus()
      })
    }
  }
  const dragRef = React.useRef<OrganizationDrag>()
  const dragRevision = React.useRef(0)
  const clearDrag = React.useCallback(() => {
    cancelSpringOpen()
    setSpringOpen((previous) => (previous.size === 0 ? previous : new Set()))
    dragRef.current = undefined
    setDrag(undefined)
    setDropTarget(undefined)
  }, [cancelSpringOpen])
  /** A refusal has to be visible on a touch screen, where nothing else reports the drop. */
  const refuse = React.useCallback(
    (key: OrganizationLocaleKey) => {
      setRefusal(key)
      setAnnouncement(t(key))
    },
    [t],
  )
  React.useEffect(() => {
    if (refusal === undefined) return
    const timer = window.setTimeout(() => setRefusal(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [refusal])
  React.useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearDrag()
    }
    document.addEventListener('keydown', cancel)
    window.addEventListener('blur', clearDrag)
    return () => {
      epoch.current++
      dragRef.current = undefined
      document.removeEventListener('keydown', cancel)
      window.removeEventListener('blur', clearDrag)
    }
  }, [clearDrag])
  React.useEffect(() => {
    if (!enabled) {
      epoch.current++
      setDialog(undefined)
      setBatchOpen(false)
      clearDrag()
    }
  }, [enabled, clearDrag])
  React.useEffect(() => {
    epoch.current++
    clearDrag()
    setDialog(undefined)
    setBatchOpen(false)
  }, [classificationEnabled, clearDrag])
  const submit = async (operation: OrganizationMutation) => {
    const generation = epoch.current
    const success = await onMutate(operation)
    if (success && generation === epoch.current) setDialog(undefined)
    return success
  }
  /**
   * Change category and placement together. `beforeSessionId` is the Session that should
   * follow the moved one in the destination, or null for the end of the list.
   */
  const move = (
    row: Row,
    taskSetId: string | null,
    beforeSessionId?: string | null,
    expectedAssignmentRevision = row.assignment?.revision ?? 0,
  ) =>
    snapshot &&
    submit({
      action: 'move',
      requestId: organizationRequestId(),
      workspaceId,
      sessionId: row.summary.id,
      taskSetId,
      expectedAssignmentRevision,
      ...(beforeSessionId === undefined ? {} : { beforeSessionId }),
    })
  const reorder = (groupId: string, offset: number) => {
    if (!snapshot || disabled) return
    const ids = snapshot.taskSets.map((group) => group.id),
      index = ids.indexOf(groupId),
      target = index + offset
    if (target < 0 || target >= ids.length) return
    const item = ids.splice(index, 1)[0]!
    ids.splice(target, 0, item)
    void submit({
      action: 'reorder',
      requestId: organizationRequestId(),
      workspaceId,
      taskSetIds: ids,
      expectedRosterRevision: snapshot.rosterRevision,
    })
  }
  const visible = React.useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    const categories = new Set(snapshot?.taskSets.map((group) => group.id))
    return rows.filter(
      (row) =>
        (!row.summary.blank || (filedBlank(row) && categories.has(row.assignment?.taskSetId ?? ''))) &&
        archivedVisible(archivedFilter, row.archived) &&
        (!needle ||
          contentMatches.has(row.summary.id) ||
          (deliveredName(row.summary) || t('untitled')).toLocaleLowerCase().includes(needle)),
    )
  }, [rows, archivedFilter, query, contentMatches, classificationEnabled, snapshot])
  const grouped = React.useMemo(() => {
    const validGroups = new Set(classificationEnabled ? snapshot?.taskSets.map((group) => group.id) : [])
    const order = new Map(snapshot?.sessionOrder.map((id, index) => [id, index]))
    const rank = (row: Row) => order.get(row.summary.id) ?? Infinity
    const buckets = new Map<string | null, Row[]>()
    for (const row of visible) {
      const taskSetId = validGroups.has(row.assignment?.taskSetId ?? '') ? (row.assignment?.taskSetId ?? null) : null
      const bucket = buckets.get(taskSetId) ?? []
      bucket.push(row)
      buckets.set(taskSetId, bucket)
    }
    for (const bucket of buckets.values())
      bucket.sort((a, b) => {
        // A pinned Session leads its category; the chosen order still decides inside the
        // pinned block and inside the rest, so pinning never rewrites the owned order.
        const pinned = Number(b.pinned) - Number(a.pinned)
        if (pinned !== 0) return pinned
        if (sort === 'recent') return b.summary.updatedAt - a.summary.updatedAt || rank(a) - rank(b)
        if (sort === 'state')
          return (
            STATE_PRIORITY[taskStateOf(a, taskStates)] - STATE_PRIORITY[taskStateOf(b, taskStates)] ||
            b.summary.updatedAt - a.summary.updatedAt ||
            rank(a) - rank(b)
          )
        return rank(a) - rank(b)
      })
    return buckets
  }, [visible, snapshot, sort, classificationEnabled, taskStates])
  // Counts ignore the search box but follow the archived filter, so they are derived from
  // every row of the scope rather than from `visible`; see `scopeCounts` for the exact rules.
  const countsByGroup = React.useMemo(() => {
    const validGroups = new Set(classificationEnabled ? snapshot?.taskSets.map((group) => group.id) : [])
    const buckets = new Map<string | null, Row[]>()
    for (const row of rows) {
      const taskSetId = validGroups.has(row.assignment?.taskSetId ?? '') ? (row.assignment?.taskSetId ?? null) : null
      const bucket = buckets.get(taskSetId) ?? []
      bucket.push(row)
      buckets.set(taskSetId, bucket)
    }
    const counts = new Map<string | null, WorkspaceHeaderCounts>()
    for (const [taskSetId, members] of buckets) counts.set(taskSetId, scopeCounts(members, taskStates, archivedFilter))
    return counts
  }, [rows, snapshot, classificationEnabled, taskStates, archivedFilter])
  const workspaceCounts = React.useMemo(
    () => scopeCounts(rows, taskStates, archivedFilter),
    [rows, taskStates, archivedFilter],
  )
  // One index per snapshot: the previous per-call scan rebuilt a Set and walked
  // every assignment for each rendered group and each drag hover.
  const groupIndex = React.useMemo(() => {
    const valid = new Set(snapshot?.taskSets.map((group) => group.id))
    const index = new Map<string, string | null>()
    for (const assignment of classificationEnabled ? (snapshot?.assignments ?? []) : [])
      index.set(assignment.sessionId, valid.has(assignment.taskSetId ?? '') ? (assignment.taskSetId as string) : null)
    return index
  }, [snapshot, classificationEnabled])
  const groupOf = React.useCallback(
    (sessionId: string): string | null => groupIndex.get(sessionId) ?? null,
    [groupIndex],
  )
  /** Manual order is one owned sequence; inserting before a neighbour reorders just this list. */
  const orderBefore = (sessionId: string, beforeSessionId: string | null) =>
    snapshot &&
    submit({
      action: 'order-session',
      requestId: organizationRequestId(),
      workspaceId,
      sessionId,
      beforeSessionId,
      expectedRevision: snapshot.revision,
    })
  const groupLabel = (taskSetId: string | null) =>
    taskSetId
      ? (snapshot?.taskSets.find((group) => group.id === taskSetId)?.name ?? t('uncategorized'))
      : t('uncategorized')
  /**
   * The one name a row has: drawn by the row itself and spoken by its announcements, so the two
   * can never disagree while a projection is in flight.
   */
  const rowLabel = (row: Row): string =>
    row.summary.blank ? t('newSession') : deliveredName(row.summary) || t('untitled')
  /** Announce only what the server accepted; a refused write keeps the previous message. */
  const announceAfter = (
    pending: Promise<boolean> | undefined | false,
    key: OrganizationLocaleKey,
    params: Record<string, unknown> = {},
  ): void => {
    if (!pending) return
    void pending.then((ok) => {
      if (ok) setAnnouncement(t(key, params))
    })
  }
  /**
   * A category header accepts a dragged Session (move into this category). Reordering the
   * categories themselves belongs to the whole section: a header is only 32px of a category
   * that may be hundreds of pixels tall, so aiming at it was the difference between the drop
   * landing and silently doing nothing.
   */
  const categoryHeaderDrag = (taskSetId: string | null, foldedId: string) => {
    const key = `category:${taskSetId ?? 'uncategorized'}`
    // A Session landing on a header always appends, so the header carries the Session's
    // marker. The reserved bucket has no section of its own to reorder, so this is its only
    // marker — including for the drags it can never take part in.
    const marker = dropTarget?.key === key && drag?.kind === 'session' ? dropTarget.edge : undefined
    return {
      ...(marker === undefined ? {} : { dropEdge: marker }),
      draggable: !disabled && !!snapshot && taskSetId !== null,
      ...(taskSetId === null
        ? {}
        : {
            onDragStart: (event: React.DragEvent<HTMLElement>) => {
              if (disabled || !snapshot) {
                event.preventDefault()
                return
              }
              const payload: OrganizationDrag = { kind: 'category', id: taskSetId, workspaceId }
              dragRef.current = payload
              setDrag(payload)
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData(ORGANIZATION_DRAG_MIME, writeOrganizationDrag(payload))
            },
            onDragEnd: clearDrag,
          }),
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        // Sessions only; a dragged category is handled by the section that owns this header.
        if (disabled || dragRef.current?.kind !== 'session') return
        if (!event.dataTransfer.types.includes(ORGANIZATION_DRAG_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        const edge = organizationDropEdge(rect, event.clientY)
        setDropTarget((current) => (current?.key === key && current.edge === edge ? current : { key, edge }))
        // A dragged Session resting here opens this one category; the pointer can then pick
        // a position inside it instead of being limited to the header.
        scheduleSpringOpen(foldedId, foldedIds.has(foldedId))
      },
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        // Leave category payloads to the section's handler below: this one clears the drag.
        if (dragRef.current?.kind !== 'session') return
        event.preventDefault()
        const payload = readOrganizationDrag(event.dataTransfer.getData(ORGANIZATION_DRAG_MIME), workspaceId)
        const local = dragRef.current
        const admitted = payload !== undefined && payload.id === local?.id && payload.kind === local?.kind && !disabled
        clearDrag()
        if (!admitted || payload === undefined) return
        if (payload.kind !== 'session') return
        const row = rows.find((item) => item.summary.id === payload.id)
        if (row === undefined) return
        const destination = taskSetId
        if (groupOf(row.summary.id) === destination) return
        // A row dropped into a category the reader had folded must not disappear inside it:
        // filing it there is an explicit open, exactly like creating one there.
        if (collapsed.has(foldedId)) {
          setCollapsed((previous) => {
            const next = new Set(previous)
            next.delete(foldedId)
            return next
          })
          setOpened((previous) => {
            const next = new Set(previous)
            next.add(foldedId)
            return next
          })
          persistFolds((folds) => withCategoryFolded(folds, foldedId, false))
        }
        // Dropping onto a header has no row to anchor against, so the row keeps the end.
        announceAfter(move(row, destination, null, dragRevision.current), 'moved', {
          name: rowLabel(row),
          group: groupLabel(destination),
        })
      },
    }
  }
  /**
   * The whole category is the reorder target, not just its 32px header. The pointer's half
   * of the section decides the side, and the marker renders on the section's own edges, so
   * the line appears where the category would land instead of under a header far from it.
   */
  const categorySectionDrag = (taskSetId: string | null) => {
    if (taskSetId === null) return {}
    const key = `category:${taskSetId}`
    const marker =
      dropTarget?.key === key && drag?.kind === 'category' && drag.id !== taskSetId ? dropTarget.edge : undefined
    return {
      ...(marker === undefined ? {} : { 'data-drop-edge': marker }),
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        if (disabled || dragRef.current?.kind !== 'category') return
        if (!event.dataTransfer.types.includes(ORGANIZATION_DRAG_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        const edge = organizationDropEdge(rect, event.clientY)
        setDropTarget((current) => (current?.key === key && current.edge === edge ? current : { key, edge }))
      },
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        if (dragRef.current?.kind !== 'category') return
        event.preventDefault()
        const payload = readOrganizationDrag(event.dataTransfer.getData(ORGANIZATION_DRAG_MIME), workspaceId)
        const admitted =
          payload !== undefined && payload.kind === 'category' && payload.id === dragRef.current?.id && !disabled
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        const edge = organizationDropEdge(rect, event.clientY)
        clearDrag()
        if (!admitted || payload === undefined) return
        dropOnCategory(payload.id, taskSetId, edge)
      },
    }
  }
  /** The Session that follows `sessionId` inside its rendered category, or null at the end. */
  const neighbourAfter = (sessionId: string): string | null => {
    const members = grouped.get(groupOf(sessionId)) ?? []
    const index = members.findIndex((row) => row.summary.id === sessionId)
    return members[index + 1]?.summary.id ?? null
  }
  const dropOnRow = (draggedId: string, target: Row, edge: OrganizationDropEdge) => {
    setDropTarget(undefined)
    if (disabled || !snapshot || draggedId === target.summary.id) return
    const source = rows.find((row) => row.summary.id === draggedId)
    if (!source) return
    // The pointer's half picks the placement, exactly like the native browser.
    const destination = groupOf(target.summary.id)
    // The pinned block is not a drop target: releasing over it lands at the top of the
    // rest, so a drop can never write an order the pinned-first render would ignore.
    const before =
      target.pinned && !source.pinned
        ? ((grouped.get(destination) ?? []).find((row) => !row.pinned)?.summary.id ?? null)
        : edge === 'after'
          ? neighbourAfter(target.summary.id)
          : target.summary.id
    if (groupOf(draggedId) === destination) {
      // Under "recently updated"/"needs attention first" the visible order is not the owned
      // order, so a reorder would write data while the list stays put: refuse it visibly.
      if (sort !== 'manual') {
        refuse('orderManualOnly')
        return
      }
      announceAfter(orderBefore(draggedId, before), 'ordered', { name: rowLabel(source) })
    } else {
      // Category and placement travel together, so the row lands where it was released.
      announceAfter(move(source, destination, before), 'moved', {
        name: rowLabel(source),
        group: groupLabel(destination),
      })
    }
  }
  /** Reorder categories by dropping one header onto another; `未分类` always stays last. */
  const dropOnCategory = (draggedId: string, targetId: string, edge: OrganizationDropEdge) => {
    setDropTarget(undefined)
    if (!snapshot || disabled || draggedId === targetId) return
    const order = snapshot.taskSets.map((group) => group.id)
    const from = order.indexOf(draggedId)
    if (from === -1) return
    const rest = order.filter((id) => id !== draggedId)
    const at = rest.indexOf(targetId)
    if (at === -1) return
    rest.splice(edge === 'after' ? at + 1 : at, 0, draggedId)
    if (rest.every((id, index) => id === order[index])) return
    void submit({
      action: 'reorder',
      requestId: organizationRequestId(),
      workspaceId,
      taskSetIds: rest,
      expectedRosterRevision: snapshot.rosterRevision,
    })
  }
  /** One row's drag contract: half-row placement, and the local identity fence on drop. */
  const sessionRowDrag = (row: Row) => {
    const key = `session:${row.summary.id}`
    const marker = dropTarget?.key === key && drag?.id !== row.summary.id ? dropTarget.edge : undefined
    return {
      ...(marker === undefined ? {} : { dropEdge: marker }),
      onDragStart: (event: React.DragEvent) => {
        // The reserved ungrouped bucket has no Workspace object but owns its own snapshot,
        // assignments and order, so it must stay draggable like a real Workspace.
        if (disabled || !snapshot) {
          event.preventDefault()
          return
        }
        const payload: OrganizationDrag = { kind: 'session', id: row.summary.id, workspaceId }
        dragRef.current = payload
        dragRevision.current = row.assignment?.revision ?? 0
        setDrag(payload)
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData(ORGANIZATION_DRAG_MIME, writeOrganizationDrag(payload))
      },
      onDragEnd: clearDrag,
      onDragOver: (event: React.DragEvent) => {
        if (disabled || dragRef.current?.kind !== 'session') return
        if (!event.dataTransfer.types.includes(ORGANIZATION_DRAG_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        setDropTarget({ key, edge: organizationDropEdge(rect, event.clientY) })
      },
      onDragLeave: () => setDropTarget((current) => (current?.key === key ? undefined : current)),
      onDrop: (event: React.DragEvent) => {
        // A dragged category belongs to the section: claiming the drop here would stop it
        // before the category handler ever sees it.
        if (dragRef.current?.kind !== 'session') return
        if (!event.dataTransfer.types.includes(ORGANIZATION_DRAG_MIME)) return
        event.preventDefault()
        event.stopPropagation()
        const payload = readOrganizationDrag(event.dataTransfer.getData(ORGANIZATION_DRAG_MIME), workspaceId)
        if (payload?.kind !== 'session' || payload.id !== dragRef.current?.id) return
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        dropOnRow(payload.id, row, organizationDropEdge(rect, event.clientY))
      },
    }
  }
  const keyboardMove = (row: Row, direction: 'up' | 'down' | 'previous' | 'next') => {
    if (disabled || !snapshot) return
    const taskSetId = groupOf(row.summary.id)
    if ((direction === 'up' || direction === 'down') && sort !== 'manual') {
      setAnnouncement(t('orderManualOnly'))
      return
    }
    if (direction === 'previous' || direction === 'next') {
      if (!classificationEnabled) return
      const ids = groups.map((group) => group?.id ?? null),
        index = ids.indexOf(taskSetId),
        target = index + (direction === 'previous' ? -1 : 1)
      if (target < 0 || target >= ids.length) return
      announceAfter(move(row, ids[target] ?? null), 'moved', {
        name: rowLabel(row),
        group: groupLabel(ids[target] ?? null),
      })
      return
    }
    const members = grouped.get(taskSetId) ?? [],
      index = members.findIndex((item) => item.summary.id === row.summary.id),
      neighbourIndex = index + (direction === 'up' ? -1 : 1),
      neighbour = members[neighbourIndex]
    if (!neighbour) return
    // Pinned Sessions keep the top of their category, so a move across that boundary would
    // write an order the render ignores: say why instead of silently doing nothing.
    if (row.pinned || neighbour.pinned) {
      setAnnouncement(t('pinnedFirst'))
      return
    }
    // A keyboard move has to land on a rendered row: reveal it rather than moving focus
    // into a row the category preview keeps folded.
    const previewKey = taskSetId === null ? 'uncategorized' : `task-set:${taskSetId}`
    setPreviewMore((previous) =>
      (previous[previewKey] ?? 0) >= neighbourIndex + 1 ? previous : { ...previous, [previewKey]: neighbourIndex + 1 },
    )
    // Moving down places this row after the neighbour; moving up places it before.
    const before = direction === 'up' ? neighbour.summary.id : (members[index + 2]?.summary.id ?? null)
    announceAfter(orderBefore(row.summary.id, before), 'ordered', { name: rowLabel(row) })
  }
  // The browser is the only place that knows about an approval/input prompt, so it
  // reports that live fact and the Host keeps it as `waiting`.
  //
  // Reporting has to converge rather than remember: the last value sent per Session
  // suppresses a resend while the Host catches up, and the entry is forgotten as
  // soon as the Host agrees — otherwise the same transition later (waiting → turn
  // resumed → waiting again) would be swallowed and the amber marker would stick on
  // the old state. A short cooldown retries a report that never landed.
  const reported = React.useRef(new Map<string, { waiting: boolean; at: number }>())
  React.useEffect(() => {
    if (!enabled) return
    const now = Date.now()
    for (const row of rows) {
      const id = row.summary.id,
        host = taskStates.get(id),
        waiting = row.status === 'pending',
        last = reported.current.get(id)
      // The Host already holds this value: nothing to say, and a future identical
      // transition must be reported again.
      if (waiting ? host === 'waiting' : host !== 'waiting') {
        if (last !== undefined) reported.current.delete(id)
        continue
      }
      if (last?.waiting === waiting && now - last.at < WAITING_REPORT_RETRY_MS) continue
      reported.current.set(id, { waiting, at: now })
      onReportWaiting(id, waiting)
    }
    // Rows that left the list keep no entry, so the map cannot grow with history.
    if (reported.current.size > 0) {
      const present = new Set<string>(rows.map((row) => row.summary.id))
      for (const id of reported.current.keys()) if (!present.has(id)) reported.current.delete(id)
    }
  }, [rows, taskStates, onReportWaiting, enabled])
  // Do not add another state resolver here: the comparator must see exactly this marker.
  // The marker is the Host's record as-is. It used to be softened to `unacknowledged` for
  // the row the main view was showing, which read "already seen" for a turn that finished
  // while the reader was in another application; whether that turn was seen is now decided
  // by the Host from the browser's engagement claim, so there is nothing to soften here.
  /**
   * The Session the main view is showing, as this list sees it. Leaving it settles the
   * reminder, and acting in it while it is in front claims the engagement the Host reads
   * when a turn ends; see `useSessionEngagement`.
   */
  const watched = watchedSessionOf(rows.filter((row) => isOrdinaryOrganizationSession(row.summary)))
  const { engage } = useSessionEngagement({
    enabled,
    watched,
    states: taskStates,
    onViewSession,
    onEngageSession,
  })
  // One timer per Workspace section, not one per row: a title that has not arrived within this
  // window is no longer "loading" and falls back to the localized untitled label.
  React.useEffect(() => {
    const timer = setTimeout(() => setTitlesSettled(true), TITLE_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [])
  /**
   * A row whose name has not been delivered yet, during the first-load window only. A name this
   * list already showed is never a placeholder again: the row keeps it until the Host delivers a
   * newer one, and a Session the Host has never named keeps the honest "Untitled" label.
   */
  const titlePending = (row: Row): boolean => !row.summary.blank && deliveredName(row.summary) === '' && !titlesSettled
  const directRow = (row: Row) => (
    <li key={row.summary.id} className={css.rowItem} data-row-key={`session:${row.summary.id}`}>
      <SessionRow
        summary={row.summary}
        status={row.status}
        pendingKind={row.pendingKind}
        marker={taskStateOf(row, taskStates)}
        failed={row.failed}
        runningSubagents={row.runningSubagents}
        pinned={row.pinned}
        archived={row.archived}
        // The same fact the category rows and the official row read: this is the Session the
        // main view holds, whichever list shape is showing it.
        selected={mainViewHolds(row.summary)}
        {...sessionRowDrag(row)}
        disabled={disabled}
        orderable={!!snapshot && !row.pinned}
        now={Date.now()}
        titlePending={titlePending(row)}
        name={rowLabel(row)}
        t={t}
        useSessionAccess={useSessionAccess}
        useContextMenuOpener={useContextMenuOpener}
        getTriggerProps={(target, handlers, opener) => useContextMenu().getTriggerProps(target, handlers, opener)}
        renderMenuTrigger={({ target, label, opener }) =>
          // `0.3.0` replaced the trigger's `className` with a `size` token, and omitting it
          // renders an unstyled native button — a grey `buttonface` box. `row` is the list-row
          // geometry this strip already uses.
          renderFactorySlot('contextMenu.button', { target, label, size: 'row', opener })
        }
        rememberMenu={rememberMenu}
        onOpen={() => {
          // Opening a row is the reader's own act, so it claims the Session: the Host
          // then treats a turn that ends here as seen, and the converge below settles any
          // reminder already on it.
          engage(row.summary.id)
          onOpenSession(row.summary.id)
        }}
        onArchivedBlocked={() => setAnnouncement(t('archivedNotOpenable'))}
        {...(onRenameSession
          ? {
              onRenameRequest: (sessionId: string, currentTitle: string) =>
                setRenameTarget({ sessionId, title: currentTitle }),
            }
          : {})}
        {...(onArchiveSession ? { onToggleArchive: () => toggleArchive(row) } : {})}
        {...(onPinSession ? { onTogglePin: () => togglePin(row) } : {})}
        onKeyMove={(direction) => keyboardMove(row, direction)}
        onAcknowledge={() => onAcknowledge(row.summary.id)}
      />
    </li>
  )
  const groups: readonly (TaskSet | null)[] = classificationEnabled ? [...(snapshot?.taskSets ?? []), null] : [null]
  /**
   * Sessions this list can actually show under each group. An unfiled blank stays hidden and the
   * archive filter decides the rest, so an empty header stays empty until the reader asks for
   * archived rows; the search box deliberately does not participate, because typing must not
   * fold the groups under the reader.
   */
  const filedByGroup = React.useMemo(() => {
    const counts = new Map<string | null, number>()
    for (const row of rows) {
      if ((row.summary.blank && !filedBlank(row)) || !archivedVisible(archivedFilter, row.archived)) continue
      const id = groupOf(row.summary.id)
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }, [rows, groupOf, archivedFilter])
  /**
   * The folds the list actually renders. A group nobody toggled folds itself while nothing is
   * filed under it: an empty category is a name the reader keeps, not a row they need to see.
   * A toggle — or the category's create icon — records the reader's intent in `opened`, so the
   * default never overrules it.
   */
  const foldedIds = React.useMemo(() => {
    const ids = new Set(collapsed)
    if (!classificationEnabled) return ids
    const entries: readonly (readonly [string, string | null])[] = [
      ...(snapshot?.taskSets ?? []).map((group) => [`task-set:${group.id}`, group.id] as const),
      ['uncategorized', null] as const,
    ]
    for (const [key, taskSetId] of entries) {
      if (ids.has(key) || opened.has(key)) continue
      if ((filedByGroup.get(taskSetId) ?? 0) === 0) ids.add(key)
    }
    // A category the pointer is spring-opening is open for this drag only.
    for (const key of springOpen) ids.delete(key)
    return ids
  }, [collapsed, opened, springOpen, classificationEnabled, snapshot, filedByGroup])
  const groupContentPrefix = React.useId()
  // A category previews the rows a reader must see instead of its whole history. Searching
  // and dragging both need the real list, so they bypass it. Running, waiting, unread and
  // current rows raise the preview by themselves; `unacknowledged` does not, because it stays
  // until the reader presses done and would unfold nearly every category.
  const previewBypass = query.trim() !== ''
  const previewOf = (id: string, members: readonly Row[]) => {
    // Searching needs the real list; dragging only needs the one category under the pointer,
    // which spring-open handles, so a drag no longer lengthens every other category.
    if (previewBypass || springOpen.has(id))
      return { rows: members, hidden: 0, expanded: false, watermark: members.length }
    const base = Math.max(
      CATEGORY_PREVIEW_ROWS,
      requiredPreview(
        members,
        (row) => {
          if (row.pinned) return true
          const state = taskStateOf(row, taskStates)
          return state === 'running' || state === 'waiting' || state === 'unviewed'
        },
        watched,
      ),
    )
    const watermark = Math.max(base, previewMore[id] ?? 0)
    const rows = watermark >= members.length ? members : members.slice(0, watermark)
    const hidden = members.length - rows.length
    // `expanded` means the reader has seen the whole category, not merely that the preview
    // grew: the official list keeps offering "Show {n} more sessions" until nothing is hidden
    // and only then offers to collapse.
    return { rows, hidden, expanded: hidden === 0 && members.length > base, watermark }
  }
  const previews = new Map<string, ReturnType<typeof previewOf>>()
  const previewFor = (id: string, members: readonly Row[]) => {
    const cached = previews.get(id)
    if (cached) return cached
    const preview = previewOf(id, members)
    previews.set(id, preview)
    return preview
  }
  const rowKeys = groups.flatMap((group) => {
    const id = group ? `task-set:${group.id}` : 'uncategorized'
    const members = grouped.get(group?.id ?? null) ?? []
    const preview = previewFor(id, members)
    return classificationEnabled && foldedIds.has(id)
      ? []
      : members.length > 0
        ? [
            ...preview.rows.map((row) => `session:${row.summary.id}`),
            ...(preview.hidden > 0 || preview.expanded ? [`overflow:${id}`] : []),
          ]
        : [`empty:${id}`]
  })
  const now = Date.now()
  // The Session the main view holds keeps its place in this list too; see `useRevealRow` for the
  // one-scroll contract. `currentShown` is a fact about this render, not the rendered list: the
  // key array is rebuilt on every render, and a dependency that changed identity each pass would
  // run the reveal on every poll and every keystroke.
  const currentShown = watched !== undefined && rowKeys.includes(`session:${watched}`)
  useRevealRow({
    enabled,
    current: watched,
    bypassed: previewBypass,
    armed: workspaceExpanded && currentShown,
    // A drag owns this seat's scroll position: the pointer is scrolling it, and a reveal on top
    // of that would move the row out from under the drop.
    dragging: drag !== undefined,
    container: listElement,
  })
  const message = organizationMessage(state)
  return (
    <section
      ref={listElement}
      className={css.list}
      aria-label={workspaceName}
      data-workspace-id={workspaceId || undefined}
      data-ungrouped={!workspace ? '' : undefined}
      hidden={!!query.trim() && !visible.length}
      aria-busy={state.pending || categoryStarting}
    >
      <WorkspaceHeader
        name={workspaceName}
        {...(workspaceDrag ?? {})}
        {...(workspace ? { path: workspace.path } : {})}
        workspaceKey={workspaceId || 'ungrouped'}
        contentId={workspaceContentId}
        expanded={workspaceExpanded}
        classificationEnabled={classificationEnabled}
        counts={workspaceCounts}
        active={enabled}
        // The reserved ungrouped bucket has no Workspace object but still owns its
        // categories, so configuration depends on a ready snapshot, not on one.
        canConfigure={!disabled && !!snapshot}
        configurable={!!workspace}
        // The bucket keeps a durable classification preference under its own scope, so the
        // switch belongs to every row that owns a snapshot rather than only to Workspaces.
        classificationConfigurable
        // The official ProjectRow marks the Workspace that holds the Session the main view
        // is showing; `retainedBy.mainView` is that same fact.
        current={rows.some((row) => mainViewHolds(row.summary))}
        {...(workspace && resolveWorkspaceMenu
          ? {
              // The synthetic bucket has no registry Workspace, so it receives no official
              // actions; only a real one can be renamed or deleted through the shared menu.
              resolveOfficialMenu: () =>
                resolveWorkspaceMenu({
                  kind: 'workspace',
                  value: {
                    workspaceId: workspaceId as WorkspaceMenuTarget['value']['workspaceId'],
                    path: workspace.path,
                    displayTitle: workspaceName,
                  },
                }),
            }
          : {})}
        labels={{
          expand: t('expandWorkspace', { name: workspaceName }),
          collapse: t('collapseWorkspace', { name: workspaceName }),
          menu: t('workspaceMenu', { name: workspaceName }),
          newSession: t('newSession'),
          newCategory: t('create'),
          organize: t('organizeUncategorized'),
          classificationOn: t('enableClassification', { name: workspaceName }),
          classificationOff: t('disableClassification', { name: workspaceName }),
          countsDescription: t('workspaceCounts', { ...workspaceCounts }),
          editDefaults: t('editWorkspace'),
        }}
        onToggle={() => {
          const next = !workspaceExpanded
          setWorkspaceExpanded(next)
          persistFolds((folds) => withWorkspaceExpanded(folds, workspaceId || 'ungrouped', next))
          clearDrag()
          setDialog(undefined)
          closeOwnedMenu()
        }}
        onClassificationChange={(value) => {
          // The reserved bucket persists its preference under its own scope id, so only a
          // missing snapshot blocks the switch; it never needed a Workspace object.
          if (snapshot)
            void submit({
              action: 'set-workspace-classification',
              workspaceId,
              enabled: value,
              requestId: organizationRequestId(),
              expectedRevision: snapshot.revision,
            })
        }}
        {...(workspace
          ? {
              onCreateSession: () => startSession(workspaceId, entryTemplateOf(undefined)),
              // Entry defaults are the Workspace's own, so the bucket has no such item.
              onEditDefaults: () =>
                setDialog({
                  kind: 'workspace-defaults',
                  defaults: snapshot?.defaults,
                  revision: snapshot?.revision ?? '',
                }),
            }
          : {})}
        {...(classificationEnabled
          ? {
              onCreateCategory: () => {
                setWorkspaceExpanded(true)
                setDialog({ kind: 'create', rosterRevision: snapshot!.rosterRevision })
              },
            }
          : {})}
        // Batch filing needs the categories it files into: with classification off the
        // Host refuses it, so the item would only be a dead control in the menu.
        organize={classificationEnabled && unclassified > 0 ? { count: unclassified, open: openBatch } : undefined}

        extraActions={
          classificationEnabled &&
          snapshot &&
          state.status === 'ready' &&
          (unclassified > 0 || batchOpen || scopedSessionIds !== undefined)
            ? renderSlot(ORGANIZATION_TOOLBAR, {
                workspaceId,
                active: toolbarActive,
                wide,
                unclassified,
                sessionIds: scopedSessionIds ?? batchSessionIds,
                ...(scopedSessionIds === undefined ? {} : { reclassify: true }),
                open: batchOpen || scopedSessionIds !== undefined,
                onOpenChange: (next: boolean) => {
                  if (!next) setReclassifyId(undefined)
                  changeBatchOpen(next)
                },
                onApplied: onRefresh,
              })
            : undefined
        }
      />
      <p className={css.srOnly} role="status" aria-live="polite">
        {announcement}
      </p>
      {refusal !== undefined && (
        <p className={css.refusal} role="alert">
          {t(refusal)}
        </p>
      )}
      {workspaceExpanded && workspace && message && (
        <p className={css.notice} role={state.status === 'failed' || state.status === 'invalid' ? 'alert' : 'status'}>
          {t(message)}
          {!state.pending && (
            <Button size="sm" disabled={!enabled} onClick={onRefresh}>
              {t('refresh')}
            </Button>
          )}
        </p>
      )}
      {workspaceExpanded && (
        <div id={workspaceContentId} className={css.workspaceContents}>
          <div className={css.treeMotion}>
            <AnimatedRows
              className={css.groupList}
              rowKeys={rowKeys}
              ready={enabled && state.status === 'ready' && !state.pending && !drag}
              resetKey={organizationListResetKey(
                workspaceId,
                classificationEnabled,
                sort,
                archivedFilter,
                query,
                foldedIds,
              )}
            >
              {classificationEnabled ? (
                groups.map((group, index) => {
                  const id = group ? `task-set:${group.id}` : 'uncategorized',
                    name = group?.name ?? t('uncategorized'),
                    members = grouped.get(group?.id ?? null) ?? [],
                    folded = foldedIds.has(id)
                  return (
                    <section
                      key={id}
                      className={css.group}
                      data-task-set-id={group?.id ?? ''}
                      data-drop-active={drag?.kind === 'session' ? '' : undefined}
                      data-drop-group={
                        drag?.kind === 'session' && groupOf(drag.id) !== (group?.id ?? null) ? '' : undefined
                      }
                      {...categorySectionDrag(group?.id ?? null)}
                    >
                      <GroupHeader
                        name={name}
                        description={group?.description}
                        expanded={!folded}
                        contentId={`${groupContentPrefix}-${index}`}
                        groupKey={id}
                        counts={countsByGroup.get(group?.id ?? null) ?? EMPTY_COUNTS}
                        enabled={enabled}
                        disabled={disabled || categoryStarting}
                        canMoveEarlier={index > 0}
                        canMoveLater={index < (snapshot?.taskSets.length ?? 0) - 1}
                        t={t}
                        onToggle={() => {
                          // The rendered state decides the next one, so the empty-group
                          // default is a real toggle and not a one-way trip.
                          const fold = !folded
                          setCollapsed((previous) => {
                            const next = new Set(previous)
                            if (fold) next.add(id)
                            else next.delete(id)
                            return next
                          })
                          setOpened((previous) => {
                            const next = new Set(previous)
                            if (fold) next.delete(id)
                            else next.add(id)
                            return next
                          })
                          persistFolds((folds) => withCategoryFolded(folds, id, fold))
                        }}
                        // The reserved bucket owns no Workspace: a new Session always belongs
                        // to one, so the bucket offers no creation control at all.
                        {...(workspace
                          ? {
                              onCreate: () => {
                                setCollapsed((previous) => {
                                  const next = new Set(previous)
                                  next.delete(id)
                                  return next
                                })
                                // Creating in an empty category is an explicit open: the new
                                // Session must land in a group the reader can see.
                                setOpened((previous) => {
                                  const next = new Set(previous)
                                  next.add(id)
                                  return next
                                })
                                persistFolds((folds) => withCategoryFolded(folds, id, false))
                                // An explicit category uses the exact created/reused Session:
                                // acknowledged membership precedes draft preparation/navigation.
                                startSession(workspaceId, entryTemplateOf(group ?? undefined), group?.id)
                              },
                            }
                          : {})}
                        onEdit={
                          group
                            ? () =>
                                setDialog({
                                  kind: 'edit',
                                  group,
                                  rosterRevision: snapshot!.rosterRevision,
                                  revision: snapshot!.revision,
                                })
                            : undefined
                        }
                        onShowInfo={group?.description ? () => setInfo(group) : undefined}
                        onDelete={
                          group
                            ? () =>
                                setDialog({
                                  kind: 'delete',
                                  group,
                                  rosterRevision: snapshot!.rosterRevision,
                                  revision: snapshot!.revision,
                                })
                            : undefined
                        }
                        onReorder={(direction) => group && reorder(group.id, direction)}
                        {...categoryHeaderDrag(group?.id ?? null, id)}
                      />
                      {!folded && (
                        <ul id={`${groupContentPrefix}-${index}`} className={css.rows} aria-label={name}>
                          {previewFor(id, members).rows.map((row) => (
                            <li key={row.summary.id} className={css.rowItem} data-row-key={`session:${row.summary.id}`}>
                              <SessionRow
                                summary={row.summary}
                                status={row.status}
                                pendingKind={row.pendingKind}
                                marker={taskStateOf(row, taskStates)}
                                failed={row.failed}
                                runningSubagents={row.runningSubagents}
                                pinned={row.pinned}
                                archived={row.archived}
                                {...sessionRowDrag(row)}
                                disabled={disabled}
                                orderable={!!snapshot && !row.pinned}
                                now={now}
                                titlePending={titlePending(row)}
                                name={rowLabel(row)}
                                t={t}
                                useSessionAccess={useSessionAccess}
                                useContextMenuOpener={useContextMenuOpener}
                                getTriggerProps={(target, handlers, opener) =>
                                  useContextMenu().getTriggerProps(target, handlers, opener)
                                }
                                renderMenuTrigger={({ target, label, opener }) =>
                                  renderFactorySlot('contextMenu.button', { target, label, size: 'row', opener })
                                }
                                rememberMenu={rememberMenu}
                                onOpen={() => {
                                  engage(row.summary.id)
                                  onOpenSession(row.summary.id)
                                }}
                                {...(onRenameSession
                                  ? {
                                      onRenameRequest: (sessionId: string, currentTitle: string) =>
                                        setRenameTarget({ sessionId, title: currentTitle }),
                                    }
                                  : {})}
                                selected={mainViewHolds(row.summary)}
                                onArchivedBlocked={() => setAnnouncement(t('archivedNotOpenable'))}
                                {...(onArchiveSession ? { onToggleArchive: () => toggleArchive(row) } : {})}
                                {...(onPinSession ? { onTogglePin: () => togglePin(row) } : {})}
                                onKeyMove={(direction) => keyboardMove(row, direction)}
                                onAcknowledge={() => onAcknowledge(row.summary.id)}
                              />
                              {details && (
                                <div className={css.secondary}>
                                  {renderSlot(ORGANIZATION_SECONDARY, {
                                    sessionId: row.summary.id,
                                    workspaceId,
                                    taskSetId: group?.id ?? null,
                                  })}
                                </div>
                              )}
                            </li>
                          ))}
                          {!members.length && (
                            <li className={css.emptyGroup} data-row-key={`empty:${id}`}>
                              {query.trim() ? t('noMatch') : t('emptyGroup')}
                            </li>
                          )}
                          {members.length > 0 &&
                            (() => {
                              const preview = previewFor(id, members)
                              if (preview.hidden === 0 && !preview.expanded) return null
                              // One press adds one preview step, exactly like the official
                              // browser's "Show {n} more sessions": the label names how many
                              // rows are still hidden, the press reveals the next ten.
                              const next =
                                preview.hidden <= CATEGORY_PREVIEW_ROWS
                                  ? Infinity
                                  : preview.watermark + CATEGORY_PREVIEW_ROWS
                              return (
                                <li className={css.overflowItem} data-row-key={`overflow:${id}`}>
                                  <button
                                    type="button"
                                    className={css.overflow}
                                    aria-expanded={preview.expanded}
                                    onClick={() =>
                                      setPreviewMore((previous) => ({
                                        ...previous,
                                        [id]: preview.expanded ? 0 : next,
                                      }))
                                    }
                                  >
                                    {preview.expanded ? t('showLess') : t('showMore', { n: preview.hidden })}
                                  </button>
                                </li>
                              )
                            })()}
                        </ul>
                      )}
                    </section>
                  )
                })
              ) : (
                <ul className={css.rows} aria-label={workspaceName}>
                  {previewFor('uncategorized', grouped.get(null) ?? []).rows.map(directRow)}
                  {!visible.length && (
                    <li className={css.emptyGroup} data-row-key="empty:uncategorized">
                      {query.trim() ? t('noMatch') : t('emptyWorkspace')}
                    </li>
                  )}
                  {(() => {
                    const preview = previewFor('uncategorized', grouped.get(null) ?? [])
                    if (preview.hidden === 0 && !preview.expanded) return null
                    // Same stepping rule as the classified categories.
                    const next =
                      preview.hidden <= CATEGORY_PREVIEW_ROWS ? Infinity : preview.watermark + CATEGORY_PREVIEW_ROWS
                    return (
                      <li className={css.overflowItem} data-row-key="overflow:uncategorized">
                        <button
                          type="button"
                          className={css.overflow}
                          aria-expanded={preview.expanded}
                          onClick={() =>
                            setPreviewMore((previous) => ({
                              ...previous,
                              uncategorized: preview.expanded ? 0 : next,
                            }))
                          }
                        >
                          {preview.expanded ? t('showLess') : t('showMore', { n: preview.hidden })}
                        </button>
                      </li>
                    )
                  })()}
                </ul>
              )}
            </AnimatedRows>
          </div>
        </div>
      )}
      {dialog &&
        dialog.kind !== 'workspace-defaults' &&
        enabled &&
        snapshot &&
        classificationEnabled &&
        workspaceExpanded && (
          <OrganizationDialog
            key={dialog.kind + ('group' in dialog ? dialog.group.id : '')}
            dialog={dialog}
            snapshot={snapshot}
            disabled={disabled}
            presets={presets}
            t={t}
            close={() => {
              epoch.current++
              setDialog(undefined)
            }}
            submit={submit}
          />
        )}
      {/* Workspace defaults are independent of categories: the switch being off must not
          hide the only place that configures them. */}
      {dialog?.kind === 'workspace-defaults' && enabled && snapshot && (
        <WorkspaceDefaultsDialog
          key={`defaults:${workspaceId}`}
          workspaceId={snapshot.workspaceId}
          name={workspaceName}
          defaults={dialog.defaults}
          revision={dialog.revision}
          disabled={disabled}
          presets={presets}
          t={t}
          close={() => {
            epoch.current++
            setDialog(undefined)
          }}
          submit={submit}
        />
      )}
      {renameTarget && onRenameSession && enabled && (
        <SessionRenameDialog
          key={renameTarget.sessionId}
          target={renameTarget}
          onRename={onRenameSession}
          onClose={() => setRenameTarget(undefined)}
          t={t}
        />
      )}
      {archiveTarget && onStopAndArchiveSession && enabled && (
        <Modal
          open
          onClose={() => setArchiveTarget(undefined)}
          closeLabel={t('close')}
          title={t('archiveRunningTitle')}
          description={t('archiveRunningHint')}
          className={css.dialog}
          contentClassName={css.dialogContent}
          footer={
            <>
              <Button variant="outline" onClick={() => setArchiveTarget(undefined)}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const target = archiveTarget
                  setArchiveTarget(undefined)
                  void onStopAndArchiveSession(target.sessionId).then(
                    (ok) => (ok ? onArchived(target.sessionId, target.title) : setAnnouncement(t('archiveFailed'))),
                    () => setAnnouncement(t('archiveFailed')),
                  )
                }}
              >
                {t('archiveStopAndArchive')}
              </Button>
            </>
          }
        />
      )}
      {entryNotice && (
        <p className={css.notice} role="status">
          {entryNotice}
        </p>
      )}
      {info && enabled && (
        <Modal
          open
          onClose={() => setInfo(undefined)}
          closeLabel={t('close')}
          title={info.name}
          className={css.dialog}
          contentClassName={css.dialogContent}
        >
          <p className={css.description}>{info.description}</p>
        </Modal>
      )}
    </section>
  )
}
/** One vocabulary for the preset menu, shared by both dialogs. */
function presetPickerLabels(t: OrganizationBodyProps['t'], workspaceDefault = false): PresetPickerLabels {
  return {
    inherit: t(workspaceDefault ? 'entryPresetHostDefault' : 'entryPresetInherit'),
    unavailable: t('entryPresetUnavailable'),
    broken: (reason: string) => t('entryPresetBroken', { reason }),
    choose: t('entryPresetChoose'),
    search: t('entryPresetSearch'),
    empty: t('entryPresetEmpty'),
  }
}
/** Optional entry fields travel only while configured; a cleared field removes the key. */
function draftOfEntry(name: string, description: string, prompt: string, agentPreset: string) {
  return {
    name,
    description,
    ...entryFields(prompt, agentPreset),
  }
}
function OrganizationDialog({
  dialog,
  snapshot,
  disabled,
  presets,
  t,
  close,
  submit,
}: {
  dialog: Extract<Dialog, { kind: 'create' | 'edit' | 'delete' }>
  snapshot: OrganizationSnapshot
  disabled: boolean
  presets: OrganizationPresetsController
  t: OrganizationBodyProps['t']
  close: () => void
  submit: (operation: OrganizationMutation) => Promise<boolean>
}) {
  const dialogId = React.useId()
  const seeded = 'group' in dialog ? dialog.group : undefined
  const [name, setName] = React.useState(seeded?.name ?? '')
  const [description, setDescription] = React.useState(seeded?.description ?? '')
  const [prompt, setPrompt] = React.useState(seeded?.prompt ?? '')
  const [agentPreset, setAgentPreset] = React.useState(seeded?.agentPreset ?? '')
  const draft = draftOfEntry(name, description, prompt, agentPreset)
  const valid = validTaskSetDraft(draft)
  const title = t(dialog.kind === 'create' ? 'create' : dialog.kind === 'edit' ? 'edit' : 'delete')
  const commit = () => {
    if (disabled) return
    if (dialog.kind === 'delete') {
      void submit({
        action: 'delete',
        requestId: organizationRequestId(),
        workspaceId: snapshot.workspaceId,
        taskSetId: dialog.group.id,
        expectedRosterRevision: dialog.rosterRevision,
      })
      return
    }
    if (!valid) return
    const common = {
      requestId: organizationRequestId(),
      workspaceId: snapshot.workspaceId,
      draft,
      expectedRosterRevision: dialog.rosterRevision,
    }
    void submit(
      dialog.kind === 'create'
        ? { ...common, action: 'create' }
        : { ...common, action: 'update', taskSetId: dialog.group.id, expectedRevision: dialog.revision },
    )
  }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={title}
      className={css.dialog}
      contentClassName={css.dialogContent}
      {...(dialog.kind === 'delete' ? { description: t('deleteHint') } : {})}
      footer={
        <>
          <Button disabled={disabled} onClick={close}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={disabled || ((dialog.kind === 'create' || dialog.kind === 'edit') && !valid)}
            onClick={commit}
          >
            {disabled ? t('busy') : title}
          </Button>
        </>
      }
    >
      {dialog.kind !== 'delete' && (
        <div className={css.fields}>
          <label className={css.field}>
            {t('name')}
            <Input
              className={css.input}
              data-modal-autofocus
              value={name}
              maxLength={ORGANIZATION_LIMITS.name}
              disabled={disabled}
              placeholder={t('namePlaceholder')}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className={css.field}>
            {t('description')}
            <Input
              className={css.input}
              value={description}
              maxLength={ORGANIZATION_LIMITS.description}
              disabled={disabled}
              placeholder={t('descriptionPlaceholder')}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className={css.field}>
            {t('entryPrompt')}
            <textarea
              className={css.promptInput}
              value={prompt}
              maxLength={ORGANIZATION_LIMITS.prompt}
              disabled={disabled}
              placeholder={t('entryPromptPlaceholder')}
              aria-label={t('entryPrompt')}
              aria-describedby={`${dialogId}-prompt-rules`}
              onChange={(event) => setPrompt(event.target.value)}
            />
            <span className={css.promptCount} id={`${dialogId}-prompt-rules`}>
              <span>
                {t('entryPromptCount', { count: String(prompt.length), limit: String(ORGANIZATION_LIMITS.prompt) })}
              </span>{' '}
              · <span>{t('entryPromptRules')}</span>
            </span>
          </label>
          <PresetPicker
            id={`${dialogId}-preset`}
            controller={presets}
            value={agentPreset}
            onChange={setAgentPreset}
            disabled={disabled}
            t={t}
            labels={presetPickerLabels(t)}
          />
          <p className={css.hint}>{t('draftRules')}</p>
          <p className={css.hint}>{t('entryScopeHint')}</p>
          <p className={css.hint}>{t('entryPresetBlankHint')}</p>
        </div>
      )}
    </Modal>
  )
}

/** Workspace-wide entry defaults; the same two fields, no category roster involved. */
function WorkspaceDefaultsDialog({
  workspaceId,
  name,
  defaults,
  revision,
  disabled,
  presets,
  t,
  close,
  submit,
}: {
  workspaceId: string
  name: string
  defaults: WorkspaceDefaults | undefined
  revision: string
  disabled: boolean
  presets: OrganizationPresetsController
  t: OrganizationBodyProps['t']
  close: () => void
  submit: (operation: OrganizationMutation) => Promise<boolean>
}) {
  const [prompt, setPrompt] = React.useState(defaults?.prompt ?? '')
  const [agentPreset, setAgentPreset] = React.useState(defaults?.agentPreset ?? '')
  const [shareLoaded, setShareLoaded] = React.useState(false)
  const [shareAvailable, setShareAvailable] = React.useState(true)
  const [shared, setShared] = React.useState(false)
  const [sharedId, setSharedId] = React.useState('')
  const [savedShared, setSavedShared] = React.useState(false)
  const [savedSharedId, setSavedSharedId] = React.useState('')
  const [linkedNodes, setLinkedNodes] = React.useState<readonly WorkspaceLinkedNode[]>([])
  const [sharedIdOptions, setSharedIdOptions] = React.useState<readonly WorkspaceSharedIdOption[]>([])
  const [otherShares, setOtherShares] = React.useState<readonly { workspaceId: string; sharedId: string }[]>([])
  const shareListId = React.useId()
  const [saving, setSaving] = React.useState(false)
  const [shareError, setShareError] = React.useState<string>()
  const [shareSaved, setShareSaved] = React.useState(false)
  const busy = disabled || saving

  React.useEffect(() => {
    const controller = new AbortController()
    setShareLoaded(false)
    void loadWorkspaceShares(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return
        const entry = snapshot.workspaces.find((row) => row.workspaceId === workspaceId)
        setShareAvailable(true)
        setShareLoaded(true)
        setShared(entry !== undefined)
        setSavedShared(entry !== undefined)
        setSharedId(entry?.sharedId ?? '')
        setSavedSharedId(entry?.sharedId ?? '')
        setLinkedNodes(entry?.linkedNodes ?? [])
        setSharedIdOptions(snapshot.sharedIdOptions)
        setOtherShares(
          snapshot.workspaces
            .filter((row) => row.workspaceId !== workspaceId)
            .map((row) => ({ workspaceId: row.workspaceId, sharedId: row.sharedId })),
        )
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setShareAvailable(false)
        setShareLoaded(true)
      })
    return () => controller.abort()
  }, [workspaceId])

  const draft = entryFields(prompt, agentPreset)
  const valid = validWorkspaceDefaults(draft)
  const normalizedSharedId = sharedId.trim()
  const matchingSharedIdOption = sharedIdOptions.find((option) => option.sharedId === normalizedSharedId)
  const localSharedIdConflict =
    normalizedSharedId !== '' && otherShares.some((row) => row.sharedId === normalizedSharedId)
  const shareDirty = shareAvailable && (shared !== savedShared || (shared && normalizedSharedId !== savedSharedId))
  const commit = async (): Promise<void> => {
    if (busy || !valid) return
    if (shareAvailable && shared && !validSharedIdInput(sharedId)) {
      setShareError(t('workspaceShareInvalidId'))
      return
    }
    setSaving(true)
    setShareError(undefined)
    setShareSaved(false)
    if (shareDirty) {
      const result = await saveWorkspaceShare({
        workspaceId,
        shared,
        sharedId: shared ? normalizedSharedId : '',
      })
      if (!result.ok) {
        setSaving(false)
        if (result.error === 'shared-id-conflict') setShareError(t('workspaceShareConflict'))
        else if (result.error === 'invalid-shared-id') setShareError(t('workspaceShareInvalidId'))
        else setShareError(t('workspaceShareFailed').replace('{reason}', result.error))
        return
      }
      const entry = result.snapshot.workspaces.find((row) => row.workspaceId === workspaceId)
      const nextShared = entry !== undefined
      setShared(nextShared)
      setSavedShared(nextShared)
      setSharedId(nextShared ? entry.sharedId : '')
      setSavedSharedId(nextShared ? entry.sharedId : '')
      setLinkedNodes(entry?.linkedNodes ?? [])
      setSharedIdOptions(result.snapshot.sharedIdOptions)
      setOtherShares(
        result.snapshot.workspaces
          .filter((row) => row.workspaceId !== workspaceId)
          .map((row) => ({ workspaceId: row.workspaceId, sharedId: row.sharedId })),
      )
      setShareSaved(true)
    }
    const saved = await submit({
      action: 'set-defaults',
      requestId: organizationRequestId(),
      workspaceId,
      defaults: draft,
      expectedRevision: revision,
    })
    if (!saved) setSaving(false)
  }
  const requestClose = (): void => {
    if (saving) return
    close()
  }

  return (
    <Modal
      open
      onClose={requestClose}
      closeLabel={t('close')}
      title={t('editWorkspace')}
      description={t('workspaceDefaults', { name })}
      className={css.dialog}
      contentClassName={css.dialogContent}
      footer={
        <>
          <Button disabled={busy} onClick={requestClose}>
            {t('cancel')}
          </Button>
          <Button variant="primary" disabled={busy || !valid} onClick={() => void commit()}>
            {busy ? t('busy') : t('save')}
          </Button>
        </>
      }
    >
      <div className={css.fields}>
        <label className={css.field}>
          {t('entryPrompt')}
          <textarea
            className={css.promptInput}
            data-modal-autofocus
            value={prompt}
            maxLength={ORGANIZATION_LIMITS.prompt}
            disabled={busy}
            placeholder={t('entryPromptPlaceholder')}
            aria-label={t('entryPrompt')}
            onChange={(event) => setPrompt(event.target.value)}
          />
          <span className={css.promptCount}>
            <span>
              {t('entryPromptCount', { count: String(prompt.length), limit: String(ORGANIZATION_LIMITS.prompt) })}
            </span>{' '}
            · <span>{t('entryPromptRules')}</span>
          </span>
        </label>
        <PresetPicker
          controller={presets}
          value={agentPreset}
          onChange={setAgentPreset}
          disabled={busy}
          t={t}
          labels={presetPickerLabels(t, true)}
        />
        <p className={css.hint}>{t('workspaceDefaultsHint')}</p>
        <p className={css.hint}>{t('entryScopeHint')}</p>
        <p className={css.hint}>{t('entryPresetBlankHint')}</p>
        <section className={css.shareSection} data-dev-kit-workspace-share aria-label={t('workspaceShareTitle')}>
          <h3 className={css.shareHeader}>{t('workspaceShareTitle')}</h3>
          {!shareAvailable ? (
            <p className={css.renameError} role="alert">
              {t('workspaceShareLoadFailed')}
            </p>
          ) : (
            <>
              <Checkbox
                checked={shared}
                disabled={busy || !shareLoaded}
                label={t('workspaceShareEnable')}
                onChange={(next) => {
                  setShared(next)
                  setShareSaved(false)
                  setShareError(undefined)
                  if (next && sharedId.trim() === '') setSharedId(defaultSharedId(name))
                }}
              />
              {shared && (
                <label className={css.field}>
                  {t('workspaceShareId')}
                  <Input
                    className={css.input}
                    value={sharedId}
                    maxLength={64}
                    placeholder={defaultSharedId(name)}
                    disabled={busy}
                    aria-label={t('workspaceShareId')}
                    aria-invalid={!validSharedIdInput(sharedId) || undefined}
                    list={shareListId}
                    onChange={(event) => {
                      setSharedId(event.currentTarget.value)
                      setShareSaved(false)
                      setShareError(undefined)
                    }}
                  />
                  <datalist id={shareListId} data-dev-kit="workspace-share-options">
                    {sharedIdOptions.map((option) => (
                      <option key={option.sharedId} value={option.sharedId}>
                        {option.nodes.join(', ')}
                      </option>
                    ))}
                  </datalist>
                </label>
              )}
              {shared && matchingSharedIdOption ? (
                <p className={css.hint} data-dev-kit="workspace-share-suggestion">
                  {t('workspaceShareSuggestion').replace('{nodes}', matchingSharedIdOption.nodes.join(', '))}
                </p>
              ) : null}
              {shared && localSharedIdConflict ? (
                <p className={css.hint} data-dev-kit="workspace-share-conflict-hint">
                  {t('workspaceShareLocalConflict')}
                </p>
              ) : null}
              <p className={css.hint}>{t('workspaceShareHelp')}</p>
              <p className={css.hint}>{t('workspaceShareSaveHint')}</p>
              {shared ? (
                linkedNodes.length > 0 ? (
                  <p className={css.shareStatus}>
                    {t('workspaceShareLinked').replace('{nodes}', linkedNodes.map((node) => node.name).join(', '))}
                  </p>
                ) : (
                  <p className={css.shareStatus}>{t('workspaceShareNoLinked')}</p>
                )
              ) : null}
              {shareError ? (
                <p className={css.renameError} role="alert">
                  {shareError}
                </p>
              ) : null}
              {shareSaved ? (
                <p className={css.shareStatus} role="status">
                  {t('workspaceShareSaved')}
                </p>
              ) : null}
            </>
          )}
        </section>
      </div>
    </Modal>
  )
}

/**
 * Session title rename, opened by a title double-click. It mirrors the official dialog's
 * rules: the draft seeds from the current title, an unchanged title is allowed, an unnamed
 * Session opens an empty draft and needs a name, and Enter commits unless an IME
 * composition is still open. The write itself is the Host's, so the native list and this
 * one can never disagree about a title.
 */
function SessionRenameDialog({
  target,
  onRename,
  onClose,
  t,
}: {
  target: { readonly sessionId: string; readonly title: string }
  onRename: (sessionId: string, title: string) => Promise<void>
  onClose: () => void
  t: OrganizationBodyProps['t']
}) {
  const [draft, setDraft] = React.useState(target.title)
  const [renaming, setRenaming] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const composing = React.useRef(false)
  const trimmed = draft.trim()
  const blocked = renaming || trimmed === ''
  const close = (): void => {
    if (renaming) return
    onClose()
  }
  const confirm = (): void => {
    if (blocked) return
    setRenaming(true)
    setError(undefined)
    void onRename(target.sessionId, trimmed).then(
      () => {
        setRenaming(false)
        onClose()
      },
      (reason: unknown) => {
        setRenaming(false)
        setError(reason instanceof Error ? reason.message : String(reason))
      },
    )
  }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t('renameSession')}
      className={css.dialog}
      contentClassName={css.dialogContent}
      footer={
        <>
          <Button variant="outline" disabled={renaming} onClick={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={confirm}>
            {renaming ? t('busy') : t('rename')}
          </Button>
        </>
      }
    >
      <div className={css.fields}>
        <label className={css.field}>
          {t('name')}
          <Input
            className={css.input}
            data-modal-autofocus
            value={draft}
            disabled={renaming}
            onFocus={(event) => event.target.select()}
            onChange={(event) => {
              setDraft(event.target.value)
              setError(undefined)
            }}
            onCompositionStart={() => {
              composing.current = true
            }}
            onCompositionEnd={() => {
              composing.current = false
            }}
            onKeyDown={(event) => {
              // Enter that commits an IME composition must not submit the dialog.
              if (event.key !== 'Enter' || composing.current) return
              event.preventDefault()
              confirm()
            }}
          />
        </label>
      </div>
      {error !== undefined && (
        <p className={css.renameError} role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}
