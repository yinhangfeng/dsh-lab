// @vitest-environment jsdom
import * as React from 'react'
// The shared Menu primitive measures its surface; jsdom ships no ResizeObserver.
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
}
// jsdom implements no scrolling at all: the reveal path must be observable rather than throw.
if (!('scrollIntoView' in Element.prototype)) {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => {}, configurable: true, writable: true })
}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CATEGORY_PREVIEW_AUTO_MAX,
  OrganizationBody,
  AttentionBody,
  OrganizationSecondary,
  ORGANIZATION_DRAG_MIME,
  organizationListResetKey,
  readOrganizationDrag,
} from '../../src/client/organization/OrganizationView.tsx'
import {
  clearReclassify,
  requestReclassify,
  reclassifyRequest,
} from '../../src/client/organization/reclassify-request.ts'
import { clearRememberedSessionTitles } from '../../src/client/organization/title-memory.ts'
import { StateCounts } from '../../src/client/organization/StateCounts.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import rowCss from '../../src/client/organization/session-row.module.css'
import organizationCss from '../../src/client/organization/organization.module.css'
import { createOrganizationPresetsController } from '../../src/client/organization/presets-controller.ts'
import { ATTENTION_SORT_KEY, ORGANIZATION_SORT_KEY } from '../../src/client/organization/sort-preference.ts'
import { ORGANIZATION_FOLDS_KEY } from '../../src/client/organization/fold-preference.ts'
import {
  ORGANIZATION_SECONDARY,
  ORGANIZATION_TOOLBAR,
  type OrganizationToolbarOwnerProps,
  type OrganizationBodyProps,
  type OrganizationSecondaryOwnerProps,
} from '../../src/client/organization/contracts.ts'
import type {
  OrganizationClientController,
  OrganizationClientState,
  OrganizationSnapshot,
} from '../../src/session-organization/types.ts'

import { BatchPanel } from '../../src/client/organization/BatchPanel.tsx'
import {
  createOrganizationBatchController,
  organizationBatchUrl,
  type OrganizationBatchController,
} from '../../src/client/organization/batch-controller.ts'
import { organizationUrl } from '../../src/client/organization/controller.ts'
import { organizationStateUrl } from '../../src/client/organization/task-state-controller.ts'
import { ORGANIZATION_BATCH_COPY, type OrganizationBatchTranslate } from '../../src/client/organization/batch-locale.ts'
import {
  DEFAULT_ORGANIZATION_BATCH_BUDGET,
  organizationBatchCounts,
  type OrganizationBatchJobDTO,
} from '../../src/session-organization/batch-types.ts'

// The coverage step runs the whole suite instrumented and in parallel; on a shared CI runner the
// heaviest files outlive the global bound. This file declares its own budget instead.
vi.setConfig({ testTimeout: 120_000 })

const batchTranslate: OrganizationBatchTranslate = (key, params) => {
  let text = ORGANIZATION_BATCH_COPY.en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}
const batchControllers: OrganizationBatchController[] = []
const group = (id: string, name: string, description = '') => ({ id, name, description, createdAt: 1, updatedAt: 1 })
const baseline = (workspaceId = 'ws'): OrganizationSnapshot => ({
  schemaVersion: 1,
  workspaceId,
  revision: 'one',
  rosterRevision: 1,
  taskSets: [group('g', 'Category', 'User description'), group('h', 'Other category')],
  assignments: [
    {
      workspaceId,
      sessionId: 'a',
      taskSetId: 'g',
      source: 'manual',
      locked: true,
      reason: 'Real reason',
      revision: 2,
      updatedAt: 1,
    },
  ],
  sessionOrder: ['b', 'a'],
})
const translate =
  (language: 'en' | 'zh'): OrganizationBodyProps['t'] =>
  (key, params) => {
    let value = (ORGANIZATION_COPY[language] as Record<string, string>)[key] ?? key
    for (const [name, replacement] of Object.entries(params ?? {}))
      value = value.replace(`{${name}}`, String(replacement))
    return value
  }
