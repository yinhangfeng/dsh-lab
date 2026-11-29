/** Replaces only the shell. Official ui-workspace still registers the actual Browser. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelMetadata, SidebarRootInjected, SidebarSectionInjected } from './contract/slots.ts'
import type { AdapterRootInjected } from './contract/slots.ts'
import type { SidebarWorkspaceViewInjected } from './contract/views.ts'
import { createSnapshot } from './snapshot.ts'
import { createPanelPins } from './panel-pins.ts'
import { createBrowserViewsModel, NATIVE_VIEW, type ViewCandidate, type BodyCandidate } from './view-model.ts'
import { SidebarRoot } from './SidebarRoot.tsx'
import { HeaderLeadingControls } from './HeaderLeadingControls.tsx'
import { PanelIcon } from './PanelIcon.tsx'
import { en, zh } from './locales.ts'

export type {
  SidebarBrandMarkOwnerProps,
  SidebarBrandNameOwnerProps,
  SidebarFooterActionOwnerProps,
  SidebarPanelActionEntry,
  SidebarPanelActionsOwnerProps,
  SidebarPanelIconOwnerProps,
  SidebarPanelMetadata,
  SidebarSectionOwnerProps,
  SidebarSessionActionOwnerProps,
  SidebarSettingsOwnerProps,
  SectionScroller,
  SidebarSectionHookContext,
  UseSectionScroller,
} from './contract/slots.ts'
export type {
  SidebarWorkspaceViewOwnerProps,
  SidebarWorkspaceViewTabOwnerProps,
  SidebarWorkspaceViewInjected,
} from './contract/views.ts'
export type { SidebarAdapterKey } from './locales.ts'

const NS = 'plugin.dev-kit.sidebar-shell'
const SECTION_INJECT: SidebarSectionInjected = {
  hooks: { sectionScroller: (_standard, { useSectionScroller }) => useSectionScroller },
}
const VIEW_INJECT: SidebarWorkspaceViewInjected = {
  hooks: { sectionScroller: (_standard, { useSectionScroller }) => useSectionScroller },
}
/**
 * Services this shell needs. The DevKit client entry already injects the first four;
 * `shortcuts` is added for the official session.search convention.
 */
export const inject = ['slots', 'layout', 'uiWorkspace', 'locale', 'shortcuts']

/**
 * Claim the sidebar shell. DevKit's bundle patch disables the official `ui-sidebar`,
 * so this occupant is what renders the left column. It stays visually identical to
 * the official shell until another plugin registers a browser view: the tab strip
 * only appears when `views.tabs` is non-empty.
 */
