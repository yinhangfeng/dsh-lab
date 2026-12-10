import { describe, expect, it, vi } from 'vitest'
import { createSnapshot } from '../../src/client/sidebar-shell/snapshot.ts'
import { createBrowserViewsModel, CLASSIFIED_VIEW, NATIVE_VIEW } from '../../src/client/sidebar-shell/view-model.ts'
import { createScrollerBroker } from '../../src/client/sidebar-shell/scroller-broker.ts'
import { createPanelPins } from '../../src/client/sidebar-shell/panel-pins.ts'

const tab = (id = CLASSIFIED_VIEW, label = 'Classified', order = 0, registration = {}) => ({
  id,
  label,
  order,
  registration,
})
const body = (id = CLASSIFIED_VIEW, registration = {}) => ({ id, registration })

describe('bare snapshot and metadata normalization', () => {
  it('keeps source identity, skips same snapshot and disposes listeners', () => {
    const initial = { value: 1 }
    const source = createSnapshot(initial)
    const listener = vi.fn()
    const dispose = source.subscribe(listener)
    source.set(initial)
    expect(listener).not.toHaveBeenCalled()
    source.set({ value: 2 })
    expect(listener).toHaveBeenCalledOnce()
    dispose()
    source.set({ value: 3 })
    expect(listener).toHaveBeenCalledOnce()
  })
  it('keeps normalized snapshots stable across registry churn and changes translated labels', () => {
    const model = createBrowserViewsModel()
    const first = tab()
    const firstBody = body()
    model.sync([first], [firstBody])
    const previous = model.getSnapshot()
    const subscribe = model.subscribe
    model.sync([{ ...first }], [{ ...firstBody }])
    expect(model.getSnapshot()).toBe(previous)
    expect(model.subscribe).toBe(subscribe)
    model.sync([{ ...first, label: '分类' }], [firstBody])
    expect(model.getSnapshot().tabs[0]?.label).toBe('分类')
    expect(model.getSnapshot()).not.toBe(previous)
  })
  it('ignores reserved/duplicate ids and sorts ties stably with finite order', () => {
    const model = createBrowserViewsModel()
    model.sync(
      [
        tab(NATIVE_VIEW),
        tab('second', 'Second', 2),
        tab('first', 'First', 1),
        tab('first', 'Duplicate'),
        tab('tie', 'Tie', 1),
        tab('nan', 'NaN', Number.NaN),
      ],
      [],
    )
    expect(model.getSnapshot().tabs.map(({ id }) => id)).toEqual(['nan', 'first', 'tie', 'second'])
  })
})