function model(initial: OrganizationClientState = { status: 'ready', snapshot: baseline(), pending: false }) {
  const cache = new Map([
    ['ws', initial],
    [
      'other',
      {
        ...initial,
        snapshot: initial.snapshot
          ? {
              ...baseline('other'),
              taskSets: [group('other-g', 'Second workspace category')],
              // Left unfiled on purpose: the batch action only exists while something is unfiled.
              assignments: [],
              sessionOrder: ['c'],
            }
          : undefined,
      } as OrganizationClientState,
    ],
  ])
  const listeners = new Map<string, Set<() => void>>()
  const publish = (id: string, next: OrganizationClientState) => {
    cache.set(id, next)
    for (const fn of listeners.get(id) ?? []) fn()
  }
  const ungroupedScope: OrganizationClientState = {
    status: 'ready',
    pending: false,
    snapshot: {
      schemaVersion: 1,
      workspaceId: '__ungrouped__',
      revision: 'one',
      rosterRevision: 1,
      taskSets: [],
      assignments: [],
      sessionOrder: [],
    },
  }
  const retainDispose = vi.fn()
  const c: OrganizationClientController = {
    // The reserved bucket owns its own scope. useSyncExternalStore requires a
    // stable reference, so this snapshot is created once, never per call.
    getSnapshot: (id) => cache.get(id) ?? (id === '__ungrouped__' ? ungroupedScope : initial),
    subscribe: (id, fn) => {
      let set = listeners.get(id)
      if (!set) {
        set = new Set()
        listeners.set(id, set)
      }
      set.add(fn)
      return () => {
        set.delete(fn)
      }
    },
    retain: vi.fn(() => ({ dispose: retainDispose })),
    refresh: vi.fn(),
    dispose: vi.fn(),
    mutate: vi.fn(async (operation) => {
      const previous = cache.get(operation.workspaceId)!,
        snap = previous.snapshot!
      let next = { ...snap, revision: `${snap.revision}:next` }
      switch (operation.action) {
        case 'set-workspace-classification':
          next = { ...next, classificationEnabled: operation.enabled }
          break
        case 'create':
          next = {
            ...next,
            rosterRevision: snap.rosterRevision + 1,
            taskSets: [...snap.taskSets, group('created', operation.draft.name, operation.draft.description)],
          }
          break
        case 'update':
          next = {
            ...next,
            rosterRevision: snap.rosterRevision + 1,
            taskSets: snap.taskSets.map((g) => (g.id === operation.taskSetId ? { ...g, ...operation.draft } : g)),
          }
          break
        case 'delete':
          next = {
            ...next,
            rosterRevision: snap.rosterRevision + 1,
            taskSets: snap.taskSets.filter((g) => g.id !== operation.taskSetId),
            assignments: snap.assignments.map((a) =>
              a.taskSetId === operation.taskSetId ? { ...a, taskSetId: null } : a,
            ),
          }
          break
        case 'move':
          next = {
            ...next,
            assignments: [
              ...snap.assignments.filter((a) => a.sessionId !== operation.sessionId),
              {
                workspaceId: operation.workspaceId,
                sessionId: operation.sessionId,
                taskSetId: operation.taskSetId,
                source: 'manual',
                locked: true,
                reason: '',
                revision: operation.expectedAssignmentRevision + 1,
                updatedAt: 1,
              },
            ],
          }
          break
        case 'unlock':
          next = {
            ...next,
            assignments: snap.assignments.map((a) =>
              a.sessionId === operation.sessionId ? { ...a, locked: false, revision: a.revision + 1 } : a,
            ),
          }
          break
        case 'reorder':
          next = {
            ...next,
            rosterRevision: snap.rosterRevision + 1,
            taskSets: operation.taskSetIds.map((id: string) => snap.taskSets.find((g) => g.id === id)!),
          }
          break
        case 'order-session':
          break
      }
      publish(operation.workspaceId, { status: 'ready', pending: false, snapshot: next })
      return true
    }),
  }
  return { c, cache, publish, retainDispose, listeners }
}
function harness(
  initial?: OrganizationClientState,
  language: 'en' | 'zh' = 'en',
  batchController?: OrganizationBatchController,
) {
  const owned = model(initial)
  let details = false
  const summary = (id: string) => ({
    id,
    title: `Title ${id}`,
    displayTitle: `Title ${id}`,
    cwd: '/same/path',
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: [],
  })
  // A mutable binding: a test can publish a new snapshot the way the Client does when a
  // reconnect clears the per-Session projection stores.
  let sessions = {
    ids: ['a', 'b', 'c'],
    byId: { a: summary('a'), b: summary('b'), c: summary('c'), fallback: summary('fallback') } as Record<
      string,
      ReturnType<typeof summary> & { origin?: 'subagent' | 'side'; parentId?: string }
    >,
    phase: 'ready',
    projectionsBySession: {},
  }
  const workspaces: {
    items: {
      workspaceId: string
      title: string
      path: string
      sessionIds: string[]
    }[]
    archivedSessionIds: string[]
    pinnedSessionIds: string[]
    phase: string
    state: string
    error: null
  } = {
    items: [
      { workspaceId: 'ws', title: 'Workspace one', path: '/same/path', sessionIds: ['a', 'b', 'missing'] },
      { workspaceId: 'other', title: 'Workspace two', path: '/same/path', sessionIds: ['c', 'fallback'] },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
    state: 'idle',
    error: null,
  }
  const bind = vi.fn(),
    open = vi.fn(),
    nativeMenu = vi.fn(),
    secondary = vi.fn(),
    toolbar = vi.fn(),
    closeOwnedMenu = vi.fn(),
    context = vi.fn(),
    rename = vi.fn(async () => undefined),
    searchContent = vi.fn(async (_query: string, _signal: AbortSignal) => ({
      ids: [] as string[],
      hasMore: false,
      available: true,
      limit: 50,
    })),
    archiveSession = vi.fn(async (_sessionId: string): Promise<'archived' | 'busy' | 'failed'> => 'archived'),
    stopAndArchive = vi.fn(async (_sessionId: string) => true),
    unarchiveSession = vi.fn(async (_sessionId: string) => undefined),
    pinSession = vi.fn(async (_sessionId: string) => undefined),
    unpinSession = vi.fn(async (_sessionId: string) => undefined),
    rowSlot = vi.fn()
  // Host-owned task markers: an in-memory mirror with a recorded acknowledgement.
  const tasks = new Map<string, 'running' | 'waiting' | 'unviewed' | 'unacknowledged' | 'idle'>()
  const reportWaiting = vi.fn()
  const viewSession = vi.fn(),
    engageSession = vi.fn()
  const taskListeners = new Set<() => void>()
  // useSyncExternalStore requires a cached snapshot identity per state.
  let taskSnapshot = { status: 'ready' as const, states: new Map(tasks) }
  const publishTasks = () => {
    taskSnapshot = { status: 'ready' as const, states: new Map(tasks) }
    for (const listener of taskListeners) listener()
  }
  const acknowledge = vi.fn(async (sessionId: string) => {
    tasks.set(sessionId, 'idle')
    publishTasks()
    return true
  })
  // The shared registry's answer for one Workspace row: two official actions whose labels
  // already came from the Host, and a selector this harness can assert on.
  const menuSelect = vi.fn()
  const menuDispose = vi.fn()
  const officialActions = Object.freeze([
    Object.freeze({ id: 'official/rename', label: 'Rename workspace' }),
    Object.freeze({ id: 'official/delete', label: 'Delete workspace', danger: true, separatorBefore: true }),
  ])
  const resolveWorkspaceMenu = vi.fn(() => ({
    source: { getSnapshot: () => officialActions, subscribe: () => () => {} },
    ready: Promise.resolve(),
    select: menuSelect,
    dispose: menuDispose,
  }))
  const taskLeaseDispose = vi.fn()
  const states = {
    getSnapshot: () => taskSnapshot,
    subscribe: (listener: () => void) => {
      taskListeners.add(listener)
      return () => taskListeners.delete(listener)
    },
    retain: vi.fn(() => ({ dispose: taskLeaseDispose })),
    refresh: () => undefined,
    acknowledge,
    view: vi.fn(async () => true),
    reportWaiting: vi.fn(async () => true),
    dispose: () => undefined,
  }
  const props = {
    wide: true,
    active: true,
    controller: owned.c,
    presets: createOrganizationPresetsController({
      url: () => new URL('http://host/dev-kit/api/session-organization/presets'),
      fetch: (async () =>
        new Response(
          JSON.stringify({ available: true, presets: [{ id: 'standard', isDefault: true, name: 'Standard' }] }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )) as unknown as typeof fetch,
    }),
    states,
    t: translate(language),
    useDetails: (select: (value: boolean) => unknown) => select(details),
    useWorkspaceAddAvailable: (select: (value: boolean) => unknown) => select(false),
    workspaceDirectory: {
      open: vi.fn(async () => ({
        kind: 'browse',
        listing: { path: '/chosen', home: '/home', crumbs: [], entries: [], truncated: false },
      })),
      list: vi.fn(),
      createDirectory: vi.fn(),
      createWorkspace: vi.fn(async () => {}),
    },
    useSectionScroller: () => ({ bindScrollerRef: bind }),
    useSessions: (select: (value: unknown) => unknown) => select(sessions),
    useWorkspaces: (select: (value: unknown) => unknown) => select(workspaces),
    useSessionStatus: (select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: undefined, completionUnread: false }]])),
    useSessionAccess: () => true,
    useContextMenuOpener: () => false,
    useContextMenu: () => ({
      getTriggerProps: (target: unknown, handlers: React.HTMLAttributes<HTMLElement>) => ({
        tabIndex: 0,
        onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
          handlers?.onContextMenu?.(event)
          context(target)
        },
        onKeyDown: handlers?.onKeyDown,
      }),
    }),
    onOpenSession: open,
    onStartSession: vi.fn(),
    onStartCategorySession: vi.fn(async () => undefined),
    onReorderWorkspace: vi.fn(async () => true),
    onReportWaiting: reportWaiting,
    onViewSession: viewSession,
    onEngageSession: engageSession,
    onRenameSession: rename,
    onSearchSessions: searchContent,
    onArchiveSession: archiveSession,
    onStopAndArchiveSession: stopAndArchive,
    onUnarchiveSession: unarchiveSession,
    onPinSession: pinSession,
    onUnpinSession: unpinSession,
    rememberMenu: vi.fn(),
    closeOwnedMenu,
    resolveWorkspaceMenu,
    renderFactorySlot: (name: string, owner: { target: unknown; label: string }) => {
      if (name === 'workspace.picker') return null
      nativeMenu(name, owner)
      return (
        <button aria-label={owner.label} onClick={(event) => event.stopPropagation()}>
          Native menu
        </button>
      )
    },
    renderSlot: (name: string, owner: OrganizationSecondaryOwnerProps | OrganizationToolbarOwnerProps) => {
      if (name === ORGANIZATION_TOOLBAR) {
        const share = owner as OrganizationToolbarOwnerProps
        toolbar(name, share)
        return batchController ? (
          <BatchPanel {...share} controller={batchController} t={batchTranslate} />
        ) : (
          <span
            data-testid="workspace-toolbar"
            data-workspace-id={share.workspaceId}
            data-active={String(share.active)}
            data-wide={String(share.wide)}
          />
        )
      }
      // The official row decoration seats render here too; this harness registers no
      // third-party entries, so they are empty exactly like an unused seat.
      if (name !== ORGANIZATION_SECONDARY) {
        // The official decoration seats render here too; record them so a test can see the
        // same owner facts the native row passes.
        rowSlot(name, owner)
        return null
      }
      secondary(name, owner)
      return (
        <OrganizationSecondary
          {...(owner as OrganizationSecondaryOwnerProps)}
          controller={owned.c}
          useSessions={props.useSessions as OrganizationSecondaryPropsHook}
          t={props.t}
        />
      )
    },
  } as unknown as OrganizationBodyProps
  return {
    ...owned,
    props,
    bind,
    open,
    nativeMenu,
    secondary,
    toolbar,
    rename,
    searchContent,
    archiveSession,
    stopAndArchive,
    unarchiveSession,
    pinSession,
    unpinSession,
    rowSlot,
    closeOwnedMenu,
    context,
    resolveWorkspaceMenu,
    menuSelect,
    menuDispose,
    workspaces,
    sessions,
    /** Publish one new Session list snapshot, as the Client does on a reconnect or a pull. */
    replaceSessions: (next: typeof sessions) => {
      sessions = next
    },
    summary,
    tasks,
    taskLeaseDispose,
    publishTasks,
    reportWaiting,
    viewSession,
    engageSession,
    acknowledge,
    details: (next: boolean) => {
      details = next
    },
  }
}
type OrganizationSecondaryPropsHook = OrganizationBodyProps['useSessions']
/** Category creation lives in the Workspace menu; open it and pick the item. */
function openCategoryMenu(workspaceId = 'ws') {
  const view = workspaceView(workspaceId)
  fireEvent.click(view.getByRole('button', { name: /Workspace options for/ }))
  return view
}
/** jsdom's DragEvent drops clientY, so dispatch a MouseEvent that carries it and a payload. */
function dragEvent(type: string, dataTransfer: unknown, clientY = 0): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  return event
}
/** Add one more root Session to workspace `ws` and file it under a category. */
function fileSession(h: ReturnType<typeof harness>, id: string, taskSetId: string): void {
  h.sessions.ids.push(id)
  h.sessions.byId[id] = h.summary(id)
  h.workspaces.items[0]!.sessionIds.push(id)
  const state = h.cache.get('ws')!
  const snapshot = state.snapshot!
  h.cache.set('ws', {
    ...state,
    snapshot: {
      ...snapshot,
      assignments: [
        ...snapshot.assignments,
        {
          workspaceId: 'ws',
          sessionId: id,
          taskSetId,
          source: 'manual',
          locked: false,
          reason: '',
          revision: 1,
          updatedAt: 1,
        },
      ],
    },
  })
}
function dragData(): { dataTransfer: Record<string, unknown>; values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    dataTransfer: {
      types: [ORGANIZATION_DRAG_MIME],
      effectAllowed: '',
      dropEffect: '',
      setData: (type: string, value: string) => values.set(type, value),
      getData: (type: string) => values.get(type) ?? '',
    },
  }
}
function openBatchMenu(workspaceId = 'ws') {
  const view = openCategoryMenu(workspaceId)
  fireEvent.click(screen.getByRole('menuitem', { name: /^Organize uncategorized \(/ }))
  return view
}
// A native sibling proves the view does not steal the official search box's identity.
type BodyProps = React.ComponentProps<typeof OrganizationBody>
const page = (props: BodyProps) => (
  <>
    <input aria-label="Native search" defaultValue="kept" />
    {props.attentionFirst ? <AttentionBody {...props} /> : <OrganizationBody {...props} />}
  </>
)
const mount = (props: BodyProps) => render(page(props))
/** Re-render one mount after the harness published a new Session list snapshot. */
const repaint = (view: ReturnType<typeof mount>, props: BodyProps) => view.rerender(page(props))
/**
 * The list the Client holds right after a reconnect: it clears every per-Session projection
 * store before re-pulling, so rows keep their identity but lose their titles for one round trip.
 */
const withoutTitles = (h: ReturnType<typeof harness>) =>
  ({
    ...h.sessions,
    byId: Object.fromEntries(
      Object.entries(h.sessions.byId).map(([id, summary]) => [id, { ...summary, title: undefined }]),
    ),
  }) as unknown as typeof h.sessions
/** The list after the Host delivers a newer name for one Session. */
const renamedSession = (h: ReturnType<typeof harness>, id: string, title: string) =>
  ({
    ...h.sessions,
    byId: { ...h.sessions.byId, [id]: { ...h.sessions.byId[id], title } },
  }) as unknown as typeof h.sessions
const workspaceElement = (id = 'ws') => {
  const element = document.querySelector<HTMLElement>(`section[data-workspace-id="${id}"]`)
  if (!element) throw new Error(`Missing workspace section: ${id}`)
  return element
}
const workspaceView = (id = 'ws') => within(workspaceElement(id))
const groupView = (name: string) => within(screen.getByRole('button', { name: `Collapse ${name}` }).closest('header')!)
const pickGroupAction = (name: string, label: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Category actions for ${name}` }))
  fireEvent.click(screen.getByRole('menuitem', { name: label }))
}
const flush = async () => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}
afterEach(() => {
  cleanup()
  for (const controller of batchControllers.splice(0)) controller.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // Delivered names outlive one mount on purpose, so one test's rows must not seed the next.
  clearRememberedSessionTitles()
  window.localStorage.removeItem(ORGANIZATION_SORT_KEY)
  window.localStorage.removeItem(ATTENTION_SORT_KEY)
  // Fold state is persisted now, so one test's explicit fold must not seed the next mount.
  window.localStorage.removeItem(ORGANIZATION_FOLDS_KEY)
})

describe('session menu reclassify request', () => {
  it('opens the batch dialog scoped to that one Session, with the reclassify opt-in', () => {
    const h = harness()
    mount(h.props)
    h.toolbar.mockClear()
    act(() => requestReclassify('a'))
    expect(h.toolbar).toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'ws', sessionIds: ['a'], reclassify: true, open: true }),
    )
    // The other Workspace does not own that row and stays untouched.
    expect(h.toolbar).not.toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'other', reclassify: true }),
    )
    act(() => clearReclassify(Number.MAX_SAFE_INTEGER))
  })
})

describe('workspace toolbar occurrence and BatchPanel integration', () => {
  it('renders one owned action seat per workspace but only one global search/options toolbar, with truthful activity', () => {
    const h = harness(),
      view = mount(h.props),
      native = screen.getByRole('textbox', { name: 'Native search' })
    expect(screen.getAllByTestId('workspace-toolbar')).toHaveLength(2)
    expect(workspaceView('ws').getByTestId('workspace-toolbar').getAttribute('data-workspace-id')).toBe('ws')
    expect(workspaceView('other').getByTestId('workspace-toolbar').getAttribute('data-workspace-id')).toBe('other')
    expect(h.toolbar).toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'ws', active: true, wide: true, unclassified: 1 }),
    )
    expect(h.toolbar).toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'other', active: true, wide: true, unclassified: 1 }),
    )
    expect(screen.getAllByRole('button', { name: 'Search sessions' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'View options' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Workspace: / })).toBeNull()
    view.rerender(
      <>
        <input aria-label="Native search" defaultValue="kept" />
        <OrganizationBody {...h.props} active={false} />
      </>,
    )
    expect(h.toolbar).toHaveBeenLastCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'other', active: false, wide: true, unclassified: 1 }),
    )
    expect(screen.getByRole('textbox', { name: 'Native search' })).toBe(native)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    view.rerender(
      <>
        <input aria-label="Native search" defaultValue="kept" />
        <OrganizationBody {...h.props} />
      </>,
    )
    expect(h.toolbar).toHaveBeenLastCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ workspaceId: 'other', active: false, wide: true, unclassified: 1 }),
    )
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    view.rerender(
      <>
        <input aria-label="Native search" defaultValue="kept" />
        <OrganizationBody {...h.props} wide={false} />
      </>,
    )
    expect(screen.queryByTestId('workspace-toolbar')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Native search' })).toBe(native)
  })
  it('renders no Workspace toolbar without a ready authoritative snapshot', () => {
    for (const status of ['loading', 'failed', 'invalid', 'unavailable'] as const) {
      const h = harness({ status, snapshot: baseline(), pending: false }),
        view = mount(h.props)
      // Only the reserved bucket can offer one here: it keeps its own ready scope.
      const calls = h.toolbar.mock.calls.filter(
        ([, owner]) => (owner as { workspaceId: string }).workspaceId !== '__ungrouped__',
      )
      expect(calls).toHaveLength(0)
      view.unmount()
    }
    const h = harness()
    h.workspaces.items = []
    mount(h.props)
    expect(h.c.retain).toHaveBeenCalledWith('__ungrouped__')
  })
  it('fetches Batch data only after each scoped panel opens; inactive/unmount cancels HTTP, never durable Host work', () => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}))
    const controller = createOrganizationBatchController({
      url: () => organizationBatchUrl(organizationUrl('https://example.test/deployed/')),
      fetch: fetcher,
      document,
    })
    batchControllers.push(controller)
    const cancel = vi.spyOn(controller, 'cancel'),
      start = vi.spyOn(controller, 'start'),
      retry = vi.spyOn(controller, 'retry')
    const h = harness(undefined, 'en', controller),
      view = mount(h.props)
    expect(fetcher).not.toHaveBeenCalled()
    openBatchMenu('ws')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(new URL(String(fetcher.mock.calls[0]![0])).pathname).toBe('/deployed/dev-kit/api/session-organization/batch')
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get('workspaceId')).toBe('ws')
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    expect(screen.queryByRole('dialog', { name: batchTranslate('title') })).toBeNull()
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    view.rerender(<OrganizationBody {...h.props} />)
    expect(fetcher).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse workspace Workspace one' }))
    expect(fetcher).toHaveBeenCalledTimes(1)
    openBatchMenu('other')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('workspaceId')).toBe('other')
    view.unmount()
    expect(fetcher.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(retry).not.toHaveBeenCalled()
  })
  it('opens idle from the actual Workspace menu even with saved jobs and an unavailable model', async () => {
    const items: OrganizationBatchJobDTO['items'] = [{ sessionId: 'saved-result', status: 'applied', retryable: false }]
    const job: OrganizationBatchJobDTO = {
      workspaceId: 'ws',
      jobId: 'saved-job',
      revision: 'saved-revision',
      state: 'completed',
      startedAt: 1,
      updatedAt: 2,
      items,
      counts: organizationBatchCounts(items),
      allowCreate: false,
      budget: DEFAULT_ORGANIZATION_BATCH_BUDGET,
    }
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          jobs: [job],
          capabilities: { available: false, historicalReadFullLog: true },
        }),
      ),
    )
    const controller = createOrganizationBatchController({
      url: () => new URL('https://example.test/dev-kit/api/session-organization/batch'),
      fetch: fetcher,
      document,
    })
    batchControllers.push(controller)
    const h = harness(undefined, 'en', controller)
    mount(h.props)
    const button = workspaceView('ws').getByRole('button', { name: /Workspace options for/ })
    button.focus()
    openBatchMenu()
    await act(async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve()
    })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByText(batchTranslate('applied'))).toBeNull()
    expect(screen.getByText(batchTranslate('modelUnavailable'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: batchTranslate('apply') })).toBeNull()
    expect((screen.getByRole('button', { name: batchTranslate('start') }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: batchTranslate('title') })).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(button))
    expect(controller.getSnapshot('ws').jobs[0]?.jobId).toBe('saved-job')
    expect(fetcher.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true)
  })
  it('uses exact root/nonblank/nonarchived/null-unlocked candidates independent of search', () => {
    const snapshot = baseline()
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: {
        ...snapshot,
        assignments: [
          ...snapshot.assignments,
          {
            workspaceId: 'ws',
            sessionId: 'null',
            taskSetId: null,
            source: 'automatic',
            locked: false,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
          {
            workspaceId: 'ws',
            sessionId: 'locked',
            taskSetId: null,
            source: 'manual',
            locked: true,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    for (const id of ['null', 'locked', 'blank', 'archived', 'child', 'side', 'fork']) {
      h.sessions.ids.push(id)
      h.sessions.byId[id] = {
        ...h.summary(id),
        ...(id === 'blank' ? { blank: true } : {}),
        ...(id === 'child' ? { origin: 'subagent' as const, parentId: 'b' } : {}),
        ...(id === 'side' ? { origin: 'side' as const, parentId: 'b' } : {}),
        // Root fork lineage keeps origin absent; only explicit subagent/side origins exclude it.
        ...(id === 'fork' ? { parentId: 'a' } : {}),
      }
      h.workspaces.items[0]!.sessionIds.push(id)
    }
    expect(h.sessions.byId.fork).not.toHaveProperty('origin')
    expect(h.sessions.byId.fork).toHaveProperty('parentId', 'a')
    h.workspaces.archivedSessionIds.push('archived')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'does not match' } })
    expect(h.toolbar).toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({
        workspaceId: 'ws',
        unclassified: 3,
        sessionIds: ['b', 'null', 'fork'],
      }),
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: '' } })
    openCategoryMenu()
    expect(screen.getByRole('menuitem', { name: 'Organize uncategorized (3)' })).toBeTruthy()
  })
  it('hides side conversations from the categorized and attention lists', () => {
    const h = harness()
    h.sessions.ids.push('side')
    h.sessions.byId.side = { ...h.summary('side'), origin: 'side', parentId: 'a' }
    h.workspaces.items[0]!.sessionIds.push('side')
    h.tasks.set('side', 'unviewed')
    h.publishTasks()
    const view = mount(h.props)
    expect(document.querySelector('[data-session-id="side"]')).toBeNull()
    expect(screen.queryByText('Title side')).toBeNull()
    view.unmount()
    const flat = mount({ ...h.props, attentionFirst: true })
    expect(flat.container.querySelector('[data-flat-sessions] [data-session-id="side"]')).toBeNull()
    expect(flat.container.querySelector('[data-attention-counts]')?.textContent).toBe('0/1/3')
  })
  it('refreshes the actual classification list after Host apply without issuing manual moves', async () => {
    const item = {
      sessionId: 'b',
      status: 'proposed' as const,
      taskSetId: 'g',
      taskSetName: 'Category',
      retryable: false,
    }
    const preview: OrganizationBatchJobDTO = {
      workspaceId: 'ws',
      jobId: 'this-run',
      revision: 'preview',
      state: 'completed',
      startedAt: 1,
      updatedAt: 2,
      items: [item],
      counts: organizationBatchCounts([item]),
      allowCreate: true,
      budget: DEFAULT_ORGANIZATION_BATCH_BUDGET,
      preview: true,
      phase: 'preview',
      proposalCount: 1,
    }
    const appliedItem = { ...item, status: 'applied' as const }
    const applied = {
      ...preview,
      phase: 'applied',
      proposalCount: 0,
      items: [appliedItem],
      counts: organizationBatchCounts([appliedItem]),
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jobs: [], capabilities: { available: true, historicalReadFullLog: true } })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ job: preview })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ job: applied })))
    const controller = createOrganizationBatchController({
      url: () => new URL('https://example.test/dev-kit/api/session-organization/batch'),
      fetch: fetcher,
      document,
    })
    batchControllers.push(controller)
    const h = harness(undefined, 'en', controller)
    vi.mocked(h.c.refresh).mockImplementation((workspaceId) => {
      const snapshot = h.c.getSnapshot(workspaceId).snapshot!
      h.publish(workspaceId, {
        status: 'ready',
        pending: false,
        snapshot: {
          ...snapshot,
          assignments: [
            ...snapshot.assignments,
            {
              workspaceId,
              sessionId: 'b',
              taskSetId: 'g',
              source: 'automatic',
              locked: false,
              reason: '',
              revision: 1,
              updatedAt: 1,
            },
          ],
        },
      })
    })
    mount(h.props)
    openBatchMenu()
    await act(async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve()
    })
    fireEvent.click(screen.getByRole('button', { name: batchTranslate('start') }))
    await act(async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve()
    })
    expect(h.c.refresh).not.toHaveBeenCalled()
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toMatchObject({ preview: true, sessionIds: ['b'] })
    fireEvent.click(screen.getByRole('button', { name: batchTranslate('apply') }))
    await act(async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve()
    })
    expect(h.c.refresh).toHaveBeenCalledWith('ws')
    expect(h.c.mutate).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: batchTranslate('title') })).toBeNull()
    expect(h.c.getSnapshot('ws').snapshot?.assignments.find((entry) => entry.sessionId === 'b')?.taskSetId).toBe('g')
  })
})

describe('owned classified source adapter UI', () => {
  it('joins only native workspace membership and Host catalog IDs; never infers from cwd or retains Sessions', () => {
    const h = harness()
    mount(h.props)
    expect(screen.getByRole('treeitem', { name: 'Title a, Running' })).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: 'Title b, Idle' })).toBeTruthy()
    expect(workspaceView('ws').queryByText('Title c')).toBeNull()
    expect(workspaceView('other').getByText('Title c')).toBeTruthy()
    expect(screen.queryByText('Title fallback')).toBeNull()
    expect(h.c.retain).toHaveBeenCalledWith('ws')
    expect(h.c.retain).toHaveBeenCalledWith('other')
    expect(
      vi
        .mocked(h.c.retain)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(['other', 'ws'])
    expect(h.open).not.toHaveBeenCalled()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
    expect(h.nativeMenu).toHaveBeenCalledWith(
      'contextMenu.button',
      expect.objectContaining({ target: { kind: 'session', value: { sessionId: 'a', displayTitle: 'Title a' } } }),
    )
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'Title b, Idle' }))
    expect(h.context).toHaveBeenCalledWith({ kind: 'session', value: { sessionId: 'b', displayTitle: 'Title b' } })
    fireEvent.click(screen.getByRole('treeitem', { name: 'Title b, Idle' }))
    expect(h.open).toHaveBeenCalledWith('b')
  })
  it('collapses one workspace without affecting another, native Browser/search identity or DTO leases', () => {
    const h = harness(),
      view = mount(h.props),
      native = screen.getByRole('textbox', { name: 'Native search' })
    const other = screen.getByRole('treeitem', { name: 'Title c, Idle' })
    fireEvent.click(screen.getByRole('button', { name: 'Collapse workspace Workspace one' }))
    expect(h.retainDispose).not.toHaveBeenCalled()
    expect(screen.queryByText('Title a')).toBeNull()
    expect(screen.getByRole('treeitem', { name: 'Title c, Idle' })).toBe(other)
    expect(screen.queryByText('Title fallback')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand workspace Workspace one' }))
    expect(screen.getByText('Title a')).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: 'Title c, Idle' })).toBe(other)
    expect(h.c.retain).toHaveBeenCalledTimes(2)
    view.rerender(
      <>
        <input aria-label="Native search" defaultValue="kept" />
        <OrganizationBody {...h.props} active={false} />
      </>,
    )
    expect(screen.getByRole('textbox', { name: 'Native search' })).toBe(native)
    expect((native as HTMLInputElement).value).toBe('kept')
    // This occurrence never opened a menu; deactivation cannot dismiss another pane's popup.
    expect(h.closeOwnedMenu).not.toHaveBeenCalled()
  })
  it('binds its own scroll ref; inactive, narrow and hidden bodies stop the organization lease', () => {
    const h = harness(),
      view = mount(h.props)
    expect(h.bind).toHaveBeenCalledWith(expect.any(HTMLElement))
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    expect(h.retainDispose).toHaveBeenCalledTimes(2)
    const retains = vi.mocked(h.c.retain).mock.calls.length
    view.rerender(<OrganizationBody {...h.props} wide={false} />)
    expect(vi.mocked(h.c.retain).mock.calls.length).toBe(retains)
    expect(h.bind).toHaveBeenLastCalledWith(null)
    view.unmount()
    expect([...h.listeners.values()].every((set) => set.size === 0)).toBe(true)
  })
  it('creates, edits, reorders and deletes real category data with roster revision and fresh browser UUIDs', async () => {
    const h = harness()
    mount(h.props)
    openCategoryMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New category' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'My category' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'My description' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'New category' }))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'create',
        expectedRosterRevision: 1,
        draft: { name: 'My category', description: 'My description' },
      }),
    )
    pickGroupAction('My category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Edited' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'update', taskSetId: 'created', expectedRosterRevision: 2 }),
    )
    pickGroupAction('Edited', 'Move category earlier')
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'reorder', taskSetIds: ['g', 'created', 'h'], expectedRosterRevision: 3 }),
    )
    pickGroupAction('Edited', 'Delete category')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete category' }))
    await flush()
    expect(screen.queryByRole('button', { name: 'Category actions for Edited' })).toBeNull()
    const ids = vi.mocked(h.c.mutate).mock.calls.map(([operation]) => operation.requestId)
    expect(new Set(ids).size).toBe(4)
    expect(ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))).toBe(true)
  })
  it('moves by dragging a row onto a category and keeps the manual lock', async () => {
    const h = harness()
    mount(h.props)
    // The move button is gone: the row itself is the drag source and the category
    // header is the drop target.
    expect(screen.queryByRole('button', { name: /^Move Title/ })).toBeNull()
    const source = document.querySelector('[data-session-id="a"]') as HTMLElement
    const target = document.querySelector('[data-task-set-id=""] header') as HTMLElement
    const data = new Map<string, string>()
    fireEvent.dragStart(source, {
      dataTransfer: {
        types: [ORGANIZATION_DRAG_MIME],
        effectAllowed: 'move',
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? '',
      },
    })
    fireEvent.dragOver(target, { dataTransfer: { types: [ORGANIZATION_DRAG_MIME] } })
    fireEvent.drop(target, {
      dataTransfer: { types: [ORGANIZATION_DRAG_MIME], getData: (type: string) => data.get(type) ?? '' },
    })
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'move', sessionId: 'a', taskSetId: null, expectedAssignmentRevision: 2 }),
    )
    expect(h.cache.get('ws')?.snapshot?.assignments.find((a) => a.sessionId === 'a')).toMatchObject({
      taskSetId: null,
      source: 'manual',
      locked: true,
    })
    expect(within(workspaceView('ws').getByRole('list', { name: 'Uncategorized' })).getByText('Title a')).toBeTruthy()
    // A manual placement is settled: the row offers no lock control of its own, and
    // the assignment keeps the manual lock the store wrote.
    expect(workspaceView('ws').queryByRole('button', { name: 'Restore automatic categorization' })).toBeNull()
    expect(h.cache.get('ws')?.snapshot?.assignments.find((a) => a.sessionId === 'a')?.locked).toBe(true)
  })
  it('leads a category with its pinned Sessions and keeps the chosen order inside each block', () => {
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: {
        ...baseline(),
        assignments: [
          ...baseline().assignments,
          {
            workspaceId: 'ws',
            sessionId: 'b',
            taskSetId: 'g',
            source: 'manual' as const,
            locked: false,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    h.workspaces.pinnedSessionIds.push('b')
    mount(h.props)
    const ids = () =>
      [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key^="session:"]')].map(
        (element) => element.getAttribute('data-row-key'),
      )
    // `b` is pinned, so it leads the category even though `a` sorts first by the owned order.
    expect(ids()).toEqual(['session:b', 'session:a'])
    // The render decides a pinned row's place, so it is not a drag source.
    expect(document.querySelector('[data-session-id="b"]')?.getAttribute('draggable')).toBe('false')
    expect(document.querySelector('[data-session-id="a"]')?.getAttribute('draggable')).toBe('true')
  })
  it('orders sessions inside a category by dropping one row onto another', async () => {
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: {
        ...baseline(),
        assignments: [
          ...baseline().assignments,
          {
            workspaceId: 'ws',
            sessionId: 'b',
            taskSetId: 'g',
            source: 'manual' as const,
            locked: true,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    mount(h.props)
    const source = document.querySelector('[data-session-id="b"]') as HTMLElement
    const target = document.querySelector('[data-session-id="a"]') as HTMLElement
    const data = new Map<string, string>()
    fireEvent.dragStart(source, {
      dataTransfer: {
        types: [ORGANIZATION_DRAG_MIME],
        effectAllowed: 'move',
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? '',
      },
    })
    fireEvent.dragOver(target, { dataTransfer: { types: [ORGANIZATION_DRAG_MIME] } })
    fireEvent.drop(target, {
      dataTransfer: { types: [ORGANIZATION_DRAG_MIME], getData: (type: string) => data.get(type) ?? '' },
    })
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'order-session',
        sessionId: 'b',
        beforeSessionId: 'a',
        expectedRevision: 'one',
      }),
    )
    expect(workspaceView('ws').getByRole('status').textContent).toContain('Title b reordered')
  })
  it('reorders and moves categories from the keyboard without a per-row button', async () => {
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: {
        ...baseline(),
        assignments: [
          ...baseline().assignments,
          {
            workspaceId: 'ws',
            sessionId: 'b',
            taskSetId: 'g',
            source: 'manual' as const,
            locked: true,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    mount(h.props)
    const title = screen.getByRole('treeitem', { name: /^Title a,/ })
    fireEvent.keyDown(title, { key: 'ArrowUp', altKey: true })
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'order-session', sessionId: 'a', beforeSessionId: 'b' }),
    )
    fireEvent.keyDown(title, { key: 'ArrowRight', altKey: true })
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'move', sessionId: 'a', taskSetId: 'h' }),
    )
  })
  it('settles a category fold without motion so headers never detach from their rows', () => {
    const base = organizationListResetKey('ws', true, 'manual', 'default', '', new Set())
    // A fold changes the reset key, which makes AnimatedRows drop its FLIP snapshot instead of
    // gliding rows under headers that jumped to their final position.
    expect(organizationListResetKey('ws', true, 'manual', 'default', '', new Set(['task-set:h']))).not.toBe(base)
    expect(organizationListResetKey('ws', true, 'manual', 'default', '', new Set(['uncategorized']))).not.toBe(base)
    // Fold order is not a change: the same folded set always produces the same key.
    expect(
      organizationListResetKey('ws', true, 'manual', 'default', '', new Set(['task-set:h', 'uncategorized'])),
    ).toBe(organizationListResetKey('ws', true, 'manual', 'default', '', new Set(['uncategorized', 'task-set:h'])))
    expect(base).toBe(organizationListResetKey('ws', true, 'manual', 'default', '', new Set()))
  })
  it('counts attention, running and the total the current filter shows', () => {
    const h = harness()
    // ws holds a (running), b (waiting prompt), e (unviewed) and d (archived).
    for (const id of ['d', 'e']) {
      h.sessions.ids.push(id)
      h.sessions.byId[id] = h.summary(id)
      h.workspaces.items[0]!.sessionIds.push(id)
    }
    h.workspaces.archivedSessionIds.push('d')
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: true, pendingInteraction: undefined, completionUnread: false }],
          ['b', { running: false, pendingInteraction: 'approval', completionUnread: false }],
          ['e', { running: false, pendingInteraction: undefined, completionUnread: true }],
        ]),
      )) as never
    mount(h.props)
    const counters = () =>
      workspaceElement('ws')
        .querySelector<HTMLElement>('header[data-workspace-key]')!
        .querySelector('span[aria-label]')!.textContent
    // A waiting prompt and an unviewed completion both need the user; the hidden archived row
    // is not part of what the list shows, so it stays out of all three numbers.
    expect(counters()).toBe('2/1/3')
    expect(
      workspaceElement('ws')
        .querySelector<HTMLElement>('header[data-workspace-key]')!
        .querySelector('button[aria-description]')!
        .getAttribute('aria-description'),
    ).toBe('To handle 2 / Running 1 / Total 3')
    // The search box narrows rows, not the scope: typing never reinterprets the totals.
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'Title b' } })
    expect(counters()).toBe('2/1/3')
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and close' }))
    // Asking for archived rows adds them to the totals, exactly like they appear in the list.
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    expect(screen.getByText('Title d')).toBeTruthy()
    expect(counters()).toBe('2/1/4')
  })
  it('adds Host content matches to the list without leaving its grouping', async () => {
    const h = harness()
    // The Host matched this Session inside its messages; its title contains none of it.
    h.searchContent.mockResolvedValue({ ids: ['a'], hasMore: false, available: true, limit: 50 })
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'kubectl' } })
    await waitFor(() => expect(document.querySelector('[data-row-key="session:a"]')).not.toBeNull(), { timeout: 4000 })
    expect(h.searchContent).toHaveBeenCalledWith('kubectl', expect.anything(), 'exclude')
    // A content hit keeps the row where it was filed: the category header and its section
    // are still the ones the list always renders.
    expect(
      document
        .querySelector('[data-row-key="session:a"]')
        ?.closest('[data-task-set-id]')
        ?.getAttribute('data-task-set-id'),
    ).toBe('g')
    expect(screen.getByText('Category')).toBeTruthy()
    // Title-only rows stay hidden, and the notice says why the visible row is here.
    expect(document.querySelector('[data-row-key="session:b"]')).toBeNull()
    expect(document.querySelector('[data-search-status]')?.textContent).toBe(
      ORGANIZATION_COPY.en.searchContentHits.replace('{n}', '1'),
    )
  })
  it('reports the Host result bound instead of pretending the content search is complete', async () => {
    const h = harness()
    h.searchContent.mockResolvedValue({ ids: ['a'], hasMore: true, available: true, limit: 20 })
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'kubectl' } })
    await waitFor(
      () =>
        expect(document.querySelector('[data-search-status]')?.textContent).toBe(
          ORGANIZATION_COPY.en.searchHasMore.replace('{n}', '20'),
        ),
      { timeout: 4000 },
    )
  })
  it('keeps a title match when the Host content search fails', async () => {
    const h = harness()
    h.searchContent.mockRejectedValue(new Error('offline'))
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'title a' } })
    await waitFor(
      () => expect(document.querySelector('[data-search-status]')?.textContent).toBe(ORGANIZATION_COPY.en.searchFailed),
      { timeout: 4000 },
    )
    expect(screen.getByText('Title a')).toBeTruthy()
  })
  it('says content search is unavailable when the Host reports no index, keeping title matches', async () => {
    const h = harness()
    h.searchContent.mockResolvedValue({ ids: [], hasMore: false, available: false, limit: 50 })
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'title a' } })
    await waitFor(
      () => expect(document.querySelector('[data-search-status]')?.textContent).toBe(ORGANIZATION_COPY.en.searchFailed),
      { timeout: 4000 },
    )
    expect(screen.getByText('Title a')).toBeTruthy()
  })
  it('aborts a superseded content search and ignores its late result', async () => {
    const h = harness()
    const calls: Array<{
      query: string
      signal: AbortSignal
      resolve: (value: { ids: string[]; hasMore: boolean; available: boolean; limit: number }) => void
    }> = []
    h.searchContent.mockImplementation(
      (query: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          calls.push({ query, signal, resolve })
        }),
    )
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    const input = screen.getByRole('textbox', { name: 'Search sessions' })
    fireEvent.change(input, { target: { value: 'kubectl' } })
    await waitFor(() => expect(calls).toHaveLength(1), { timeout: 4000 })
    expect(calls[0]!.query).toBe('kubectl')
    fireEvent.change(input, { target: { value: 'helm' } })
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 4000 })
    expect(calls[0]!.signal.aborted).toBe(true)
    await act(async () => {
      calls[0]!.resolve({ ids: ['b'], hasMore: false, available: true, limit: 50 })
    })
    expect(document.querySelector('[data-row-key="session:b"]')).toBeNull()
    await act(async () => {
      calls[1]!.resolve({ ids: ['a'], hasMore: false, available: true, limit: 50 })
    })
    await waitFor(() => expect(document.querySelector('[data-row-key="session:a"]')).not.toBeNull(), { timeout: 4000 })
    expect(document.querySelector('[data-row-key="session:b"]')).toBeNull()
  })
  it('filters by title and hides archived sessions until asked', () => {
    const h = harness()
    h.workspaces.archivedSessionIds.push('b')
    mount(h.props)
    expect(screen.getByRole('treeitem', { name: /^Title a,/ })).toBeTruthy()
    expect(screen.queryByText('Title b')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    expect(screen.getByText('Title b')).toBeTruthy()
    // Search stays a single icon until it is opened, like the native section header.
    const search = screen.getByRole('button', { name: 'Search sessions' })
    expect(search.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(search)
    expect(search.getAttribute('aria-expanded')).toBe('true')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'title a' } })
    expect(screen.getByText('Title a')).toBeTruthy()
    expect(screen.queryByText('Title b')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and close' }))
    expect(search.getAttribute('aria-expanded')).toBe('false')
    // Collapsed, the input leaves the accessibility tree and is cleared. A hidden
    // node has no computed name, so the query uses its placeholder instead.
    const hidden = screen.getByPlaceholderText('Search titles and content') as HTMLInputElement
    expect(hidden.value).toBe('')
    expect(hidden.getAttribute('aria-hidden')).toBe('true')
    expect(hidden.tabIndex).toBe(-1)
  })
  it('marks rows and their category from Host task state and clears it only on an explicit acknowledgement', () => {
    const h = harness()
    // No live turn: the Host marker is the only source here.
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unacknowledged')
    h.tasks.set('b', 'running')
    h.publishTasks()
    mount(h.props)
    // The row and its category both advertise the pending Session.
    expect(screen.getByRole('treeitem', { name: /^Title a, Needs confirmation$/ })).toBeTruthy()
    // A durable `running` record with no live turn is stale: no spinner for a Session
    // that is doing nothing. The live status is what draws a running marker.
    expect(screen.getByRole('treeitem', { name: /^Title b, Idle$/ })).toBeTruthy()
    expect(screen.queryByRole('treeitem', { name: /^Title b, Running$/ })).toBeNull()
    const row = screen.getByRole('treeitem', { name: /^Title a, Needs confirmation$/ })
    const actions = within(row).getAllByRole('button')
    // Native order: the menu trigger leads the strip, then archive, then pin. DevKit's own
    // done action sits in front of them.
    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Mark Title a done',
      'Session actions for Title a',
      'Archive session Title a',
      'Pin session Title a',
    ])
    // Each category advertises its own counts (a is in Category, b is uncategorized).
    expect(screen.getByLabelText('To handle 1 / Running 0 / Total 1').textContent).toBe('1/0/1')
    // Only a non-zero count takes its state colour: zero stays on the resting grey.
    const categoryCounts = screen.getByLabelText('To handle 1 / Running 0 / Total 1')
    expect(categoryCounts.querySelector('[data-count="attention"]')?.hasAttribute('data-active')).toBe(true)
    expect(categoryCounts.querySelector('[data-count="running"]')?.hasAttribute('data-active')).toBe(false)
    // The counts are three state spans now, so they are found by their described label.
    expect(workspaceView('ws').getAllByLabelText('To handle 0 / Running 0 / Total 1')).toHaveLength(1)
    expect(workspaceView('ws').getByLabelText('To handle 1 / Running 0 / Total 2').textContent).toBe('1/0/2')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Title a done' }))
    expect(h.acknowledge).toHaveBeenCalledWith('a')
    expect(screen.queryByRole('treeitem', { name: /Needs confirmation/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Mark Title a done' })).toBeNull()
    expect(screen.queryByLabelText('To handle 1 / Running 0 / Total 1')).toBeNull()
  })
  it('recolors only the viewed-completion ring, never a waiting-for-input dot', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['b', { running: true, pendingInteraction: 'question', completionUnread: false }]]))) as never
    h.tasks.set('a', 'unacknowledged')
    h.tasks.set('b', 'waiting')
    h.publishTasks()
    mount(h.props)
    const completed = screen.getByRole('treeitem', { name: /^Title a, Needs confirmation$/ })
    const waiting = screen.getByRole('treeitem', { name: /^Title b, Waiting for input$/ })
    expect(completed.querySelector('[data-state="warning"]')?.classList.contains(rowCss.confirmationRing)).toBe(true)
    expect(waiting.querySelector('[data-state="warning"]')?.classList.contains(rowCss.confirmationRing)).toBe(false)
    expect(completed.querySelector('[data-state="ongoing"]')).toBeNull()
    fireEvent.click(within(completed).getByRole('button', { name: 'Mark Title a done' }))
    expect(h.acknowledge).toHaveBeenCalledWith('a')
    expect(document.querySelector(`.${rowCss.confirmationRing}`)).toBeNull()
    expect(waiting.querySelector('[data-state="warning"]')).toBeTruthy()
  })
  it('draws the official loading spinner for a running Session', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: undefined, completionUnread: false }]]))) as never
    mount(h.props)
    // StateDot's `ongoing` is the shared loader the native list uses.
    expect(document.querySelector('[data-state="ongoing"]')).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: /^Title a, Running$/ })).toBeTruthy()
  })
  it('draws the Host unviewed state in green and offers the explicit done action', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    mount(h.props)
    expect(screen.getByRole('treeitem', { name: /^Title a, Completed, not viewed$/ })).toBeTruthy()
    expect(document.querySelector('[data-state="done"]')).toBeTruthy()
    expect(screen.getByLabelText('To handle 1 / Running 0 / Total 1').textContent).toBe('1/0/1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Title a done' }))
    expect(h.acknowledge).toHaveBeenCalledWith('a')
  })
  it('tells the Host a Session was opened so unviewed becomes unacknowledged', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    mount(h.props)
    fireEvent.click(screen.getByRole('treeitem', { name: /^Title a, Completed, not viewed$/ }))
    expect(h.viewSession).toHaveBeenCalledWith('a')
    expect(h.open).toHaveBeenCalledWith('a')
  })
  it('reports a live approval block to the Host and draws the waiting marker', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: {}, completionUnread: false }]]))) as never
    mount(h.props)
    expect(h.reportWaiting).toHaveBeenCalledWith('a', true)
    act(() => {
      h.tasks.set('a', 'waiting')
      h.publishTasks()
    })
    expect(screen.getByRole('treeitem', { name: /^Title a, Waiting for input$/ })).toBeTruthy()
  })
  it('names the prompt that is waiting instead of a generic chip', () => {
    for (const [kind, label] of [
      ['approval', 'Waiting for approval'],
      ['plan-review', 'Plan awaiting review'],
      ['question', 'Waiting for an answer'],
    ] as const) {
      const h = harness()
      h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
        select(new Map([['a', { running: true, pendingInteraction: { kind }, completionUnread: false }]]))) as never
      const view = mount(h.props)
      // The Host has to accept the report before the marker names the prompt.
      act(() => {
        h.tasks.set('a', 'waiting')
        h.publishTasks()
      })
      expect(screen.getByRole('treeitem', { name: `Title a, ${label}` })).toBeTruthy()
      expect(screen.getByText(label)).toBeTruthy()
      view.unmount()
    }
  })
  it('offers no batch action once every Session in the workspace is filed', () => {
    const base = baseline()
    const filed: OrganizationSnapshot = {
      ...base,
      assignments: [...base.assignments, { ...base.assignments[0]!, sessionId: 'b', taskSetId: 'h' }],
    }
    const h = harness({ status: 'ready', snapshot: filed, pending: false })
    mount(h.props)
    expect(workspaceView('ws').queryByRole('button', { name: 'Organize uncategorized' })).toBeNull()
    expect(h.toolbar).not.toHaveBeenCalledWith(
      'dev-kit.session-organization.toolbar',
      expect.objectContaining({ workspaceId: 'ws' }),
    )
  })
  it('reports the same waiting transition again after the Host released it', () => {
    const h = harness()
    let pending: Record<string, unknown> | undefined = {}
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: pending, completionUnread: false }]]))) as never
    const view = mount(h.props)
    expect(h.reportWaiting.mock.calls).toEqual([['a', true]])
    // The Host converges on `waiting`.
    act(() => {
      h.tasks.set('a', 'waiting')
      h.publishTasks()
    })
    // The prompt is answered: the browser must now retract it.
    pending = undefined
    act(() => {
      view.rerender(
        <>
          <input aria-label="Native search" defaultValue="kept" />
          <OrganizationBody {...h.props} />
        </>,
      )
    })
    // The Host accepts the retraction, then a second approval arrives.
    act(() => {
      h.tasks.set('a', 'idle')
      h.publishTasks()
    })
    pending = {}
    act(() => {
      view.rerender(
        <>
          <input aria-label="Native search" defaultValue="kept" />
          <OrganizationBody {...h.props} />
        </>,
      )
    })
    expect(h.reportWaiting.mock.calls).toEqual([
      ['a', true],
      ['a', false],
      ['a', true],
    ])
  })
  it('orders a category by what needs the user first, then by most recent update', () => {
    const h = harness({ status: 'ready', snapshot: { ...baseline(), assignments: [] }, pending: false })
    // Both rows are unclassified; otherwise this only tests category order, not row sorting.
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: { kind: 'question' } }]]))) as never
    h.tasks.set('a', 'waiting')
    h.publishTasks()
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const order = workspaceView('ws')
      .getAllByRole('treeitem')
      .map((row) => row.getAttribute('data-session-id'))
    // waiting first, then the rest — the opposite of the manual order.
    expect(order).toEqual(['a', 'b'])
  })
  it('keeps a row in place after an actual click clears official unread and marks it viewed', () => {
    const h = harness({ status: 'ready', snapshot: { ...baseline(), assignments: [] }, pending: false })
    h.sessions.byId.a!.updatedAt = 20
    h.sessions.byId.b!.updatedAt = 10
    let statuses = new Map([
      ['a', { running: false, completionUnread: true }],
      ['b', { running: false, completionUnread: true }],
    ])
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(statuses)) as never
    h.tasks.set('a', 'unviewed')
    h.tasks.set('b', 'unviewed')
    h.publishTasks()
    h.viewSession.mockImplementation((id: string) => {
      statuses = new Map([
        ['a', { running: false, completionUnread: false }],
        ['b', { running: false, completionUnread: true }],
      ])
      h.tasks.set(id, 'unacknowledged')
      h.publishTasks()
    })
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const keys = () =>
      workspaceView('ws')
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
    // Manual order prefers b; two unseen rows share the recent-update order within this tier.
    expect(keys()).toEqual(['a', 'b'])
    const row = workspaceView('ws').getByRole('treeitem', { name: 'Title a, Completed, not viewed' })
    fireEvent.click(row)
    expect(h.open).toHaveBeenCalledWith('a')
    expect(keys()).toEqual(['a', 'b'])
    expect(workspaceView('ws').getByRole('treeitem', { name: /Needs confirmation/u })).toBe(row)
    expect(workspaceView('ws').queryByRole('treeitem', { name: 'Title a, Completed, not viewed' })).toBeNull()
    // Acknowledging is deliberately different from opening: the row now leaves this tier.
    fireEvent.click(within(row).getByRole('button', { name: 'Mark Title a done' }))
    expect(keys()).toEqual(['b', 'a'])
  })
  it('keeps a running row out of the attention tier even when it is also unread', () => {
    // Both rows share one category: buckets are per category, so a cross-category
    // comparison would only prove the category order.
    const base = baseline()
    const assigned: OrganizationSnapshot = {
      ...base,
      assignments: [
        ...base.assignments,
        {
          workspaceId: 'ws',
          sessionId: 'b',
          taskSetId: 'g',
          source: 'manual',
          locked: false,
          reason: '',
          revision: 1,
          updatedAt: 1,
        },
      ],
    }
    const h = harness({ status: 'ready', snapshot: { ...assigned, sessionOrder: ['a', 'b'] }, pending: false })
    h.sessions.byId.a!.updatedAt = 100
    // Manual and recent both prefer a, so equality with either cannot accidentally pass.
    // 'a' is live-running and carries an unread completion; 'b' only awaits a look.
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['a', { running: true, pendingInteraction: undefined, completionUnread: true }]]))) as never
    h.tasks.set('b', 'unviewed')
    h.publishTasks()
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const order = workspaceView('ws')
      .getAllByRole('treeitem')
      .map((row) => row.getAttribute('data-session-id'))
    // Attention first, then the running turn: the two never share a tier.
    expect(order).toEqual(['b', 'a'])
  })
  it('marks a running child apart from its own turn', () => {
    const h = harness()
    // c2 is running under b; b itself is idle.
    h.sessions.ids.push('c2')
    h.sessions.byId.c2 = { ...h.summary('c2'), parentId: 'b', origin: 'subagent' }
    h.workspaces.items[0]!.sessionIds.push('c2')
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(new Map([['c2', { running: true, pendingInteraction: undefined, completionUnread: false }]]))) as never
    mount(h.props)
    const parent = screen.getByRole('treeitem', { name: /^Title b, Idle, 1 subagents running$/ })
    // Only a dot orbits the static loading track; no main-agent arc or visible count.
    expect(parent.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(parent.querySelector('[data-child-orbit]')).toBeTruthy()
    expect(parent.querySelector('[data-child-track]')).toBeTruthy()
  })
  it('does not count running side conversations or ordinary forks as subagents', () => {
    const h = harness()
    h.sessions.ids.push('side', 'fork')
    h.sessions.byId.side = { ...h.summary('side'), parentId: 'b', origin: 'side' }
    h.sessions.byId.fork = { ...h.summary('fork'), parentId: 'b' }
    h.workspaces.items[0]!.sessionIds.push('side', 'fork')
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['side', { running: true, pendingInteraction: undefined, completionUnread: false }],
          ['fork', { running: true, pendingInteraction: undefined, completionUnread: false }],
        ]),
      )) as never
    mount(h.props)
    const parent = screen.getByRole('treeitem', { name: /^Title b, Idle$/ })
    expect(parent.querySelector('[data-child-orbit]')).toBeNull()
    expect(parent.querySelector('[data-child-track]')).toBeNull()
  })
  it('sorts the same effective states that the dots and counters show, including stale Host records', () => {
    const h = harness({ status: 'ready', snapshot: { ...baseline(), assignments: [] }, pending: false })
    for (const [id, updatedAt] of [
      ['a', 1],
      ['b', 10],
      ['c', 20],
      ['d', 100],
      ['e', 40],
      ['f', 30],
      ['g', 50],
    ] as const) {
      if (!h.sessions.ids.includes(id)) h.sessions.ids.push(id)
      h.sessions.byId[id] = { ...h.summary(id), updatedAt }
    }
    h.workspaces.items[0]!.sessionIds = ['g', 'f', 'e', 'd', 'c', 'b', 'a']
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: true, pendingInteraction: { kind: 'question' }, completionUnread: true }],
          ['c', { running: false, completionUnread: true }],
          ['d', { running: true, completionUnread: true }],
        ]),
      )) as never
    h.tasks.set('b', 'unacknowledged')
    h.tasks.set('e', 'waiting')
    h.tasks.set('f', 'running')
    h.publishTasks()
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const rows = workspaceView('ws').getAllByRole('treeitem')
    expect(rows.map((row) => row.getAttribute('data-session-id'))).toEqual(['a', 'c', 'b', 'd', 'g', 'e', 'f'])
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'Title a, Waiting for an answer',
      'Title c, Completed, not viewed',
      'Title b, Needs confirmation',
      'Title d, Running',
      'Title g, Idle',
      'Title e, Idle',
      'Title f, Idle',
    ])
    expect(workspaceView('ws').getAllByLabelText('To handle 3 / Running 1 / Total 7')).toHaveLength(2)
    // A repeated stale response must not promote idle rows or move them ahead of the reminders.
    act(() => h.publishTasks())
    expect(
      workspaceView('ws')
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id')),
    ).toEqual(['a', 'c', 'b', 'd', 'g', 'e', 'f'])
  })

  it.each(['ws', '__ungrouped__'])(
    'puts an older pending-confirmation row before eight newer idle rows in %s',
    (scope) => {
      const h = harness({ status: 'ready', snapshot: { ...baseline(), assignments: [] }, pending: false })
      const idleIds = Array.from({ length: 8 }, (_, i) => `idle-${i}`)
      h.sessions.ids = [...idleIds, 'a']
      h.sessions.byId = Object.fromEntries(
        h.sessions.ids.map((id, i) => [id, { ...h.summary(id), updatedAt: id === 'a' ? 1 : 100 + i }]),
      )
      h.workspaces.items =
        scope === 'ws'
          ? [{ workspaceId: 'ws', title: 'Workspace one', path: '/same/path', sessionIds: [...h.sessions.ids] }]
          : []
      const snapshot = h.c.getSnapshot(scope).snapshot!
      h.publish(scope, {
        status: 'ready',
        pending: false,
        snapshot: { ...snapshot, sessionOrder: [...h.sessions.ids] },
      })
      h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
      h.tasks.set('a', 'unacknowledged')
      h.tasks.set('idle-0', 'waiting') // An old waiting record is not live waiting.
      h.publishTasks()
      mount(h.props)
      fireEvent.click(screen.getByRole('button', { name: 'View options' }))
      fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
      const rows = workspaceView(scope).getAllByRole('treeitem')
      expect(rows[0]!.getAttribute('aria-label')).toBe('Title a, Needs confirmation')
      expect(rows.slice(1).map((row) => row.getAttribute('data-session-id'))).toEqual([...idleIds].reverse())
      expect(workspaceView(scope).getAllByLabelText('To handle 1 / Running 0 / Total 9')).toHaveLength(2)
    },
  )

  it('retains the chosen sort after deactivation and a full body remount', () => {
    const h = harness({ status: 'ready', snapshot: { ...baseline(), assignments: [] }, pending: false })
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unacknowledged')
    h.publishTasks()
    const view = render(<OrganizationBody {...h.props} />)
    const order = () =>
      workspaceView('ws')
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
    expect(order()).toEqual(['b', 'a'])
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    expect(order()).toEqual(['a', 'b'])
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    view.rerender(<OrganizationBody {...h.props} />)
    expect(order()).toEqual(['a', 'b'])
    view.unmount()
    render(<OrganizationBody {...h.props} />)
    expect(order()).toEqual(['a', 'b'])
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    expect(
      screen
        .getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState })
        .querySelector('[data-icon="dsw-icon-check-outline-regular"]'),
    ).toBeTruthy()
    expect(
      screen
        .getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortManual })
        .querySelector('[data-icon="dsw-icon-check-outline-regular"]'),
    ).toBeNull()
  })

  it('writes the preference only on explicit selection, not mount or status updates', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem')
    const h = harness()
    const view = render(<OrganizationBody {...h.props} />)
    act(() => h.publishTasks())
    expect(write).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    expect(write).toHaveBeenCalledExactlyOnceWith(ORGANIZATION_SORT_KEY, 'state')
    act(() => h.publishTasks())
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    view.unmount()
    render(<OrganizationBody {...h.props} />)
    expect(write).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-organization-sort]')?.getAttribute('data-organization-sort')).toBe('state')
  })

  it('keeps an explicit sort working in memory when preference writes are blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const h = harness()
    render(<OrganizationBody {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    expect(document.querySelector('[data-organization-sort]')?.getAttribute('data-organization-sort')).toBe('state')
  })

  it('offers manual and recent ordering in the view-options menu', () => {
    const h = harness()
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    expect(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortManual })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortRecent }))
    expect(screen.getByText('Title a')).toBeTruthy()
  })
  it('keeps counters while collapsed and expands the category when its create icon is clicked', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    mount(h.props)
    const keys = () =>
      [...document.querySelectorAll('[data-row-key]')].map((element) => element.getAttribute('data-row-key'))
    expect(keys()).toContain('session:a')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Category' }))
    expect(keys()).not.toContain('session:a')
    expect(screen.getByLabelText('To handle 1 / Running 0 / Total 1').textContent).toBe('1/0/1')
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    expect(h.props.onStartCategorySession).toHaveBeenCalledWith('ws', 'g', undefined, expect.any(AbortSignal))
    // The exact-session transaction owns creation and assignment; no cwd reservation.
    expect(h.c.mutate).not.toHaveBeenCalled()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Collapse Category' }).getAttribute('aria-expanded')).toBe('true')
    expect(keys()).toContain('session:a')
    expect(new Set(keys()).size).toBe(keys().length)
  })
  it('starts a category with nothing filed under it folded, and opens it on request', () => {
    const h = harness()
    mount(h.props)
    const view = workspaceView('ws')
    // "Other category" holds no Session at all, so it costs one header and no row.
    const folded = view.getByRole('button', { name: 'Expand Other category' })
    expect(folded.getAttribute('aria-expanded')).toBe('false')
    // The fold hides the rows, never the counters: the header still describes its scope.
    expect(view.getByLabelText('To handle 0 / Running 0 / Total 0').textContent).toBe('0/0/0')
    expect(view.queryByText(ORGANIZATION_COPY.en.emptyGroup)).toBeNull()
    // The default is a real default: one click opens it, and the empty text takes its place.
    fireEvent.click(folded)
    expect(view.getByRole('button', { name: 'Collapse Other category' }).getAttribute('aria-expanded')).toBe('true')
    expect(view.getByText(ORGANIZATION_COPY.en.emptyGroup)).toBeTruthy()
  })
  it('keeps a category folded while the archive filter hides everything it holds', () => {
    const h = harness()
    // The uncategorized bucket's only Session is archived, so under the default filter the
    // group has nothing to show — the same 0/0/0 the header reports.
    h.workspaces.archivedSessionIds.push('b')
    mount(h.props)
    expect(workspaceView('ws').getByRole('button', { name: 'Expand Uncategorized' })).toBeTruthy()
    // Asking for archived rows gives the group something to show, so the default opens it.
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    expect(workspaceView('ws').getByRole('button', { name: 'Collapse Uncategorized' })).toBeTruthy()
    expect(workspaceView('ws').getByText('Title b')).toBeTruthy()
  })
  it('opens an empty category again once the Host files a Session under it', () => {
    const h = harness()
    mount(h.props)
    expect(workspaceView('ws').getByRole('button', { name: 'Expand Other category' })).toBeTruthy()
    const before = h.cache.get('ws')!.snapshot!
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...before,
          revision: 'filed',
          assignments: [
            ...before.assignments,
            {
              workspaceId: 'ws',
              sessionId: 'b',
              taskSetId: 'h',
              source: 'manual',
              locked: true,
              reason: '',
              revision: 3,
              updatedAt: 2,
            },
          ],
        },
      }),
    )
    // The default follows the data, so a category that gained a row is readable without a click.
    expect(workspaceView('ws').getByRole('button', { name: 'Collapse Other category' })).toBeTruthy()
  })
  it('provides category counts/collapse/description and opt-in secondary root extension identity', () => {
    const h = harness(),
      view = mount(h.props)
    expect(h.secondary).not.toHaveBeenCalled()
    // The description is reference material: it lives in the category menu instead of a
    // permanent icon in the header row.
    expect(screen.queryByRole('button', { name: 'Description of Category' })).toBeNull()
    pickGroupAction('Category', 'Show description')
    expect(within(screen.getByRole('dialog')).getByText('User description')).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Category' }))
    expect(screen.queryByRole('treeitem', { name: 'Title a, Running' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand Category' }))
    h.details(true)
    view.rerender(<OrganizationBody {...h.props} />)
    expect(h.secondary).toHaveBeenCalledWith(ORGANIZATION_SECONDARY, {
      sessionId: 'a',
      workspaceId: 'ws',
      taskSetId: 'g',
    })
    expect(screen.getByText('Real reason')).toBeTruthy()
    // The default second line carries an assignment reason only; a repeated
    // creation path under every row would defeat the native single-line list.
    expect(screen.queryByText(/Created in path/)).toBeNull()
    expect([...new Set(vi.mocked(h.c.retain).mock.calls.map(([id]) => id))].sort()).toEqual(['other', 'ws'])
  })
  it('never claims an empty library while Host is not ready, denied or malformed', () => {
    for (const status of ['loading', 'unavailable', 'invalid', 'failed'] as const) {
      const h = harness({ status, pending: false })
      const view = mount(h.props)
      openCategoryMenu()
      expect(screen.queryByRole('menuitem', { name: 'New category' })).toBeNull()
      expect(
        (screen.getByRole('menuitem', { name: 'Enable categories in Workspace one' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      expect(workspaceView('ws').getByText('Title a')).toBeTruthy()
      expect(screen.queryByText(/No categories yet/)).toBeNull()
      view.unmount()
    }
    const h = harness({ status: 'ready', snapshot: { ...baseline(), taskSets: [], assignments: [] }, pending: false })
    mount(h.props)
    // The empty library needs no explanatory paragraph: the create control is the invitation.
    expect(screen.queryByText(/No categories yet/)).toBeNull()
    openCategoryMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New category' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
  it('offers the official Workspace actions inside the category tab menu', () => {
    const h = harness()
    mount(h.props)
    openCategoryMenu()
    // The official items come from the shared registry, so this tab shows the same
    // rename and delete the native list does instead of a second implementation.
    expect(screen.getByRole('menuitem', { name: 'Rename workspace' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Delete workspace' })).toBeTruthy()
    expect(h.resolveWorkspaceMenu).toHaveBeenCalledWith({
      kind: 'workspace',
      value: { workspaceId: 'ws', path: '/same/path', displayTitle: 'Workspace one' },
    })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete workspace' }))
    expect(h.menuSelect).toHaveBeenCalledWith('official/delete')
  })
  it('previews ten category rows and unfolds or folds the rest on request', () => {
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    mount(h.props)
    const keys = () =>
      [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key]')].map((element) =>
        element.getAttribute('data-row-key'),
      )
    // Twelve rows in the category: the preview shows ten and names the remaining two.
    expect(keys().filter((key) => key?.startsWith('session:'))).toHaveLength(10)
    expect(keys()).toContain('overflow:task-set:g')
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more sessions' }))
    expect(keys().filter((key) => key?.startsWith('session:'))).toHaveLength(12)
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(keys().filter((key) => key?.startsWith('session:'))).toHaveLength(10)
  })
  it('steps the preview by another ten like the official list, naming what is still hidden', () => {
    const h = harness()
    for (const id of [
      'q1',
      'q2',
      'q3',
      'q4',
      'q5',
      'q6',
      'q7',
      'q8',
      'q9',
      'q10',
      'q11',
      'q12',
      'q13',
      'q14',
      'q15',
      'q16',
      'q17',
      'q18',
      'q19',
      'q20',
    ])
      fileSession(h, id, 'g')
    mount(h.props)
    const shown = () =>
      screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key^="session:"]').length
    expect(shown()).toBe(10)
    const more = screen.getByRole('button', { name: /Show \d+ more sessions/ })
    const hidden = Number(/\d+/.exec(more.textContent ?? '')?.[0])
    expect(hidden).toBeGreaterThan(10)
    // Each press adds ten and keeps naming what is still hidden, like the official list.
    fireEvent.click(more)
    expect(shown()).toBe(20)
    fireEvent.click(screen.getByRole('button', { name: `Show ${hidden - 10} more sessions` }))
    expect(shown()).toBe(10 + hidden)
    // Only once nothing is hidden does the button offer to collapse.
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(shown()).toBe(10)
  })
  it('keeps an unread row visible past the preview without unfolding the whole category', () => {
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    h.tasks.set('p11', 'unviewed')
    h.publishTasks()
    mount(h.props)
    const keys = [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key]')].map((element) =>
      element.getAttribute('data-row-key'),
    )
    expect(keys).toContain('session:p11')
    expect(keys).not.toContain('overflow:task-set:g')
  })
  it('keeps the Session the main view holds inside its category preview', () => {
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    // The reader reloaded while p11 — the last row of the category — was in front. Nothing in
    // this list was touched, so only the main view can say why the row has to be here.
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    const keys = [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key]')].map((element) =>
      element.getAttribute('data-row-key'),
    )
    expect(keys).toContain('session:p11')
    // The preview now covers the whole category, so there is nothing left to unfold.
    expect(keys).not.toContain('overflow:task-set:g')
    expect(
      document.querySelector('[data-row-key="session:p11"] [role="treeitem"]')!.getAttribute('aria-selected'),
    ).toBe('true')
  })
  it('shows the Session the main view holds past the automatic attention maximum', () => {
    const h = harness()
    const filed = Array.from({ length: 60 }, (_, index) => `c${String(index + 1).padStart(2, '0')}`)
    for (const id of filed) fileSession(h, id, 'g')
    // c60 sorts last and sits past `CATEGORY_PREVIEW_AUTO_MAX`: attention stops raising the
    // preview there, but the Session in front is not attention and is not capped.
    ;(h.sessions.byId.c60 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    const keys = [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key]')].map((element) =>
      element.getAttribute('data-row-key'),
    )
    expect(keys).toContain('session:c60')
  })
  it('scrolls the Session the main view holds into view once per Session', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    const view = mount(h.props)
    expect(scroll).toHaveBeenCalledTimes(1)
    // A repaint — a poll, a status change, a category snapshot — never moves the list again.
    repaint(view, h.props)
    expect(scroll).toHaveBeenCalledTimes(1)
    // Another Session in front owes exactly one more reveal; a reveal is never replayed.
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = {}
    ;(h.sessions.byId.p10 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    repaint(view, h.props)
    expect(scroll).toHaveBeenCalledTimes(2)
    repaint(view, h.props)
    expect(scroll).toHaveBeenCalledTimes(2)
  })
  it('stops a category at fifty attention rows and leaves the rest to "show more"', () => {
    const h = harness()
    // The baseline already files `a` here, so fifty-nine more make the sixty rows the cap has
    // to leave ten of.
    const filed = Array.from({ length: 59 }, (_, index) => `c${String(index + 1).padStart(2, '0')}`)
    for (const id of filed) fileSession(h, id, 'g')
    for (const id of ['a', ...filed]) h.tasks.set(id, 'unviewed')
    h.publishTasks()
    mount(h.props)
    const keys = [...screen.getByRole('list', { name: 'Category' }).querySelectorAll('[data-row-key]')].map((element) =>
      element.getAttribute('data-row-key'),
    )
    // Attention raises a preview by itself only up to the automatic maximum: past it the reader
    // presses "show more", so a category of sixty unread rows cannot unfold itself whole.
    expect(keys.filter((key) => key?.startsWith('session:'))).toHaveLength(CATEGORY_PREVIEW_AUTO_MAX)
    expect(keys).toContain('overflow:task-set:g')
    expect(screen.getByRole('button', { name: 'Show 10 more sessions' })).toBeTruthy()
  })
  it('leaves the seat to a drag in flight and reveals after it ends', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    const view = mount(h.props)
    expect(scroll).not.toHaveBeenCalled()
    const { dataTransfer } = dragData()
    const source = document.querySelector('[data-session-id="b"]')!
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    // The main view moves while the pointer is scrolling this very seat: the reveal stays owed
    // rather than yanking the row out from under the drop.
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    repaint(view, h.props)
    expect(scroll).not.toHaveBeenCalled()
    fireEvent(source, dragEvent('dragend', dataTransfer))
    // The drop ends the drag and the owed reveal lands on that commit, exactly once.
    expect(scroll).toHaveBeenCalledTimes(1)
  })
  it('holds the reveal until the Workspace it is folded into opens', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    const view = mount(h.props)
    expect(scroll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse workspace Workspace one' }))
    // A fold the reader set on purpose renders no row, so there is nothing to reveal: the
    // owed Session waits for the section to open instead of scrolling a closed list.
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = {}
    ;(h.sessions.byId.p10 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    repaint(view, h.props)
    expect(scroll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Expand workspace Workspace one' }))
    expect(scroll).toHaveBeenCalledTimes(2)
  })
  it('reveals the Session in front only in the Workspace that holds it', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    // `c` belongs to Workspace two, so eleven Workspace one sections have nothing in front —
    // each list derives its own `watched`, and only the owner may move.
    ;(h.sessions.byId.c as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    expect(document.querySelector('[data-workspace-id="other"] [data-row-key="session:c"]')).not.toBeNull()
    expect(document.querySelector('[data-workspace-id="ws"] [data-row-key="session:c"]')).toBeNull()
  })
  it('holds the reveal until the category in front is unfolded', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    const header = () => document.querySelector('[data-group-key="task-set:g"]') as HTMLElement
    const view = mount(h.props)
    expect(scroll).not.toHaveBeenCalled()
    // The reader folded this category before the main view landed in it: a category fold is
    // theirs, so the reveal waits for the unfold instead of scrolling a closed group.
    fireEvent.click(within(header()).getByRole('button', { name: /Collapse/ }))
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    repaint(view, h.props)
    expect(scroll).not.toHaveBeenCalled()
    fireEvent.click(within(header()).getByRole('button', { name: /Expand/ }))
    expect(scroll).toHaveBeenCalledTimes(1)
  })
  it('does not raise a category for a Session the archive filter hides', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    h.workspaces.archivedSessionIds = ['p11']
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    // An archived Session is not a member of this list at all, so nothing is owed: raising the
    // preview for it would unfold a category to reveal a row the filter removed.
    expect(document.querySelector('[data-row-key="session:p11"]')).toBeNull()
    expect(scroll).not.toHaveBeenCalled()
  })
  it('does not move a seat the connection cannot act on', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const h = harness()
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']) fileSession(h, id, 'g')
    ;(h.sessions.byId.p11 as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount({ ...h.props, active: false })
    // A read-only or hidden seat keeps its rows where they are; only an active one follows.
    expect(scroll).not.toHaveBeenCalled()
  })
  it('shows a placeholder, not Untitled, while the title projection is still in flight', async () => {
    const h = harness()
    // The Host's displayTitle falls back to the project basename; the row must not borrow it.
    h.sessions.byId.a = { ...h.summary('a'), title: undefined, displayTitle: 'my-workdir' } as never
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    // A whole list can lose its names at once while a baseline re-seeds the projections, so a
    // missing title must read as "not delivered yet" instead of claiming the Session has none.
    expect(row().querySelector('[data-title-pending]')).toBeTruthy()
    expect(row().textContent).not.toContain('Untitled')
    expect(row().textContent).not.toContain('my-workdir')
    expect(row().querySelector('[role="treeitem"]')?.getAttribute('aria-label')).toContain(
      ORGANIZATION_COPY.en.titleLoading,
    )
    // Search follows the durable title, so the folder name is not a hidden match either.
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    const search = screen.getByPlaceholderText(ORGANIZATION_COPY.en.searchPlaceholder)
    fireEvent.change(search, { target: { value: 'my-workdir' } })
    expect(document.querySelector('[data-row-key="session:a"]')).toBeNull()
    fireEvent.change(search, { target: { value: 'untitled' } })
    expect(document.querySelector('[data-row-key="session:a"]')).not.toBeNull()
    fireEvent.change(search, { target: { value: '' } })
    // A title that never arrives stops being "loading" and falls back to the honest label.
    await waitFor(() => expect(row().textContent).toContain('Untitled'), { timeout: 4000 })
    expect(row().querySelector('[data-title-pending]')).toBeNull()
  })
  it('remembers a delivered name across a remount', () => {
    const h = harness()
    const first = mount(h.props)
    expect(document.querySelector('[data-row-key="session:a"]')!.textContent).toContain('Title a')
    first.unmount()
    // Reopening the list while the Client still has no title must not restart at a placeholder:
    // this profile already knows the Session's name, so that name is the honest label.
    h.replaceSessions(withoutTitles(h))
    mount(h.props)
    const row = document.querySelector('[data-row-key="session:a"]')!
    expect(row.textContent).toContain('Title a')
    expect(row.querySelector('[data-title-pending]')).toBeNull()
  })
  it('archives from the row button and offers the native undo', async () => {
    const h = harness()
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(within(row() as HTMLElement).getByRole('button', { name: 'Archive session Title a' }))
    await waitFor(() => expect(h.archiveSession).toHaveBeenCalledWith('a'))
    // The native toast becomes an in-list notice with an undo that restores the row.
    const undo = await screen.findByRole('button', { name: ORGANIZATION_COPY.en.undo })
    expect(screen.getByText(ORGANIZATION_COPY.en.archivedUndo.replace('{name}', 'Title a'))).toBeTruthy()
    fireEvent.click(undo)
    await waitFor(() => expect(h.unarchiveSession).toHaveBeenCalledWith('a'))
  })
  it('asks before stopping running work, then archives', async () => {
    const h = harness()
    h.archiveSession.mockResolvedValue('busy')
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(within(row() as HTMLElement).getByRole('button', { name: 'Archive session Title a' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(ORGANIZATION_COPY.en.archiveRunningTitle)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: ORGANIZATION_COPY.en.archiveStopAndArchive }))
    await waitFor(() => expect(h.stopAndArchive).toHaveBeenCalledWith('a'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByRole('button', { name: ORGANIZATION_COPY.en.undo })).toBeTruthy()
  })
  it('toggles the pin from the row button', async () => {
    const h = harness()
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    await waitFor(() => expect(row()).not.toBeNull())
    fireEvent.click(within(row() as HTMLElement).getByRole('button', { name: 'Pin session Title a' }))
    await waitFor(() => expect(h.pinSession).toHaveBeenCalledWith('a'))
  })
  it('hides archive, pin and rename when the Host access hook denies them', async () => {
    const h = harness()
    h.props.useSessionAccess = ((_id: string, action: string) => action === 'workspace/pinSession') as never
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(within(row()).queryByRole('button', { name: 'Archive session Title a' })).toBeNull()
    expect(within(row()).getByRole('button', { name: 'Pin session Title a' })).toBeTruthy()
    const title = row().querySelector('[class*="title"]') as HTMLElement
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('hides only rename when session/rename is denied', async () => {
    const h = harness()
    h.props.useSessionAccess = ((_id: string, action: string) => action !== 'session/rename') as never
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(within(row()).getByRole('button', { name: 'Archive session Title a' })).toBeTruthy()
    expect(within(row()).getByRole('button', { name: 'Pin session Title a' })).toBeTruthy()
    const title = row().querySelector('[class*="title"]') as HTMLElement
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('hides only archive when workspace/archiveSession is denied', async () => {
    const h = harness()
    h.props.useSessionAccess = ((_id: string, action: string) => action !== 'workspace/archiveSession') as never
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(within(row()).queryByRole('button', { name: 'Archive session Title a' })).toBeNull()
    expect(within(row()).getByRole('button', { name: 'Pin session Title a' })).toBeTruthy()
  })
  it('hides unpin on a pinned row when workspace/unpinSession is denied', async () => {
    const h = harness()
    h.workspaces.pinnedSessionIds.push('a')
    h.props.useSessionAccess = ((_id: string, action: string) => action !== 'workspace/unpinSession') as never
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(within(row()).queryByRole('button', { name: 'Unpin session Title a' })).toBeNull()
    expect(within(row()).getByRole('button', { name: 'Archive session Title a' })).toBeTruthy()
  })
  it('hides unarchive on an archived row when workspace/unarchiveSession is denied', async () => {
    const h = harness()
    h.workspaces.archivedSessionIds.push('a')
    h.props.useSessionAccess = ((_id: string, action: string) => action !== 'workspace/unarchiveSession') as never
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    const row = document.querySelector('[data-row-key="session:a"]') as HTMLElement
    expect(within(row).queryByRole('button', { name: 'Unarchive session Title a' })).toBeNull()
    expect(within(row).queryByRole('button', { name: /^(Un)?pin session Title a$/ })).toBeNull()
  })
  it('keeps the unarchive action and hides pin on an archived row, like the official row', async () => {
    const h = harness()
    h.workspaces.archivedSessionIds.push('a')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    const row = document.querySelector('[data-row-key="session:a"]') as HTMLElement
    expect(within(row).getByRole('button', { name: 'Unarchive session Title a' })).toBeTruthy()
    expect(within(row).queryByRole('button', { name: /^(Un)?pin session Title a$/ })).toBeNull()
  })
  it('draws a failed unseen completion as the native error dot', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }],
        ]),
      )) as never
    mount(h.props)
    expect(screen.getByRole('treeitem', { name: /^Title a, Run failed$/ })).toBeTruthy()
    expect(document.querySelector('[data-state="error"]')).toBeTruthy()
  })
  it('keeps a successful unread completion green and a non-unread failure out of the unread dot', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
          ['b', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true }],
        ]),
      )) as never
    const first = mount(h.props)
    expect(screen.getByRole('treeitem', { name: /^Title a, Completed, not viewed$/ })).toBeTruthy()
    expect(document.querySelector('[data-state="done"]')).toBeTruthy()
    expect(document.querySelector('[data-state="error"]')).toBeNull()
    first.unmount()
    const h2 = harness()
    h2.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true }],
        ]),
      )) as never
    mount(h2.props)
    expect(screen.getByRole('treeitem', { name: /^Title a, Idle$/ })).toBeTruthy()
    expect(document.querySelector('[data-state="error"]')).toBeNull()
  })
  it('gives unclassified direct rows the same native archive, pin and rename actions', async () => {
    const h = harness({ status: 'ready', pending: false, snapshot: { ...baseline(), classificationEnabled: false } })
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(within(row()).getByRole('button', { name: 'Archive session Title a' })).toBeTruthy()
    expect(within(row()).getByRole('button', { name: 'Pin session Title a' })).toBeTruthy()
    const title = row().querySelector('[class*="title"]') as HTMLElement
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
  it('refuses an archived direct row by click or keyboard when classification is disabled', () => {
    const h = harness({ status: 'ready', pending: false, snapshot: { ...baseline(), classificationEnabled: false } })
    h.workspaces.archivedSessionIds.push('a')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    const row = document.querySelector('[data-row-key="session:a"] [role="treeitem"]') as HTMLElement
    fireEvent.click(row)
    expect(h.open).not.toHaveBeenCalled()
    expect(screen.getByText(ORGANIZATION_COPY.en.archivedNotOpenable)).toBeTruthy()
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(h.open).not.toHaveBeenCalled()
  })
  it('re-runs content search for the active archive filter', async () => {
    const h = harness()
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'kubectl' } })
    await waitFor(() => expect(h.searchContent).toHaveBeenCalledWith('kubectl', expect.anything(), 'exclude'), {
      timeout: 4000,
    })
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    await waitFor(() => expect(h.searchContent).toHaveBeenCalledWith('kubectl', expect.anything(), 'include'), {
      timeout: 4000,
    })
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.onlyArchived }))
    await waitFor(() => expect(h.searchContent).toHaveBeenCalledWith('kubectl', expect.anything(), 'only'), {
      timeout: 4000,
    })
  })
  it('keeps hover chrome visible while the row menu is open and shares the opener id', async () => {
    const h = harness()
    const view = mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"] [role="treeitem"]') as HTMLElement
    await waitFor(() => expect(row()).not.toBeNull())
    expect(row().className).not.toContain(rowCss.menuOpen)
    const owner = h.nativeMenu.mock.calls.find(
      ([name, value]) =>
        name === 'contextMenu.button' &&
        (value as { target?: { value?: { sessionId?: string } } }).target?.value?.sessionId === 'a',
    )?.[1] as { opener?: string }
    expect(typeof owner.opener).toBe('string')
    h.props.useContextMenuOpener = ((select: (opener: string | null) => boolean) => select(owner.opener!)) as never
    repaint(view, h.props)
    expect(row().className).toContain(rowCss.menuOpen)
  })
  it('renames a Session from a title double-click, with the native arming rule', async () => {
    const h = harness()
    mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    await waitFor(() => expect(row().textContent).toContain('Title a'), { timeout: 4000 })
    const title = () => row().querySelector('[class*="title"]') as HTMLElement
    // The official rule: a double-click whose first press did not start in this window is
    // not a rename — otherwise the click that focuses the window would rename a row.
    fireEvent.doubleClick(title())
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.mouseDown(title(), { detail: 1 })
    fireEvent.doubleClick(title())
    const dialog = screen.getByRole('dialog')
    const field = within(dialog).getByRole('textbox') as HTMLInputElement
    // The draft seeds from the raw title, so the reader edits what the Host holds.
    expect(field.value).toBe('Title a')
    fireEvent.change(field, { target: { value: '  Renamed  ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: ORGANIZATION_COPY.en.rename }))
    // The Host write is the same hop the native dialog takes, and the title is trimmed.
    await waitFor(() => expect(h.rename).toHaveBeenCalledWith('a', 'Renamed'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it('marks the row holding the Session the main view shows as selected', async () => {
    const h = harness()
    // The official list highlights the row whose Session the main view holds; the folder
    // already reads the same fact, so the two levels cannot disagree.
    h.sessions.byId.b = { ...h.summary('b'), retainedBy: { mainView: 1 } } as never
    mount(h.props)
    const row = (id: string) =>
      document.querySelector(`[data-row-key="session:${id}"] [role="treeitem"]`) as HTMLElement
    await waitFor(() => expect(row('b').getAttribute('aria-selected')).toBe('true'))
    expect(row('a').getAttribute('aria-selected')).toBe('false')
  })
  it('keeps the last delivered name when a control baseline drops it', () => {
    const h = harness()
    const view = mount(h.props)
    const row = () => document.querySelector('[data-row-key="session:a"]')!
    expect(row().textContent).toContain('Title a')
    // A control baseline re-seeds the projection store and drops the cached title it omits, so a
    // whole page of names can vanish at once. The row keeps the name it already showed instead of
    // falling back to a placeholder or claiming the Session has no name.
    h.replaceSessions(withoutTitles(h))
    repaint(view, h.props)
    expect(row().textContent).toContain('Title a')
    expect(row().querySelector('[data-title-pending]')).toBeNull()
    expect(row().textContent).not.toContain('Untitled')
    // Search reads the same name as the row, so the window cannot make a listed Session vanish
    // from a title match it had a moment ago.
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    fireEvent.change(screen.getByPlaceholderText(ORGANIZATION_COPY.en.searchPlaceholder), {
      target: { value: 'title a' },
    })
    expect(document.querySelector('[data-row-key="session:a"]')).not.toBeNull()
    fireEvent.change(screen.getByPlaceholderText(ORGANIZATION_COPY.en.searchPlaceholder), {
      target: { value: '' },
    })
    // A newer name from the Host still wins over the remembered one.
    h.replaceSessions(renamedSession(h, 'a', 'Renamed a'))
    repaint(view, h.props)
    expect(row().textContent).toContain('Renamed a')
    expect(row().textContent).not.toContain('Title a')
  })
  it('stacks the draft fields under their labels and keeps the rules visible as help', () => {
    const h = harness({ status: 'ready', snapshot: { ...baseline(), taskSets: [], assignments: [] }, pending: false })
    mount(h.props)
    openCategoryMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New category' }))
    const name = screen.getByRole('textbox', { name: 'Name' })
    const description = screen.getByRole('textbox', { name: 'Description' })
    for (const box of [name, description]) {
      // A label whose class resolves to nothing renders its control inline beside the
      // text at the input's intrinsic width; this class is what stacks and stretches it.
      expect(box.closest('label')?.className).toBe(organizationCss.field)
      expect(box.parentElement?.className).toContain(organizationCss.input)
    }
    expect(screen.getByPlaceholderText(ORGANIZATION_COPY.en.namePlaceholder)).toBe(name)
    expect(screen.getByPlaceholderText(ORGANIZATION_COPY.en.descriptionPlaceholder)).toBe(description)
    // Help, not an error: the rules must not vanish once the draft becomes valid.
    expect(screen.getByText(ORGANIZATION_COPY.en.draftRules)).toBeTruthy()
    fireEvent.change(name, { target: { value: 'Ready' } })
    expect(screen.getByText(ORGANIZATION_COPY.en.draftRules)).toBeTruthy()
    expect(
      (within(screen.getByRole('dialog')).getByRole('button', { name: 'New category' }) as HTMLButtonElement).disabled,
    ).toBe(false)
  })
  it('keeps old rows and editor after failed mutation, shows conflict and disables stale writes', async () => {
    const h = harness()
    vi.mocked(h.c.mutate).mockImplementation(async (operation) => {
      h.publish(operation.workspaceId, { status: 'failed', snapshot: baseline(), pending: false, error: 'conflict' })
      return false
    })
    mount(h.props)
    pickGroupAction('Category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Not saved' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain(ORGANIZATION_COPY.en.conflict)
    expect(screen.getByText('Title a')).toBeTruthy()
    openCategoryMenu()
    expect((screen.getByRole('menuitem', { name: 'New category' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('holds editor intent fences across a concurrent roster update instead of silently overwriting', async () => {
    const h = harness()
    mount(h.props)
    pickGroupAction('Category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'My draft' } })
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...baseline(),
          rosterRevision: 7,
          taskSets: [group('g', 'External edit'), group('h', 'Other category')],
        },
      }),
    )
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'update',
        expectedRosterRevision: 1,
        draft: { name: 'My draft', description: 'User description' },
      }),
    )
  })
  it('keeps a write in flight out of the status line and disables the actions instead', async () => {
    const h = harness()
    let finish!: () => void
    vi.mocked(h.props.onStartCategorySession).mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined)
        }),
    )
    mount(h.props)
    // The category creation is busy even before the Host assignment write begins.
    fireEvent.click(
      within(document.querySelector('[data-group-key="task-set:g"]') as HTMLElement).getByRole('button', {
        name: 'New session in Category',
      }),
    )
    // Feedback is the disabled surface and `aria-busy`, not a transient status line.
    await waitFor(() =>
      expect(document.querySelector('[data-workspace-id="ws"]')?.getAttribute('aria-busy')).toBe('true'),
    )
    expect(screen.queryByText('Saving…')).toBeNull()
    await act(async () => finish())
    expect(document.querySelector('[data-workspace-id="ws"]')?.getAttribute('aria-busy')).toBe('false')
    expect(screen.queryByText('Saving…')).toBeNull()
  })
  it('shows pending busy without optimistic rows and hides only owned portals on deactivate', async () => {
    const h = harness()
    let finish!: (success: boolean) => void
    vi.mocked(h.c.mutate).mockImplementation((operation) => {
      h.publish(operation.workspaceId, { status: 'ready', snapshot: baseline(), pending: true })
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const view = mount(h.props)
    pickGroupAction('Category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Not yet saved' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    expect(screen.getByText('Title a')).toBeTruthy()
    openCategoryMenu()
    expect((screen.getByRole('menuitem', { name: 'New category' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Saving…' })).toBeTruthy()
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    finish(true)
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('stops the body lease when document visibility changes and resumes only when visible', () => {
    const h = harness(),
      visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    mount(h.props)
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(h.retainDispose).toHaveBeenCalledTimes(2)
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(h.c.retain).toHaveBeenCalledTimes(4)
  })
  it('keeps row DOM identity for same IDs and prevents unclassified/category key collisions', () => {
    const snapshot: OrganizationSnapshot = {
      ...baseline(),
      taskSets: [group(':uncategorized', 'Named group')],
      assignments: [{ ...baseline().assignments[0]!, taskSetId: ':uncategorized' }],
    }
    const h = harness({ status: 'ready', pending: false, snapshot })
    mount(h.props)
    const row = screen.getByText('Title a').closest('li')
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: { ...snapshot, taskSets: [group(':uncategorized', 'Edited group')] },
      }),
    )
    expect(screen.getByText('Title a').closest('li')).toBe(row)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Edited group' }))
    expect(screen.queryByText('Title a')).toBeNull()
    expect(screen.getByText('Title b')).toBeTruthy()
    expect(workspaceView('ws').getByRole('list', { name: 'Uncategorized' })).toBeTruthy()
  })
  it('renders localized labels and unknown-workspace state without data fabrication', () => {
    const h = harness(undefined, 'zh')
    h.workspaces.items = []
    h.sessions.ids = []
    mount(h.props)
    expect(screen.getAllByText('暂无可用工作区。').length).toBeGreaterThan(0)
    expect(h.c.retain).not.toHaveBeenCalled()
    expect(Object.keys(ORGANIZATION_COPY.zh).sort()).toEqual(Object.keys(ORGANIZATION_COPY.en).sort())
  })
  it('lands a cross-category drag at the pointer half instead of its old position', async () => {
    const h = harness()
    // Category g holds a and d; b stays uncategorized and is dropped on a's lower half.
    fileSession(h, 'd', 'g')
    mount(h.props)
    const { dataTransfer } = dragData()
    const source = document.querySelector('[data-session-id="b"]')!
    const target = document.querySelector('[data-session-id="a"]')!
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    // A positive clientY over a zero-height rect is the lower half.
    fireEvent(target, dragEvent('dragover', dataTransfer, 20))
    fireEvent(target, dragEvent('drop', dataTransfer, 20))
    await flush()
    // `d` follows `a` in the destination, so the moved row must land between them.
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'move', sessionId: 'b', taskSetId: 'g', beforeSessionId: 'd' }),
    )
  })

  it('keeps the reminder on the Session the main view holds until the reader acts', async () => {
    const h = harness()
    // No live turn: the Host marker is the only source here.
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    // A view holding `a` says nothing about whether a person saw it: the turn may have
    // finished while the reader was in another application, and that is exactly the case
    // the reminder exists for.
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    expect(screen.getByRole('treeitem', { name: /^Title a, Completed, not viewed$/ })).toBeTruthy()
    expect(h.engageSession).not.toHaveBeenCalled()
    expect(h.props.onViewSession).not.toHaveBeenCalled()
  })
  it('claims the Session when the reader acts in it, which settles the reminder', async () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    mount(h.props)
    // Reading the conversation is a pointer, a key or a wheel inside it — evidence the
    // browser can only get from a person, unlike the page becoming visible again.
    fireEvent.pointerDown(document.body)
    await flush()
    expect(h.engageSession).toHaveBeenCalledWith('a')
    expect(h.props.onViewSession).toHaveBeenCalledWith('a')
  })
  it('watches the page once, in the list that is actually showing the Session', async () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    // Two Workspace sections mount; only `ws` holds the Session on screen.
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    const added = vi.spyOn(document, 'addEventListener')
    mount(h.props)
    // One listener for the whole page: a section that is not showing a Session must not put
    // its own pointer handler on every move.
    expect(added.mock.calls.filter(([type]) => type === 'pointermove')).toHaveLength(1)
    added.mockRestore()
  })
  it('drops its claim when the list goes away', async () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    const view = mount(h.props)
    fireEvent.pointerDown(document.body)
    await flush()
    expect(h.engageSession).toHaveBeenLastCalledWith('a')
    // A collapsed sidebar or an unmounted list is nowhere a reader can be, so the claim it
    // made has to go with it instead of sitting on the Host until it ages out.
    view.unmount()
    expect(h.engageSession).toHaveBeenLastCalledWith(null)
  })
  it('settles the reminder when the reader leaves the Session it was for', async () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.tasks.set('a', 'unviewed')
    h.publishTasks()
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    const view = mount(h.props)
    expect(h.props.onViewSession).not.toHaveBeenCalled()
    // The main view moves to b: `a` was seen, so the durable record has to follow and the row
    // must not turn solid green the moment the reader switches away.
    ;(h.sessions.byId.a as unknown as { retainedBy: unknown }).retainedBy = {}
    ;(h.sessions.byId.b as unknown as { retainedBy: unknown }).retainedBy = { mainView: 1 }
    view.rerender(
      <>
        <input aria-label="Native search" defaultValue="kept" />
        <OrganizationBody {...h.props} />
      </>,
    )
    await flush()
    expect(h.props.onViewSession).toHaveBeenCalledWith('a')
  })
  it('restores a folded category after a remount', async () => {
    const h = harness()
    const first = mount(h.props)
    const header = () => document.querySelector('[data-group-key="task-set:g"]') as HTMLElement
    fireEvent.click(within(header()).getByRole('button', { name: /Collapse/ }))
    expect(document.querySelector('[data-session-id="a"]')).toBeNull()
    first.unmount()
    mount(h.props)
    // The fold is a browser preference, so it survives the view being torn down.
    expect(document.querySelector('[data-session-id="a"]')).toBeNull()
  })
  it('opens a folded category when a Session is dropped into it', async () => {
    const h = harness()
    mount(h.props)
    const header = () => document.querySelector('[data-group-key="task-set:g"]') as HTMLElement
    fireEvent.click(within(header()).getByRole('button', { name: /Collapse/ }))
    expect(document.querySelector('[data-session-id="a"]')).toBeNull()
    const { dataTransfer } = dragData()
    const source = document.querySelector('[data-session-id="b"]')!
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(header(), dragEvent('dragover', dataTransfer, 20))
    fireEvent(header(), dragEvent('drop', dataTransfer, 20))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'move', sessionId: 'b', taskSetId: 'g' }),
    )
    // The row must not vanish inside a folded category the reader dropped it into.
    await waitFor(() => expect(document.querySelector('[data-session-id="a"]')).not.toBeNull())
  })
  it('keeps every other category at its preview while a row is dragged', async () => {
    const h = harness()
    // Category g holds twelve Sessions, so it renders ten rows plus a show-more line.
    for (let index = 0; index < 11; index += 1) fileSession(h, `g${index}`, 'g')
    mount(h.props)
    const more = () => screen.queryByRole('button', { name: /Show 2 more sessions/ })
    expect(more()).not.toBeNull()
    const { dataTransfer } = dragData()
    fireEvent(document.querySelector('[data-session-id="b"]')!, dragEvent('dragstart', dataTransfer))
    // Dragging used to bypass every preview and unfold the whole tree under the pointer.
    expect(more()).not.toBeNull()
    fireEvent(document.querySelector('[data-session-id="b"]')!, dragEvent('dragend', dataTransfer))
  })
  it('spring-opens a folded category after the pointer rests on it, then folds it back', async () => {
    const h = harness()
    mount(h.props)
    const header = () => document.querySelector('[data-group-key="task-set:g"]')!
    const foldedRow = () => document.querySelector('[data-session-id="a"]')
    fireEvent.click(within(header() as HTMLElement).getByRole('button', { name: /Collapse/ }))
    expect(foldedRow()).toBeNull()
    const { dataTransfer } = dragData()
    const source = document.querySelector('[data-session-id="b"]')!
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(header(), dragEvent('dragover', dataTransfer, 20))
    // Nothing opens on the first dragover: the pointer has to rest there.
    expect(foldedRow()).toBeNull()
    await waitFor(() => expect(foldedRow()).not.toBeNull(), { timeout: 3000 })
    fireEvent(source, dragEvent('dragend', dataTransfer))
    // The spring state is the drag's, not the reader's fold choice.
    await waitFor(() => expect(foldedRow()).toBeNull())
  })
  it('refuses an in-category drag under an automatic order and says so on screen', async () => {
    const h = harness()
    // a and d share category g, so this is an in-category reorder.
    fileSession(h, 'd', 'g')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const { dataTransfer } = dragData()
    const source = document.querySelector('[data-session-id="a"]')!
    const target = document.querySelector('[data-session-id="d"]')!
    fireEvent(source, dragEvent('dragstart', dataTransfer))
    fireEvent(target, dragEvent('dragover', dataTransfer, 20))
    fireEvent(target, dragEvent('drop', dataTransfer, 20))
    await flush()
    expect(h.c.mutate).not.toHaveBeenCalled()
    // A phone has no other channel for this refusal, so it has to be readable text.
    expect(screen.getByRole('alert').textContent).toBe(ORGANIZATION_COPY.en.orderManualOnly)
  })

  it('keeps rows in the reserved ungrouped bucket draggable', async () => {
    const h = harness()
    // The bucket has no Workspace object; its own snapshot must be enough to drag.
    const state = h.c.getSnapshot('__ungrouped__')
    const snapshot = state.snapshot!
    h.cache.set('__ungrouped__', {
      ...state,
      snapshot: {
        ...snapshot,
        assignments: [
          ...snapshot.assignments,
          {
            workspaceId: '__ungrouped__',
            sessionId: 'u',
            taskSetId: null,
            source: 'manual',
            locked: false,
            reason: '',
            revision: 0,
            updatedAt: 1,
          },
        ],
      },
    })
    h.sessions.ids.push('u')
    h.sessions.byId.u = h.summary('u')
    mount(h.props)
    const { dataTransfer, values } = dragData()
    const row = document.querySelector('section[data-ungrouped] [data-session-id="u"]')!
    fireEvent(row, dragEvent('dragstart', dataTransfer))
    expect(JSON.parse(values.get(ORGANIZATION_DRAG_MIME)!)).toEqual({
      kind: 'session',
      id: 'u',
      workspaceId: '__ungrouped__',
    })
  })

  it('switches the reserved bucket policy through its own menu instead of a Workspace record', async () => {
    const h = harness()
    // The bucket has no Workspace object, but the Host keeps its preference under the
    // reserved scope id, so the switch must submit there rather than silently doing nothing.
    h.cache.set('__ungrouped__', h.c.getSnapshot('__ungrouped__'))
    // Only a Session no Workspace claims puts the bucket on screen.
    h.sessions.ids.push('u')
    h.sessions.byId.u = h.summary('u')
    mount(h.props)
    const bucket = within(document.querySelector<HTMLElement>('section[data-ungrouped]')!)
    fireEvent.click(bucket.getByRole('button', { name: 'Workspace options for Ungrouped sessions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disable categories in Ungrouped sessions' }))
    await flush()
    expect(h.c.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'set-workspace-classification',
        workspaceId: '__ungrouped__',
        enabled: false,
        expectedRevision: 'one',
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    )
  })

  it('starts the bucket flat and keeps the switch as its only filing control while off', () => {
    const h = harness()
    const state = h.c.getSnapshot('__ungrouped__')
    // A stored category proves off is a display policy: the record survives, the tree does not.
    h.cache.set('__ungrouped__', {
      ...state,
      snapshot: {
        ...state.snapshot!,
        classificationEnabled: false,
        taskSets: [group('u-g', 'Bucket category')],
        rosterRevision: 2,
      },
    })
    h.sessions.ids.push('u')
    h.sessions.byId.u = h.summary('u')
    mount(h.props)
    const bucket = within(document.querySelector<HTMLElement>('section[data-ungrouped]')!)
    expect(document.querySelector('section[data-ungrouped] [data-task-set-id]')).toBeNull()
    expect(bucket.getByRole('list', { name: 'Ungrouped sessions' })).toBeTruthy()
    expect(bucket.getByRole('treeitem', { name: 'Title u, Idle' })).toBeTruthy()
    fireEvent.click(bucket.getByRole('button', { name: 'Workspace options for Ungrouped sessions' }))
    expect(screen.getByRole('menuitem', { name: 'Enable categories in Ungrouped sessions' })).toBeTruthy()
    // Nothing that needs categories may stay clickable while they are off.
    expect(screen.queryByRole('menuitem', { name: 'New category' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /^Organize uncategorized \(/ })).toBeNull()
  })

  it('reorders categories by dragging one header onto another', async () => {
    const h = harness()
    mount(h.props)
    const { dataTransfer, values } = dragData()
    const first = document.querySelector('[data-task-set-id="g"] header') as HTMLElement
    const second = document.querySelector('[data-task-set-id="h"] header') as HTMLElement
    fireEvent(first, dragEvent('dragstart', dataTransfer))
    expect(JSON.parse(values.get(ORGANIZATION_DRAG_MIME)!)).toEqual({ kind: 'category', id: 'g', workspaceId: 'ws' })
    fireEvent(second, dragEvent('dragover', dataTransfer, 20))
    fireEvent(second, dragEvent('drop', dataTransfer, 20))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'reorder', taskSetIds: ['h', 'g'] }))
  })

  it('takes the whole category as the reorder target and reads the pointer half on the section', async () => {
    // A category is often hundreds of pixels tall, so releasing anywhere inside it has to
    // mean the same thing as releasing on its header; otherwise the drop depends on aim.
    const h = harness()
    mount(h.props)
    const { dataTransfer, values } = dragData()
    const first = document.querySelector('[data-task-set-id="g"] header') as HTMLElement
    const target = document.querySelector('[data-task-set-id="h"]') as HTMLElement
    // jsdom reports a zero-height rect, so `organizationDropEdge` would answer "after" for
    // any pointer and the assertion below would prove nothing. Give the section a real box.
    target.getBoundingClientRect = () => ({
      top: 100,
      height: 80,
      bottom: 180,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    })
    const body = target.querySelector('li[data-row-key]') ?? target
    fireEvent(first, dragEvent('dragstart', dataTransfer))
    expect(JSON.parse(values.get(ORGANIZATION_DRAG_MIME)!)).toEqual({ kind: 'category', id: 'g', workspaceId: 'ws' })
    // Upper half asks for "before" on the section, not on the header it is drawn on.
    fireEvent(body, dragEvent('dragover', dataTransfer, 110))
    expect(target.getAttribute('data-drop-edge')).toBe('before')
    expect(target.querySelector('header')?.hasAttribute('data-drop-edge')).toBe(false)
    // Lower half asks for "after", so the marker really follows the pointer.
    fireEvent(body, dragEvent('dragover', dataTransfer, 170))
    expect(target.getAttribute('data-drop-edge')).toBe('after')
    fireEvent(body, dragEvent('drop', dataTransfer, 170))
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'reorder', taskSetIds: ['h', 'g'] }))
  })

  it('marks the header a dragged Session is about to join, including the reserved bucket', async () => {
    // Sessions only ever append to a category, so their marker belongs on the header. The
    // ungrouped bucket owns no section, so without this its drop has no feedback at all.
    const h = harness()
    mount(h.props)
    const { dataTransfer } = dragData()
    const row = document.querySelector('[data-session-id="b"]') as HTMLElement
    const bucket = document.querySelector('section[data-task-set-id=""] header') as HTMLElement
    bucket.getBoundingClientRect = () => ({
      top: 100,
      height: 32,
      bottom: 132,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    })
    fireEvent(row, dragEvent('dragstart', dataTransfer))
    // Midpoint of that box is 116, so 105 is the upper half.
    fireEvent(bucket, dragEvent('dragover', dataTransfer, 105))
    expect(bucket.getAttribute('data-drop-edge')).toBe('before')
    // A Session only ever appends, so a named category's section must not advertise a
    // before/after position: the marker belongs on the header it joins.
    const named = document.querySelector('section[data-task-set-id="g"]') as HTMLElement
    const namedHeader = named.querySelector('header') as HTMLElement
    namedHeader.getBoundingClientRect = () => ({
      top: 200,
      height: 32,
      bottom: 232,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: 200,
      toJSON: () => ({}),
    })
    fireEvent(namedHeader, dragEvent('dragover', dataTransfer, 210))
    expect(namedHeader.getAttribute('data-drop-edge')).toBe('before')
    expect(named.hasAttribute('data-drop-edge')).toBe(false)
  })

  it('reorders workspaces through the public registry service', async () => {
    const h = harness()
    mount(h.props)
    const { dataTransfer, values } = dragData()
    const header = (key: string) => document.querySelector(`header[data-workspace-key="${key}"]`) as HTMLElement
    fireEvent(header('ws'), dragEvent('dragstart', dataTransfer))
    expect(JSON.parse(values.get(ORGANIZATION_DRAG_MIME)!)).toEqual({ kind: 'workspace', id: 'ws', workspaceId: 'ws' })
    fireEvent(header('other'), dragEvent('dragover', dataTransfer, 20))
    fireEvent(header('other'), dragEvent('drop', dataTransfer, 20))
    await flush()
    // Dropping the first Workspace below the last one means "append".
    expect(h.props.onReorderWorkspace).toHaveBeenCalledWith('ws', undefined)
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('uses standard DOM drag payload, rejects cross-workspace/foreign drops, and Escape cancels', async () => {
    const h = harness()
    mount(h.props)
    const row = document.querySelector('[data-session-id="b"]') as HTMLElement,
      header = screen.getByRole('button', { name: 'Collapse Category' }).closest('header')!
    const values = new Map<string, string>(),
      dataTransfer = {
        types: [ORGANIZATION_DRAG_MIME],
        effectAllowed: '',
        dropEffect: '',
        setData: (type: string, value: string) => values.set(type, value),
        getData: (type: string) => values.get(type) ?? '',
      }
    fireEvent.dragStart(row, { dataTransfer })
    expect(JSON.parse(values.get(ORGANIZATION_DRAG_MIME)!)).toEqual({ kind: 'session', id: 'b', workspaceId: 'ws' })
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.drop(header, { dataTransfer })
    expect(h.c.mutate).not.toHaveBeenCalled()
    fireEvent.dragStart(row, { dataTransfer })
    values.set(ORGANIZATION_DRAG_MIME, JSON.stringify({ kind: 'session', id: 'b', workspaceId: 'other' }))
    fireEvent.drop(header, { dataTransfer })
    expect(h.c.mutate).not.toHaveBeenCalled()
    fireEvent.dragStart(row, { dataTransfer })
    fireEvent.dragOver(header, { dataTransfer })
    fireEvent.drop(header, { dataTransfer })
    await flush()
    expect(h.c.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'move',
        sessionId: 'b',
        taskSetId: 'g',
        expectedAssignmentRevision: 0,
        beforeSessionId: null,
      }),
    )
    expect(vi.mocked(h.c.mutate).mock.calls.some(([operation]) => operation.action === 'order-session')).toBe(false)
    expect(readOrganizationDrag('{', 'ws')).toBeUndefined()
    expect(
      readOrganizationDrag(JSON.stringify({ workspaceId: 'ws', sessionId: 'b', extra: true }), 'ws'),
    ).toBeUndefined()
  })
})

describe('workspace → category → Session hierarchy', () => {
  it('shows every native workspace together with its own root rows, no WorkspacePicker and no catalog-only fallback', () => {
    const h = harness()
    mount(h.props)
    expect(screen.getByRole('button', { name: 'Collapse workspace Workspace one' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Collapse workspace Workspace two' })).toBeTruthy()
    expect(
      workspaceView('ws')
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id')),
    ).toEqual(['a', 'b'])
    expect(
      workspaceView('other')
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id')),
    ).toEqual(['c'])
    expect(screen.getAllByRole('treeitem')).toHaveLength(3)
    expect(screen.queryByText('Title fallback')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Workspace: / })).toBeNull()
    for (const id of ['a', 'b', 'c']) {
      expect(h.nativeMenu).toHaveBeenCalledWith(
        'contextMenu.button',
        expect.objectContaining({ target: { kind: 'session', value: { sessionId: id, displayTitle: `Title ${id}` } } }),
      )
    }
  })

  it('does not regroup equal-cwd sessions from foreign assignment records or duplicate native membership', () => {
    const h = harness()
    const primary = h.cache.get('ws')!.snapshot!
    const second = h.cache.get('other')!.snapshot!
    h.publish('ws', {
      status: 'ready',
      pending: false,
      snapshot: {
        ...primary,
        assignments: [...primary.assignments, { ...primary.assignments[0]!, sessionId: 'c' }],
      },
    })
    h.publish('other', {
      status: 'ready',
      pending: false,
      snapshot: {
        ...second,
        assignments: [...second.assignments, { ...second.assignments[0]!, sessionId: 'a' }],
      },
    })
    h.workspaces.items[1]!.sessionIds.push('a')
    mount(h.props)
    expect(h.workspaces.items[0]!.path).toBe(h.workspaces.items[1]!.path)
    expect(h.sessions.byId.a!.cwd).toBe(h.sessions.byId.c!.cwd)
    expect(workspaceView('ws').queryByText('Title c')).toBeNull()
    expect(workspaceView('other').queryByText('Title a')).toBeNull()
    expect(workspaceView('ws').getByText('Title a')).toBeTruthy()
    expect(workspaceView('other').getByText('Title c')).toBeTruthy()
    const ids = screen.getAllByRole('treeitem').map((row) => row.getAttribute('data-session-id'))
    expect(ids.sort()).toEqual(['a', 'b', 'c'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('shares one search across all workspaces, keeps each scope counter stable, hides nonmatching workspaces and leaves native search alone', () => {
    const h = harness()
    h.sessions.byId.a = { ...h.sessions.byId.a!, title: 'Shared needle first', displayTitle: 'Shared needle first' }
    h.sessions.byId.c = { ...h.sessions.byId.c!, title: 'Shared needle second', displayTitle: 'Shared needle second' }
    mount(h.props)
    const native = screen.getByRole('textbox', { name: 'Native search' })
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'SHARED needle' } })
    expect(workspaceView('ws').getByText('Shared needle first')).toBeTruthy()
    expect(workspaceView('other').getByText('Shared needle second')).toBeTruthy()
    expect(screen.queryByText('Title b')).toBeNull()
    expect(screen.getAllByRole('textbox', { name: 'Search sessions' })).toHaveLength(1)
    // A header describes its scope, not the filtered view: the search neither hides a
    // Session from the totals nor reinterprets the running/attention split.
    const scopeCounters = () =>
      ['ws', 'other'].map((id) => {
        const header = workspaceElement(id).querySelector<HTMLElement>('header[data-workspace-key]')!
        return header.querySelector('span[aria-label]')!.textContent
      })
    expect(scopeCounters()).toEqual(['0/1/2', '0/0/1'])
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'second' } })
    expect(scopeCounters()).toEqual(['0/1/2', '0/0/1'])
    expect(workspaceElement('ws').hidden).toBe(true)
    expect(workspaceElement('other').hidden).toBe(false)
    expect(screen.queryByRole('button', { name: 'Collapse workspace Workspace one' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and close' }))
    expect(screen.getByText('Title b')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Native search' })).toBe(native)
    expect((native as HTMLInputElement).value).toBe('kept')
    expect(h.open).not.toHaveBeenCalled()
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('shares archive filtering and manual/recent order across both direct Session lists', () => {
    const h = harness()
    h.sessions.ids.push('d')
    h.sessions.byId.d = { ...h.summary('d'), updatedAt: 4 }
    h.sessions.byId.b = { ...h.sessions.byId.b!, updatedAt: 3 }
    h.workspaces.items[1]!.sessionIds.push('d')
    h.workspaces.archivedSessionIds.push('b', 'd')
    for (const [id, sessionOrder] of [
      ['ws', ['a', 'b']],
      ['other', ['c', 'd']],
    ] as const) {
      h.publish(id, {
        status: 'ready',
        pending: false,
        snapshot: {
          ...h.cache.get(id)!.snapshot!,
          classificationEnabled: false,
          sessionOrder,
        },
      })
    }
    mount(h.props)
    const rowIds = (id: string) =>
      workspaceView(id)
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
    expect(rowIds('ws')).toEqual(['a'])
    expect(rowIds('other')).toEqual(['c'])
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    expect(rowIds('ws')).toEqual(['a', 'b'])
    expect(rowIds('other')).toEqual(['c', 'd'])
    fireEvent.click(screen.getByRole('button', { name: 'View options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortRecent }))
    expect(rowIds('ws')).toEqual(['b', 'a'])
    expect(rowIds('other')).toEqual(['d', 'c'])
    expect(screen.getAllByRole('button', { name: 'View options' })).toHaveLength(1)
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('sends only the selected workspace policy request, waits for confirmation, and removes only its middle level/actions', async () => {
    const h = harness()
    const before = h.cache.get('ws')!.snapshot!
    const otherState = h.cache.get('other')!
    let finish!: (ok: boolean) => void
    vi.mocked(h.c.mutate).mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    mount(h.props)
    const otherRow = workspaceView('other').getByRole('treeitem', { name: 'Title c, Idle' })
    fireEvent.click(workspaceView('ws').getByRole('button', { name: 'Workspace options for Workspace one' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disable categories in Workspace one' }))
    expect(h.c.mutate).toHaveBeenCalledTimes(1)
    const request = vi.mocked(h.c.mutate).mock.calls[0]![0]
    expect(request).toEqual({
      action: 'set-workspace-classification',
      workspaceId: 'ws',
      enabled: false,
      expectedRevision: 'one',
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    })
    expect(workspaceView('ws').getByRole('button', { name: 'Collapse Category' })).toBeTruthy()
    expect(h.cache.get('ws')!.snapshot).toBe(before)
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: { ...before, revision: 'policy-confirmed', classificationEnabled: false },
      }),
    )
    finish(true)
    await flush()
    expect(workspaceElement('ws').querySelector('[data-task-set-id]')).toBeNull()
    expect(workspaceView('ws').queryByRole('button', { name: 'New category' })).toBeNull()
    expect(workspaceView('ws').queryByTestId('workspace-toolbar')).toBeNull()
    expect(workspaceView('ws').queryByRole('button', { name: 'Restore automatic categorization' })).toBeNull()
    expect(workspaceView('ws').getByRole('list', { name: 'Workspace one' })).toBeTruthy()
    expect(workspaceView('ws').getByRole('button', { name: 'Session actions for Title a' })).toBeTruthy()
    expect(workspaceView('ws').getByRole('button', { name: 'Session actions for Title b' })).toBeTruthy()
    fireEvent.contextMenu(workspaceView('ws').getByRole('treeitem', { name: 'Title b, Idle' }))
    expect(h.context).toHaveBeenCalledWith({ kind: 'session', value: { sessionId: 'b', displayTitle: 'Title b' } })
    expect(workspaceView('other').getByRole('treeitem', { name: 'Title c, Idle' })).toBe(otherRow)
    // The other workspace keeps its own state: its only category holds nothing, so it starts
    // folded, while `ws` is the workspace that just turned classification off.
    expect(workspaceView('other').getByRole('button', { name: 'Expand Second workspace category' })).toBeTruthy()
    expect(workspaceView('other').getByTestId('workspace-toolbar')).toBeTruthy()
    expect(h.cache.get('other')).toBe(otherState)
    expect(h.cache.get('ws')!.snapshot!.taskSets).toBe(before.taskSets)
    expect(h.cache.get('ws')!.snapshot!.assignments).toBe(before.assignments)
    expect(h.open).not.toHaveBeenCalled()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
  })

  it('defaults legacy policy to on, reenables from the scoped off menu and preserves all saved category records', async () => {
    const h = harness()
    const before = h.cache.get('ws')!.snapshot!
    expect(before.classificationEnabled).toBeUndefined()
    const view = mount(h.props)
    expect(workspaceView('ws').getByRole('button', { name: 'Collapse Category' })).toBeTruthy()
    act(() =>
      h.publish('ws', { status: 'ready', pending: false, snapshot: { ...before, classificationEnabled: false } }),
    )
    fireEvent.click(workspaceView('ws').getByRole('button', { name: 'Workspace options for Workspace one' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Enable categories in Workspace one' }))
    await flush()
    expect(h.c.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'set-workspace-classification',
        workspaceId: 'ws',
        enabled: true,
        expectedRevision: 'one',
      }),
    )
    expect(workspaceView('ws').getByRole('button', { name: 'Collapse Category' })).toBeTruthy()
    expect(h.cache.get('ws')!.snapshot!.taskSets).toBe(before.taskSets)
    expect(h.cache.get('ws')!.snapshot!.assignments).toBe(before.assignments)
    view.unmount()
  })

  it('keeps all five Host task states, native menus and native creation while classification is off', () => {
    const h = harness()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) => select(new Map())) as never
    h.sessions.ids.push('d', 'e')
    h.sessions.byId.d = h.summary('d')
    h.sessions.byId.e = h.summary('e')
    h.workspaces.items[1]!.sessionIds.push('d', 'e')
    for (const id of ['ws', 'other'])
      h.publish(id, {
        status: 'ready',
        pending: false,
        snapshot: { ...h.cache.get(id)!.snapshot!, classificationEnabled: false },
      })
    // Running and waiting are live facts: a durable record alone is stale by design.
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map([
          ['a', { running: true, pendingInteraction: undefined, completionUnread: false }],
          ['b', { running: true, pendingInteraction: { kind: 'question' }, completionUnread: false }],
        ]),
      )) as never
    for (const [id, state] of [
      ['a', 'running'],
      ['b', 'waiting'],
      ['c', 'unviewed'],
      ['d', 'unacknowledged'],
      ['e', 'idle'],
    ] as const)
      h.tasks.set(id, state)
    h.publishTasks()
    mount(h.props)
    expect(
      screen.getByRole('treeitem', { name: 'Title a, Running' }).querySelector('[data-state="ongoing"]'),
    ).toBeTruthy()
    expect(
      screen.getByRole('treeitem', { name: 'Title b, Waiting for an answer' }).querySelector('[data-state="warning"]'),
    ).toBeTruthy()
    expect(
      screen.getByRole('treeitem', { name: 'Title c, Completed, not viewed' }).querySelector('[data-state="done"]'),
    ).toBeTruthy()
    expect(
      screen
        .getByRole('treeitem', { name: 'Title d, Needs confirmation' })
        .querySelector(`.${rowCss.confirmationRing}`),
    ).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: 'Title e, Idle' }).querySelector('[data-state]')).toBeNull()
    expect(workspaceView('other').getByLabelText('To handle 2 / Running 0 / Total 3').textContent).toBe('2/0/3')
    expect(screen.getAllByRole('button', { name: /^Session actions for Title/ })).toHaveLength(5)
    expect(screen.queryByRole('button', { name: 'New category' })).toBeNull()
    expect(screen.queryByTestId('workspace-toolbar')).toBeNull()
    fireEvent.click(workspaceView('ws').getByRole('button', { name: 'New session' }))
    expect(h.props.onStartSession).toHaveBeenCalledExactlyOnceWith('ws')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Title c done' }))
    expect(h.acknowledge).toHaveBeenCalledWith('c')
    expect(screen.getByRole('treeitem', { name: 'Title c, Idle' })).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: 'Title d, Needs confirmation' })).toBeTruthy()
  })

  it('does not send hidden category moves from direct-row keyboard actions while classification is off', () => {
    const h = harness({ status: 'ready', pending: false, snapshot: { ...baseline(), classificationEnabled: false } })
    mount(h.props)
    const row = workspaceView('ws').getByRole('treeitem', { name: 'Title a, Running' })
    fireEvent.keyDown(row, { key: 'ArrowLeft', altKey: true })
    fireEvent.keyDown(row, { key: 'ArrowRight', altKey: true })
    expect(h.c.mutate).not.toHaveBeenCalled()
    expect(workspaceElement('ws').querySelector('[data-task-set-id]')).toBeNull()
  })

  it('does not lose uncategorized or unbound root Sessions and never promotes addressed subagents or blank orphans', () => {
    const h = harness()
    h.sessions.ids.push('orphan', 'child', 'bound-child', 'blank-orphan', 'missing-catalog-id')
    h.sessions.byId.orphan = h.summary('orphan')
    h.sessions.byId.child = { ...h.summary('child'), origin: 'subagent' }
    h.sessions.byId['bound-child'] = { ...h.summary('bound-child'), origin: 'subagent' }
    h.sessions.byId['blank-orphan'] = { ...h.summary('blank-orphan'), blank: true }
    h.workspaces.items[0]!.sessionIds.push('bound-child')
    mount(h.props)
    expect(within(workspaceView('ws').getByRole('list', { name: 'Uncategorized' })).getByText('Title b')).toBeTruthy()
    const orphan = screen.getByRole('region', { name: 'Ungrouped sessions' })
    expect(within(orphan).getByRole('treeitem', { name: 'Title orphan, Idle' })).toBeTruthy()
    expect(within(orphan).getByRole('button', { name: 'Session actions for Title orphan' })).toBeTruthy()
    // The reserved bucket owns its own categories, offered from its menu.
    fireEvent.click(within(orphan).getByRole('button', { name: /Workspace options for/ }))
    expect(screen.getByRole('menuitem', { name: 'New category' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'New category' }), { key: 'Escape' })
    expect(within(orphan).queryByRole('button', { name: 'New session' })).toBeNull()
    expect(screen.queryByText('Title child')).toBeNull()
    expect(screen.queryByText('Title bound-child')).toBeNull()
    expect(screen.queryByText('Title blank-orphan')).toBeNull()
    expect(screen.queryByText('Title fallback')).toBeNull()
    expect(
      screen
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
        .sort(),
    ).toEqual(['a', 'b', 'c', 'orphan'])
    expect(
      vi
        .mocked(h.c.retain)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(['__ungrouped__', 'other', 'ws'])
    expect(h.c.mutate).not.toHaveBeenCalled()
    const row = within(orphan).getByRole('treeitem', { name: 'Title orphan, Idle' })
    // The bucket supports classification now, so its rows can be dragged into a category.
    expect(row.draggable).toBe(true)
    fireEvent.contextMenu(row)
    expect(h.context).toHaveBeenCalledWith({
      kind: 'session',
      value: { sessionId: 'orphan', displayTitle: 'Title orphan' },
    })
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(h.open).toHaveBeenCalledExactlyOnceWith('orphan')
    // Opening claims the Session so a turn that ends here counts as seen. This one has no
    // reminder to settle, so there is no `view` write.
    expect(h.engageSession).toHaveBeenCalledWith('orphan')
    expect(h.viewSession).not.toHaveBeenCalled()
  })

  it('keeps root Sessions browsable in the synthetic bucket when no workspace exists', () => {
    const h = harness(undefined, 'zh')
    h.workspaces.items = []
    mount(h.props)
    const orphan = screen.getByRole('region', { name: '未分组会话' })
    expect(
      within(orphan)
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
        .sort(),
    ).toEqual(['a', 'b', 'c'])
    expect(within(orphan).getAllByRole('button', { name: /的会话操作/ })).toHaveLength(3)
    expect(screen.queryByText('暂无可用工作区。')).toBeNull()
    expect(h.c.retain).toHaveBeenCalledWith('__ungrouped__')
    expect(h.open).not.toHaveBeenCalled()
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('uses only immutable DTO subscriptions during render/filter/collapse, not eager Session opens or Agent activation', () => {
    const h = harness()
    for (const summary of Object.values(h.sessions.byId)) Object.freeze(summary)
    const projections = new Proxy(
      {},
      {
        get: () => {
          throw new Error('A root list must not read a live Session projection')
        },
      },
    )
    h.sessions.projectionsBySession = projections
    mount(h.props)
    expect(
      vi
        .mocked(h.c.retain)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(['other', 'ws'])
    fireEvent.click(screen.getByRole('button', { name: 'Collapse workspace Workspace two' }))
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'Title' } })
    expect(h.open).not.toHaveBeenCalled()
    expect(h.viewSession).not.toHaveBeenCalled()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
    expect(h.c.mutate).not.toHaveBeenCalled()
    expect(h.c.refresh).not.toHaveBeenCalled()
    expect(h.acknowledge).not.toHaveBeenCalled()
    expect(h.c.retain).toHaveBeenCalledTimes(2)
    expect(Object.values(h.sessions.byId).every((summary) => summary.retainedBy.length === 0)).toBe(true)
  })

  it('uses one common exit viewport with both workspace sections, never sticky FLIP row keys', () => {
    const h = harness()
    mount(h.props)
    const stages = document.querySelectorAll(`.${organizationCss.workspaceTree}`)
    expect(stages).toHaveLength(1)
    expect(stages[0]!.querySelectorAll(':scope > section[data-workspace-id]')).toHaveLength(2)
    expect(document.querySelectorAll('header[data-row-key], header [data-row-key]')).toHaveLength(0)
    expect(groupView('Category').getByLabelText('To handle 0 / Running 1 / Total 1').textContent).toBe('0/1/1')
  })

  it('saves the entry prompt and preset with the category draft, and clears them when emptied', async () => {
    const h = harness()
    mount(h.props)
    pickGroupAction('Category', 'Edit category')
    const prompt = screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.entryPrompt })
    fireEvent.change(prompt, { target: { value: '先读 AGENTS.md' } })
    // The roster is fetched while the dialog is open, so the menu needs that round trip.
    await flush()
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.entryPresetChoose }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Standard' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    expect(vi.mocked(h.c.mutate).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'update',
      taskSetId: 'g',
      draft: { name: 'Category', description: 'User description', prompt: '先读 AGENTS.md', agentPreset: 'standard' },
    })
    // A cleared field leaves no key behind, so the Workspace default can apply again.
    h.publish('ws', {
      status: 'ready',
      pending: false,
      snapshot: { ...baseline(), taskSets: [{ ...group('g', 'Category'), prompt: 'x', agentPreset: 'standard' }] },
    })
    pickGroupAction('Category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.entryPrompt }), {
      target: { value: '   ' },
    })
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.entryPresetChoose }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.entryPresetInherit }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    const draft = (vi.mocked(h.c.mutate).mock.calls.at(-1)![0] as unknown as { draft: Record<string, unknown> }).draft
    expect(draft).toEqual({ name: 'Category', description: '' })
  })

  it('edits the workspace defaults from the header menu even when categories are off', async () => {
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: { ...baseline(), classificationEnabled: false, defaults: { prompt: '旧的' } },
    })
    mount(h.props)
    openCategoryMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.editWorkspace }))
    const prompt = screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.entryPrompt })
    expect((prompt as HTMLTextAreaElement).value).toBe('旧的')
    fireEvent.change(prompt, { target: { value: '新的默认' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: ORGANIZATION_COPY.en.save }))
    await flush()
    const operation = vi.mocked(h.c.mutate).mock.calls.at(-1)?.[0]
    expect(operation).toMatchObject({ action: 'set-defaults', workspaceId: 'ws', expectedRevision: 'one' })
    expect(operation?.action === 'set-defaults' ? operation.defaults : undefined).toEqual({ prompt: '新的默认' })
  })

  it('edits workspace node sharing from the workspace settings dialog', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(
          JSON.stringify({ schemaVersion: 1, networkEnabled: true, workspaces: [], sharedIdOptions: [] }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          networkEnabled: true,
          workspaces: [
            {
              workspaceId: 'ws',
              sharedId: 'dsh-lab',
              linkedNodes: [{ id: 'mac', name: 'MacBook Pro' }],
            },
            {
              workspaceId: 'ws-other',
              sharedId: 'other-shared',
              linkedNodes: [],
            },
          ],
          sharedIdOptions: [{ sharedId: 'dsh-lab', nodes: ['MacBook Pro'] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const h = harness()
      mount(h.props)
      openCategoryMenu()
      fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.editWorkspace }))
      const enable = ORGANIZATION_COPY.en.workspaceShareEnable
      await waitFor(() =>
        expect((screen.getByRole('checkbox', { name: enable }) as HTMLInputElement).checked).toBe(true),
      )
      expect(
        (screen.getByRole('combobox', { name: ORGANIZATION_COPY.en.workspaceShareId }) as HTMLInputElement).value,
      ).toBe('dsh-lab')
      expect(screen.getByText('Linked nodes: MacBook Pro')).toBeTruthy()
      expect(screen.getByText('Matches online node(s): MacBook Pro')).toBeTruthy()
      const options = document.querySelector('[data-dev-kit="workspace-share-options"]')
      expect(options?.querySelector('option')?.getAttribute('value')).toBe('dsh-lab')
      fireEvent.change(screen.getByRole('combobox', { name: ORGANIZATION_COPY.en.workspaceShareId }), {
        target: { value: 'other-shared' },
      })
      expect(document.querySelector('[data-dev-kit="workspace-share-conflict-hint"]')?.textContent).toContain(
        'already uses this shared ID',
      )
      fireEvent.change(screen.getByRole('combobox', { name: ORGANIZATION_COPY.en.workspaceShareId }), {
        target: { value: 'dsh-lab' },
      })

      fireEvent.click(screen.getByRole('checkbox', { name: enable }))
      expect(screen.queryByRole('combobox', { name: ORGANIZATION_COPY.en.workspaceShareId })).toBeNull()
      const dialog = screen.getByRole('dialog')
      expect(within(dialog).queryByRole('button', { name: /save sharing/i })).toBeNull()
      fireEvent.click(within(dialog).getByRole('button', { name: ORGANIZATION_COPY.en.save }))
      await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === 'POST')).toBe(true))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const postCall = fetchMock.mock.calls.find((call) => call[1]?.method === 'POST')
      expect(String(postCall?.[0])).toMatch(/\/dev-kit\/api\/network\/workspaces$/)
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        workspaceId: 'ws',
        shared: false,
        sharedId: '',
      })
      expect(h.c.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'set-defaults', workspaceId: 'ws', expectedRevision: 'one' }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps the workspace dialog open and skips defaults when saving sharing fails', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'shared-id-conflict' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({ schemaVersion: 1, networkEnabled: true, workspaces: [], sharedIdOptions: [] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const h = harness()
      mount(h.props)
      openCategoryMenu()
      fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.editWorkspace }))
      const enable = ORGANIZATION_COPY.en.workspaceShareEnable
      await waitFor(() =>
        expect((screen.getByRole('checkbox', { name: enable }) as HTMLInputElement).disabled).toBe(false),
      )
      fireEvent.click(screen.getByRole('checkbox', { name: enable }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: ORGANIZATION_COPY.en.save }))
      await screen.findByText(ORGANIZATION_COPY.en.workspaceShareConflict)
      expect(screen.getByRole('dialog')).toBeTruthy()
      expect(h.c.mutate).not.toHaveBeenCalled()
      expect((screen.getByRole('button', { name: ORGANIZATION_COPY.en.save }) as HTMLButtonElement).disabled).toBe(
        false,
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('starts a session from a category with the category template and reports a kept draft', async () => {
    const h = harness({
      status: 'ready',
      pending: false,
      snapshot: {
        ...baseline(),
        defaults: { prompt: '工作区默认', agentPreset: 'minimal' },
        taskSets: [{ ...group('g', 'Category'), prompt: '分类提示' }],
      },
    })
    vi.mocked(h.props.onStartCategorySession).mockResolvedValue('kept')
    mount(h.props)
    fireEvent.click(workspaceView('ws').getByRole('button', { name: 'New session in Category' }))
    await flush()
    // The category overrides the prompt and inherits the preset per field.
    expect(h.props.onStartCategorySession).toHaveBeenCalledWith(
      'ws',
      'g',
      { prompt: '分类提示', agentPreset: 'minimal' },
      expect.any(AbortSignal),
    )
    expect(screen.getByText(ORGANIZATION_COPY.en.entryPromptKept)).toBeTruthy()
  })

  it('offers no category creation inside the reserved ungrouped bucket', () => {
    const h = harness()
    const state = h.c.getSnapshot('__ungrouped__')
    // A categorized Session puts a real category header on screen in the bucket.
    h.cache.set('__ungrouped__', {
      ...state,
      snapshot: {
        ...state.snapshot!,
        // The bucket starts flat; an explicit switch is what puts category headers on screen.
        classificationEnabled: true,
        taskSets: [group('u-g', 'Bucket category')],
        rosterRevision: 2,
      },
    })
    h.sessions.ids.push('u')
    h.sessions.byId.u = h.summary('u')
    mount(h.props)
    const bucket = within(document.querySelector<HTMLElement>('section[data-ungrouped]')!)
    const disclosure =
      bucket.queryByRole('button', { name: 'Collapse Ungrouped sessions' }) ??
      bucket.queryByRole('button', { name: 'Expand Ungrouped sessions' })
    if (disclosure) fireEvent.click(disclosure)
    expect(bucket.getByText('Bucket category')).toBeTruthy()
    // A new Session always belongs to a Workspace, so the bucket draws no create control.
    expect(bucket.queryByRole('button', { name: 'New session in Bucket category' })).toBeNull()
  })

  it('also files the exact session when a category configures no prompt or preset', async () => {
    const h = harness()
    mount(h.props)
    fireEvent.click(workspaceView('ws').getByRole('button', { name: 'New session in Category' }))
    await flush()
    expect(h.props.onStartCategorySession).toHaveBeenCalledWith('ws', 'g', undefined, expect.any(AbortSignal))
    expect(h.props.onStartCategorySession).toHaveBeenCalledTimes(1)
    expect(h.props.onStartSession).not.toHaveBeenCalled()
  })
})

describe('category entry configuration regressions', () => {
  it('captures the full record revision when opening the category editor', async () => {
    const h = harness()
    mount(h.props)
    pickGroupAction('Category', 'Edit category')
    h.publish('ws', {
      status: 'ready',
      pending: false,
      snapshot: {
        ...baseline(),
        revision: 'another-entry-write',
        taskSets: [{ ...group('g', 'Category'), prompt: 'Other author prompt' }],
      },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'My description' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit category' }))
    await flush()
    expect(h.c.mutate).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', expectedRevision: 'one' }))
  })

  it('shows current prompt length and the scope/saved-blank explanations', () => {
    const h = harness()
    mount(h.props)
    pickGroupAction('Category', 'Edit category')
    fireEvent.change(screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.entryPrompt }), {
      target: { value: 'abc' },
    })
    expect(screen.getByText('3/4000 characters')).toBeTruthy()
    expect(screen.getByText(ORGANIZATION_COPY.en.entryScopeHint)).toBeTruthy()
    expect(screen.getByText(ORGANIZATION_COPY.en.entryPresetBlankHint)).toBeTruthy()
  })

  it('reports both a preset fallback and a preserved draft', async () => {
    const h = harness()
    vi.mocked(h.props.onStartCategorySession).mockResolvedValue({ presetFallback: 'retired', promptOutcome: 'kept' })
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    await flush()
    expect(screen.getByText(/The preset “retired” is unavailable/).textContent).toContain(
      ORGANIZATION_COPY.en.entryPromptKept,
    )
  })
})

describe('category creation transaction UI', () => {
  it('disables all category starts for the whole resolution/write transaction', async () => {
    const h = harness()
    let finish!: (value: undefined) => void
    vi.mocked(h.props.onStartCategorySession).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    const other = screen.getByRole('button', { name: 'New session in Other category' }) as HTMLButtonElement
    expect(other.disabled).toBe(true)
    fireEvent.click(other)
    expect(h.props.onStartCategorySession).toHaveBeenCalledTimes(1)
    await act(async () => finish(undefined))
    expect(other.disabled).toBe(false)
  })

  it('renders an explicitly filed blank immediately in its category, not Uncategorized', async () => {
    const h = harness()
    h.sessions.ids.push('new')
    h.sessions.byId.new = { ...h.summary('new'), blank: true, title: '', displayTitle: '' }
    h.workspaces.items[0]!.sessionIds.push('new')
    vi.mocked(h.props.onStartCategorySession).mockImplementation(async (workspaceId, taskSetId) => {
      await h.c.mutate({
        action: 'move',
        requestId: 'file-new',
        workspaceId,
        sessionId: 'new',
        taskSetId,
        expectedAssignmentRevision: 0,
      })
      return undefined
    })
    mount(h.props)
    expect(document.querySelector('[data-session-id="new"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    await flush()
    const category = document.querySelector('[data-workspace-id="ws"] [data-task-set-id="g"]')!
    expect(category.querySelector('[data-session-id="new"]')).not.toBeNull()
    expect(category.textContent).toContain(ORGANIZATION_COPY.en.newSession)
    expect(document.querySelector('[data-workspace-id="ws"] [data-task-set-id=""] [data-session-id="new"]')).toBeNull()
  })

  it('reports category failure separately and makes the start action retryable', async () => {
    const h = harness()
    vi.mocked(h.props.onStartCategorySession).mockResolvedValue('category-failed')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    await flush()
    expect(screen.getByText(ORGANIZATION_COPY.en.entryCategoryFailed)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'New session in Category' }) as HTMLButtonElement).disabled).toBe(false)
    expect(h.props.onStartSession).not.toHaveBeenCalled()
  })

  it('aborts creation on deactivation and drops its late notification', async () => {
    const h = harness()
    let finish!: (value: 'category-failed') => void
    vi.mocked(h.props.onStartCategorySession).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const view = mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: 'New session in Category' }))
    const signal = vi.mocked(h.props.onStartCategorySession).mock.calls[0]![3]!
    view.rerender(<OrganizationBody {...h.props} active={false} />)
    expect(signal.aborted).toBe(true)
    await act(async () => finish('category-failed'))
    expect(screen.queryByText(ORGANIZATION_COPY.en.entryCategoryFailed)).toBeNull()
  })
})

describe('task state endpoint', () => {
  it('appends the states segment instead of replacing the last path segment', () => {
    expect(organizationStateUrl(new URL('https://host/dev-kit/api/session-organization'))).toBe(
      'https://host/dev-kit/api/session-organization/states',
    )
    expect(organizationStateUrl(new URL('https://host/dev-kit/api/session-organization/'))).toBe(
      'https://host/dev-kit/api/session-organization/states',
    )
  })
})

describe('classified node scope switcher', () => {
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const scopeBody = {
    schemaVersion: 10,
    enabled: true,
    nodes: [
      {
        id: 'mac',
        name: 'MacBook Pro',
        status: 'online',
        transport: 'lan',
        compatible: true,
        sharedWorkspaceCount: 1,
      },
      {
        id: '1111111111111111',
        name: 'Offline box',
        status: 'offline',
        transport: 'none',
        compatible: true,
        sharedWorkspaceCount: 1,
      },
      {
        id: '2222222222222222',
        name: 'Old box',
        status: 'online',
        transport: 'lan',
        compatible: false,
        reason: 'protocol-mismatch',
        sharedWorkspaceCount: 1,
      },
    ],
  }
  const nodeBody = {
    schemaVersion: 10,
    enabled: true,
    node: { id: 'mac', name: 'MacBook Pro', status: 'online', transport: 'lan', compatible: true },
    presets: { available: true, presets: [{ id: 'standard', isDefault: true, name: 'Standard' }] },
    workspaces: [
      {
        workspaceId: 'ws',
        sharedId: 'dsh-lab',
        title: 'Mac workspace',
        categories: [{ id: 'g', name: 'Category' }],
        sessions: [
          {
            sessionId: 'remote-1',
            title: 'Remote session',
            category: { id: 'remote-g', name: 'Remote category' },
            agentPreset: 'standard',
            route: { provider: 'deepseek', model: 'v3' },
            updatedAt: 1_700_000_000_000,
            forkable: true,
            forkSeq: 3,
          },
          {
            sessionId: 'remote-2',
            title: 'Other remote',
            category: null,
            agentPreset: null,
            route: null,
            updatedAt: 1_700_000_000_000,
            forkable: false,
            forkSeq: null,
            reason: 'fork-no-completed-turn',
          },
        ],
      },
    ],
  }

  it('lists shared peers with status, loads a read-only peer view, filters by title, and switches back locally', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(String(url))
      if (String(url).includes('/dev-kit/api/network/remote-scope')) return jsonResponse(scopeBody)
      if (String(url).includes('/dev-kit/api/network/remote-node?nodeId=mac')) return jsonResponse(nodeBody)
      return jsonResponse({ error: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const h = harness()
    mount(h.props)

    const trigger = await screen.findByRole('button', { name: 'Switch node (current: This node)' })
    expect(trigger.textContent).toContain(ORGANIZATION_COPY.en.workspacesSection)
    expect(trigger.textContent).toContain(ORGANIZATION_COPY.en.scopeLocal)
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions })).toBeTruthy()
    expect(calls.some((url) => url.includes('remote-scope'))).toBe(true)

    fireEvent.click(trigger)
    const peerItem = await screen.findByRole('menuitem', { name: /MacBook Pro/ })
    expect(peerItem.textContent).toContain(ORGANIZATION_COPY.en.remoteScopeOnline)
    expect(peerItem.textContent).toContain('1 shared workspaces')
    expect(screen.getByRole('menuitem', { name: /Offline box/ }).textContent).toContain('Offline')
    const oldItem = screen.getByRole('menuitem', { name: /Old box/ })
    expect(oldItem.textContent).toContain('Unavailable')
    expect(oldItem.querySelector('[title="protocol-mismatch"]')).toBeTruthy()
    expect(calls[0]).toContain('remote-scope')

    fireEvent.click(peerItem)
    await screen.findByText('Remote session')
    const peerTrigger = screen.getByRole('button', { name: 'Switch node (current: MacBook Pro)' })
    expect(peerTrigger.textContent).toContain(ORGANIZATION_COPY.en.workspacesSection)
    expect(screen.queryByText(/Read-only/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
    expect(screen.getByText('Mac workspace')).toBeTruthy()
    expect(screen.queryByRole('button', { name: ORGANIZATION_COPY.en.viewOptions })).toBeNull()
    expect(screen.queryByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace })).toBeNull()
    expect(calls.filter((url) => url.includes('remote-node'))).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    const input = screen.getByPlaceholderText(ORGANIZATION_COPY.en.remoteScopeSearchPlaceholder)
    fireEvent.change(input, { target: { value: 'remote session' } })
    expect(screen.getByText('Remote session')).toBeTruthy()
    expect(screen.queryByText('Other remote')).toBeNull()
    expect(h.searchContent).not.toHaveBeenCalled()
    expect(calls.some((url) => url.includes('/search'))).toBe(false)

    fireEvent.click(peerTrigger)
    await screen.findByRole('menuitem', { name: /MacBook Pro/ })
    expect(calls.filter((url) => url.includes('remote-scope')).length).toBe(3)
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${ORGANIZATION_COPY.en.scopeLocal}$`) }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Switch node (current: This node)' })).toBeTruthy())
    expect(screen.queryByText('Remote session')).toBeNull()
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions })).toBeTruthy()
    expect((screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.search }) as HTMLInputElement).value).toBe('')
  })

  it('hides the node switcher when the node network is off', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/dev-kit/api/network/remote-scope'))
        return jsonResponse({ schemaVersion: 10, enabled: false, nodes: [] })
      return jsonResponse({ error: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const h = harness()
    mount(h.props)

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await flush()
    expect(screen.queryByRole('button', { name: /Switch node/ })).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.remoteScopeLoadFailed)).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.remoteSessionsDisabled)).toBeNull()
    expect(screen.getByText(ORGANIZATION_COPY.en.workspacesSection)).toBeTruthy()
    expect(screen.getByText('Category')).toBeTruthy()
  })

  it('hides the node switcher and keeps the local view when the remote scope lookup fails', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/dev-kit/api/network/remote-scope')) throw new Error('network down')
      return jsonResponse({ error: 'unexpected' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const h = harness()
    mount(h.props)

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await flush()
    expect(screen.queryByRole('button', { name: /Switch node/ })).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.remoteScopeLoadFailed)).toBeNull()
    expect(screen.getByText(ORGANIZATION_COPY.en.workspacesSection)).toBeTruthy()
    expect(screen.getByText('Category')).toBeTruthy()
  })

  it('keeps the attention tab local with no node switcher', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const h = harness()
    mount({ ...h.props, attentionFirst: true })
    expect(screen.queryByRole('button', { name: /Switch node/ })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('official section header parity', () => {
  it('shows the Workspaces label, search, view options and add control in the native order', () => {
    const h = harness()
    mount(h.props)
    const header = document.querySelector<HTMLElement>('header')!
    const label = within(header).getByText(ORGANIZATION_COPY.en.workspacesSection)
    const search = within(header).getByRole('button', { name: ORGANIZATION_COPY.en.search })
    const viewOptions = within(header).getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions })
    const add = within(header).queryByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace })
    // No add affordance without the public directory flow.
    expect(add).toBeNull()
    const order = [...header.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))
    expect(order.indexOf(ORGANIZATION_COPY.en.search)).toBeLessThan(order.indexOf(ORGANIZATION_COPY.en.viewOptions))
    expect(label.closest('[data-hidden]')).toBeNull()
    fireEvent.click(search)
    // Expanding search hides the label and the trailing cluster, exactly like the native row.
    expect(label.closest('[data-hidden]')).toBeTruthy()
    expect(viewOptions.closest('[data-hidden]')).toBeTruthy()
  })
  it('opens directory selection directly without a Workspace menu, Session creation or navigation', async () => {
    const h = harness()
    mount({ ...h.props, useWorkspaceAddAvailable: (select) => select(true) })
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace }))
    expect(await screen.findByRole('dialog', { name: ORGANIZATION_COPY.en.workspaceDirectoryTitle })).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
    await act(async () => {})
    expect(h.props.workspaceDirectory.open).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.workspaceDirectoryOpen }))
    await act(async () => {})
    expect(h.props.workspaceDirectory.createWorkspace).toHaveBeenCalledExactlyOnceWith('/chosen')
    expect(h.props.onStartSession).not.toHaveBeenCalled()
    expect(h.open).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('mirrors the official view options without a group-by section and can show archived rows only', () => {
    const h = harness()
    h.workspaces.archivedSessionIds.push('b')
    mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
    expect(screen.queryByText('Group by')).toBeNull()
    expect(screen.getByText(ORGANIZATION_COPY.en.sort)).toBeTruthy()
    expect(screen.getByText(ORGANIZATION_COPY.en.filterSessions)).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.onlyArchived })).toBeTruthy()
    const rowIds = (id: string) =>
      workspaceView(id)
        .getAllByRole('treeitem')
        .map((row) => row.getAttribute('data-session-id'))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.onlyArchived }))
    expect(rowIds('ws')).toEqual(['b'])
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.showArchived }))
    expect(rowIds('ws')).toEqual(['a', 'b'])
  })
})