export function apply(ctx: Context): void {
  // The platform always provides this surface. A partial stub (unit tests, a host that
  // dropped the shell contract) must not lose the rest of DevKit, so skip the shell
  // instead of throwing half-way through registration.
  const slots = ctx.slots as Partial<Context['slots']> | undefined
  if (typeof slots?.entriesOfSlot !== 'function' || typeof slots.subscribe !== 'function') return
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'native-sidebar-adapter: dictionaries')
  const panels = createSnapshot<readonly SidebarPanelMetadata[]>([])
  const panelPins = createPanelPins()
  const entryActions = createSnapshot(false)
  const views = createBrowserViewsModel()
  const syncPanels = (): void => {
    const next = ctx.slots
      .entriesOfSlot('sidebar.panellist')
      .map(({ options }) => ({
        id: options.id as MainPanelId,
        order: options.order ?? 0,
        label: resolveSlotLabel(options.label) ?? options.id!,
      }))
      .sort((a, b) => a.order - b.order)
    const previous = panels.getSnapshot()
    if (
      previous.length === next.length &&
      previous.every((panel, index) => {
        const candidate = next[index]!
        return panel.id === candidate.id && panel.order === candidate.order && panel.label === candidate.label
      })
    )
      return
    panels.set(next)
  }
  const syncActions = (): void => {
    entryActions.set(ctx.slots.entriesOfSlot('sidebar.panellist.actions').length > 0)
  }
  const syncViews = (): void => {
    const tabs: ViewCandidate[] = []
    for (const entry of ctx.slots.entriesOfSlot('sidebar.workspaces.view.tab')) {
      const id: unknown = entry.options.id
      if (typeof id !== 'string' || id.trim().length === 0) {
        views.fault(entry)
        continue
      }
      try {
        const resolved: unknown = resolveSlotLabel(entry.options.label)
        if (resolved !== undefined && typeof resolved !== 'string') {
          views.fault(entry)
          continue
        }
        tabs.push({ id, label: resolved ?? id, order: entry.options.order ?? 0, registration: entry })
      } catch {
        views.fault(entry)
      }
    }
    const bodies: BodyCandidate[] = []
    for (const entry of ctx.slots.entriesOfSlot('sidebar.workspaces.view')) {
      const id: unknown = entry.options.key
      if (typeof id !== 'string' || id.trim().length === 0) {
        views.fault(entry)
        continue
      }
      bodies.push({ id, registration: entry })
    }
    views.sync(tabs, bodies)
  }
  ctx.effect(() => ctx.slots.subscribe('sidebar.panellist', syncPanels), 'native-sidebar-adapter: panels')
  ctx.effect(
    () => ctx.slots.subscribe('sidebar.panellist.actions', syncActions),
    'native-sidebar-adapter: panel actions',
  )
  ctx.effect(() => ctx.slots.subscribe('sidebar.workspaces.view.tab', syncViews), 'native-sidebar-adapter: view tabs')
  ctx.effect(() => ctx.slots.subscribe('sidebar.workspaces.view', syncViews), 'native-sidebar-adapter: view bodies')
  ctx.effect(
    () =>
      ctx.locale.subscribe(() => {
        syncPanels()
        syncViews()
      }),
    'native-sidebar-adapter: labels',
  )
  // entriesOfSlot excludes abdicated winners. Supervision also fences registered-but-crashed
  // entries (including reports that do not abdicate); re-registration has a new identity.
  ctx.effect(
    () =>
      ctx.slots.onEntryError((key, registration) => {
        if (key !== 'sidebar.workspaces.view' && key !== 'sidebar.workspaces.view.tab') return
        // `fault` already returns to the native pane when the crashed entry is the
        // active view; a background crash only retires that entry.
        views.fault(registration)
      }),
    'native-sidebar-adapter: body supervision',
  )
  const injectProps = (): SidebarRootInjected & AdapterRootInjected => ({
    startSession: (workspaceId) => {
      ctx.uiWorkspace.startSession(workspaceId)
    },
    toggleSidebar: () => {
      ctx.layout.toggleSidebar()
    },
    selectPanel: (id) => {
      ctx.layout.selectPanel(id)
    },
    setPinned: panelPins.setPinned,
    trackEntryClick: (attributes) => {
      ctx.get('productAnalytics')?.track('sidebar_menu_click', attributes)
    },
    selectView: views.select,
    faultView: views.faultView,
    faultTab: views.faultTab,
    hooks: { panels, shortcuts: ctx.shortcuts.catalog, entryPins: panelPins.unpinned, entryActions, views },
  })
  ctx.slots.inject('sidebar', function* () {
    yield ctx.slots.registerFactory(
      {
        name: 'sidebar.panel.icon',
        scope: 'root',
        children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } },
      },
      PanelIcon,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar',
        locale: NS,
        children: {
          'sidebar.brand.mark': { kind: 'single', scope: 'root' },
          'sidebar.brand.name': { kind: 'single', scope: 'root' },
          'sidebar.toggle.badge': { kind: 'single', scope: 'root' },
          'sidebar.panellist.actions': { kind: 'list', scope: 'root' },
          'sidebar.workspaces': { kind: 'single', scope: 'root', inject: SECTION_INJECT },
          'sidebar.workspaces.view.tab': { kind: 'list', scope: 'root' },
          'sidebar.workspaces.view': { kind: 'keyed', scope: 'root', inject: VIEW_INJECT },
          'sidebar.settings': { kind: 'single', scope: 'root' },
          'sidebar.footer.action': { kind: 'list', scope: 'root' },
          'sidebar.session.action': { kind: 'hoc', scope: 'root' },
        },
        inject: injectProps,
      },
      SidebarRoot,
    )
    syncPanels()
    syncActions()
    syncViews()
  })
  ctx.slots.inject('shell.leading', () =>
    ctx.slots.register(
      {
        name: 'shell.leading',
        locale: NS,
        inject: injectProps,
      },
      HeaderLeadingControls,
    ),
  )
}
