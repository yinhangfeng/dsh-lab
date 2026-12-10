import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { apply, inject, type SidebarShellOptions } from '../../src/client/sidebar-shell/index.ts'
import { SidebarFallback } from '../../src/client/sidebar-shell/SidebarFallback.tsx'
import type {
  AdapterRootInjected,
  SidebarRootInjected,
  SidebarSectionHookContext,
} from '../../src/client/sidebar-shell/contract/slots.ts'
import { createSnapshot } from '../../src/client/sidebar-shell/snapshot.ts'
import { CLASSIFIED_VIEW, NATIVE_VIEW } from '../../src/client/sidebar-shell/view-model.ts'

interface Entry {
  options: { id?: unknown; key?: unknown; label?: unknown; order?: number }
}
interface Registration {
  name: string
  locale?: string
  inject?: () => SidebarRootInjected & AdapterRootInjected
  children?: Record<
    string,
    {
      kind: string
      scope: string
      inject?: {
        hooks: {
          sectionScroller: (
            standard: unknown,
            context: SidebarSectionHookContext,
          ) => SidebarSectionHookContext['useSectionScroller']
        }
      }
    }
  >
}
interface FixtureSetup {
  /** Fail the registration of this seat, as a Host with a moved contract would. */
  fail?: string
  options?: SidebarShellOptions
}
function fixture(setup: FixtureSetup = {}) {
  const entries = new Map<string, Entry[]>()
  const subscriptions = new Map<string, Set<() => void>>()
  const localeListeners = new Set<() => void>()
  const errors = new Set<(key: string, registration: object) => void>()
  const registrations: Registration[] = []
  const components: unknown[] = []
  const factories: Registration[] = []
  const released: string[] = []
  // The injected failure fires once: the fallback then registers the same seat name.
  let failed = false
  const effects: (() => void)[] = []
  const dictionaries = vi.fn((_namespace: string, _dictionaries: unknown) => () => {})
  const startSession = vi.fn()
  const toggleSidebar = vi.fn()
  const selectPanel = vi.fn()
  const track = vi.fn()
  const ctx = {
    locale: {
      register: dictionaries,
      subscribe: (listener: () => void) => {
        localeListeners.add(listener)
        return () => {
          localeListeners.delete(listener)
        }
      },
    },
    slots: {
      entriesOfSlot: (key: string) => [...(entries.get(key) ?? [])],
      subscribe: (key: string, listener: () => void) => {
        const set = subscriptions.get(key) ?? new Set()
        subscriptions.set(key, set)
        set.add(listener)
        return () => {
          set.delete(listener)
        }
      },
      onEntryError: (listener: (key: string, registration: object) => void) => {
        errors.add(listener)
        return () => {
          errors.delete(listener)
        }
      },
      inject: (key: string, callback: () => unknown) => {
        const result = callback()
        if (result !== null && typeof result === 'object' && Symbol.iterator in result) {
          for (const item of result as Iterable<unknown>) void item
        }
        return () => {
          released.push(key)
        }
      },
      register: (registration: Registration, component?: unknown) => {
        if (setup.fail === registration.name && !failed) {
          failed = true
          throw new Error(`slot "${registration.name}" is not declared`)
        }
        registrations.push(registration)
        components.push(component)
        return () => {}
      },
      registerFactory: (registration: Registration) => {
        factories.push(registration)
        return () => {}
      },
    },
    uiWorkspace: { startSession },
    layout: { toggleSidebar, selectPanel },
    shortcuts: { catalog: createSnapshot([]) },
    get: () => ({ track }),
    effect: (setup: () => (() => void) | void) => {
      const dispose = setup()
      if (dispose) effects.push(dispose)
    },
  }
  const release = apply(ctx as unknown as Context, setup.options)
  const root = registrations.find(({ name }) => name === 'sidebar')!
  const props = root.inject!()
  return {
    root,
    props,
    release,
    components,
    released,
    registrations,
    factories,
    dictionaries,
    startSession,
    toggleSidebar,
    selectPanel,
    track,
    entries,
    errors,
    subscriptions,
    localeListeners,
    sync: (key: string) => {
      for (const listener of subscriptions.get(key) ?? []) listener()
    },
    dispose: () => {
      for (const dispose of effects.reverse()) dispose()
    },
  }
}

