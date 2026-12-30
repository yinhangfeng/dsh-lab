import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GUIDE_KIND,
  SIDEBAR_DEFAULT_SAMPLE_MS,
  createSidebarDefault,
  type SidebarDefaultController,
  type SidebarDefaultForm,
  type SidebarDefaultOpenTab,
  type SidebarDefaultPages,
  type SidebarDefaultRight,
} from '../../src/client/sidebar-default.ts'

const OUTLINE = 'dev-kit-outline'
const DOCUMENTS = 'dev-kit-session-docs'
const controllers: SidebarDefaultController[] = []

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
  vi.useRealTimers()
})

/** Notify immediately, including when a listener synchronously writes again. */
function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const listener of Array.from(listeners)) listener()
    },
    listenerCount: () => listeners.size,
  }
}

/** Keep cancelled callbacks callable: cancellation must fence them, not remove them. */
function pendingScheduler() {
  const pending: Array<() => void> = []
  return {
    pending,
    schedule(run: () => void) {
      pending.push(run)
    },
    take() {
      const run = pending.shift()
      if (run === undefined) throw new Error('Expected a deferred sidebar callback')
      return run
    },
    flush() {
      // One frame only; a newly scheduled callback belongs to a later frame.
      for (const run of pending.splice(0)) run()
    },
  }
}

function settingsForm() {
  const snapshot = observable<ReturnType<SidebarDefaultForm['getSnapshot']>>({
    status: 'ready',
    value: { sidebarDefault: { enabled: true, autoOpen: false, tab: OUTLINE } },
  })
  const form: SidebarDefaultForm = snapshot
  return {
    form,
    set(row: { enabled: boolean; autoOpen?: boolean; tab?: string }) {
      snapshot.set({ status: 'ready', value: { sidebarDefault: { autoOpen: false, tab: OUTLINE, ...row } } })
    },
    listenerCount: snapshot.listenerCount,
  }
}

function guide(sessionId = 'A', tabId = `guide-${sessionId}`): SidebarDefaultOpenTab {
  return { sessionId, tabId, kind: GUIDE_KIND }
}

type Navigation = { sessionId: string; kind: string; replaceTab: string | undefined }

/**
 * Model the Host adopt listener's ordering, not merely an openTab call spy:
 * capture surface -> inventory.update (synchronous) -> tabDomain.sync(captured).
 * A nested openTab changes the current layout, but the outer sync still uses its
 * old capture and drops the new occurrence. Deferral is therefore observable in
 * both the navigation timing and the eventual layout/domain agreement.
 */
function hostFixture(options: { expanded?: boolean } = {}) {
  const mounted = observable<string | undefined>('A')
  const inventory = observable<readonly SidebarDefaultOpenTab[]>([])
  const layout: { tabs: readonly SidebarDefaultOpenTab[] } = { tabs: [] }
  let occurrences: string[] = []
  let inventoryDepth = 0
  let expanded = options.expanded !== false
  let refusals = 0
  let nextTabId = 0
  const attempts: Navigation[] = []
  const navigations: Navigation[] = []
  const duringInventory: Navigation[] = []
  const scheduler = pendingScheduler()
  const form = settingsForm()
  const registered = new Set([OUTLINE, DOCUMENTS])
  const pages: SidebarDefaultPages = { get: (kind) => (registered.has(kind) ? { kind } : undefined) }

  function commit(next: readonly SidebarDefaultOpenTab[]): void {
    layout.tabs = [...next]
    const captured = { tabs: layout.tabs }
    inventoryDepth += 1
    try {
      inventory.set(captured.tabs)
    } finally {
      inventoryDepth -= 1
    }
    // Deliberately do not re-read layout: this is the Host's outer captured sync.
    occurrences = captured.tabs.map((tab) => tab.tabId)
  }

  const right: SidebarDefaultRight = {
    mounted,
    openTabs: inventory,
    isExpanded: () => expanded,
    toggleExpanded() {
      throw new Error('Default-page following must never toggle the column')
    },
    openTab(kind, options) {
      const sessionId = mounted.getSnapshot()
      if (sessionId === undefined) throw new Error('No Session surface is mounted')
      const navigation = { sessionId, kind, replaceTab: options?.replaceTab }
      attempts.push(navigation)
      if (inventoryDepth > 0) duringInventory.push(navigation)
      if (refusals > 0) {
        refusals -= 1
        throw new Error('sidebarRight: no session surface is mounted')
      }
      const replacement = options?.replaceTab
      const next = [...layout.tabs]
      const index = next.findIndex((tab) => tab.sessionId === sessionId && tab.tabId === replacement)
      if (index === -1) throw new Error('The current guide occurrence must be replaced')
      next[index] = { sessionId, tabId: `${kind}-${++nextTabId}`, kind }
      navigations.push(navigation)
      expanded = true
      commit(next)
    },
  }
  const controller = createSidebarDefault({ right, pages, form: form.form, schedule: scheduler.schedule })
  controllers.push(controller)
  return {
    controller,
    mounted,
    inventory,
    layout,
    occurrences: () => occurrences,
    attempts,
    navigations,
    duringInventory,
    scheduler,
    form,
    registered,
    commit,
    expand(value: boolean) {
      expanded = value
    },
    isExpanded: () => expanded,
    refuse(count: number) {
      refusals = count
    },
  }
}

