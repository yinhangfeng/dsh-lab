/** Replaces only the shell. Official ui-workspace still registers the actual Browser. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelMetadata, SidebarRootInjected, SidebarSectionInjected } from './contract/slots.ts'
import type { AdapterRootInjected } from './contract/slots.ts'
import type { SidebarWorkspaceViewInjected } from './contract/views.ts'
import { createSnapshot } from './snapshot.ts'
import { createPanelPins } from './panel-pins.ts'
import {
  createBrowserViewsModel,
  NATIVE_VIEW,
  type BodyCandidate,
  type BrowserViewsModel,
  type ViewCandidate,
} from './view-model.ts'
import { SidebarRoot } from './SidebarRoot.tsx'
import { SidebarFallback } from './SidebarFallback.tsx'
import { HeaderLeadingControls } from './HeaderLeadingControls.tsx'
import { PanelIcon, PanelTrailing } from './PanelIcon.tsx'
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
 * Seats the sidebar entry declares. The full shell and the minimal fallback must declare
 * the same set: the registry lets one entry own a seat, and other plugins (the official
 * `ui-workspace` Browser among them) register into these keys, so a fallback that declared
 * less would fail their registrations instead of rendering them.
 */
const SHELL_CHILDREN = {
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
} as const
/**
 * Services this shell needs. The DevKit client entry already injects the first four;
 * `shortcuts` is added for the official session.search convention.
 */
export const inject = ['slots', 'layout', 'uiWorkspace', 'locale', 'shortcuts']

export interface SidebarShellOptions {
  /**
   * True when the profile asks for the official session list instead of DevKit's shell.
   * The registry allows one occupant per seat, so this is the manual escape hatch that
   * does not depend on DevKit's shell code working.
   */
  readonly useOfficial?: () => boolean
  /**
   * True when the profile hides the native Sessions tab from the view strip. Display only:
   * the official session list stays mounted and returns whenever no other view can render.
   */
  readonly hideNativeView?: () => boolean
  /** Live re-evaluation of {@link SidebarShellOptions.useOfficial} (the settings form). */
  readonly subscribe?: (listener: () => void) => () => void
}

/**
 * Claim the sidebar seat, and keep the claim in step with the settings switch.
 *
 * DevKit's bundle patch disables the official `ui-sidebar`, because the registry allows a
 * single declarer per seat and an entry may only render the seats it declared — two shells
 * cannot take turns on the same column. The column therefore must never depend on the full
 * shell alone: a claim that throws (a Host whose slot contract moved, an origin this build
 * rejects, a service that is missing) registers {@link SidebarFallback} instead, which
 * renders the official WorkspaceBrowser with minimal chrome.
 * @param ctx - the client Context
 * @param options - settings gate for the official session list
 * @returns disposer that releases the claim and the settings subscription
 */
export function apply(ctx: Context, options: SidebarShellOptions = {}): () => void {
  // A Host that dropped the shell contract keeps the rest of DevKit without a sidebar; it
  // also gets no dictionaries, so nothing is registered for a seat that cannot be claimed.
  const slots = ctx.slots as Partial<Context['slots']> | undefined
  if (typeof slots?.entriesOfSlot !== 'function' || typeof slots.subscribe !== 'function') return () => {}
  // Both claims render localized strings under this namespace, so it is registered once,
  // before either claim, instead of inside a claim that may throw.
  const dictionaries = ctx.locale.register(NS, { en, zh })
  // One model across claims: the settings switch reaches it live, and a shell swap keeps the
  // reader's selected view instead of re-reading storage into a second copy.
  const views = createBrowserViewsModel()
  let release: (() => void) | undefined
  let claimed: boolean | undefined
  const sync = (): void => {
    views.setHideNative(options.hideNativeView?.() === true)
    const official = options.useOfficial?.() === true
    // The settings form notifies on every snapshot replacement, including the one that
    // only marks the namespace `ready`. Re-claiming then would dispose the live entry
    // while it is still rendering, which the renderer reports as
    // `renderSlot(...) from a disposed registration` and the crashed view entry is then
    // retired by supervision. Only a real mode change may swap the claim.
    if (claimed === official) return
    claimed = official
    release?.()
    release = official ? claimMinimal(ctx, views) : claimWithFallback(ctx, views)
  }
  sync()
  const unsubscribe = options.subscribe?.(sync) ?? (() => {})
  return () => {
    unsubscribe()
    release?.()
    release = undefined
    dictionaries()
  }
}

/**
 * Claim the full shell, and register the minimal one if claiming throws.
 * @param ctx - the client Context
 * @param views - the shared view model the frame reads
 * @returns disposer for whichever claim won
 */
