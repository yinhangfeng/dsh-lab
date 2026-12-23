// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { SessionStatusFacts as SessionStatus, SessionStatusSnapshot } from '../../src/client/session-status.ts'
import { CompletionButton, type CompletionButtonProps } from '../../src/client/organization/CompletionButton.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import {
  createTaskStateController,
  type TaskStateController,
  type TaskStateSnapshot,
} from '../../src/client/organization/task-state-controller.ts'
import type { SessionTaskState } from '../../src/session-organization/task-state-types.ts'
import css from '../../src/client/organization/completion-button.module.css'

// Fixtures use the actual public snapshot shapes: byId is a record, UI status
// is a Map, and archivedSessionIds is an array. No native Session facade exists.
type WorkspaceSnapshot = Parameters<Parameters<CompletionButtonProps['useWorkspaces']>[0]>[0]
const task = SessionId('task')
const other = SessionId('other')
const child = SessionId('child')
const grandchild = SessionId('grandchild')
const title = 'Task'
const label = 'Mark Task done'
const t: CompletionButtonProps['t'] = (key, params) => {
  let text = ORGANIZATION_COPY.en[key as OrganizationLocaleKey]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}
function observable<T>(initial: T) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const getSnapshot = () => snapshot
  const useSnapshot: SnapshotSelectorHook<T> = (select) => select(useSyncExternalStore(subscribe, getSnapshot))
  return {
    useSnapshot,
    getSnapshot,
    subscribe,
    listeners,
    set(next: T, notify = true) {
      snapshot = next
      if (notify) listeners.forEach((listener) => listener())
    },
  }
}
function sessionSnapshot(sessionId = task): SessionSnapshot {
  return {
    sessionId,
    pendingSubmissions: [],
    running: false,
    subagent: null,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    historyWasPartial: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    promptError: null,
    blank: false,
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
  }
}
function summary(id = task, durableTitle = title): SessionSummary {
  return {
    id,
    title: durableTitle,
    displayTitle: durableTitle,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: {},
  }
}
function status(patch: Partial<SessionStatus> = {}): SessionStatus {
  return { running: false, pendingInteraction: undefined, completionUnread: false, ...patch }
}
function taskStates(
  state: SessionTaskState | undefined = 'unacknowledged',
  readStatus: TaskStateSnapshot['status'] = 'ready',
) {
  const source = observable<TaskStateSnapshot>({
    status: readStatus,
    states: state === undefined ? new Map() : new Map([[task, state]]),
  })
  const release = vi.fn()
  const retain = vi.fn(() => ({ dispose: release }))
  const acknowledge = vi.fn<TaskStateController['acknowledge']>().mockResolvedValue(false)
  const controller: TaskStateController = {
    getSnapshot: source.getSnapshot,
    subscribe: source.subscribe,
    retain,
    refresh: vi.fn(),
    acknowledge,
    view: vi.fn().mockResolvedValue(true),
    engage: vi.fn().mockResolvedValue(true),
    reportWaiting: vi.fn().mockResolvedValue(true),
    dispose: vi.fn(),
  }
  return { ...source, controller, retain, release, acknowledge }
}
function fixture() {
  const session = observable(sessionSnapshot())
  const sessions = observable<SessionListState>({
    ids: [task, other],
    byId: { [task]: summary(), [other]: summary(other, 'Other') },
    phase: 'ready',
    projectionsBySession: {},
  })
  const statuses = observable<SessionStatusSnapshot>(
    new Map([
      [task, status()],
      [other, status()],
    ]),
  )
  const workspaces = observable<WorkspaceSnapshot>({
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
    state: 'idle',
    error: null,
  })
  const states = taskStates()
  const props: CompletionButtonProps = {
    sessionId: task,
    useSession: session.useSnapshot,
    useSessions: sessions.useSnapshot,
    useSessionStatus: statuses.useSnapshot,
    useWorkspaces: workspaces.useSnapshot,
    states: states.controller,
    t,
  }
  return { session, sessions, statuses, workspaces, states, props }
}
type Fixture = ReturnType<typeof fixture>
function updateStatus(f: Fixture, id: SessionId, patch: Partial<SessionStatus>) {
  const next = new Map(f.statuses.getSnapshot())
  next.set(id, status(patch))
  f.statuses.set(next)
}
/** Patch one summary; `title: undefined` drops the durable title the Host has not projected. */
function updateSummary(f: Fixture, patch: Partial<Omit<SessionSummary, 'title'>> & { title?: string | undefined }) {
  const current = f.sessions.getSnapshot()
  const { title: patchedTitle, ...rest } = patch
  const next = { ...current.byId[task]!, ...rest } as SessionSummary & { title?: string }
  // An absent key leaves the durable title alone; an explicit `undefined` drops it.
  if ('title' in patch) {
    if (patchedTitle === undefined) delete next.title
    else next.title = patchedTitle
  }
  f.sessions.set({ ...current, byId: { ...current.byId, [task]: next } })
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
function visibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value })
  document.dispatchEvent(new Event('visibilitychange'))
}
const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
beforeEach(() => {
  visibility('visible')
  // Real Tooltip uses layout observation; supply deterministic jsdom geometry,
  // not a replacement Button/Tooltip implementation.
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(element: Element) {
        const size = [{ inlineSize: 280, blockSize: 36 }]
        this.notify(
          [
            {
              target: element,
              borderBoxSize: size,
              contentBoxSize: size,
              devicePixelContentBoxSize: size,
              contentRect: new DOMRect(0, 0, 280, 36),
            },
          ],
          this,
        )
      }
      unobserve() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
  else Reflect.deleteProperty(document, 'visibilityState')
})

