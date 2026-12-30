// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlatSessions, organizationScopes, type FlatSessionScope } from '../../src/client/organization/FlatSessions.tsx'
import { attentionOrder, taskStateOf, type OrganizationRow } from '../../src/client/organization/row-state.ts'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import { clearRememberedSessionTitles } from '../../src/client/organization/title-memory.ts'
import { createTaskStateController } from '../../src/client/organization/task-state-controller.ts'
import rowCss from '../../src/client/organization/session-row.module.css'
import type { OrganizationBodyProps } from '../../src/client/organization/contracts.ts'
import type { SessionTaskState } from '../../src/session-organization/task-state-types.ts'
import type {
  OrganizationClientController,
  OrganizationClientState,
  OrganizationSnapshot,
} from '../../src/session-organization/types.ts'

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

type FlatProps = React.ComponentProps<typeof FlatSessions>
const translate = (key: OrganizationLocaleKey, params?: Record<string, unknown>) => {
  let value = ORGANIZATION_COPY.en[key]
  for (const [name, replacement] of Object.entries(params ?? {}))
    value = value.replace(`{${name}}`, String(replacement))
  return value
}
function row(
  id: string,
  options: Partial<Omit<OrganizationRow, 'summary'>> & {
    title?: string
    updatedAt?: number
    blank?: boolean
    subagent?: boolean
    selected?: boolean
  } = {},
): OrganizationRow {
  const { title = `Session ${id}`, updatedAt = 1, blank = false, subagent = false, selected = false, ...rest } = options
  return {
    summary: {
      id,
      title,
      displayTitle: 'Workspace display fallback',
      cwd: '/workspace/path',
      running: false,
      blank,
      updatedAt,
      retainedBy: selected ? { mainView: 1 } : {},
      ...(subagent ? { origin: 'subagent', parentId: 'parent' } : {}),
    } as unknown as OrganizationRow['summary'],
    status: 'idle',
    archived: false,
    pinned: false,
    runningSubagents: 0,
    ...rest,
  }
}
function snapshot(
  workspaceId: string,
  categories: readonly [string, string][] = [['cat', 'Category']],
  assignments: readonly (readonly [string, string | null])[] = [],
): OrganizationSnapshot {
  return {
    schemaVersion: 1,
    workspaceId,
    revision: 'one',
    rosterRevision: 1,
    taskSets: categories.map(([id, name]) => ({ id, name, description: '', createdAt: 1, updatedAt: 1 })),
    assignments: assignments.map(([sessionId, taskSetId]) => ({
      workspaceId,
      sessionId,
      taskSetId,
      source: 'manual',
      locked: true,
      reason: '',
      revision: 1,
      updatedAt: 1,
    })),
    sessionOrder: assignments.map(([id]) => id),
  }
}
const ready = (value: OrganizationSnapshot): OrganizationClientState => ({
  status: 'ready',
  pending: false,
  snapshot: value,
})
function controller(initial: Record<string, OrganizationClientState> = { ws: ready(snapshot('ws')) }) {
  const cache = new Map(Object.entries(initial))
  const missing: OrganizationClientState = { status: 'unavailable', pending: false }
  const listeners = new Map<string, Set<() => void>>()
  const releases: { id: string; dispose: ReturnType<typeof vi.fn> }[] = []
  const unsubscribe = vi.fn()
  const c: OrganizationClientController = {
    getSnapshot: (id) => cache.get(id) ?? missing,
    subscribe: (id, notify) => {
      let scoped = listeners.get(id)
      if (!scoped) {
        scoped = new Set()
        listeners.set(id, scoped)
      }
      scoped.add(notify)
      return () => {
        scoped.delete(notify)
        unsubscribe(id)
      }
    },
    retain: vi.fn((id: string) => {
      const lease = { id, dispose: vi.fn() }
      releases.push(lease)
      return lease
    }),
    refresh: vi.fn(),
    mutate: vi.fn(async () => true),
    dispose: vi.fn(),
  }
  const publish = (id: string, state: OrganizationClientState) => {
    cache.set(id, state)
    for (const notify of listeners.get(id) ?? []) notify()
  }
  return { c, cache, publish, listeners, releases, unsubscribe }
}
function harness(
  rows: readonly OrganizationRow[] = [row('a')],
  scopes: readonly FlatSessionScope[] = [{ id: 'ws', sessionIds: rows.map((item) => item.summary.id) }],
  initial?: Record<string, OrganizationClientState>,
) {
  const owned = controller(initial)
  const open = vi.fn(),
    view = vi.fn(),
    engage = vi.fn(),
    acknowledge = vi.fn(async () => true),
    reportWaiting = vi.fn()
  const archive = vi.fn(async (_id: string): Promise<'archived' | 'busy' | 'failed'> => 'archived')
  const stopAndArchive = vi.fn(async (_id: string) => true),
    unarchive = vi.fn(async (_id: string) => undefined)
  const pin = vi.fn(async (_id: string) => undefined),
    unpin = vi.fn(async (_id: string) => undefined),
    rename = vi.fn(async (_id: string, _title: string) => undefined)
  const archived = vi.fn(),
    rememberMenu = vi.fn(),
    context = vi.fn(),
    factory = vi.fn()
  const base = {
    wide: true,
    active: true,
    controller: owned.c,
    t: translate,
    states: { acknowledge },
    onOpenSession: open,
    onViewSession: view,
    onEngageSession: engage,
    onReportWaiting: reportWaiting,
    onArchiveSession: archive,
    onStopAndArchiveSession: stopAndArchive,
    onUnarchiveSession: unarchive,
    onPinSession: pin,
    onUnpinSession: unpin,
    onRenameSession: rename,
    useSessionAccess: () => true,
    useContextMenuOpener: () => false,
    rememberMenu,
    useContextMenu: () => ({
      getTriggerProps: (target: unknown, handlers: React.HTMLAttributes<HTMLElement>) => ({
        onContextMenu: () => {
          handlers.onContextMenu?.({} as React.MouseEvent<HTMLElement>)
          context(target)
        },
        onKeyDown: handlers.onKeyDown,
      }),
    }),
    renderFactorySlot: (name: string, owner: { target: unknown; label: string }) => {
      factory(name, owner)
      return (
        <button aria-label={owner.label} onClick={(event) => event.stopPropagation()}>
          Native menu
        </button>
      )
    },
  } as unknown as OrganizationBodyProps
  const props: FlatProps = {
    ...base,
    enabled: true,
    rows: new Map(rows.map((item) => [item.summary.id, item])),
    scopes,
    taskStates: new Map(),
    archivedFilter: 'default',
    query: '',
    contentMatches: new Set(),
    onArchived: archived,
    renderRenameDialog: (target, close) => (
      <section role="dialog" aria-label="Rename fixture">
        <span>{target.title}</span>
        <button
          onClick={() => {
            void rename(target.sessionId, 'Renamed')
            close()
          }}
        >
          Save rename
        </button>
        <button onClick={close}>Close rename</button>
      </section>
    ),
  }
  return {
    ...owned,
    props,
    open,
    view,
    engage,
    acknowledge,
    reportWaiting,
    archive,
    stopAndArchive,
    unarchive,
    pin,
    unpin,
    rename,
    archived,
    rememberMenu,
    context,
    factory,
  }
}
function listedIds() {
  return screen.queryAllByRole('treeitem').map((element) => element.getAttribute('data-session-id'))
}
function getRow(id: string) {
  const element = screen.getAllByRole('treeitem').find((item) => item.getAttribute('data-session-id') === id)
  if (!element) throw new Error(`Missing owned row ${id}`)
  return element
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
afterEach(() => {
  cleanup()
  clearRememberedSessionTitles()
  vi.restoreAllMocks()
})

describe('owned flat snapshot and attention ordering', () => {
  it('refreshes the visible completion marker, attention order and counts after a suspended mobile read', async () => {
    vi.useFakeTimers()
    const hung = deferred<Response>()
    const answer = (state: string) => new Response(JSON.stringify({ states: [{ sessionId: 'a', state }] }))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(answer('idle'))
      .mockImplementationOnce(() => hung.promise)
      .mockResolvedValueOnce(answer('unviewed'))
    const visibility = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState }
    visibility.visibilityState = 'visible'
    const states = createTaskStateController({
      url: () => 'https://example.test/dev-kit/api/session-organization/states',
      fetch: fetcher,
      document: visibility,
    })
    const h = harness([row('b', { updatedAt: 100 }), row('a')])
    const counts = vi.fn()
    function ConnectedList() {
      const snapshot = React.useSyncExternalStore(states.subscribe, states.getSnapshot, states.getSnapshot)
      React.useEffect(() => states.retain().dispose, [])
      return <FlatSessions {...h.props} states={states} taskStates={snapshot.states} onCountsChange={counts} />
    }
    try {
      const view = render(<ConnectedList />)
      await act(async () => {
        for (let i = 0; i < 30; i++) await Promise.resolve()
      })
      expect(listedIds()).toEqual(['b', 'a'])
      expect(counts).toHaveBeenLastCalledWith({ attention: 0, running: 0, total: 2 })
      await act(() => vi.advanceTimersByTimeAsync(5000))
      act(() => {
        visibility.visibilityState = 'hidden'
        visibility.dispatchEvent(new Event('visibilitychange'))
      })
      expect(fetcher.mock.calls[1]![1]!.signal!.aborted).toBe(true)
      await act(async () => {
        visibility.visibilityState = 'visible'
        visibility.dispatchEvent(new Event('visibilitychange'))
        for (let i = 0; i < 30; i++) await Promise.resolve()
      })
      expect(getRow('a').getAttribute('aria-label')).toContain(ORGANIZATION_COPY.en.unviewedState)
      expect(listedIds()).toEqual(['a', 'b'])
      expect(counts).toHaveBeenLastCalledWith({ attention: 1, running: 0, total: 2 })
      await act(async () => {
        hung.resolve(answer('idle'))
        for (let i = 0; i < 30; i++) await Promise.resolve()
      })
      expect(getRow('a').getAttribute('aria-label')).toContain(ORGANIZATION_COPY.en.unviewedState)
      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      states.dispose()
      vi.useRealTimers()
    }
  })

  it('caches snapshot identity, scopes notifications and releases every subscription', () => {
    const owned = controller({ a: ready(snapshot('a')), b: ready(snapshot('b')) })
    const source = organizationScopes(owned.c, ['a', 'b']),
      notify = vi.fn()
    const first = source.getSnapshot(),
      stop = source.subscribe(notify)
    expect(source.getSnapshot()).toBe(first)
    const next = ready(snapshot('b', [['cat', 'New category']]))
    owned.publish('elsewhere', ready(snapshot('elsewhere')))
    expect(notify).not.toHaveBeenCalled()
    owned.publish('b', next)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot()).not.toBe(first)
    expect(source.getSnapshot().get('a')).toBe(first.get('a'))
    expect(source.getSnapshot().get('b')).toBe(next)
    const current = source.getSnapshot()
    expect(source.getSnapshot()).toBe(current)
    stop()
    owned.publish('a', ready(snapshot('a')))
    expect(notify).toHaveBeenCalledTimes(1)
    expect(owned.unsubscribe.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
    expect(owned.c.retain).not.toHaveBeenCalled()
    const empty = organizationScopes(owned.c, [])
    expect(empty.getSnapshot()).toBe(empty.getSnapshot())
    expect(empty.getSnapshot().size).toBe(0)
  })

  it('uses live waiting/running/unread facts and rejects stale durable working markers', () => {
    const states = new Map<string, SessionTaskState>([
      ['stale-wait', 'waiting'],
      ['stale-run', 'running'],
      ['viewed', 'unacknowledged'],
    ])
    expect(taskStateOf(row('pending', { status: 'pending', runningSubagents: 2 }), states)).toBe('waiting')
    expect(taskStateOf(row('child', { runningSubagents: 1 }), states)).toBe('running')
    expect(taskStateOf(row('unread', { status: 'unread' }), states)).toBe('unviewed')
    expect(taskStateOf(row('viewed'), states)).toBe('unacknowledged')
    expect(taskStateOf(row('stale-wait'), states)).toBe('idle')
    expect(taskStateOf(row('stale-run'), states)).toBe('idle')
    const items = [
      row('idle', { pinned: true, updatedAt: 99 }),
      row('run', { status: 'running' }),
      row('viewed'),
      row('unread', { status: 'unread', pinned: true }),
      row('wait', { status: 'pending' }),
    ]
    // The state tier leads, so a pinned idle Session never outranks one waiting for the user.
    expect(items.sort((a, b) => attentionOrder(a, b, states)).map((item) => item.summary.id)).toEqual([
      'wait',
      'unread',
      'viewed',
      'run',
      'idle',
    ])
    const ties = [
      row('b', { updatedAt: 5 }),
      row('a', { updatedAt: 5 }),
      row('new', { updatedAt: 9 }),
      row('pin', { pinned: true }),
    ]
    expect(ties.sort((a, b) => attentionOrder(a, b, states)).map((item) => item.summary.id)).toEqual([
      'pin',
      'new',
      'a',
      'b',
    ])
  })
})