describe('read-only global StateCounts', () => {
  it('uses the category counter material, localized group label and tooltip without count buttons', async () => {
    const counts = { attention: 12, running: 2, total: 60 }
    render(<StateCounts counts={counts} t={translate('en')} />)
    const label = translate('en')('groupCounts', counts)
    const group = screen.getByRole('group', { name: label })
    expect(group.textContent).toBe('12/2/60')
    expect(group.classList.contains(organizationCss.groupCounts)).toBe(true)
    expect(group.classList.contains(organizationCss.toolbarCounts)).toBe(true)
    expect(group.hasAttribute('data-attention-counts')).toBe(true)
    expect(group.querySelector('[data-count="attention"]')?.hasAttribute('data-active')).toBe(true)
    expect(group.querySelector('[data-count="running"]')?.hasAttribute('data-active')).toBe(true)
    expect(within(group).queryByRole('button')).toBeNull()
    fireEvent.pointerEnter(group)
    // This suite's ResizeObserver stub supplies no layout. Assert the emitted bubble,
    // while the browser fixture verifies its measured visibility with a real observer.
    const tooltip = await screen.findByRole('tooltip', { hidden: true }, { timeout: 2000 })
    expect(tooltip.textContent).toBe(label)
  })

  it.each(['en', 'zh'] as const)('keeps zero and unknown counts neutral, with truthful %s labels', (language) => {
    const t = translate(language),
      counts = { attention: 0, running: 0, total: 0 }
    const view = render(<StateCounts counts={counts} t={t} />)
    const zero = screen.getByRole('group', { name: t('groupCounts', counts) })
    expect(zero.textContent).toBe('0/0/0')
    expect(zero.querySelector('[data-active]')).toBeNull()
    view.rerender(<StateCounts t={t} />)
    const unknown = screen.getByRole('group', { name: t('countsLoading') })
    expect(unknown.textContent).toBe('—/—/—')
    expect(unknown.querySelector('[data-active]')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('independent attention body integration', () => {
  it.each([45, 55])('replaces the duplicate attention title with global counters for all %i roots', (total) => {
    const h = harness()
    for (let index = 0; index < total - 3; index++) fileSession(h, `extra-${index}`, 'g')
    h.sessions.ids.push('child')
    h.sessions.byId.child = { ...h.summary('child'), origin: 'subagent', parentId: 'extra-2' }
    h.tasks.set('c', 'unviewed')
    h.tasks.set('extra-0', 'unacknowledged')
    h.tasks.set('extra-3', 'running')
    h.tasks.set('extra-4', 'waiting')
    h.publishTasks()
    const status = new Map<string, unknown>([
      ['a', { running: true }],
      ['b', { pendingInteraction: {} }],
      ['child', { running: true }],
    ])
    const props = {
      ...h.props,
      attentionFirst: true,
      useSessionStatus: ((select: (value: unknown) => unknown) =>
        select(status)) as OrganizationBodyProps['useSessionStatus'],
    }
    const view = mount(props)
    const counter = () => view.container.querySelector('[data-attention-counts]')!
    expect(counter().textContent).toBe(`3/2/${total}`)
    expect(counter().getAttribute('aria-label')).toBe(h.props.t('groupCounts', { attention: 3, running: 2, total }))
    expect(screen.queryByText(ORGANIZATION_COPY.en.attentionSection)).toBeNull()
    fireEvent.click(counter())
    expect(view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')).toHaveLength(20)
    expect(h.open).not.toHaveBeenCalled()
    expect(h.c.mutate).not.toHaveBeenCalled()
    fireEvent.click(view.container.querySelector('[data-flat-sessions] [data-session-id=c]')!)
    act(() => {
      h.tasks.set('c', 'unacknowledged')
      h.publishTasks()
    })
    expect(counter().textContent).toBe(`3/2/${total}`)
    fireEvent.click(screen.getByRole('button', { name: 'Mark Title c done' }))
    expect(counter().textContent).toBe(`2/2/${total}`)
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: total - 20 }) }))
    expect(counter().textContent).toBe(`2/2/${total}`)
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortRecent }))
    expect(counter().textContent).toBe(`2/2/${total}`)
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    fireEvent.change(screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.search }), {
      target: { value: 'no title matches' },
    })
    expect(view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')).toHaveLength(0)
    expect(counter().textContent).toBe(`2/2/${total}`)
    expect(counter().closest('[data-hidden]')).toBeTruthy()
    expect(within(counter() as HTMLElement).queryByRole('button')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.clearSearch }))
    expect(counter().closest('[data-hidden]')).toBeNull()
  })

  it('keeps global counters tied to archive visibility, not search or category assignments', () => {
    const h = harness()
    h.tasks.set('b', 'unacknowledged')
    h.publishTasks()
    h.workspaces.archivedSessionIds = ['b']
    const view = mount({ ...h.props, attentionFirst: true })
    const counter = () => view.container.querySelector('[data-attention-counts]')!
    const choose = (key: OrganizationLocaleKey) => {
      fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
      fireEvent.click(screen.getByRole('menuitem', { name: h.props.t(key) }))
    }
    expect(counter().textContent).toBe('0/1/2')
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...h.cache.get('ws')!.snapshot!,
          taskSets: [group('g', 'Renamed category'), group('h', 'Other category')],
        },
      }),
    )
    expect(counter().textContent).toBe('0/1/2')
    choose('showArchived')
    expect(counter().textContent).toBe('1/1/3')
    choose('onlyArchived')
    expect(counter().textContent).toBe('1/0/1')
    choose('hideArchived')
    expect(counter().textContent).toBe('0/1/2')
  })

  it.each(['catalog', 'membership'] as const)('starts with unknown counters while native %s is pending', (source) => {
    const h = harness()
    if (source === 'catalog') h.sessions.phase = 'pending'
    else h.workspaces.phase = 'pending'
    const view = mount({ ...h.props, attentionFirst: true })
    const counter = view.container.querySelector('[data-attention-counts]')!
    expect(counter.textContent).toBe('—/—/—')
    expect(counter.getAttribute('aria-label')).toBe(ORGANIZATION_COPY.en.countsLoading)
    expect(counter.querySelector('[data-active]')).toBeNull()
  })

  it('retains the last known statistics during reconnect, publishing truthful zero only after the roster is ready', () => {
    const h = harness(),
      view = mount({ ...h.props, attentionFirst: true })
    const counter = () => view.container.querySelector('[data-attention-counts]')!
    expect(counter().textContent).toBe('0/1/3')
    h.workspaces.phase = 'pending'
    h.workspaces.items = []
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'pending' })
    repaint(view, { ...h.props, attentionFirst: true })
    expect(counter().textContent).toBe('0/1/3')
    h.workspaces.phase = 'ready'
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'ready' })
    repaint(view, { ...h.props, attentionFirst: true })
    expect(counter().textContent).toBe('0/0/0')
    expect(counter().querySelector('[data-active]')).toBeNull()
    view.unmount()
    mount(h.props)
    expect(screen.getByText(ORGANIZATION_COPY.en.workspacesSection)).toBeTruthy()
    expect(document.querySelector('[data-attention-counts]')).toBeNull()
  })

  it('says the roster is still arriving instead of calling the list empty', () => {
    // A page load answers the workspace list before the Session list, so the first frames hold
    // an empty roster: "no sessions to show" there is a lie the reader sees on every refresh.
    const h = harness()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'pending' })
    const view = mount({ ...h.props, attentionFirst: true })
    expect(screen.getByText(ORGANIZATION_COPY.en.loadingSessions)).toBeTruthy()
    expect(screen.queryByText(ORGANIZATION_COPY.en.emptySessions)).toBeNull()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'ready' })
    repaint(view, { ...h.props, attentionFirst: true })
    // An answered roster with nothing in it is the only case that earns the empty line.
    expect(screen.getByText(ORGANIZATION_COPY.en.emptySessions)).toBeTruthy()
    view.unmount()
  })

  it('withholds the category tree until the roster answers once', () => {
    const h = harness()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'pending' })
    const view = mount(h.props)
    expect(screen.getByText(ORGANIZATION_COPY.en.loadingCategories)).toBeTruthy()
    // Every category would otherwise draw "no sessions in this category" for a frame.
    expect(view.container.querySelector('[data-row-key^="empty:"]')).toBeNull()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'ready' })
    repaint(view, h.props)
    expect(screen.queryByText(ORGANIZATION_COPY.en.loadingCategories)).toBeNull()
    view.unmount()
  })

  it('keeps the rows it already listed while the roster re-answers', () => {
    const h = harness()
    // A reconnect clears the projection stores. The rows already on screen are still the truth,
    // so this is not the cold start the loading copy exists for: the gate needs both an empty
    // roster and an unanswered read.
    h.replaceSessions({ ...h.sessions, phase: 'pending' })
    const view = mount(h.props)
    expect(screen.queryByText(ORGANIZATION_COPY.en.loadingCategories)).toBeNull()
    expect(document.querySelector('[data-row-key="session:a"]')).not.toBeNull()
    view.unmount()
  })

  it('withholds every Workspace at once, not one placeholder per Workspace', () => {
    const h = harness()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'pending' })
    const view = mount(h.props)
    // Two Workspaces, one loading line: a half-drawn tree would show every Workspace row over
    // an empty category list, which reads as "this Workspace has nothing" for a frame.
    expect(screen.getAllByText(ORGANIZATION_COPY.en.loadingCategories)).toHaveLength(1)
    expect(document.querySelector('[data-workspace-id]')).toBeNull()
    view.unmount()
  })

  it('answers a search only once the roster has answered', () => {
    const h = harness()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'pending' })
    const view = mount({ ...h.props, attentionFirst: true })
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    fireEvent.change(screen.getByPlaceholderText(ORGANIZATION_COPY.en.searchPlaceholder), {
      target: { value: 'nothing-matches' },
    })
    // A query typed into the first frames cannot have matched anything, so the search verdict
    // would send the reader to clear a query that is fine.
    expect(screen.getByText(ORGANIZATION_COPY.en.loadingSessions)).toBeTruthy()
    expect(screen.queryByText(ORGANIZATION_COPY.en.noMatch)).toBeNull()
    h.replaceSessions({ ...h.sessions, ids: [], byId: {}, phase: 'ready' })
    repaint(view, { ...h.props, attentionFirst: true })
    // An answered roster is what earns the search its verdict.
    expect(screen.getByText(ORGANIZATION_COPY.en.noMatch)).toBeTruthy()
    view.unmount()
  })

  it('applies all three attention ordering controls and reloads their independent browser preference', () => {
    localStorage.setItem(ORGANIZATION_SORT_KEY, 'recent')
    const write = vi.spyOn(Storage.prototype, 'setItem')
    const h = harness()
    h.sessions.byId.a!.updatedAt = 10
    h.sessions.byId.c!.updatedAt = 20
    const view = mount({ ...h.props, attentionFirst: true })
    const ids = () =>
      [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      )
    const choose = (key: OrganizationLocaleKey) => {
      fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
      fireEvent.click(screen.getByRole('menuitem', { name: h.props.t(key) }))
    }
    expect(document.querySelector('[data-organization-sort]')?.getAttribute('data-organization-sort')).toBe('state')
    expect(ids()).toEqual(['a', 'c', 'b'])
    expect(write).not.toHaveBeenCalled()
    choose('sortManual')
    // `a` is running (tier 2), so an explicit order still keeps it above the idle rows.
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(write).toHaveBeenCalledExactlyOnceWith(ATTENTION_SORT_KEY, 'manual')
    choose('sortRecent')
    expect(ids()).toEqual(['a', 'c', 'b'])
    choose('sortState')
    expect(ids()).toEqual(['a', 'c', 'b'])
    choose('sortManual')
    expect(localStorage.getItem(ATTENTION_SORT_KEY)).toBe('manual')
    expect(localStorage.getItem(ORGANIZATION_SORT_KEY)).toBe('recent')
    expect(write.mock.calls.every(([key]) => key === ATTENTION_SORT_KEY)).toBe(true)
    view.unmount()
    const refreshed = mount({ ...h.props, attentionFirst: true })
    expect(document.querySelector('[data-organization-sort]')?.getAttribute('data-organization-sort')).toBe('manual')
    expect(
      [...refreshed.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      ),
    ).toEqual(['a', 'b', 'c'])
    refreshed.unmount()
    mount(h.props)
    expect(document.querySelector('[data-organization-sort]')?.getAttribute('data-organization-sort')).toBe('recent')
    expect(localStorage.getItem(ATTENTION_SORT_KEY)).toBe('manual')
  })

  it('applies archived show/only/default filters to attention rows without changing native membership', () => {
    const h = harness()
    h.workspaces.archivedSessionIds = ['b']
    const membership = h.workspaces.items.map((workspace) => [...workspace.sessionIds])
    const view = mount({ ...h.props, attentionFirst: true })
    const ids = () =>
      [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      )
    const choose = (key: OrganizationLocaleKey) => {
      fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
      fireEvent.click(screen.getByRole('menuitem', { name: h.props.t(key) }))
    }
    expect(ids()).toEqual(['a', 'c'])
    choose('showArchived')
    expect(ids()).toEqual(['a', 'b', 'c'])
    choose('onlyArchived')
    expect(ids()).toEqual(['b'])
    choose('hideArchived')
    expect(ids()).toEqual(['a', 'c'])
    expect(h.workspaces.items.map((workspace) => workspace.sessionIds)).toEqual(membership)
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('uses the same add-only directory dialog from the attention toolbar', async () => {
    const h = harness()
    mount({ ...h.props, attentionFirst: true, useWorkspaceAddAvailable: (select) => select(true) })
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace }))
    expect(await screen.findByRole('dialog', { name: ORGANIZATION_COPY.en.workspaceDirectoryTitle })).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: ORGANIZATION_COPY.en.cancel }).at(-1)!)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.props.workspaceDirectory.createWorkspace).not.toHaveBeenCalled()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
  })

  it('hides only uncategorized subtitles while retaining compact rows and the Classified Uncategorized header', () => {
    const h = harness(),
      attention = mount({ ...h.props, attentionFirst: true })
    for (const id of ['b', 'c']) {
      const row = attention.container.querySelector(`[data-flat-sessions] [data-session-id=${id}]`)!
      expect(row.querySelector('[data-session-category]')).toBeNull()
      expect(row.classList.contains(rowCss.withCategory)).toBe(false)
    }
    const filed = attention.container.querySelector('[data-flat-sessions] [data-session-id=a]')!
    expect(filed.classList.contains(rowCss.withCategory)).toBe(true)
    expect(filed.querySelector('[data-session-category]')?.textContent).toBe('Category')
    expect(attention.container.querySelectorAll('[data-flat-sessions] [data-session-id]')).toHaveLength(3)
    expect(screen.queryByText(ORGANIZATION_COPY.en.uncategorized)).toBeNull()
    attention.unmount()
    mount(h.props)
    expect(screen.getAllByText(ORGANIZATION_COPY.en.uncategorized).length).toBeGreaterThan(0)
    expect(document.querySelector('[data-session-id=b]')).toBeTruthy()
    expect(document.querySelector('[data-session-id=a]')?.classList.contains(rowCss.withCategory)).toBe(false)
  })

  it.each(['idle', 'loading', 'failed'] as const)(
    'keeps known running and idle roots browsable while the marker controller is %s',
    (status) => {
      const h = harness(),
        snapshot = { status, states: new Map() }
      const view = mount({
        ...h.props,
        attentionFirst: true,
        states: { ...h.props.states, getSnapshot: () => snapshot },
      })
      expect(
        [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
          row.getAttribute('data-session-id'),
        ),
      ).toEqual(['a', 'b', 'c'])
      expect(screen.queryByText(ORGANIZATION_COPY.en.emptySessions)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
      fireEvent.change(screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.search }), {
        target: { value: 'no match' },
      })
      expect(screen.getByText(ORGANIZATION_COPY.en.noMatch)).toBeTruthy()
    },
  )

  it('uses the normal empty Sessions state only when no eligible root Sessions exist', () => {
    const h = harness()
    h.workspaces.items = []
    h.sessions.ids = []
    mount({ ...h.props, attentionFirst: true })
    expect(screen.getByText(ORGANIZATION_COPY.en.emptySessions)).toBeTruthy()
  })
  it('joins attention across scopes without Workspace chrome or organization child seats', () => {
    const h = harness()
    h.tasks.set('b', 'unviewed')
    h.tasks.set('c', 'unacknowledged')
    h.sessions.byId.c!.updatedAt = 10
    h.publishTasks()
    const view = mount({ ...h.props, attentionFirst: true, useWorkspaceAddAvailable: (select) => select(true) })
    const ids = () =>
      [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      )
    expect(ids()).toEqual(['c', 'b', 'a'])
    expect(view.container.querySelector('[data-session-id=b] [data-session-category]')).toBeNull()
    expect(screen.queryByText('Workspace one')).toBeNull()
    expect(screen.queryByText('Workspace two')).toBeNull()
    expect(view.container.querySelector('[data-workspace-key]')).toBeNull()
    expect(h.c.retain).toHaveBeenCalledTimes(2)
    expect(h.secondary).not.toHaveBeenCalled()
    expect(h.toolbar).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions })).toBeTruthy()
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace })).toBeTruthy()
    expect(h.props.onStartSession).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
    for (const key of [
      'sortManual',
      'sortRecent',
      'sortState',
      'hideArchived',
      'showArchived',
      'onlyArchived',
    ] as const)
      expect(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en[key] })).toBeTruthy()
  })

  it('reorders acknowledged completions into idle while preserving running and handled Sessions', async () => {
    const h = harness()
    h.tasks.set('b', 'unviewed')
    h.tasks.set('c', 'unacknowledged')
    h.publishTasks()
    const view = mount({ ...h.props, attentionFirst: true })
    const ids = () =>
      [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      )
    const b = document.querySelector('[data-flat-sessions] [data-session-id=b]')!
    expect(ids()).toEqual(['b', 'c', 'a'])
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Mark Title b done' })))
    expect(h.acknowledge).toHaveBeenCalledWith('b')
    expect(document.querySelector('[data-flat-sessions] [data-session-id=b]')).toBe(b)
    expect(ids()).toEqual(['c', 'a', 'b'])
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Mark Title c done' })))
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(screen.queryByRole('button', { name: 'Mark Title b done' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Mark Title c done' })).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.emptySessions)).toBeNull()
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('keeps the Classified pins-first tree while the flat tab leads with the attention tier', () => {
    const h = harness()
    for (const id of ['wait', 'pin-idle', 'pin-wait']) fileSession(h, id, 'g')
    const previous = h.cache.get('ws')!
    h.cache.set('ws', {
      ...previous,
      snapshot: {
        ...previous.snapshot!,
        assignments: [
          ...previous.snapshot!.assignments,
          ...['b', 'c'].map((sessionId) => ({ ...previous.snapshot!.assignments[0]!, sessionId })),
        ],
      },
    })
    h.workspaces.items = [{ ...h.workspaces.items[0]!, sessionIds: ['a', 'b', 'c', 'wait', 'pin-idle', 'pin-wait'] }]
    h.workspaces.pinnedSessionIds = ['pin-idle', 'pin-wait']
    h.sessions.byId.c!.updatedAt = 10
    h.tasks.set('b', 'unviewed')
    h.tasks.set('c', 'unacknowledged')
    h.publishTasks()
    h.props.useSessionStatus = ((select: (value: unknown) => unknown) =>
      select(
        new Map<string, unknown>([
          ['a', { running: true }],
          ['wait', { pendingInteraction: {} }],
          ['pin-wait', { pendingInteraction: {} }],
        ]),
      )) as OrganizationBodyProps['useSessionStatus']
    const classified = mount(h.props)
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
    fireEvent.click(screen.getByRole('menuitem', { name: ORGANIZATION_COPY.en.sortState }))
    const expected = workspaceView('ws')
      .getAllByRole('treeitem')
      .map((row) => row.getAttribute('data-session-id'))
    expect(expected).toEqual(['pin-wait', 'pin-idle', 'wait', 'c', 'b', 'a'])
    classified.unmount()
    const attention = mount({ ...h.props, attentionFirst: true })
    // The flat tab keeps every waiting row together: a pinned idle Session orders inside its own tier.
    expect(
      [...attention.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      ),
    ).toEqual(['pin-wait', 'wait', 'c', 'b', 'a', 'pin-idle'])
  })

  it('starts at 20 across workspaces, adds ten per click and retains expansion through shared updates', () => {
    const h = harness()
    for (let index = 0; index < 42; index++) fileSession(h, `extra-${index}`, 'g')
    const view = mount({ ...h.props, attentionFirst: true })
    const ids = () =>
      [...view.container.querySelectorAll('[data-flat-sessions] [data-session-id]')].map((row) =>
        row.getAttribute('data-session-id'),
      )
    expect(ids()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: 25 }) }))
    expect(ids()).toHaveLength(30)
    act(() => {
      h.tasks.set('extra-41', 'unviewed')
      h.publishTasks()
    })
    expect(ids()).toHaveLength(30)
    expect(ids()[0]).toBe('extra-41')
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...h.cache.get('ws')!.snapshot!,
          taskSets: [group('g', 'Updated category'), group('h', 'Other category')],
        },
      }),
    )
    expect(ids()).toHaveLength(30)
    expect(
      document.querySelector('[data-flat-sessions] [data-session-id="extra-41"] [data-session-category]')?.textContent,
    ).toBe('Updated category')
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: 15 }) }))
    expect(ids()).toHaveLength(40)
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: 5 }) }))
    expect(ids()).toHaveLength(45)
    expect(new Set(ids()).size).toBe(45)
    expect(screen.queryByRole('button', { name: /Show .* more sessions/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    fireEvent.change(screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.search }), { target: { value: 'Title' } })
    expect(ids()).toHaveLength(20)
    expect(screen.getByRole('button', { name: h.props.t('showMore', { n: 25 }) })).toBeTruthy()
    const choose = (key: OrganizationLocaleKey) => {
      fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.viewOptions }))
      fireEvent.click(screen.getByRole('menuitem', { name: h.props.t(key) }))
    }
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: 25 }) }))
    expect(ids()).toHaveLength(30)
    choose('sortManual')
    expect(ids()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: h.props.t('showMore', { n: 25 }) }))
    expect(ids()).toHaveLength(30)
    choose('showArchived')
    expect(ids()).toHaveLength(20)
    choose('onlyArchived')
    expect(ids()).toHaveLength(0)
    choose('hideArchived')
    expect(ids()).toHaveLength(20)
  })

  it('updates category metadata from the shared controller without remounting the attention row', () => {
    const h = harness()
    h.tasks.set('b', 'unacknowledged')
    h.publishTasks()
    mount({ ...h.props, attentionFirst: true })
    const original = document.querySelector('[data-flat-sessions] [data-session-id=b]')!
    const previous = h.cache.get('ws')!.snapshot!
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...previous,
          assignments: [...previous.assignments, { ...previous.assignments[0]!, sessionId: 'b' }],
        },
      }),
    )
    expect(original.querySelector('[data-session-category]')?.textContent).toBe('Category')
    act(() =>
      h.publish('ws', {
        status: 'ready',
        pending: false,
        snapshot: {
          ...h.cache.get('ws')!.snapshot!,
          taskSets: [group('g', 'Updated category'), group('h', 'Other category')],
        },
      }),
    )
    expect(document.querySelector('[data-flat-sessions] [data-session-id=b]')).toBe(original)
    expect(original.querySelector('[data-session-category]')?.textContent).toBe('Updated category')
    expect(original.textContent).not.toMatch(/Workspace one|\/same\/path/)
    expect(h.c.retain).toHaveBeenCalledTimes(2)
  })

  it('opens search only by its own action and never steals native focus on reactivation', async () => {
    const h = harness(),
      view = mount({ ...h.props, attentionFirst: true })
    const native = screen.getByRole('textbox', { name: 'Native search' })
    native.focus()
    expect(document.activeElement).toBe(native)
    fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.search }))
    const input = screen.getByRole('textbox', { name: ORGANIZATION_COPY.en.search })
    await waitFor(() => expect(document.activeElement).toBe(input))
    repaint(view, { ...h.props, attentionFirst: true, active: false })
    native.focus()
    repaint(view, { ...h.props, attentionFirst: true })
    expect(document.activeElement).toBe(native)
    expect(screen.getByRole('textbox', { name: 'Native search' })).toBe(native)
  })

  it('an attention body and inactive category occurrence leave reclassification for the active category body', () => {
    const h = harness()
    const attention = render(<AttentionBody {...h.props} />)
    const view = mount({ ...h.props, active: false })
    act(() => requestReclassify('a'))
    expect(reclassifyRequest()?.sessionId).toBe('a')
    expect(h.toolbar).not.toHaveBeenCalledWith(ORGANIZATION_TOOLBAR, expect.objectContaining({ open: true }))
    repaint(view, h.props)
    expect(h.toolbar).toHaveBeenCalledWith(
      ORGANIZATION_TOOLBAR,
      expect.objectContaining({ open: true, sessionIds: ['a'] }),
    )
    attention.unmount()
  })

  it('explicitly refuses reclassification in an off scope rather than reopening a hidden old request later', () => {
    const h = harness({ status: 'ready', pending: false, snapshot: { ...baseline(), classificationEnabled: false } })
    mount(h.props)
    act(() => requestReclassify('a'))
    expect(screen.getByRole('alert').textContent).toBe(ORGANIZATION_COPY.en.classificationDisabled)
    expect(h.toolbar).not.toHaveBeenCalledWith(ORGANIZATION_TOOLBAR, expect.objectContaining({ open: true }))
    act(() => h.publish('ws', { status: 'ready', pending: false, snapshot: baseline() }))
    expect(h.toolbar).not.toHaveBeenCalledWith(ORGANIZATION_TOOLBAR, expect.objectContaining({ open: true }))
  })

  it('releases inactive attention leases and closes only its remembered target, never a sibling menu', () => {
    const h = harness()
    h.tasks.set('b', 'unacknowledged')
    h.publishTasks()
    const view = mount({ ...h.props, attentionFirst: true })
    const row = document.querySelector('[data-flat-sessions] [data-session-id=b]')!
    fireEvent.contextMenu(row)
    const target = h.props.rememberMenu
      ? (h.props.rememberMenu as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]
      : undefined
    expect(target).toEqual({ kind: 'session', value: { sessionId: 'b', displayTitle: 'Title b' } })
    const sibling = render(<OrganizationBody {...h.props} active={false} />)
    expect(h.closeOwnedMenu).not.toHaveBeenCalled()
    sibling.unmount()
    expect(h.closeOwnedMenu).not.toHaveBeenCalled()
    repaint(view, { ...h.props, attentionFirst: true, active: false })
    expect(h.closeOwnedMenu).toHaveBeenCalledWith(target)
    expect(h.closeOwnedMenu).toHaveBeenCalledOnce()
    expect(h.retainDispose).toHaveBeenCalledTimes(2)
    expect(h.taskLeaseDispose).toHaveBeenCalledOnce()
    fireEvent.click(row)
    expect(h.open).not.toHaveBeenCalled()
    repaint(view, { ...h.props, attentionFirst: true })
    expect(h.c.retain).toHaveBeenCalledTimes(4)
    view.unmount()
    expect(h.retainDispose).toHaveBeenCalledTimes(4)
    expect(h.taskLeaseDispose).toHaveBeenCalledTimes(2)
    expect(h.closeOwnedMenu).toHaveBeenCalledOnce()
  })
})