describe('composer completion authority and eligibility', () => {
  it.each(['unviewed', 'unacknowledged'] as const)(
    'shows only Host-ready %s with native unread already cleared',
    (state) => {
      const f = fixture()
      f.states.set({ status: 'ready', states: new Map([[task, state]]) })
      const view = render(<CompletionButton {...f.props} />)
      const button = screen.getByRole('button', { name: label })
      expect(button.classList.contains(css.button)).toBe(true)
      expect(
        button.querySelector('svg[data-icon="dsw-icon-check-circle-outline-regular"]')?.getAttribute('width'),
      ).toBe('16')
      expect(view.container.children).toHaveLength(1)
      expect(f.states.retain).toHaveBeenCalledOnce()
    },
  )

  it.each(['waiting', 'running', 'idle', undefined] as const)(
    'has no placeholder for Host state %s, even with native unread',
    (state) => {
      const f = fixture()
      f.states.set({ status: 'ready', states: state === undefined ? new Map() : new Map([[task, state]]) })
      updateStatus(f, task, { completionUnread: true })
      const view = render(<CompletionButton {...f.props} />)
      expect(view.container.innerHTML).toBe('')
      expect(f.states.retain).toHaveBeenCalledOnce()
    },
  )

  it.each(['idle', 'loading', 'failed'] as const)(
    'fails closed on a %s GET, retaining observation for recovery',
    (readStatus) => {
      const f = fixture()
      f.states.set({ status: readStatus, states: new Map([[task, 'unacknowledged']]) })
      const view = render(<CompletionButton {...f.props} />)
      expect(view.container.innerHTML).toBe('')
      expect(f.states.retain).toHaveBeenCalledOnce()
      expect(f.states.acknowledge).not.toHaveBeenCalled()
    },
  )

  const busyCases: readonly [string, (f: Fixture) => void][] = [
    ['main Session running', (f) => f.session.set({ ...sessionSnapshot(), running: true })],
    ['root status running', (f) => updateStatus(f, task, { running: true })],
    [
      'summary running while root status is absent',
      (f) => {
        const next = new Map(f.statuses.getSnapshot())
        next.delete(task)
        f.statuses.set(next)
        updateSummary(f, { running: true })
      },
    ],
    [
      'pending interaction',
      (f) => updateStatus(f, task, { pendingInteraction: { key: 'question', kind: 'question', sessionId: task } }),
    ],
    [
      'direct child summary running',
      (f) => {
        const current = f.sessions.getSnapshot()
        f.sessions.set({
          ...current,
          byId: {
            ...current.byId,
            [child]: { ...summary(child), parentId: task, origin: 'subagent' as const, running: true },
          },
        })
      },
    ],
    [
      'direct child live status running',
      (f) => {
        const current = f.sessions.getSnapshot()
        f.sessions.set({
          ...current,
          byId: { ...current.byId, [child]: { ...summary(child), parentId: task, origin: 'subagent' as const } },
        })
        updateStatus(f, child, { running: true })
      },
    ],
  ]
  it.each(busyCases)('hides during %s without losing the shared lease', (_name, change) => {
    const f = fixture()
    change(f)
    const view = render(<CompletionButton {...f.props} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.states.retain).toHaveBeenCalledOnce()
  })

  it('does not hide confirmation behind a stale running summary when live status says idle', () => {
    const f = fixture()
    updateSummary(f, { running: true })
    updateStatus(f, task, { running: false })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  it('uses the same live running precedence for direct children as the sidebar', () => {
    const f = fixture()
    const current = f.sessions.getSnapshot()
    f.sessions.set({
      ...current,
      byId: {
        ...current.byId,
        [child]: { ...summary(child), parentId: task, origin: 'subagent' as const, running: true },
      },
    })
    updateStatus(f, child, { running: false })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  it('counts only direct children, not unrelated sessions or grandchildren', () => {
    const f = fixture()
    const current = f.sessions.getSnapshot()
    f.sessions.set({
      ...current,
      byId: {
        ...current.byId,
        [other]: { ...summary(other), running: true },
        [child]: { ...summary(child), parentId: task, origin: 'subagent' as const },
        [grandchild]: { ...summary(grandchild), parentId: child, origin: 'subagent' as const, running: true },
      },
    })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  it('ignores running side conversations and ordinary forks with parent lineage', () => {
    const f = fixture()
    const current = f.sessions.getSnapshot()
    f.sessions.set({
      ...current,
      byId: {
        ...current.byId,
        [child]: { ...summary(child), parentId: task, origin: 'side' as const, running: true },
        [grandchild]: { ...summary(grandchild), parentId: task, running: true },
      },
    })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  const invalidCases: readonly [string, (f: Fixture) => void][] = [
    ['blank Session', (f) => f.session.set({ ...sessionSnapshot(), blank: true })],
    ['removed Session', (f) => f.session.set({ ...sessionSnapshot(), removed: true })],
    [
      'child scope',
      (f) =>
        f.session.set({
          ...sessionSnapshot(),
          subagent: { address: { parentSessionId: other, childSessionId: task, mode: 'continuable' } },
        }),
    ],
    ['archived Session', (f) => f.workspaces.set({ ...f.workspaces.getSnapshot(), archivedSessionIds: [task] })],
    ['mismatched current Session', (f) => f.session.set(sessionSnapshot(other))],
    ['cold history', (f) => f.session.set({ ...sessionSnapshot(), openState: 'cold' })],
    ['loading history', (f) => f.session.set({ ...sessionSnapshot(), openState: 'loading' })],
    ['failed history', (f) => f.session.set({ ...sessionSnapshot(), openState: 'error' })],
    ['blank summary', (f) => updateSummary(f, { blank: true })],
    ['subagent origin', (f) => updateSummary(f, { origin: 'subagent' })],
    ['side origin', (f) => updateSummary(f, { origin: 'side' })],
    ['missing catalog row', (f) => f.sessions.set({ ...f.sessions.getSnapshot(), byId: {} })],
    ['missing catalog membership', (f) => f.sessions.set({ ...f.sessions.getSnapshot(), ids: [other] })],
    ['pending catalog', (f) => f.sessions.set({ ...f.sessions.getSnapshot(), phase: 'pending' })],
    ['pending archive baseline', (f) => f.workspaces.set({ ...f.workspaces.getSnapshot(), phase: 'pending' })],
    ['failed archive read', (f) => f.workspaces.set({ ...f.workspaces.getSnapshot(), state: 'error' })],
  ]
  it.each(invalidCases)('does not mount or retain for %s', (_name, change) => {
    const f = fixture()
    change(f)
    const view = render(<CompletionButton {...f.props} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.states.retain).not.toHaveBeenCalled()
    expect(f.states.listeners.size).toBe(0)
  })

  it('allows an ordinary root with fork/seed parent lineage instead of mistaking parentId for a subagent role', () => {
    const f = fixture()
    updateSummary(f, { parentId: other })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
    expect(f.states.retain).toHaveBeenCalledOnce()
  })

  it('keeps idle observation and follows shared idle → finished → idle without remounting', () => {
    const f = fixture()
    f.states.set({ status: 'ready', states: new Map([[task, 'idle']]) })
    const view = render(<CompletionButton {...f.props} />)
    expect(view.container.innerHTML).toBe('')
    act(() => f.states.set({ status: 'ready', states: new Map([[task, 'unacknowledged']]) }))
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
    act(() => f.states.set({ status: 'ready', states: new Map([[task, 'idle']]) }))
    expect(view.container.innerHTML).toBe('')
    expect(f.states.retain).toHaveBeenCalledOnce()
    expect(f.states.release).not.toHaveBeenCalled()
  })

  it('names the Session by its durable title, never by the Workspace label, and localizes a missing one', () => {
    const f = fixture()
    // `displayTitle` falls back to the project directory basename in the Host, so an
    // untitled Session would otherwise read as its Workspace folder name.
    updateSummary(f, { title: 'Real title', displayTitle: 'my-workdir' })
    const view = render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: 'Mark Real title done' })).toBeTruthy()
    view.unmount()
    updateSummary(f, { title: undefined, displayTitle: 'my-workdir' })
    render(<CompletionButton {...f.props} />)
    expect(screen.getByRole('button', { name: 'Mark Untitled done' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /my-workdir/u })).toBeNull()
  })

  it('localizes the untitled fallback in Chinese instead of inserting English', () => {
    const f = fixture()
    updateSummary(f, { title: undefined, displayTitle: 'my-workdir' })
    const chineseT: CompletionButtonProps['t'] = (key, params) => {
      let text = ORGANIZATION_COPY.zh[key as OrganizationLocaleKey]
      for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
      return text
    }
    render(<CompletionButton {...f.props} t={chineseT} />)
    expect(screen.getByRole('button', { name: '把未命名标记为已完成' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Untitled|my-workdir/u })).toBeNull()
  })
})

describe('native composer action and acknowledgement fences', () => {
  it('uses the real focusable native Button and keyboard-generated click activation, not a custom key handler', async () => {
    const f = fixture()
    render(<CompletionButton {...f.props} />)
    const button = screen.getByRole('button', { name: label }) as HTMLButtonElement
    expect(button.tagName).toBe('BUTTON')
    expect(button.type).toBe('button')
    expect(button.tabIndex).toBe(0)
    act(() => button.focus())
    expect(document.activeElement).toBe(button)
    const tooltip = screen.getByText(`${label}. ${ORGANIZATION_COPY.en.markDoneHint}`)
    expect(tooltip.closest('[role="tooltip"]')?.parentElement).toBe(document.body)
    fireEvent.keyDown(button, { key: 'Enter' })
    // jsdom does not synthesize native keyboard activation, so dispatch its
    // standard detail=0 click explicitly; no extra key handler may double-ack.
    await act(async () => fireEvent.click(button, { detail: 0 }))
    expect(f.states.acknowledge).toHaveBeenCalledExactlyOnceWith(task)
  })

  it('locks synchronously across two clicks before React rerenders and a double-click event', async () => {
    const f = fixture()
    const gate = deferred<boolean>()
    f.states.acknowledge.mockReturnValue(gate.promise)
    render(<CompletionButton {...f.props} />)
    const button = screen.getByRole('button', { name: label }) as HTMLButtonElement
    act(() => {
      button.click()
      button.click()
      fireEvent.doubleClick(button)
    })
    expect(f.states.acknowledge).toHaveBeenCalledExactlyOnceWith(task)
    expect(button.disabled).toBe(true)
    await act(async () => gate.resolve(false))
    expect(button.disabled).toBe(false)
  })

  it.each(['false', 'rejection'] as const)(
    'preserves a failed %s ack, shows localized retry feedback and does not fake idle',
    async (failure) => {
      const f = fixture()
      if (failure === 'false') f.states.acknowledge.mockResolvedValueOnce(false)
      else f.states.acknowledge.mockRejectedValueOnce(new Error('Refused'))
      f.states.acknowledge.mockImplementationOnce(async (id) => {
        f.states.set({ status: 'ready', states: new Map([[id, 'idle']]) })
        return true
      })
      const view = render(<CompletionButton {...f.props} />)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: label })))
      const retry = screen.getByRole('button', { name: label }) as HTMLButtonElement
      expect(retry.disabled).toBe(false)
      expect(f.states.getSnapshot().states.get(task)).toBe('unacknowledged')
      act(() => retry.focus())
      expect(screen.getByText(ORGANIZATION_COPY.en.markDoneFailed)).toBeTruthy()
      await act(async () => fireEvent.click(retry))
      expect(f.states.acknowledge).toHaveBeenCalledTimes(2)
      expect(view.container.innerHTML).toBe('')
    },
  )

  it('does not invent success if a successful callback has not published shared idle', async () => {
    const f = fixture()
    f.states.acknowledge.mockResolvedValue(true)
    render(<CompletionButton {...f.props} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: label })))
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
    expect(f.states.getSnapshot().states.get(task)).toBe('unacknowledged')
  })

  it.each(['idle', 'loading'] as const)(
    'rereads live Host %s before starting a stale rendered click',
    async (state) => {
      const f = fixture()
      render(<CompletionButton {...f.props} />)
      const button = screen.getByRole('button', { name: label })
      // Simulate an invalidation whose React render has not committed yet.
      f.states.set(
        {
          status: state === 'loading' ? 'loading' : 'ready',
          states: new Map([[task, state === 'idle' ? 'idle' : 'unacknowledged']]),
        },
        false,
      )
      await act(async () => fireEvent.click(button))
      expect(f.states.acknowledge).not.toHaveBeenCalled()
    },
  )

  it('rechecks document visibility synchronously before a click even without visibilitychange', async () => {
    const f = fixture()
    render(<CompletionButton {...f.props} />)
    const button = screen.getByRole('button', { name: label })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    await act(async () => fireEvent.click(button))
    expect(f.states.acknowledge).not.toHaveBeenCalled()
  })

  it.each([true, false] as const)(
    'fences an old Session %s resolution while the new Session has its own pending ack',
    async (oldResult) => {
      const f = fixture()
      const oldGate = deferred<boolean>()
      const newGate = deferred<boolean>()
      f.states.acknowledge.mockReturnValueOnce(oldGate.promise).mockReturnValueOnce(newGate.promise)
      f.states.set({
        status: 'ready',
        states: new Map([
          [task, 'unacknowledged'],
          [other, 'unacknowledged'],
        ]),
      })
      const view = render(<CompletionButton {...f.props} />)
      fireEvent.click(screen.getByRole('button', { name: label }))
      act(() => f.session.set(sessionSnapshot(other)))
      view.rerender(<CompletionButton {...f.props} sessionId={other} />)
      const newButton = screen.getByRole('button', { name: 'Mark Other done' }) as HTMLButtonElement
      fireEvent.click(newButton)
      expect(newButton.disabled).toBe(true)
      await act(async () => oldGate.resolve(oldResult))
      expect(newButton.disabled).toBe(true)
      act(() => newButton.focus())
      expect(screen.queryByText(ORGANIZATION_COPY.en.markDoneFailed)).toBeNull()
      await act(async () => newGate.resolve(false))
      expect(newButton.disabled).toBe(false)
      expect(f.states.acknowledge.mock.calls.map(([id]) => id)).toEqual([task, other])
    },
  )

  it('also fences A → B → A and a replaced controller, not merely a different current id', async () => {
    const f = fixture()
    const gate = deferred<boolean>()
    f.states.acknowledge.mockReturnValue(gate.promise)
    const view = render(<CompletionButton {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: label }))
    act(() => f.session.set(sessionSnapshot(other)))
    view.rerender(<CompletionButton {...f.props} sessionId={other} />)
    act(() => f.session.set(sessionSnapshot()))
    const replacement = taskStates()
    view.rerender(<CompletionButton {...f.props} states={replacement.controller} />)
    await act(async () => gate.resolve(false))
    const button = screen.getByRole('button', { name: label }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    act(() => button.focus())
    expect(screen.queryByText(ORGANIZATION_COPY.en.markDoneFailed)).toBeNull()
    expect(f.states.release).toHaveBeenCalledTimes(2)
    expect(replacement.retain).toHaveBeenCalledOnce()
  })
})