describe('availability and fault fallback', () => {
  it('requires both metadata and a live keyed body, and returns native on unload', () => {
    const model = createBrowserViewsModel()
    const registration = body()
    model.sync([tab()], [])
    model.select(CLASSIFIED_VIEW)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    model.sync([tab()], [registration])
    model.select(CLASSIFIED_VIEW)
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    model.sync([tab()], [])
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    model.sync([], [registration])
    expect(model.getSnapshot().tabs).toEqual([])
  })
  it('fences registered-but-crashed bodies, recovers only a fresh registration and never auto-selects it', () => {
    const model = createBrowserViewsModel()
    const metadata = tab()
    const broken = body()
    model.sync([metadata], [broken])
    model.select(CLASSIFIED_VIEW)
    model.fault(broken.registration)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(model.getSnapshot().tabs[0]?.available).toBe(false)
    model.sync([metadata], [broken])
    model.select(CLASSIFIED_VIEW)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    model.sync([metadata], [body()])
    expect(model.getSnapshot().tabs[0]?.available).toBe(true)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    model.select(CLASSIFIED_VIEW)
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
  })
  it('keeps the active view when an unrelated background view faults', () => {
    const model = createBrowserViewsModel()
    const classifiedTab = tab(),
      classifiedBody = body(),
      otherTab = { id: 'other:view', label: 'Other', order: 1, registration: {} },
      otherBody = { id: 'other:view', registration: {} }
    model.sync([classifiedTab, otherTab], [classifiedBody, otherBody])
    model.select(CLASSIFIED_VIEW)
    model.fault(otherBody.registration)
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    // A repeated report for the same registration is not a new fault.
    model.fault(otherBody.registration)
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    // The faulted view itself cannot be selected any more.
    model.select('other:view')
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
  })
  it('local body boundary faults and crashed tab icons also return native', () => {
    const model = createBrowserViewsModel()
    const metadata = tab()
    model.sync([metadata], [body()])
    model.select(CLASSIFIED_VIEW)
    model.faultView(CLASSIFIED_VIEW)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    model.sync([metadata], [body()])
    model.select(CLASSIFIED_VIEW)
    model.fault(metadata.registration)
    expect(model.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
  })
})

it('a faulted active view returns native for this session without rewriting the preference', () => {
  // A transient crash (a plugin update mid-flight, a slow module) must not silently
  // rewrite the user's choice: the fallback is for this session, the stored preference
  // stays so the next load can restore it.
  const store = new Map<string, string>([['dsh.native-sidebar-adapter.active-view', CLASSIFIED_VIEW]])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  })
  try {
    const model = createBrowserViewsModel()
    const live = body()
    model.sync([tab()], [live])
    expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    model.fault(live.registration)
    expect(model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(store.get('dsh.native-sidebar-adapter.active-view')).toBe(CLASSIFIED_VIEW)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('a tab-only assembly fault preserves the healthy body and recovers with fresh tab identity', () => {
  const model = createBrowserViewsModel()
  const metadata = tab()
  const existingBody = body()
  model.sync([metadata], [existingBody])
  model.select(CLASSIFIED_VIEW)
  model.faultTab(CLASSIFIED_VIEW)
  expect(model.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
  model.sync([metadata], [existingBody])
  expect(model.getSnapshot().tabs).toEqual([])
  model.sync([tab()], [existingBody])
  expect(model.getSnapshot().tabs[0]?.available).toBe(true)
  model.select(CLASSIFIED_VIEW)
  expect(model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
})

it('registration generations change only on identity replacement, including same-label HMR', () => {
  const model = createBrowserViewsModel()
  const metadata = tab()
  const existingBody = body()
  model.sync([metadata], [existingBody])
  const previous = model.getSnapshot()
  model.sync([{ ...metadata }], [{ ...existingBody }])
  expect(model.getSnapshot()).toBe(previous)
  model.sync([tab()], [existingBody])
  const next = model.getSnapshot()
  expect(next.tabs[0]?.generation).not.toBe(previous.tabs[0]?.generation)
  expect(next.tabs[0]?.bodyGeneration).toBe(previous.tabs[0]?.bodyGeneration)
  model.sync([tab()], [body()])
  expect(model.getSnapshot().tabs[0]?.bodyGeneration).not.toBe(previous.tabs[0]?.bodyGeneration)
})

describe('active-only scroller broker', () => {
  it('preserves independent binders and ignores inactive bind/null churn', () => {
    const bind = vi.fn()
    const broker = createScrollerBroker(bind)
    const native = broker.contextFor(NATIVE_VIEW)
    const classified = broker.contextFor(CLASSIFIED_VIEW)
    expect(broker.contextFor(NATIVE_VIEW)).toBe(native)
    expect(native.useSectionScroller()).toBe(native.useSectionScroller())
    expect(native.useSectionScroller()).not.toBe(classified.useSectionScroller())
    const a = {} as HTMLElement
    const b = {} as HTMLElement
    native.useSectionScroller().bindScrollerRef(a)
    classified.useSectionScroller().bindScrollerRef(b)
    expect(bind.mock.calls).toEqual([[a]])
    broker.activate(CLASSIFIED_VIEW)
    expect(bind).toHaveBeenLastCalledWith(b)
    native.useSectionScroller().bindScrollerRef(null)
    expect(bind).toHaveBeenLastCalledWith(b)
    broker.activate(NATIVE_VIEW)
    expect(bind).toHaveBeenLastCalledWith(null)
    native.useSectionScroller().bindScrollerRef(a)
    expect(bind).toHaveBeenLastCalledWith(a)
    broker.dispose()
    native.useSectionScroller().bindScrollerRef(a)
    expect(bind).toHaveBeenLastCalledWith(null)
  })
  it('unbinds when active body disappears and binds a late active scroller', () => {
    const bind = vi.fn()
    const broker = createScrollerBroker(bind)
    broker.activate(CLASSIFIED_VIEW)
    expect(bind).toHaveBeenLastCalledWith(null)
    const context = broker.contextFor(CLASSIFIED_VIEW)
    const element = {} as HTMLElement
    context.useSectionScroller().bindScrollerRef(element)
    expect(bind).toHaveBeenLastCalledWith(element)
    context.useSectionScroller().bindScrollerRef(null)
    expect(bind).toHaveBeenLastCalledWith(null)
  })
})

it('native panel pins remain bare and Plugins cannot be unpinned', () => {
  const pins = createPanelPins()
  const initial = pins.unpinned.getSnapshot()
  pins.setPinned('plugins', false)
  pins.setPinned('files', true)
  expect(pins.unpinned.getSnapshot()).toBe(initial)
  pins.setPinned('files', false)
  expect(pins.unpinned.getSnapshot()).toEqual(['files'])
  const previous = pins.unpinned.getSnapshot()
  pins.setPinned('files', false)
  expect(pins.unpinned.getSnapshot()).toBe(previous)
  pins.setPinned('files', true)
  expect(pins.unpinned.getSnapshot()).toEqual([])
})
