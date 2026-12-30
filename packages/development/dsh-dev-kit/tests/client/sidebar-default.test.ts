import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GUIDE_KIND,
  SIDEBAR_DEFAULT_SAMPLE_MS,
  SIDEBAR_DEFAULT_SEEN_KEY,
  SIDEBAR_DEFAULT_SEEN_LIMIT,
  createSidebarDefault,
  loneGuideTab,
  preferredPage,
  readSeenSessions,
  rememberSession,
  resolveSidebarDefault,
  type SidebarDefaultForm,
  type SidebarDefaultOpenTab,
  type SidebarDefaultPages,
  type SidebarDefaultRight,
} from '../../src/client/sidebar-default.ts'

afterEach(() => {
  vi.useRealTimers()
})

/** One controllable observable, with its live listener count exposed to the test. */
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
    listeners: () => listeners.size,
  }
}

/** A right-column face that records every navigation and can refuse until mounted. */
function fakeRight(options: { expanded?: boolean; refusals?: number } = {}) {
  const mounted = observable<string | undefined>(undefined)
  const openTabs = observable<readonly SidebarDefaultOpenTab[]>([])
  const calls: string[] = []
  let expanded = options.expanded === true
  let refusals = options.refusals ?? 0
  const right: SidebarDefaultRight = {
    mounted,
    openTabs,
    openTab(kind, settings) {
      if (refusals > 0) {
        refusals -= 1
        throw new Error('sidebarRight: no session surface is mounted')
      }
      calls.push(settings?.replaceTab === undefined ? `open:${kind}` : `open:${kind}:replace:${settings.replaceTab}`)
      expanded = true
    },
    isExpanded: () => expanded,
    toggleExpanded() {
      if (refusals > 0) {
        refusals -= 1
        throw new Error('sidebarRight: no session surface is mounted')
      }
      calls.push('toggle')
      expanded = !expanded
    },
  }
  return {
    right,
    mounted,
    openTabs,
    calls,
    expand(value: boolean) {
      expanded = value
    },
  }
}

/** The settings form face the module reads, narrowed to one row. */
function fakeForm(row: unknown) {
  let snapshot: ReturnType<SidebarDefaultForm['getSnapshot']> = { status: 'ready', value: { sidebarDefault: row } }
  const listeners = new Set<() => void>()
  const form: SidebarDefaultForm = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    form,
    set(next: unknown) {
      snapshot = { status: 'ready', value: { sidebarDefault: next } }
      for (const listener of Array.from(listeners)) listener()
    },
    listeners: () => listeners.size,
  }
}

/** The tab registry, with one page registered. */
const PAGES: SidebarDefaultPages = { get: (kind) => (kind === 'dev-kit-outline' ? { kind } : undefined) }

/** An in-memory stand-in for `localStorage`. */
function fakeStorage(seed?: Record<string, string>) {
  const items = new Map(Object.entries(seed ?? {}))
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value)
    },
    raw: items,
  }
}

describe('settings row', () => {
  it('defaults a missing or unusable row to off, auto-expand and the guide page', () => {
    expect(resolveSidebarDefault(undefined)).toEqual({ enabled: false, autoOpen: true, tab: '' })
    expect(resolveSidebarDefault('nope')).toEqual({ enabled: false, autoOpen: true, tab: '' })
    expect(resolveSidebarDefault([])).toEqual({ enabled: false, autoOpen: true, tab: '' })
    expect(resolveSidebarDefault({ enabled: 'yes', autoOpen: 'no', tab: 7 })).toEqual({
      enabled: false,
      autoOpen: true,
      tab: '',
    })
  })
  it('keeps an explicit row exactly', () => {
    expect(resolveSidebarDefault({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })).toEqual({
      enabled: true,
      autoOpen: false,
      tab: 'dev-kit-outline',
    })
    // A stored kind longer than any registered one cannot be a kind.
    expect(resolveSidebarDefault({ tab: 'x'.repeat(201) }).tab).toBe('')
  })
})