describe('visibility, disposal and real shared controller', () => {
  it('returns null for both visibility gates and releases only its own retained observation', () => {
    const f = fixture()
    const view = render(<CompletionButton {...f.props} visible={false} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.states.retain).not.toHaveBeenCalled()
    view.rerender(<CompletionButton {...f.props} />)
    expect(f.states.retain).toHaveBeenCalledOnce()
    act(() => visibility('hidden'))
    expect(view.container.innerHTML).toBe('')
    expect(f.states.release).toHaveBeenCalledOnce()
    expect(f.states.listeners.size).toBe(0)
    act(() => visibility('visible'))
    expect(f.states.retain).toHaveBeenCalledTimes(2)
    view.rerender(<CompletionButton {...f.props} visible={false} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.states.release).toHaveBeenCalledTimes(2)
    expect(f.states.controller.dispose).not.toHaveBeenCalled()
    expect(f.states.controller.view).not.toHaveBeenCalled()
    expect(f.states.controller.reportWaiting).not.toHaveBeenCalled()
  })

  it('starts hidden without a lease and does not let a hidden late failure leak into a new visible epoch', async () => {
    const f = fixture()
    const gate = deferred<boolean>()
    f.states.acknowledge.mockReturnValue(gate.promise)
    visibility('hidden')
    const view = render(<CompletionButton {...f.props} />)
    expect(f.states.retain).not.toHaveBeenCalled()
    act(() => visibility('visible'))
    fireEvent.click(screen.getByRole('button', { name: label }))
    act(() => visibility('hidden'))
    await act(async () => gate.resolve(false))
    act(() => visibility('visible'))
    const button = screen.getByRole('button', { name: label }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    act(() => button.focus())
    expect(screen.queryByText(ORGANIZATION_COPY.en.markDoneFailed)).toBeNull()
    view.unmount()
    expect(f.states.release).toHaveBeenCalledTimes(2)
  })

  it('cleans every subscription and visibility listener on unmount and ignores an old rejected Promise', async () => {
    const f = fixture()
    const gate = deferred<boolean>()
    f.states.acknowledge.mockReturnValue(gate.promise)
    const remove = vi.spyOn(document, 'removeEventListener')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const view = render(<CompletionButton {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: label }))
    view.unmount()
    await act(async () => gate.reject(new Error('Late refusal')))
    expect(f.states.release).toHaveBeenCalledOnce()
    expect(f.states.listeners.size).toBe(0)
    expect(
      f.session.listeners.size + f.sessions.listeners.size + f.statuses.listeners.size + f.workspaces.listeners.size,
    ).toBe(0)
    expect(remove.mock.calls.some(([event]) => event === 'visibilitychange')).toBe(true)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.markDoneFailed)).toBeNull()
    expect(error).not.toHaveBeenCalled()
  })

  it('uses the real GET/POST controller shared with another owner: refused GET hides, successful ack publishes idle', async () => {
    const f = fixture()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ states: [{ sessionId: task, state: 'unviewed', updatedAt: 1 }] })),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const states = createTaskStateController({
      url: () => 'https://example.test/dev-kit/api/session-organization/states',
      fetch: fetcher,
      document,
    })
    const sharedLease = states.retain()
    try {
      const view = render(<CompletionButton {...f.props} states={states} />)
      await act(flush)
      expect(states.getSnapshot().status).toBe('failed')
      expect(view.container.innerHTML).toBe('')
      await act(async () => {
        states.refresh()
        await flush()
      })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: label })))
      expect(states.getSnapshot().states.get(task)).toBe('idle')
      expect(view.container.innerHTML).toBe('')
      expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body))).toEqual({ action: 'ack', sessionId: task })
      view.unmount()
      expect(states.getSnapshot().states.get(task)).toBe('idle')
    } finally {
      sharedLease.dispose()
      states.dispose()
    }
  })
})
