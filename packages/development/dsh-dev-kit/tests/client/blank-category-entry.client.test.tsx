// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render as renderDom, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  OrganizationClientController,
  OrganizationClientState,
  OrganizationSnapshot,
} from '../../src/session-organization/types.ts'
import {
  BlankCategoryEntry,
  type BlankCategoryEntryProps,
  type BlankCategoryIntent,
} from '../../src/client/organization/BlankCategoryEntry.tsx'
import {
  BLANK_CATEGORY_COPY,
  type BlankCategoryTranslate,
} from '../../src/client/organization/blank-category-locale.ts'
import type {
  BlankCategoryApplyResult,
  BlankCategorySelection,
} from '../../src/client/organization/BlankCategoryDialog.tsx'
import type {
  OrganizationPresetsController,
  OrganizationPresetsState,
} from '../../src/client/organization/presets-controller.ts'

import { BlankCategoryHeroFrame } from '../../src/client/organization/blank-category-hero.tsx'

function render(ui: React.ReactElement) {
  return renderDom(ui, { wrapper: ({ children }) => <BlankCategoryHeroFrame hero>{children}</BlankCategoryHeroFrame> })
}

type Workspaces = Parameters<Parameters<BlankCategoryEntryProps['useWorkspaces']>[0]>[0]
const id = SessionId('blank-a')
const t: BlankCategoryTranslate = (key, params) => {
  let value: string = BLANK_CATEGORY_COPY.en[key]
  for (const [name, text] of Object.entries(params ?? {})) value = value.replaceAll(`{${name}}`, text)
  return value
}
function observable<T>(initial: T) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const getSnapshot = () => snapshot
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const useSnapshot: SnapshotSelectorHook<T> = (select) => select(React.useSyncExternalStore(subscribe, getSnapshot))
  return {
    getSnapshot,
    subscribe,
    useSnapshot,
    set(next: T) {
      snapshot = next
      listeners.forEach((listener) => listener())
    },
  }
}
function blank(patch: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: id,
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
    blank: true,
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
    ...patch,
  }
}
function workspaceState(workspaceId = 'work-a'): Workspaces {
  // The fixture supplies native membership only; it does not stand in for a Host registry or Loader.
  const member = { workspaceId, sessionIds: [id] } as Workspaces['items'][number]
  return { items: [member], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle', error: null }
}
function snapshot(workspaceId: string): OrganizationSnapshot {
  return {
    schemaVersion: 1,
    workspaceId,
    revision: 'r1',
    rosterRevision: 1,
    taskSets: [
      { id: 'category-' + workspaceId, name: 'Category ' + workspaceId, description: '', createdAt: 1, updatedAt: 1 },
    ],
    assignments: [],
    sessionOrder: [],
  }
}
function fixture() {
  const session = observable(blank())
  const workspaces = observable(workspaceState())
  const states = new Map(
    ['work-a', 'work-b'].map((workspaceId) => [
      workspaceId,
      observable<OrganizationClientState>({ status: 'ready', pending: false, snapshot: snapshot(workspaceId) }),
    ]),
  )
  const released = vi.fn()
  const controller: OrganizationClientController = {
    getSnapshot: (workspaceId) => states.get(workspaceId)!.getSnapshot(),
    subscribe: (workspaceId, listener) => states.get(workspaceId)!.subscribe(listener),
    retain: vi.fn((workspaceId) => ({ dispose: () => released(workspaceId) })),
    // The category dialog may create a name; answer like the Host: mint a row and publish the roster.
    mutate: vi.fn(async (operation) => {
      if (operation.action !== 'create') return true
      const state = states.get(operation.workspaceId)!
      const current = state.getSnapshot().snapshot!
      state.set({
        status: 'ready',
        pending: false,
        snapshot: {
          ...current,
          rosterRevision: current.rosterRevision + 1,
          taskSets: [
            ...current.taskSets,
            { id: 'category-created', name: operation.draft.name, description: '', createdAt: 1, updatedAt: 1 },
          ],
        },
      })
      return true
    }),
    refresh: vi.fn(),
    dispose: vi.fn(),
  }
  const presetSource = observable<OrganizationPresetsState>({ status: 'ready', available: true, presets: [] })
  const presetRelease = vi.fn()
  const presets: OrganizationPresetsController = {
    ...presetSource,
    retain: vi.fn(() => ({ dispose: presetRelease })),
    refresh: vi.fn().mockResolvedValue(undefined),
    invalidate: vi.fn(),
    dispose: vi.fn(),
  }
  let intent: BlankCategoryIntent | undefined
  const applies: Array<Mock<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>> = []
  const createApply = vi.fn<BlankCategoryEntryProps['createApply']>((_workspaceId, _sessionId, value) => {
    intent = value
    const apply = vi.fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
    apply.mockResolvedValue({ status: 'applied' })
    applies.push(apply)
    return apply
  })
  const props: BlankCategoryEntryProps = {
    sessionId: id,
    useSession: session.useSnapshot,
    useWorkspaces: workspaces.useSnapshot,
    controller,
    presets,
    createApply,
    t,
  }
  return {
    props,
    session,
    workspaces,
    states,
    controller,
    released,
    presets,
    presetRelease,
    createApply,
    applies,
    intent: () => intent,
  }
}
function open() {
  fireEvent.click(screen.getByRole('button', { name: t('caption', { name: t('unspecified') }) }))
}
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  // The entry-settings checkbox is remembered per Workspace and category; do not leak it between tests.
  window.localStorage.clear()
})

