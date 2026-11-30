/** Native rc.5 contracts remain type-only; no implementation component is imported or exported. */
export type {
  SidebarBrandMarkOwnerProps,
  SidebarBrandNameOwnerProps,
  SidebarFooterActionOwnerProps,
  SidebarPanelActionEntry,
  SidebarPanelActionsOwnerProps,
  SidebarPanelIconOwnerProps,
  SidebarPanelMetadata,
  SidebarRootInjected,
  SidebarSectionOwnerProps,
  SidebarSessionActionOwnerProps,
  SidebarSettingsOwnerProps,
  SectionScroller,
  SidebarSectionHookContext,
  SidebarSectionInjected,
  UseSectionScroller,
} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarRootInjected } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SnapshotSource } from '../snapshot.ts'
import type { BrowserViewsSnapshot } from '../view-model.ts'
import type {} from './views.ts'
import type {} from '../locales.ts'

export interface AdapterRootInjected {
  readonly selectView: (id: string) => void
  readonly faultView: (id: string) => void
  readonly faultTab: (id: string) => void
  hooks: { views: SnapshotSource<BrowserViewsSnapshot> }
}

export type SidebarRootComponentProps = PropsRuntime<'sidebar'> &
  PropsRenderSlots<
    | 'sidebar.brand.mark'
    | 'sidebar.brand.name'
    | 'sidebar.toggle.badge'
    | 'sidebar.panellist.actions'
    | 'sidebar.workspaces'
    | 'sidebar.settings'
    | 'sidebar.footer.action'
    | 'sidebar.session.action'
    | 'sidebar.workspaces.view.tab'
    | 'sidebar.workspaces.view'
  > &
  PropsRenderFactories &
  InjectFace<SidebarRootInjected & AdapterRootInjected> &
  PropsLocale<'plugin.dev-kit.sidebar-shell'>