describe('remembered sessions', () => {
  it('round-trips through storage and ignores unreadable content', () => {
    const storage = fakeStorage()
    const seen: string[] = []
    rememberSession(storage, seen, 'a')
    rememberSession(storage, seen, 'b')
    expect(readSeenSessions(storage)).toEqual(['a', 'b'])
    expect(readSeenSessions(fakeStorage({ [SIDEBAR_DEFAULT_SEEN_KEY]: '{' }))).toEqual([])
    expect(readSeenSessions(fakeStorage({ [SIDEBAR_DEFAULT_SEEN_KEY]: '{"a":1}' }))).toEqual([])
    expect(readSeenSessions(fakeStorage({ [SIDEBAR_DEFAULT_SEEN_KEY]: '["a",3,"","a"]' }))).toEqual(['a'])
    expect(readSeenSessions(undefined)).toEqual([])
  })
  it('moves a repeated identity to the end and keeps the list bounded', () => {
    const storage = fakeStorage()
    const seen = Array.from({ length: SIDEBAR_DEFAULT_SEEN_LIMIT }, (_, index) => `s${index}`)
    rememberSession(storage, seen, 's0')
    expect(seen.at(-1)).toBe('s0')
    expect(seen).toHaveLength(SIDEBAR_DEFAULT_SEEN_LIMIT)
    rememberSession(storage, seen, 'fresh')
    expect(seen).toHaveLength(SIDEBAR_DEFAULT_SEEN_LIMIT)
    expect(seen.at(-1)).toBe('fresh')
    // The oldest identity leaves when the newest one arrives.
    expect(seen[0]).toBe('s2')
  })
  it('keeps the in-memory list when storage refuses the write', () => {
    const seen: string[] = []
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
    }
    expect(rememberSession(storage, seen, 'a')).toEqual(['a'])
  })
})

describe('page resolution', () => {
  it('opens only a registered kind and treats the guide as "keep the default"', () => {
    const settings = { enabled: true, autoOpen: true, tab: 'dev-kit-outline' }
    expect(preferredPage(settings, PAGES)).toBe('dev-kit-outline')
    expect(preferredPage({ ...settings, tab: GUIDE_KIND }, PAGES)).toBeUndefined()
    expect(preferredPage({ ...settings, tab: '' }, PAGES)).toBeUndefined()
    // A kind whose plugin is gone falls back to the guide instead of throwing.
    expect(preferredPage({ ...settings, tab: 'uninstalled' }, PAGES)).toBeUndefined()
  })
  it('recognizes only a Session whose single tab is the guide', () => {
    const tabs: SidebarDefaultOpenTab[] = [
      { sessionId: 'a', tabId: 't1', kind: GUIDE_KIND },
      { sessionId: 'b', tabId: 't2', kind: GUIDE_KIND },
      { sessionId: 'b', tabId: 't3', kind: 'files' },
    ]
    expect(loneGuideTab('a', tabs)).toBe('t1')
    expect(loneGuideTab('b', tabs)).toBeUndefined()
    expect(loneGuideTab(undefined, tabs)).toBeUndefined()
    expect(loneGuideTab('a', [])).toBeUndefined()
  })
})