describe('default sidebar deferred guide following', () => {
  it('never navigates inside Host inventory.set and preserves the replacement occurrence after a frame', () => {
    const host = hostFixture()
    host.commit([guide()])

    expect(host.duringInventory).toEqual([])
    expect(host.navigations).toEqual([])
    expect(host.layout.tabs).toEqual([guide()])
    expect(host.occurrences()).toEqual(['guide-A'])
    expect(host.scheduler.pending).toHaveLength(1)

    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.layout.tabs).toEqual([{ sessionId: 'A', tabId: `${OUTLINE}-1`, kind: OUTLINE }])
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
    expect(host.duringInventory).toEqual([])
    expect(host.scheduler.pending).toHaveLength(0)
  })

  it('coalesces repeated synchronous inventory notifications for the same Session into one navigation', () => {
    const host = hostFixture()
    host.commit([guide(), guide('B')])
    host.commit([guide(), guide('B')])
    host.commit([guide(), guide('B')])

    expect(host.navigations).toEqual([])
    expect(host.scheduler.pending).toHaveLength(1)
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.layout.tabs).toEqual([{ sessionId: 'A', tabId: `${OUTLINE}-1`, kind: OUTLINE }, guide('B')])
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
    expect(host.duringInventory).toEqual([])
    expect(host.scheduler.pending).toHaveLength(0)
  })

  it('does not reopen a column collapsed before the callback and samples only until a later expansion', () => {
    vi.useFakeTimers()
    const host = hostFixture()
    host.commit([guide()])
    host.expand(false)
    host.scheduler.flush()

    expect(host.navigations).toEqual([])
    expect(host.isExpanded()).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 3)
    expect(host.attempts).toEqual([])
    expect(host.isExpanded()).toBe(false)

    host.expand(true)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS - 1)
    expect(host.attempts).toEqual([])
    vi.advanceTimersByTime(1)
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 4)
    expect(host.attempts).toHaveLength(1)
  })

  it('reads the current guide id instead of replacing the occurrence captured by the first notification', () => {
    const host = hostFixture()
    host.commit([guide()])
    host.commit([guide('A', 'new-guide-A')])

    expect(host.scheduler.pending).toHaveLength(1)
    expect(host.navigations).toEqual([])
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'new-guide-A' }])
    expect(host.attempts).toHaveLength(1)
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
  })

  it('leaves a deliberate multi-tab layout unchanged if another tab arrives before the callback', () => {
    vi.useFakeTimers()
    const host = hostFixture()
    host.commit([guide()])
    const stale = host.scheduler.take()
    const tabs = [guide(), { sessionId: 'A', tabId: 'files-A', kind: 'files' }]
    host.commit(tabs)
    stale()

    expect(host.attempts).toEqual([])
    expect(host.layout.tabs).toEqual(tabs)
    expect(host.occurrences()).toEqual(['guide-A', 'files-A'])
    expect(host.scheduler.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the guide when its preferred page is unregistered before the callback', () => {
    vi.useFakeTimers()
    const host = hostFixture()
    host.commit([guide()])
    host.registered.delete(OUTLINE)
    host.scheduler.flush()

    expect(host.attempts).toEqual([])
    expect(host.layout.tabs).toEqual([guide()])
    expect(host.occurrences()).toEqual(['guide-A'])
    expect(host.scheduler.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fences the old configuration callback and follows the currently configured registered page', () => {
    const host = hostFixture()
    host.commit([guide()])
    const stale = host.scheduler.take()
    host.form.set({ enabled: true, tab: DOCUMENTS })

    expect(host.navigations).toEqual([])
    expect(host.scheduler.pending).toHaveLength(1)
    stale()
    expect(host.attempts).toEqual([])
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: DOCUMENTS, replaceTab: 'guide-A' }])
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
  })

  it('makes a retained pending callback inert on dispose and releases every subscription', () => {
    vi.useFakeTimers()
    const host = hostFixture()
    host.commit([guide()])
    const stale = host.scheduler.take()
    host.controller.dispose()
    stale()
    host.commit([guide('A', 'after-dispose')])
    host.mounted.set('B')
    host.form.set({ enabled: true })

    expect(host.attempts).toEqual([])
    expect(host.inventory.listenerCount()).toBe(0)
    expect(host.mounted.listenerCount()).toBe(0)
    expect(host.form.listenerCount()).toBe(0)
    expect(host.scheduler.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects an old callback after disable and re-enable even when the Session and guide are unchanged', () => {
    const host = hostFixture()
    host.commit([guide()])
    const stale = host.scheduler.take()
    host.form.set({ enabled: false })
    expect(host.inventory.listenerCount()).toBe(0)
    expect(host.mounted.listenerCount()).toBe(0)
    host.form.set({ enabled: true })

    expect(host.scheduler.pending).toHaveLength(1)
    stale()
    expect(host.attempts).toEqual([])
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.inventory.listenerCount()).toBe(1)
    expect(host.mounted.listenerCount()).toBe(1)
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
  })

  it('rejects the original A callback after an A to B to A Session switch', () => {
    const host = hostFixture()
    host.commit([guide(), guide('B')])
    const originalA = host.scheduler.take()
    host.mounted.set('B')
    const staleB = host.scheduler.take()
    host.mounted.set('A')

    expect(host.scheduler.pending).toHaveLength(1)
    originalA()
    staleB()
    expect(host.attempts).toEqual([])
    host.scheduler.flush()

    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.layout.tabs).toContainEqual(guide('B'))
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
  })

  it('keeps collapsed-guide sampling at 250 ms and cancels it on tab changes and disposal', () => {
    vi.useFakeTimers()
    const host = hostFixture({ expanded: false })
    host.commit([guide()])

    expect(host.scheduler.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 3)
    expect(host.attempts).toEqual([])
    expect(host.isExpanded()).toBe(false)

    host.commit([guide(), { sessionId: 'A', tabId: 'files-A', kind: 'files' }])
    expect(vi.getTimerCount()).toBe(0)
    host.commit([guide()])
    expect(vi.getTimerCount()).toBe(1)
    host.controller.dispose()
    expect(vi.getTimerCount()).toBe(0)
    host.expand(true)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 4)
    host.scheduler.flush()
    expect(host.attempts).toEqual([])
  })

  it('contains a navigation refusal without busy retries and can follow a later fresh inventory notification', () => {
    vi.useFakeTimers()
    const host = hostFixture()
    host.refuse(1)
    host.commit([guide()])

    expect(host.attempts).toEqual([])
    expect(() => host.scheduler.flush()).not.toThrow()
    expect(host.attempts).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.navigations).toEqual([])
    expect(host.layout.tabs).toEqual([guide()])
    expect(host.scheduler.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)

    host.commit([guide()])
    expect(host.attempts).toHaveLength(1)
    host.scheduler.flush()
    expect(host.navigations).toEqual([{ sessionId: 'A', kind: OUTLINE, replaceTab: 'guide-A' }])
    expect(host.attempts).toHaveLength(2)
    expect(host.occurrences()).toEqual(host.layout.tabs.map((tab) => tab.tabId))
    expect(host.duringInventory).toEqual([])
  })
})