describe('workspace-scoped blank category accessory', () => {
  it('fails closed outside the standalone hero frame, including the same blank embedded elsewhere', () => {
    const f = fixture()
    const view = renderDom(<BlankCategoryEntry {...f.props} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.controller.retain).not.toHaveBeenCalled()
    view.rerender(
      <BlankCategoryHeroFrame hero>
        <BlankCategoryEntry {...f.props} />
      </BlankCategoryHeroFrame>,
    )
    open()
    const owned = f.intent()!
    view.rerender(
      <BlankCategoryHeroFrame hero={false}>
        <BlankCategoryEntry {...f.props} />
      </BlankCategoryHeroFrame>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(owned.current()).toBe(false)
    expect(owned.signal.aborted).toBe(true)
  })
  it('retains only the current workspace; opens a read-only preview without a mutation', () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    expect(f.controller.retain).toHaveBeenCalledWith('work-a')
    expect(f.presets.retain).not.toHaveBeenCalled()
    open()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(f.createApply).toHaveBeenCalledWith('work-a', id, expect.any(Object))
    expect(f.presets.retain).toHaveBeenCalledOnce()
    expect(f.controller.mutate).not.toHaveBeenCalled()
    expect(f.intent()?.current()).toBe(true)
  })
  it('uses a category already filed by the category plus entry', () => {
    const f = fixture()
    const previous = f.states.get('work-a')!.getSnapshot().snapshot!
    f.states.get('work-a')!.set({
      status: 'ready',
      pending: false,
      snapshot: {
        ...previous,
        assignments: [
          {
            workspaceId: 'work-a',
            sessionId: id,
            taskSetId: 'category-work-a',
            source: 'manual',
            locked: false,
            reason: '',
            revision: 1,
            updatedAt: 1,
          },
        ],
      },
    })
    render(<BlankCategoryEntry {...f.props} />)
    expect(screen.getByRole('button', { name: t('caption', { name: 'Category work-a' }) })).toBeTruthy()
  })
  it('creates the typed category, then files the blank into it through the same apply writer', async () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    open()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Weekly review' } })
    fireEvent.click(screen.getByRole('radio', { name: t('createOption', { name: 'Weekly review' }) }))
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    await act(async () => {
      for (let tick = 0; tick < 8; tick++) await Promise.resolve()
    })
    expect(f.controller.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'create',
        workspaceId: 'work-a',
        draft: { name: 'Weekly review', description: '' },
      }),
    )
    // One writer for both paths: the new row is filed category-only, with no entry setup.
    expect(f.applies[0]).toHaveBeenCalledExactlyOnceWith({
      taskSetId: 'category-created',
      mode: 'category',
      replaceDraft: false,
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('keeps the dialog open and says the category exists when filing it fails', async () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    open()
    f.applies[0]!.mockResolvedValue({ status: 'failed', reason: 'assignmentFailed' })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Weekly review' } })
    fireEvent.click(screen.getByRole('radio', { name: t('createOption', { name: 'Weekly review' }) }))
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    await act(async () => {
      for (let tick = 0; tick < 8; tick++) await Promise.resolve()
    })
    // The create write stands; the next press must not create the same name again.
    expect(screen.getByRole('alert').textContent).toBe(`${t('categoryCreated')} ${t('assignmentFailed')}`)
    expect(screen.getByRole('radio', { name: 'Weekly review' })).toHaveProperty('checked', true)
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
  it('releases A and cancels its owned dialog when native membership moves to B, including A-B-A', () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    open()
    const first = f.intent()!
    act(() => f.workspaces.set(workspaceState('work-b')))
    expect(first.signal.aborted).toBe(true)
    expect(first.current()).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.released).toHaveBeenCalledWith('work-a')
    expect(f.controller.retain).toHaveBeenCalledWith('work-b')
    act(() => f.workspaces.set(workspaceState('work-a')))
    expect(first.current()).toBe(false)
    open()
    expect(f.intent()).not.toBe(first)
    expect(f.intent()?.current()).toBe(true)
  })
  it('cancels without rolling back a durable assignment when the dialog is closed', () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    open()
    const owned = f.intent()!
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(owned.signal.aborted).toBe(true)
    expect(owned.current()).toBe(false)
    expect(f.controller.mutate).not.toHaveBeenCalled()
    expect(f.presetRelease).toHaveBeenCalledOnce()
  })
  it.each([
    { blank: false },
    { promptAttempted: true },
    { awaitingFirstTurn: true },
    { running: true },
    { removed: true },
  ] as const)('does not mount readers for non-eligible lifecycle %j', (patch) => {
    const f = fixture()
    f.session.set(blank(patch))
    const view = render(<BlankCategoryEntry {...f.props} />)
    expect(view.container.innerHTML).toBe('')
    expect(f.controller.retain).not.toHaveBeenCalled()
    expect(f.presets.retain).not.toHaveBeenCalled()
  })
  it('closes and releases while a first prompt starts or the module becomes invisible', () => {
    const f = fixture()
    const view = render(<BlankCategoryEntry {...f.props} />)
    open()
    const owned = f.intent()!
    act(() => f.session.set(blank({ promptAttempted: true })))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(owned.current()).toBe(false)
    expect(owned.signal.aborted).toBe(true)
    act(() => f.session.set(blank()))
    open()
    const second = f.intent()!
    view.rerender(<BlankCategoryEntry {...f.props} visible={false} />)
    expect(second.current()).toBe(false)
    expect(second.signal.aborted).toBe(true)
  })
  it('retries the exact workspace after a failed read and closes when classification is disabled', () => {
    const f = fixture()
    f.states.get('work-a')!.set({ status: 'failed', pending: false })
    render(<BlankCategoryEntry {...f.props} />)
    // The chip itself retries: no inline error copy and no second button beside it.
    fireEvent.click(screen.getByRole('button', { name: t('caption', { name: t('unspecified') }) }))
    expect(f.controller.refresh).toHaveBeenCalledWith('work-a')
    act(() => f.states.get('work-a')!.set({ status: 'ready', pending: false, snapshot: snapshot('work-a') }))
    open()
    const owned = f.intent()!
    act(() =>
      f.states
        .get('work-a')!
        .set({ status: 'ready', pending: false, snapshot: { ...snapshot('work-a'), classificationEnabled: false } }),
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(owned.current()).toBe(false)
    expect(
      (screen.getByRole('button', { name: t('caption', { name: t('unspecified') }) }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(screen.queryByText(t('classificationOff'))).toBeNull()
  })
  it('shows an icon and the value only, keeping the meaning in the accessible name', () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    const trigger = screen.getByRole('button', { name: t('caption', { name: t('unspecified') }) })
    // The row carries no "Category:" label; the icon stands in for it and the name still says it.
    expect(screen.queryByText(t('caption', { name: t('unspecified') }))).toBeNull()
    expect(screen.getByText(t('unspecified'))).toBeTruthy()
    expect(trigger.querySelector('svg')).not.toBeNull()
    // The bubble itself needs layout, which jsdom lacks; the real hover is verified in the browser.
  })
  it('keeps read failure and retry inside the dialog and recovers without changing the selection', () => {
    const f = fixture()
    render(<BlankCategoryEntry {...f.props} />)
    open()
    // This fixture's roster is empty, so entry settings cannot apply; the read failure is what is under test.
    const entryToggle = () =>
      screen.getByRole('checkbox', { name: t('applyEntrySettingsFor', { name: t('unspecified') }) })
    fireEvent.click(entryToggle())
    expect((entryToggle() as HTMLInputElement).checked).toBe(false)
    const previous = f.states.get('work-a')!.getSnapshot().snapshot!
    act(() => f.states.get('work-a')!.set({ status: 'unavailable', pending: false, snapshot: previous }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('alert').textContent).toBe(t('readFailed'))
    expect(
      within(dialog)
        .getByRole('button', { name: t('apply') })
        .hasAttribute('disabled'),
    ).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: t('retry') }))
    expect(f.controller.refresh).toHaveBeenCalledWith('work-a')
    act(() => f.states.get('work-a')!.set({ status: 'ready', pending: false, snapshot: previous }))
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(
      within(dialog)
        .getByRole('button', { name: t('apply') })
        .hasAttribute('disabled'),
    ).toBe(false)
  })
  it('closes the stale dialog and creates a fresh apply owner when template abilities or connection generation change', () => {
    const f = fixture()
    const lifecycle = observable(0)
    render(<BlankCategoryEntry {...f.props} lifecycle={lifecycle} />)
    open()
    const owned = f.intent()!
    act(() => lifecycle.set(1))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(owned.current()).toBe(false)
    expect(owned.signal.aborted).toBe(true)
    open()
    expect(f.intent()).not.toBe(owned)
    expect(f.intent()?.current()).toBe(true)
  })
  it('cancels its own intent and leases when unmounted', () => {
    const f = fixture()
    const view = render(<BlankCategoryEntry {...f.props} />)
    open()
    const owned = f.intent()!
    view.unmount()
    expect(owned.signal.aborted).toBe(true)
    expect(owned.current()).toBe(false)
    expect(f.released).toHaveBeenCalledWith('work-a')
    expect(f.presetRelease).toHaveBeenCalledOnce()
  })
})