describe('auto-expand', () => {
  it('subscribes to nothing while the module is off', () => {
    const right = fakeRight()
    const form = fakeForm({ enabled: false })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    expect(right.mounted.listeners()).toBe(0)
    expect(right.openTabs.listeners()).toBe(0)
    right.mounted.set('s1')
    expect(right.calls).toEqual([])
    controller.dispose()
    expect(form.listeners()).toBe(0)
  })

  it('expands once per Session, remembering it across a controller restart', () => {
    const storage = fakeStorage()
    const right = fakeRight()
    const form = fakeForm({ enabled: true, autoOpen: true, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form, storage })
    right.mounted.set('s1')
    expect(right.calls).toEqual(['open:dev-kit-outline'])
    expect(readSeenSessions(storage)).toEqual(['s1'])
    controller.dispose()

    // A reload builds a new controller over the same browser storage.
    const next = fakeRight()
    const again = createSidebarDefault({ right: next.right, pages: PAGES, form: form.form, storage })
    next.mounted.set('s1')
    expect(next.calls).toEqual([])
    // A different Session still expands.
    next.mounted.set('s2')
    expect(next.calls).toEqual(['open:dev-kit-outline'])
    again.dispose()
  })

  it('only expands the column when no page is chosen', () => {
    const right = fakeRight()
    const form = fakeForm({ enabled: true, autoOpen: true, tab: '' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    expect(right.calls).toEqual(['toggle'])
    // The column is already showing, so the next Session needs no call at all.
    right.mounted.set('s2')
    expect(right.calls).toEqual(['toggle'])
    controller.dispose()
  })

  it('leaves a narrow viewport alone', () => {
    const right = fakeRight()
    const form = fakeForm({ enabled: true, autoOpen: true, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({
      right: right.right,
      pages: PAGES,
      form: form.form,
      narrow: () => true,
    })
    right.mounted.set('s1')
    expect(right.calls).toEqual([])
    expect(readSeenSessions(undefined)).toEqual([])
    controller.dispose()
  })

  it('respects the auto-expand switch while still swapping the guide', async () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    expect(right.calls).toEqual([])
    right.openTabs.set([{ sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND }])
    await vi.waitFor(() => expect(right.calls).toEqual(['open:dev-kit-outline:replace:g1']))
    controller.dispose()
  })

  it('retries until the Session seat is mounted, and never remembers a failed attempt', () => {
    const pending: Array<() => void> = []
    const storage = fakeStorage()
    const right = fakeRight({ refusals: 2 })
    const form = fakeForm({ enabled: true, autoOpen: true, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({
      right: right.right,
      pages: PAGES,
      form: form.form,
      storage,
      schedule: (run) => {
        pending.push(run)
      },
    })
    right.mounted.set('s1')
    expect(right.calls).toEqual([])
    expect(readSeenSessions(storage)).toEqual([])
    pending.shift()?.()
    expect(right.calls).toEqual([])
    pending.shift()?.()
    expect(right.calls).toEqual(['open:dev-kit-outline'])
    expect(readSeenSessions(storage)).toEqual(['s1'])
    controller.dispose()
  })

  it('drops a pending retry once the user moves to another Session', () => {
    const pending: Array<() => void> = []
    const right = fakeRight({ refusals: 1 })
    const form = fakeForm({ enabled: true, autoOpen: true, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({
      right: right.right,
      pages: PAGES,
      form: form.form,
      schedule: (run) => {
        pending.push(run)
      },
    })
    right.mounted.set('s1')
    right.mounted.set('s2')
    // The second Session opens on its own; the stale retry for the first adds nothing.
    expect(right.calls).toEqual(['open:dev-kit-outline'])
    pending.shift()?.()
    expect(right.calls).toEqual(['open:dev-kit-outline'])
    controller.dispose()
  })
})

describe('default page', () => {
  it('replaces an expanded lone guide with the chosen page', async () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    right.openTabs.set([{ sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND }])
    await vi.waitFor(() => expect(right.calls).toEqual(['open:dev-kit-outline:replace:g1']))
    controller.dispose()
  })

  it('swaps a lone guide already saved for the Session it switches to', async () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    // A background Session's saved guide is not the one on screen yet.
    right.openTabs.set([{ sessionId: 's2', tabId: 'g2', kind: GUIDE_KIND }])
    expect(right.calls).toEqual([])
    right.mounted.set('s2')
    await vi.waitFor(() => expect(right.calls).toEqual(['open:dev-kit-outline:replace:g2']))
    controller.dispose()
  })
  it('leaves a Session with other tabs, another Session guide and an unset page alone', () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    right.openTabs.set([
      { sessionId: 's1', tabId: 'f1', kind: 'files' },
      { sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND },
    ])
    expect(right.calls).toEqual([])
    // A guide belonging to a background Session is not this Session's page.
    right.openTabs.set([{ sessionId: 'other', tabId: 'g2', kind: GUIDE_KIND }])
    expect(right.calls).toEqual([])
    controller.dispose()
  })

  it('waits for a collapsed column to expand instead of polling forever', () => {
    vi.useFakeTimers()
    const right = fakeRight({ expanded: false })
    const form = fakeForm({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    right.openTabs.set([{ sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND }])
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 3)
    expect(right.calls).toEqual([])
    right.expand(true)
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS)
    expect(right.calls).toEqual(['open:dev-kit-outline:replace:g1'])
    // The swap ends the timer: nothing else fires afterwards.
    vi.advanceTimersByTime(SIDEBAR_DEFAULT_SAMPLE_MS * 4)
    expect(right.calls).toEqual(['open:dev-kit-outline:replace:g1'])
    expect(vi.getTimerCount()).toBe(0)
    controller.dispose()
  })

  it('keeps the guide when the module is switched off, and acts when it is switched on', async () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: false, autoOpen: false, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    right.mounted.set('s1')
    right.openTabs.set([{ sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND }])
    expect(right.calls).toEqual([])
    // Enabling the module acts on the layout that is already there.
    form.set({ enabled: true, autoOpen: false, tab: 'dev-kit-outline' })
    await vi.waitFor(() => expect(right.calls).toEqual(['open:dev-kit-outline:replace:g1']))
    // Switching it off releases both subscriptions.
    form.set({ enabled: false, autoOpen: false, tab: 'dev-kit-outline' })
    expect(right.mounted.listeners()).toBe(0)
    expect(right.openTabs.listeners()).toBe(0)
    controller.dispose()
  })

  it('stops acting after dispose', () => {
    const right = fakeRight({ expanded: true })
    const form = fakeForm({ enabled: true, autoOpen: true, tab: 'dev-kit-outline' })
    const controller = createSidebarDefault({ right: right.right, pages: PAGES, form: form.form })
    controller.dispose()
    right.mounted.set('s1')
    right.openTabs.set([{ sessionId: 's1', tabId: 'g1', kind: GUIDE_KIND }])
    expect(right.calls).toEqual([])
    expect(right.mounted.listeners()).toBe(0)
    expect(right.openTabs.listeners()).toBe(0)
  })
})