describe('registration/injection regression (Cordis/registry doubles)', () => {
  it('preserves every native seat, declares extra public seats and binds both section hook contexts', () => {
    const f = fixture()
    expect(inject).toEqual(['slots', 'layout', 'uiWorkspace', 'locale', 'shortcuts'])
    expect(f.factories[0]?.name).toBe('sidebar.panel.icon')
    expect(f.factories[0]?.children?.['sidebar.panellist']).toEqual({ kind: 'list', scope: 'root' })
    expect(Object.keys(f.root.children!)).toEqual([
      'sidebar.brand.mark',
      'sidebar.brand.name',
      'sidebar.toggle.badge',
      'sidebar.panellist.actions',
      'sidebar.workspaces',
      'sidebar.workspaces.view.tab',
      'sidebar.workspaces.view',
      'sidebar.settings',
      'sidebar.footer.action',
      'sidebar.session.action',
    ])
    expect(f.root.children!['sidebar.workspaces.view.tab']).toEqual({ kind: 'list', scope: 'root' })
    expect(f.root.children!['sidebar.workspaces.view']?.kind).toBe('keyed')
    const useSectionScroller = () => ({ bindScrollerRef: () => {} })
    for (const key of ['sidebar.workspaces', 'sidebar.workspaces.view']) {
      expect(f.root.children![key]?.inject?.hooks.sectionScroller({}, { useSectionScroller })).toBe(useSectionScroller)
    }
    expect(f.registrations.map(({ name }) => name)).toEqual(['sidebar', 'shell.leading'])
    expect(f.dictionaries.mock.calls[0]?.[0]).toBe('plugin.dev-kit.sidebar-shell')
    f.dispose()
  })
  it('normalizes registry metadata and Locale events without replacing bare source identities', () => {
    const f = fixture()
    let label = 'Classified'
    const metadata = { options: { id: CLASSIFIED_VIEW, label: () => label, order: 4 } }
    const body = { options: { key: CLASSIFIED_VIEW } }
    f.entries.set('sidebar.workspaces.view.tab', [metadata])
    f.entries.set('sidebar.workspaces.view', [body])
    f.sync('sidebar.workspaces.view.tab')
    const source = f.props.hooks.views
    const previous = source.getSnapshot()
    f.sync('sidebar.workspaces.view')
    expect(source.getSnapshot()).toBe(previous)
    expect(f.root.inject!().hooks.views).toBe(source)
    label = '分类'
    for (const listener of f.localeListeners) listener()
    expect(source.getSnapshot().tabs[0]?.label).toBe('分类')
    f.props.selectView(CLASSIFIED_VIEW)
    expect(source.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    // registered-but-crashed report, no mock abdication/removal: still must return native.
    for (const listener of f.errors) listener('sidebar.workspaces.view', body)
    expect(source.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(source.getSnapshot().tabs[0]?.available).toBe(false)
    f.entries.set('sidebar.workspaces.view', [{ options: { key: CLASSIFIED_VIEW } }])
    f.sync('sidebar.workspaces.view')
    expect(source.getSnapshot().tabs[0]?.available).toBe(true)
    expect(source.getSnapshot().active).toBe(NATIVE_VIEW)
    f.dispose()
    expect(f.errors.size).toBe(0)
    expect(f.localeListeners.size).toBe(0)
    expect([...f.subscriptions.values()].every((set) => set.size === 0)).toBe(true)
  })
  it('contains extra-tab label callback failures without piercing the shell', () => {
    const f = fixture()
    const metadata = { options: { id: CLASSIFIED_VIEW, label: () => 'Classified' } }
    f.entries.set('sidebar.workspaces.view.tab', [metadata])
    f.entries.set('sidebar.workspaces.view', [{ options: { key: CLASSIFIED_VIEW } }])
    f.sync('sidebar.workspaces.view')
    f.props.selectView(CLASSIFIED_VIEW)
    metadata.options.label = () => {
      throw new Error('broken localized tab label')
    }
    expect(() => {
      f.sync('sidebar.workspaces.view.tab')
    }).not.toThrow()
    expect(f.props.hooks.views.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
    f.dispose()
  })
  it.each([{ invalid: true }, () => ({ invalid: true }), () => 42, () => null])(
    'fences non-string raw JS tab labels and returns native without a shell render error',
    (label) => {
      const f = fixture()
      const metadata: Entry = { options: { id: CLASSIFIED_VIEW, label: 'Classified' } }
      const body: Entry = { options: { key: CLASSIFIED_VIEW } }
      f.entries.set('sidebar.workspaces.view.tab', [metadata])
      f.entries.set('sidebar.workspaces.view', [body])
      f.sync('sidebar.workspaces.view')
      f.props.selectView(CLASSIFIED_VIEW)
      metadata.options.label = label
      expect(() => {
        f.sync('sidebar.workspaces.view.tab')
      }).not.toThrow()
      expect(f.props.hooks.views.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
      // Fault only the invalid tab; a fresh metadata registration can reuse the healthy body.
      f.entries.set('sidebar.workspaces.view.tab', [{ options: { id: CLASSIFIED_VIEW, label: 'Recovered' } }])
      f.sync('sidebar.workspaces.view.tab')
      expect(f.props.hooks.views.getSnapshot().tabs[0]?.available).toBe(true)
      f.dispose()
    },
  )
  it.each([undefined, null, '', '  ', 42, { invalid: true }])('filters invalid raw tab ids and body keys: %s', (id) => {
    const f = fixture()
    f.entries.set('sidebar.workspaces.view.tab', [{ options: { id, label: 'Invalid' } }])
    f.entries.set('sidebar.workspaces.view', [{ options: { key: id } }])
    expect(() => {
      f.sync('sidebar.workspaces.view.tab')
    }).not.toThrow()
    expect(f.props.hooks.views.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
    f.dispose()
  })
  it('invalidating an active body key returns native without poisoning valid tab metadata', () => {
    const f = fixture()
    const body: Entry = { options: { key: CLASSIFIED_VIEW } }
    f.entries.set('sidebar.workspaces.view.tab', [{ options: { id: CLASSIFIED_VIEW, label: 'Classified' } }])
    f.entries.set('sidebar.workspaces.view', [body])
    f.sync('sidebar.workspaces.view')
    f.props.selectView(CLASSIFIED_VIEW)
    body.options.key = { invalid: true }
    f.sync('sidebar.workspaces.view')
    expect(f.props.hooks.views.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.props.hooks.views.getSnapshot().tabs[0]?.available).toBe(false)
    f.dispose()
  })
  it('uses only injected native navigation actions and keeps panel labels/pins reactive', () => {
    const f = fixture()
    f.entries.set('sidebar.panellist', [
      { options: { id: 'files', label: 'Files', order: 2 } },
      { options: { id: 'plugins', order: 1 } },
    ])
    f.sync('sidebar.panellist')
    expect(f.props.hooks.panels.getSnapshot().map(({ id }) => id)).toEqual(['plugins', 'files'])
    f.entries.set('sidebar.panellist.actions', [{ options: { id: 'customize' } }])
    f.sync('sidebar.panellist.actions')
    expect(f.props.hooks.entryActions.getSnapshot()).toBe(true)
    f.props.startSession()
    f.props.toggleSidebar()
    f.props.selectPanel('files' as MainPanelId)
    f.props.trackEntryClick({ menu_name: 'more', position: 'sidebar' })
    expect(f.startSession).toHaveBeenCalledOnce()
    expect(f.toggleSidebar).toHaveBeenCalledOnce()
    expect(f.selectPanel).toHaveBeenCalledWith('files')
    expect(f.track).toHaveBeenCalledWith('sidebar_menu_click', { menu_name: 'more', position: 'sidebar' })
    f.dispose()
  })
})

describe('sidebar shell fallback', () => {
  const SEATS = [
    'sidebar.brand.mark',
    'sidebar.brand.name',
    'sidebar.toggle.badge',
    'sidebar.panellist.actions',
    'sidebar.workspaces',
    'sidebar.workspaces.view.tab',
    'sidebar.workspaces.view',
    'sidebar.settings',
    'sidebar.footer.action',
    'sidebar.session.action',
  ]
  it('renders the minimal shell when claiming the seat throws', () => {
    // The registry allows one occupant, so a failed claim must not leave the column
    // without a declarer: the entry registers the official session list instead, and says
    // why in the console so the failure is diagnosable.
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fixture({ fail: 'sidebar' })
    expect(f.registrations.map(({ name }) => name)).toEqual(['sidebar'])
    expect(f.components).toEqual([SidebarFallback])
    expect(reported).toHaveBeenCalledWith(
      'dev-kit: the sidebar shell could not claim the seat; rendering the official session list instead',
      expect.any(Error),
    )
    reported.mockRestore()
    f.dispose()
  })
  it('declares every seat the full shell declares, so other plugins still register', () => {
    const full = fixture()
    const minimal = fixture({ options: { useOfficial: () => true } })
    expect(Object.keys(minimal.root.children!).sort()).toEqual([...SEATS].sort())
    expect(Object.keys(minimal.root.children!)).toEqual(Object.keys(full.root.children!))
    // Panel entries are declared by the icon factory, which several plugins register into;
    // `0.3.0` added the trailing factory beside it.
    expect(minimal.factories.map(({ name }) => name)).toEqual(['sidebar.panel.icon', 'sidebar.panel.trailing'])
    full.dispose()
    minimal.dispose()
  })
  it('renders the minimal shell when the switch asks for the official session list', () => {
    const f = fixture({ options: { useOfficial: () => true } })
    expect(f.components).toEqual([SidebarFallback])
    f.dispose()
  })
  it('swaps the claim when the switch changes and restores the full shell when it clears', () => {
    let official = false
    const listeners = new Set<() => void>()
    const f = fixture({
      options: {
        useOfficial: () => official,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      },
    })
    official = true
    for (const listener of listeners) listener()
    expect(f.components.at(-1)).toBe(SidebarFallback)
    official = false
    for (const listener of listeners) listener()
    // A full claim registers the seat and the header controls; the minimal one registers
    // only the seat.
    expect(f.components).toHaveLength(5)
    expect(f.components.at(-1)).not.toBe(SidebarFallback)
    f.dispose()
  })
})
describe('sidebar claim churn', () => {
  it('keeps the claim when the settings form repeats the same value', () => {
    // The form notifies on every snapshot replacement, including the one that only marks
    // the namespace ready. Re-claiming there disposed the live entry while it was still
    // rendering (`renderSlot(...) from a disposed registration`) and retired the view.
    const listeners = new Set<() => void>()
    const f = fixture({
      options: {
        useOfficial: () => false,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      },
    })
    expect(f.registrations.map(({ name }) => name)).toEqual(['sidebar', 'shell.leading'])
    for (let round = 0; round < 3; round++) for (const listener of listeners) listener()
    expect(f.registrations.map(({ name }) => name)).toEqual(['sidebar', 'shell.leading'])
    expect(f.released).toEqual([])
    f.dispose()
  })
})
describe('native Sessions tab switch', () => {
  it('reaches the shared view model on the first claim and on every later settings notification', () => {
    const listeners = new Set<() => void>()
    let hidden = false
    const f = fixture({
      options: {
        hideNativeView: () => hidden,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      },
    })
    const views = f.props.hooks.views
    expect(views.getSnapshot().hideNative).toBe(false)
    hidden = true
    for (const listener of listeners) listener()
    expect(views.getSnapshot().hideNative).toBe(true)
    // Display only: the switch never swaps the claim or disposes the live entry.
    expect(f.registrations.map(({ name }) => name)).toEqual(['sidebar', 'shell.leading'])
    expect(f.released).toEqual([])
    f.dispose()
  })
})