describe('global attention counters', () => {
  it.each([45, 55])(
    'counts all %i eligible roots before search and preview slicing, independent of sort/expansion',
    (total) => {
      const rows = Array.from({ length: total }, (_, index) =>
        row(String(index), {
          status: index === 0 ? 'pending' : index === 1 ? 'unread' : index === 3 ? 'running' : 'idle',
          runningSubagents: index === 4 ? 2 : 0,
        }),
      )
      const h = harness(rows, [
        { id: 'first', sessionIds: rows.filter((_, index) => index % 2 === 0).map((item) => item.summary.id) },
        {
          id: 'second',
          sessionIds: [...rows.filter((_, index) => index % 2 === 1).map((item) => item.summary.id), '0'],
        },
      ])
      const taskStates = new Map<string, SessionTaskState>([
        ['2', 'unacknowledged'],
        ['3', 'unviewed'],
        ['4', 'unacknowledged'],
        ['5', 'running'],
        ['6', 'waiting'],
      ])
      const report = vi.fn()
      const props = { ...h.props, attentionFirst: true, taskStates, onCountsChange: report }
      const view = render(<FlatSessions {...props} />)
      const expected = { attention: 3, running: 2, total }
      expect(report).toHaveBeenLastCalledWith(expected)
      expect(listedIds()).toHaveLength(20)
      fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: total - 20 }) }))
      expect(listedIds()).toHaveLength(30)
      expect(report).toHaveBeenLastCalledWith(expected)
      view.rerender(<FlatSessions {...props} sort="manual" />)
      expect(listedIds()).toHaveLength(20)
      expect(report).toHaveBeenLastCalledWith(expected)
      view.rerender(<FlatSessions {...props} sort="recent" query="no matching title" />)
      expect(listedIds()).toHaveLength(0)
      expect(report).toHaveBeenLastCalledWith(expected)
    },
  )

  it('uses the same qualified root/filed-blank and archive roster for every global count', () => {
    const h = harness(
      [
        row('waiting', { status: 'pending' }),
        row('unseen', { status: 'unread' }),
        row('seen'),
        row('main', { status: 'running' }),
        row('child-active', { runningSubagents: 1 }),
        row('stale-waiting'),
        row('stale-running'),
        row('filed-blank', { blank: true, status: 'pending' }),
        row('unknown-category'),
        row('ordinary-blank', { blank: true }),
        row('addressed-child', { subagent: true, status: 'pending' }),
        row('archived', { archived: true, status: 'pending' }),
      ],
      undefined,
      {
        ws: ready(
          snapshot(
            'ws',
            [['cat', 'Category']],
            [
              ['filed-blank', 'cat'],
              ['unknown-category', 'missing'],
            ],
          ),
        ),
      },
    )
    const report = vi.fn()
    const taskStates = new Map<string, SessionTaskState>([
      ['seen', 'unacknowledged'],
      ['stale-waiting', 'waiting'],
      ['stale-running', 'running'],
    ])
    const props = { ...h.props, attentionFirst: true, taskStates, onCountsChange: report }
    const view = render(<FlatSessions {...props} />)
    expect(report).toHaveBeenLastCalledWith({ attention: 4, running: 2, total: 9 })
    view.rerender(<FlatSessions {...props} archivedFilter="show" />)
    expect(report).toHaveBeenLastCalledWith({ attention: 5, running: 2, total: 10 })
    view.rerender(<FlatSessions {...props} archivedFilter="only" query="no match" />)
    expect(listedIds()).toHaveLength(0)
    expect(report).toHaveBeenLastCalledWith({ attention: 1, running: 0, total: 1 })
    view.rerender(<FlatSessions {...props} archivedFilter="default" />)
    expect(report).toHaveBeenLastCalledWith({ attention: 4, running: 2, total: 9 })
  })

  it('keeps opened/seen completions in attention and reduces only attention after acknowledgement', async () => {
    const h = harness([row('done'), row('idle')]),
      report = vi.fn()
    const props = { ...h.props, attentionFirst: true, onCountsChange: report }
    const view = render(<FlatSessions {...props} taskStates={new Map([['done', 'unviewed']])} />)
    expect(report).toHaveBeenLastCalledWith({ attention: 1, running: 0, total: 2 })
    fireEvent.click(getRow('done'))
    expect(h.view).toHaveBeenCalledWith('done')
    view.rerender(<FlatSessions {...props} taskStates={new Map([['done', 'unacknowledged']])} />)
    expect(report).toHaveBeenLastCalledWith({ attention: 1, running: 0, total: 2 })
    await act(async () =>
      fireEvent.click(within(getRow('done')).getByRole('button', { name: 'Mark Session done done' })),
    )
    expect(h.acknowledge).toHaveBeenCalledWith('done')
    view.rerender(<FlatSessions {...props} taskStates={new Map([['done', 'idle']])} />)
    expect(report).toHaveBeenLastCalledWith({ attention: 0, running: 0, total: 2 })
    expect(listedIds()).toHaveLength(2)
  })

  it('publishes nothing from inactive or not-ready rosters instead of overwriting previous counts with zero', () => {
    const h = harness([row('waiting', { status: 'pending' })]),
      report = vi.fn()
    const props = { ...h.props, attentionFirst: true, onCountsChange: report }
    const view = render(<FlatSessions {...props} enabled={false} />)
    expect(report).not.toHaveBeenCalled()
    view.rerender(<FlatSessions {...props} countsReady={false} />)
    expect(report).not.toHaveBeenCalled()
    view.rerender(<FlatSessions {...props} />)
    expect(report).toHaveBeenLastCalledWith({ attention: 1, running: 0, total: 1 })
    const previousCalls = report.mock.calls.length
    view.rerender(<FlatSessions {...props} countsReady={false} rows={new Map()} />)
    expect(report).toHaveBeenCalledTimes(previousCalls)
    view.rerender(<FlatSessions {...props} enabled={false} rows={new Map()} />)
    expect(report).toHaveBeenCalledTimes(previousCalls)
  })
})