function claimWithFallback(ctx: Context, views: BrowserViewsModel): () => void {
  try {
    return claim(ctx, views)
  } catch (error) {
    console.error(
      'dev-kit: the sidebar shell could not claim the seat; rendering the official session list instead',
      error,
    )
    return claimMinimal(ctx, views)
  }
}

/**
 * Register the minimal shell: the official session list with the chrome a Session needs.
 * @param ctx - the client Context
 * @param views - the shared view model the frame reads
 * @returns disposer releasing the registration
 */
function claimMinimal(ctx: Context, views: BrowserViewsModel): () => void {
  const slots = ctx.slots as Partial<Context['slots']> | undefined
  if (typeof slots?.entriesOfSlot !== 'function' || typeof slots.subscribe !== 'function') return () => {}
  const panels = createSnapshot<readonly SidebarPanelMetadata[]>([])
  const panelPins = createPanelPins()
  const entryActions = createSnapshot(false)
  const noop = (): void => {}
  const registration = ctx.slots.inject('sidebar', function* () {
    // `sidebar.panellist` is declared by this factory, and other plugins register panel
    // entries into it; without it their registrations fail, so the fallback keeps the
    // factory even though it draws no panel icons.
    yield ctx.slots.registerFactory(
      {
        name: 'sidebar.panel.icon',
        scope: 'root',
        inline: true,
        children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } },
      },
      PanelIcon,
    )
    // `0.3.0` added the trailing seat beside the icon; a panel row draws it after its label.
    yield ctx.slots.registerFactory(
      {
        name: 'sidebar.panel.trailing',
        scope: 'root',
        inline: true,
        children: { 'sidebar.panellist.trailing': { kind: 'list', scope: 'root', inline: true } },
      },
      PanelTrailing,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar',
        locale: NS,
        children: { ...SHELL_CHILDREN },
        inject: (): SidebarRootInjected & AdapterRootInjected => ({
          startSession: (workspaceId) => {
            ctx.uiWorkspace.startSession(workspaceId)
          },
          toggleSidebar: () => {
            ctx.layout.toggleSidebar()
          },
          selectPanel: noop,
          setPinned: noop,
          trackEntryClick: noop,
          selectView: views.select,
          faultView: views.faultView,
          faultTab: views.faultTab,
          hooks: { panels, shortcuts: ctx.shortcuts.catalog, entryPins: panelPins.unpinned, entryActions, views },
        }),
      },
      SidebarFallback,
    )
  })
  return registration
}

/**
 * Claim the sidebar shell. It stays visually identical to the official shell until another
 * plugin registers a browser view: the tab strip only appears when `views.tabs` is non-empty.
 * @param ctx - the client Context
 * @param views - the shared view model the frame reads
 * @returns disposer releasing every registration this claim owns
 */
function claim(ctx: Context, views: BrowserViewsModel): () => void {
  // The platform always provides this surface. A partial stub (unit tests, a host that
  // dropped the shell contract) must not lose the rest of DevKit, so skip the shell
  // instead of throwing half-way through registration.
  const slots = ctx.slots as Partial<Context['slots']> | undefined
  if (typeof slots?.entriesOfSlot !== 'function' || typeof slots.subscribe !== 'function') return () => {}
  const panels = createSnapshot<readonly SidebarPanelMetadata[]>([])
  const panelPins = createPanelPins()
  const entryActions = createSnapshot(false)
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
  const disposers: Array<() => void> = []
  try {
    disposers.push(
      ctx.slots.inject('sidebar', function* () {
        yield ctx.slots.registerFactory(
          {
            name: 'sidebar.panel.icon',
            scope: 'root',
            inline: true,
            children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } },
          },
          PanelIcon,
        )
        yield ctx.slots.registerFactory(
          {
            name: 'sidebar.panel.trailing',
            scope: 'root',
            inline: true,
            children: { 'sidebar.panellist.trailing': { kind: 'list', scope: 'root', inline: true } },
          },
          PanelTrailing,
        )
        yield ctx.slots.register(
          {
            name: 'sidebar',
            locale: NS,
            children: { ...SHELL_CHILDREN },
            inject: injectProps,
          },
          SidebarRoot,
        )
        syncPanels()
        syncActions()
        syncViews()
      }),
      ctx.slots.inject('shell.leading', () =>
        ctx.slots.register(
          {
            name: 'shell.leading',
            locale: NS,
            inject: injectProps,
          },
          HeaderLeadingControls,
        ),
      ),
    )
  } catch (error) {
    // A half-claimed seat would block the fallback (a `single` seat rejects a second
    // registration), so hand every partial registration back before rethrowing.
    for (const dispose of disposers.splice(0).reverse()) dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}