describe('flat attention rows and shared row mechanics', () => {
  it('switches state, manual and recent order while every mode keeps the state tier first', () => {
    const h = harness(
      [
        row('a', { updatedAt: 1 }),
        row('b', { updatedAt: 9 }),
        row('c', { status: 'pending', updatedAt: 9 }),
        row('d', { pinned: true, updatedAt: 9 }),
        row('aa', { updatedAt: 9 }),
        row('f', { pinned: true, updatedAt: 2 }),
      ],
      [
        { id: 'first', sessionIds: ['a', 'b', 'c'] },
        { id: 'second', sessionIds: ['d', 'aa', 'f'] },
      ],
      {
        first: ready({ ...snapshot('first'), sessionOrder: ['b', 'a'] }),
        second: ready({ ...snapshot('second'), sessionOrder: ['aa', 'd'] }),
      },
    )
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toEqual(['c', 'd', 'f', 'aa', 'b', 'a'])
    const original = getRow('b')
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="manual" />)
    // `c` is waiting, so no pinned idle row may lead it: pins order inside the idle tier.
    expect(listedIds()).toEqual(['c', 'd', 'f', 'b', 'a', 'aa'])
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="recent" />)
    expect(listedIds()).toEqual(['c', 'd', 'f', 'b', 'aa', 'a'])
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="state" />)
    expect(listedIds()).toEqual(['c', 'd', 'f', 'aa', 'b', 'a'])
    expect(getRow('b')).toBe(original)
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('keeps all uncategorized roots as compact single-line rows and adds the tall-row class only for valid categories', () => {
    const h = harness([row('filed'), row('plain'), row('unknown')], undefined, {
      ws: ready(
        snapshot(
          'ws',
          [['cat', 'Real category']],
          [
            ['filed', 'cat'],
            ['unknown', 'removed-category'],
          ],
        ),
      ),
    })
    render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toEqual(['filed', 'plain', 'unknown'])
    expect(getRow('filed').classList.contains(rowCss.withCategory)).toBe(true)
    expect(getRow('filed').querySelector('[data-session-category]')?.textContent).toBe('Real category')
    for (const id of ['plain', 'unknown']) {
      expect(getRow(id).classList.contains(rowCss.sessionRow)).toBe(true)
      expect(getRow(id).classList.contains(rowCss.withCategory)).toBe(false)
      expect(getRow(id).querySelector('[data-session-category]')).toBeNull()
      expect(getRow(id).getAttribute('aria-description')).toBeNull()
    }
    expect(document.querySelectorAll('[data-session-category]')).toHaveLength(1)
    expect(screen.queryByText(translate('uncategorized'))).toBeNull()
  })

  it('resets expanded previews for explicit sort and archive-filter changes but never exceeds the filtered total', () => {
    const h = harness(Array.from({ length: 50 }, (_, index) => row(String(index), { archived: index >= 45 })))
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 25 }) }))
    expect(listedIds()).toHaveLength(30)
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="manual" />)
    expect(listedIds()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 25 }) }))
    expect(listedIds()).toHaveLength(30)
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="recent" archivedFilter="show" />)
    expect(listedIds()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 30 }) }))
    expect(listedIds()).toHaveLength(30)
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="recent" archivedFilter="only" />)
    expect(listedIds()).toHaveLength(5)
    expect(screen.queryByRole('button', { name: /Show .* more sessions/ })).toBeNull()
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="recent" archivedFilter="default" />)
    expect(listedIds()).toHaveLength(20)
    expect(screen.getByRole('button', { name: translate('showMore', { n: 25 }) })).toBeTruthy()
  })

  it('sorts all eligible roots including running, idle and filed blanks, while retaining native archive/child rules', () => {
    const h = harness(
      [
        row('waiting', { status: 'pending' }),
        row('unseen', { status: 'unread' }),
        row('seen'),
        row('running', { status: 'running', pinned: true }),
        row('child-running', { runningSubagents: 1, status: 'unread' }),
        row('idle', { pinned: true }),
        row('stale-waiting'),
        row('archived-waiting', { archived: true, status: 'pending' }),
        row('archived-unseen', { archived: true, status: 'unread' }),
        row('addressed-child', { subagent: true, status: 'pending' }),
        row('filed-blank', { blank: true, status: 'pending' }),
      ],
      undefined,
      { ws: ready(snapshot('ws', [['cat', 'Category']], [['filed-blank', 'cat']])) },
    )
    const taskStates = new Map<string, SessionTaskState>([
      ['seen', 'unacknowledged'],
      ['stale-waiting', 'waiting'],
      ['running', 'unviewed'],
    ])
    const view = render(<FlatSessions {...h.props} attentionFirst taskStates={taskStates} />)
    // Tiers lead; a pin only orders inside its tier, completions share one and identity breaks ties.
    expect(listedIds()).toEqual([
      'filed-blank',
      'waiting',
      'seen',
      'unseen',
      'running',
      'child-running',
      'idle',
      'stale-waiting',
    ])
    expect(h.c.mutate).not.toHaveBeenCalled()
    expect(screen.queryByText('Session archived-waiting')).toBeNull()
    expect(screen.queryByText('Session addressed-child')).toBeNull()
    view.rerender(<FlatSessions {...h.props} attentionFirst archivedFilter="show" taskStates={taskStates} />)
    expect(listedIds()).toContain('archived-waiting')
    expect(listedIds()).toContain('archived-unseen')
    view.rerender(<FlatSessions {...h.props} attentionFirst archivedFilter="only" taskStates={taskStates} />)
    expect(listedIds()).toEqual(['archived-waiting', 'archived-unseen'])
  })

  it('keeps acknowledged completions visible as idle rows rather than filtering them out', async () => {
    const h = harness([row('done')]),
      taskStates = new Map<string, SessionTaskState>([['done', 'unviewed']])
    const view = render(<FlatSessions {...h.props} attentionFirst taskStates={taskStates} />)
    const original = getRow('done')
    fireEvent.click(original)
    expect(h.view).toHaveBeenCalledWith('done')
    taskStates.set('done', 'unacknowledged')
    view.rerender(<FlatSessions {...h.props} attentionFirst taskStates={new Map(taskStates)} />)
    expect(getRow('done')).toBe(original)
    await act(async () => fireEvent.click(within(original).getByRole('button', { name: 'Mark Session done done' })))
    expect(h.acknowledge).toHaveBeenCalledWith('done')
    taskStates.set('done', 'idle')
    view.rerender(<FlatSessions {...h.props} attentionFirst taskStates={new Map(taskStates)} />)
    expect(listedIds()).toEqual(['done'])
    expect(getRow('done')).toBe(original)
    expect(within(original).queryByRole('button', { name: 'Mark Session done done' })).toBeNull()
    expect(screen.queryByText(translate('emptySessions'))).toBeNull()
  })

  it('keeps idle content hits and cleared waiting rows, using the normal empty state only when no roots remain', () => {
    const h = harness([row('waiting', { status: 'pending' }), row('idle')])
    const view = render(
      <FlatSessions {...h.props} attentionFirst query="needle" contentMatches={new Set(['waiting', 'idle'])} />,
    )
    expect(listedIds()).toEqual(['waiting', 'idle'])
    view.rerender(
      <FlatSessions
        {...h.props}
        attentionFirst
        rows={
          new Map([
            ['waiting', row('waiting')],
            ['idle', row('idle')],
          ])
        }
      />,
    )
    expect(listedIds()).toEqual(['idle', 'waiting'])
    expect(screen.queryByText(translate('emptySessions'))).toBeNull()
    view.rerender(<FlatSessions {...h.props} attentionFirst rows={new Map()} />)
    expect(screen.getByText(translate('emptySessions'))).toBeTruthy()
    view.rerender(<FlatSessions {...h.props} attentionFirst query="missing" />)
    expect(screen.getByText(translate('noMatch'))).toBeTruthy()
  })

  it('interleaves attention across workspace/category boundaries, with category alone on the second line', () => {
    const scopes = [
      { id: 'first-workspace', sessionIds: ['idle-pin', 'waiting', 'reminder'] },
      { id: 'second-workspace', sessionIds: ['running', 'waiting-pin', 'unread-pin'] },
    ]
    const h = harness(
      [
        row('idle-pin', { pinned: true, updatedAt: 100 }),
        row('waiting', { status: 'pending', pendingKind: 'approval' }),
        row('reminder'),
        row('running', { status: 'running' }),
        row('waiting-pin', { status: 'pending', pinned: true }),
        row('unread-pin', { status: 'unread', pinned: true }),
      ],
      scopes,
      {
        'first-workspace': ready(
          snapshot(
            'first-workspace',
            [['red', 'Red category']],
            [
              ['waiting', 'red'],
              ['idle-pin', 'red'],
            ],
          ),
        ),
        'second-workspace': ready(
          snapshot(
            'second-workspace',
            [['blue', 'Blue category']],
            [
              ['waiting-pin', 'blue'],
              ['running', 'blue'],
            ],
          ),
        ),
      },
    )
    render(<FlatSessions {...h.props} attentionFirst taskStates={new Map([['reminder', 'unacknowledged']])} />)
    expect(listedIds()).toEqual(['waiting-pin', 'waiting', 'unread-pin', 'reminder', 'running', 'idle-pin'])
    expect(getRow('waiting').querySelector('[data-session-category]')?.textContent).toBe('Red category')
    expect(getRow('waiting-pin').querySelector('[data-session-category]')?.textContent).toBe('Blue category')
    expect(getRow('reminder').querySelector('[data-session-category]')).toBeNull()
    expect(screen.getByRole('tree').textContent).not.toMatch(
      /first-workspace|second-workspace|Workspace display fallback|\/workspace\/path/,
    )
    expect(getRow('waiting').getAttribute('draggable')).toBe('false')
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it.each([35, 45])(
    'shows the first 20 of %i roots and reveals ten per click without automatic status expansion',
    (total) => {
      const rows = Array.from({ length: total }, (_, index) =>
        row(String(index).padStart(2, '0'), { title: `Search row ${index}`, updatedAt: index, status: 'pending' }),
      )
      const h = harness(rows)
      render(<FlatSessions {...h.props} attentionFirst />)
      let visible = 20
      expect(listedIds()).toEqual(
        rows
          .slice()
          .reverse()
          .slice(0, visible)
          .map((item) => item.summary.id),
      )
      while (visible < total) {
        const remaining = total - visible
        const more = screen.getByRole('button', { name: translate('showMore', { n: remaining }) })
        fireEvent.click(more)
        visible = Math.min(visible + 10, total)
        expect(listedIds()).toEqual(
          rows
            .slice()
            .reverse()
            .slice(0, visible)
            .map((item) => item.summary.id),
        )
        expect(new Set(listedIds()).size).toBe(visible)
        expect(listedIds().length).toBeLessThanOrEqual(total)
      }
      expect(screen.queryByRole('button', { name: /Show .* more sessions/ })).toBeNull()
    },
  )

  it.each([0, 1, 20])('never renders an overflow button for %i eligible roots', (total) => {
    const h = harness(Array.from({ length: total }, (_, index) => row(String(index))))
    render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toHaveLength(total)
    expect(screen.queryByRole('button', { name: /Show .* more sessions/ })).toBeNull()
    if (total === 0) expect(screen.getByText(translate('emptySessions'))).toBeTruthy()
  })

  it('preserves expanded limits through status/category updates and resets to 20 when query changes', () => {
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { title: `Search row ${index}`, updatedAt: index }),
    )
    const assignments = rows.map((item) => [item.summary.id, 'cat'] as const)
    const h = harness(rows, undefined, { ws: ready(snapshot('ws', [['cat', 'Before']], assignments)) })
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toHaveLength(20)
    const pendingRows = new Map(rows.map((item) => [item.summary.id, { ...item, status: 'pending' as const }]))
    view.rerender(<FlatSessions {...h.props} attentionFirst rows={pendingRows} />)
    expect(listedIds()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 25 }) }))
    expect(listedIds()).toHaveLength(30)
    act(() => h.publish('ws', ready(snapshot('ws', [['cat', 'After']], assignments))))
    expect(listedIds()).toHaveLength(30)
    expect(getRow('44').querySelector('[data-session-category]')?.textContent).toBe('After')
    view.rerender(<FlatSessions {...h.props} attentionFirst taskStates={new Map([['00', 'unviewed']])} />)
    expect(listedIds()).toHaveLength(30)
    expect(listedIds()[0]).toBe('00')
    expect(screen.getByRole('button', { name: translate('showMore', { n: 15 }) })).toBeTruthy()
    view.rerender(<FlatSessions {...h.props} attentionFirst query="Search" />)
    expect(listedIds()).toHaveLength(20)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 25 }) }))
    expect(listedIds()).toHaveLength(30)
    view.rerender(<FlatSessions {...h.props} attentionFirst query="SEARCH" />)
    expect(listedIds()).toHaveLength(20)
    expect(screen.getByRole('button', { name: translate('showMore', { n: 25 }) })).toBeTruthy()
  })

  it('keeps the Session the main view holds in the list and reveals it once', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    // Idle rows sort by newest update first, so "00" is the last row of a list that previews
    // the first twenty — exactly the row a reload used to hide.
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { updatedAt: index, selected: index === 0 }),
    )
    const assignments = rows.map((item) => [item.summary.id, 'cat'] as const)
    const h = harness(rows, undefined, { ws: ready(snapshot('ws', [['cat', 'Category']], assignments)) })
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    // The row the main view is on is present without a "Show more" press, and nothing moved:
    // the Session keeps its own place in the order.
    expect(listedIds()).toHaveLength(45)
    expect(listedIds()[44]).toBe('00')
    expect(scroll).toHaveBeenCalledTimes(1)
    view.rerender(<FlatSessions {...h.props} attentionFirst />)
    // A repaint is not a new reveal: the reader owns the list's position from here on.
    expect(scroll).toHaveBeenCalledTimes(1)
  })

  it('expands past the Session the main view holds instead of stalling on the floor', () => {
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    // Idle rows read newest first, so the row with `updatedAt` 14 is the thirty-first of 45:
    // the floor opens the list to 31 rows and the overflow action names the other 14. A press
    // that counted from the stored 20 would add ten rows nobody sees and leave the count at 14.
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { updatedAt: index, selected: index === 14 }),
    )
    const assignments = rows.map((item) => [item.summary.id, 'cat'] as const)
    const h = harness(rows, undefined, { ws: ready(snapshot('ws', [['cat', 'Category']], assignments)) })
    render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toHaveLength(31)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 14 }) }))
    expect(listedIds()).toHaveLength(41)
    fireEvent.click(screen.getByRole('button', { name: translate('showMore', { n: 4 }) }))
    expect(listedIds()).toHaveLength(45)
    expect(screen.queryByRole('button', { name: /Show .* more sessions/ })).toBeNull()
  })

  it('keeps the Session the main view holds whichever scope lists it', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    // Two Workspaces in one flat list: the Session in front belongs to the second one and
    // still sorts last overall, because every scope contributes to the same ordering.
    const mine = Array.from({ length: 30 }, (_, index) =>
      row(`m${String(index).padStart(2, '0')}`, { updatedAt: index + 1 }),
    )
    // Idle rows read newest first, so the oldest update is the last row of the union.
    const other = [row('o1', { updatedAt: 3 }), row('o2', { updatedAt: 0, selected: true })]
    const h = harness(
      [...mine, ...other],
      [
        { id: 'ws', sessionIds: mine.map((item) => item.summary.id) },
        { id: 'foreign', sessionIds: other.map((item) => item.summary.id) },
      ],
      { ws: ready(snapshot('ws')), foreign: ready(snapshot('foreign')) },
    )
    render(<FlatSessions {...h.props} attentionFirst />)
    expect(listedIds()).toHaveLength(32)
    expect(listedIds()[31]).toBe('o2')
    expect(scroll).toHaveBeenCalledTimes(1)
  })

  it('does not move a list the connection cannot act on', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const rows = Array.from({ length: 45 }, (_, index) => row(String(index).padStart(2, '0'), { updatedAt: index }))
    const h = harness(rows)
    render(<FlatSessions {...h.props} attentionFirst enabled={false} />)
    // A read-only or hidden seat has no reader to keep in place; moving it would also move a
    // list nothing can act on.
    expect(scroll).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: translate('showMore', { n: 25 }) }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('reveals again when the main view moves to another Session', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { updatedAt: index, selected: index === 0 }),
    )
    const h = harness(rows)
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    expect(scroll).toHaveBeenCalledTimes(1)
    // A reveal is a minimal scroll, never a jump that hides the rows around it.
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' })
    // "20" sits inside the plain preview, so the floor is not what shows it: the reveal is.
    const moved = rows.map((item) => ({
      ...item,
      summary: { ...item.summary, retainedBy: item.summary.id === '20' ? { mainView: 1 } : {} },
    }))
    view.rerender(
      <FlatSessions {...h.props} rows={new Map(moved.map((item) => [item.summary.id, item]))} attentionFirst />,
    )
    expect(scroll).toHaveBeenCalledTimes(2)
  })

  it('leaves the list where the reader searched it', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { updatedAt: index, selected: index === 0 }),
    )
    const h = harness(rows)
    const view = render(<FlatSessions {...h.props} attentionFirst query="nothing-matches" />)
    // The Session in front is not in the reader's results, so there is nothing to reveal: a
    // search is the list they asked for, not one this view should correct.
    expect(listedIds()).toEqual([])
    expect(scroll).not.toHaveBeenCalled()
    view.rerender(<FlatSessions {...h.props} attentionFirst />)
    // Leaving the search does not yank a list the reader had already been shown.
    expect(scroll).not.toHaveBeenCalled()
  })

  it('recomputes the floor when the order changes', () => {
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const rows = Array.from({ length: 45 }, (_, index) =>
      row(String(index).padStart(2, '0'), { updatedAt: index, selected: index === 0 }),
    )
    const h = harness(rows)
    const view = render(<FlatSessions {...h.props} attentionFirst />)
    // Newest first puts "00" last, so the floor opens the whole list.
    expect(listedIds()).toHaveLength(45)
    // Membership order puts it first: the floor shrinks back to the plain preview instead of
    // keeping the position the other order needed.
    view.rerender(<FlatSessions {...h.props} attentionFirst sort="manual" />)
    expect(listedIds()).toHaveLength(20)
    expect(listedIds()[0]).toBe('00')
  })

  it('says nothing about a seat that already has rows', () => {
    const h = harness([row('a')])
    render(<FlatSessions {...h.props} attentionFirst emptyState="loading" />)
    // The loading copy is for an empty list still waiting; rows already delivered are the answer.
    expect(screen.queryByText(translate('loadingSessions'))).toBeNull()
    expect(listedIds()).toEqual(['a'])
  })

  it('deduplicates membership and hides missing, addressed-child and ordinary blank rows', () => {
    const h = harness(
      [
        row('a'),
        row('child', { subagent: true }),
        row('blank', { blank: true }),
        row('filed', { blank: true, title: '' }),
        row('archived', { archived: true }),
      ],
      [
        { id: 'ws', sessionIds: ['a', 'a', 'missing', 'child', 'blank', 'filed', 'archived'] },
        { id: 'second', sessionIds: ['a'] },
      ],
      {
        ws: ready(snapshot('ws', [['cat', 'Filed category']], [['filed', 'cat']])),
        second: ready(snapshot('second', [['cat', 'Other category']], [['a', 'cat']])),
      },
    )
    render(<FlatSessions {...h.props} />)
    expect(listedIds()).toEqual(['a', 'filed'])
    expect(getRow('filed').textContent).toContain('New session')
    expect(getRow('filed').querySelector('[data-session-category]')?.textContent).toBe('Filed category')
    expect(getRow('a').querySelector('[data-session-category]')).toBeNull()
  })

  it('applies archive visibility and merges case-insensitive title matches with content-hit ids', () => {
    const h = harness([
      row('title', { title: 'Needle title' }),
      row('content', { title: 'Other title' }),
      row('old', { title: 'Needle archive', archived: true }),
    ])
    const view = render(<FlatSessions {...h.props} query="  NEEDLE  " contentMatches={new Set(['content'])} />)
    expect(listedIds()).toEqual(['content', 'title'])
    view.rerender(
      <FlatSessions {...h.props} archivedFilter="show" query="needle" contentMatches={new Set(['content'])} />,
    )
    expect(listedIds()).toEqual(['content', 'old', 'title'])
    view.rerender(<FlatSessions {...h.props} archivedFilter="only" />)
    expect(listedIds()).toEqual(['old'])
    view.rerender(<FlatSessions {...h.props} query="no match" />)
    expect(listedIds()).toEqual([])
    expect(screen.getByText(translate('noMatch'))).toBeTruthy()
  })

  it('updates category snapshots without remounting rows or acquiring a second lease', () => {
    const h = harness([row('a', { status: 'pending' })], undefined, {
      ws: ready(snapshot('ws', [['cat', 'Before']], [['a', 'cat']])),
    })
    render(<FlatSessions {...h.props} attentionFirst />)
    const previous = getRow('a')
    expect(previous.querySelector('[data-session-category]')?.textContent).toBe('Before')
    act(() => h.publish('ws', ready(snapshot('ws', [['cat', 'After']], [['a', 'cat']]))))
    expect(getRow('a')).toBe(previous)
    expect(getRow('a').querySelector('[data-session-category]')?.textContent).toBe('After')
    act(() => h.publish('ws', ready(snapshot('ws', [], [['a', 'cat']]))))
    expect(getRow('a').querySelector('[data-session-category]')).toBeNull()
    expect(h.c.retain).toHaveBeenCalledTimes(1)
  })

  it('keeps rows usable while category metadata loads or is unavailable', () => {
    const h = harness(
      [row('a'), row('b')],
      [
        { id: 'ws', sessionIds: ['a'] },
        { id: 'other', sessionIds: ['b'] },
      ],
      {
        ws: { status: 'loading', pending: false },
        other: { status: 'unavailable', pending: false },
      },
    )
    render(<FlatSessions {...h.props} />)
    expect(listedIds()).toEqual(['a', 'b'])
    expect(getRow('a').querySelector('[data-session-category]')).toBeNull()
    expect(getRow('b').querySelector('[data-session-category]')).toBeNull()
    fireEvent.click(getRow('a'))
    expect(h.open).toHaveBeenCalledWith('a')
  })

  it('releases scoped leases on inactivity and roster changes, then cleans every subscription on unmount', () => {
    const h = harness([row('a')])
    const view = render(<FlatSessions {...h.props} />)
    expect(h.releases.map((lease) => lease.id)).toEqual(['ws'])
    view.rerender(<FlatSessions {...h.props} enabled={false} active={false} />)
    expect(h.releases[0]?.dispose).toHaveBeenCalledTimes(1)
    fireEvent.click(getRow('a'))
    expect(h.open).not.toHaveBeenCalled()
    view.rerender(<FlatSessions {...h.props} scopes={[{ id: 'other', sessionIds: ['a'] }]} />)
    expect(h.releases.map((lease) => lease.id)).toEqual(['ws', 'other'])
    view.unmount()
    expect(h.releases[1]?.dispose).toHaveBeenCalledTimes(1)
    expect([...h.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })

  it('uses shared native menu targets and keeps open/acknowledgement separate from category mutations', () => {
    const h = harness([row('a')])
    const view = render(<FlatSessions {...h.props} taskStates={new Map([['a', 'unviewed']])} />)
    const ownedRow = getRow('a'),
      target = { kind: 'session', value: { sessionId: 'a', displayTitle: 'Session a' } }
    fireEvent.contextMenu(ownedRow)
    expect(h.context).toHaveBeenCalledWith(target)
    expect(h.rememberMenu).toHaveBeenCalledWith(target)
    expect(h.factory).toHaveBeenCalledWith(
      'contextMenu.button',
      expect.objectContaining({ target, label: 'Session actions for Session a' }),
    )
    fireEvent.click(within(ownedRow).getByRole('button', { name: 'Session actions for Session a' }))
    expect(h.open).not.toHaveBeenCalled()
    fireEvent.click(within(ownedRow).getByRole('button', { name: 'Mark Session a done' }))
    expect(h.acknowledge).toHaveBeenCalledWith('a')
    expect(h.open).not.toHaveBeenCalled()
    fireEvent.keyDown(ownedRow, { key: 'Enter' })
    fireEvent.keyDown(ownedRow, { key: ' ' })
    expect(h.open.mock.calls).toEqual([['a'], ['a']])
    // Every open claims the Session (the controller is what decides a repeat claim needs no
    // request), and the reminder settles once, so the second open has nothing left to write.
    expect(h.engage.mock.calls).toEqual([['a'], ['a']])
    expect(h.view.mock.calls).toEqual([['a']])
    fireEvent.keyDown(ownedRow, { key: 'Enter', altKey: true })
    fireEvent.keyDown(ownedRow, { key: 'ArrowRight', altKey: true })
    expect(h.open).toHaveBeenCalledTimes(2)
    expect(h.c.mutate).not.toHaveBeenCalled()
    view.rerender(
      <FlatSessions
        {...h.props}
        taskStates={new Map([['a', 'unviewed']])}
        rows={new Map([['a', row('a', { selected: true })]])}
      />,
    )
    // The row the main view holds is marked as current, and it keeps its reminder: holding
    // a Session is not reading it, so only the Host's own record can drop the solid dot.
    expect(getRow('a').getAttribute('aria-selected')).toBe('true')
    expect(getRow('a').getAttribute('aria-label')).toContain('Completed, not viewed')
    view.rerender(
      <FlatSessions
        {...h.props}
        taskStates={new Map([['a', 'unacknowledged']])}
        rows={new Map([['a', row('a', { selected: true })]])}
      />,
    )
    expect(getRow('a').getAttribute('aria-label')).toContain('Needs confirmation')
  })

  it('preserves public pin/unpin callbacks and reports a rejected pin without opening the row', async () => {
    const h = harness([row('a')]),
      view = render(<FlatSessions {...h.props} />)
    fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Pin session Session a' }))
    expect(h.pin).toHaveBeenCalledWith('a')
    view.rerender(<FlatSessions {...h.props} rows={new Map([['a', row('a', { pinned: true })]])} />)
    fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Unpin session Session a' }))
    expect(h.unpin).toHaveBeenCalledWith('a')
    h.unpin.mockRejectedValueOnce(new Error('refused'))
    await act(async () => fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Unpin session Session a' })))
    expect(screen.getByRole('status').textContent).toBe(translate('pinFailed'))
    expect(h.open).not.toHaveBeenCalled()
  })

  it('opens only the owned rename dialog and drops it when the seat becomes inactive', () => {
    const h = harness([row('a')]),
      view = render(<FlatSessions {...h.props} />)
    const title = within(getRow('a')).getByText('Session a')
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    expect(screen.getByRole('dialog', { name: 'Rename fixture' }).textContent).toContain('Session a')
    fireEvent.click(screen.getByRole('button', { name: 'Save rename' }))
    expect(h.rename).toHaveBeenCalledWith('a', 'Renamed')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    view.rerender(<FlatSessions {...h.props} enabled={false} active={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    view.rerender(<FlatSessions {...h.props} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.c.mutate).not.toHaveBeenCalled()
  })

  it('archives through the public callback and never opens an archived row before unarchive', async () => {
    const h = harness([row('a')]),
      view = render(<FlatSessions {...h.props} />)
    await act(async () =>
      fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Archive session Session a' })),
    )
    expect(h.archive).toHaveBeenCalledWith('a')
    expect(h.archived).toHaveBeenCalledWith('a', 'Session a')
    view.rerender(
      <FlatSessions {...h.props} archivedFilter="show" rows={new Map([['a', row('a', { archived: true })]])} />,
    )
    fireEvent.click(getRow('a'))
    fireEvent.keyDown(getRow('a'), { key: 'Enter' })
    expect(h.open).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe(translate('archivedNotOpenable'))
    fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Unarchive session Session a' }))
    expect(h.unarchive).toHaveBeenCalledWith('a')
  })

  it('asks before stop-and-archive, supports cancellation, and reports a failed confirmation', async () => {
    const h = harness([row('a')])
    h.archive.mockResolvedValue('busy')
    render(<FlatSessions {...h.props} />)
    await act(async () =>
      fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Archive session Session a' })),
    )
    expect(screen.getByRole('dialog').textContent).toContain(translate('archiveRunningTitle'))
    expect(h.stopAndArchive).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () =>
      fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Archive session Session a' })),
    )
    h.stopAndArchive.mockResolvedValue(false)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop and archive' })))
    expect(h.stopAndArchive).toHaveBeenCalledWith('a')
    expect(h.archived).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe(translate('archiveFailed'))
  })

  it('fences a late archive completion across inactive/reactivated seats', async () => {
    const h = harness([row('a')]),
      pending = deferred<'archived' | 'busy' | 'failed'>()
    h.archive.mockReturnValueOnce(pending.promise)
    const view = render(<FlatSessions {...h.props} />)
    fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Archive session Session a' }))
    view.rerender(<FlatSessions {...h.props} enabled={false} active={false} />)
    view.rerender(<FlatSessions {...h.props} />)
    await act(async () => pending.resolve('busy'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.archived).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    const completed = deferred<'archived' | 'busy' | 'failed'>()
    h.archive.mockReturnValueOnce(completed.promise)
    fireEvent.click(within(getRow('a')).getByRole('button', { name: 'Archive session Session a' }))
    view.unmount()
    await act(async () => completed.resolve('archived'))
    expect(h.archived).not.toHaveBeenCalled()
  })

  it('converges waiting reports from live facts and reports a viewed session when main selection moves', () => {
    const h = harness([row('a', { status: 'pending', selected: true }), row('b')]),
      view = render(<FlatSessions {...h.props} />)
    expect(h.reportWaiting).toHaveBeenCalledWith('a', true)
    view.rerender(
      <FlatSessions
        {...h.props}
        rows={
          new Map([
            ['a', row('a', { status: 'pending' })],
            ['b', row('b', { selected: true })],
          ])
        }
      />,
    )
    expect(h.reportWaiting).toHaveBeenCalledTimes(1)
    expect(h.view).toHaveBeenCalledWith('a')
    view.rerender(
      <FlatSessions
        {...h.props}
        rows={
          new Map([
            ['a', row('a')],
            ['b', row('b', { selected: true })],
          ])
        }
        taskStates={new Map([['a', 'waiting']])}
      />,
    )
    expect(h.reportWaiting).toHaveBeenLastCalledWith('a', false)
  })
})
