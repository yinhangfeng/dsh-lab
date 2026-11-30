import type { SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  SidebarSectionHookContext,
  SidebarSectionOwnerProps,
  UseSectionScroller,
} from '@deepseek-ai/dsh-client-ui-sidebar/client'

export type {
  SidebarSectionHookContext,
  SectionScroller,
  UseSectionScroller,
} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** Icon only: the adapter owns the tab button, localized label, selection and keyboard navigation. */
export interface SidebarWorkspaceViewTabOwnerProps {
  readonly size: number
  readonly active: boolean
}

/** Extension body receives real geometry, not a wide=false disguise of inactive state. */
export interface SidebarWorkspaceViewOwnerProps extends SidebarSectionOwnerProps {
  /** Stop extension-owned work and dismiss extension-owned portals when false. */
  readonly active: boolean
}

export interface SidebarWorkspaceViewInjected {
  hooks: { sectionScroller: SlotHookFactory<'sidebar.workspaces.view', UseSectionScroller> }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** id/label/order metadata; optional occupant draws only an icon (null is valid). Native is reserved. */
    'sidebar.workspaces.view.tab': {
      kind: 'list'
      scope: 'root'
      owner: SidebarWorkspaceViewTabOwnerProps
    }
    /** Register key matching the tab id. DevKit's stable id/key is dev-kit:classified. */
    'sidebar.workspaces.view': {
      kind: 'keyed'
      scope: 'root'
      owner: SidebarWorkspaceViewOwnerProps
      hookContext: SidebarSectionHookContext
      inject: SidebarWorkspaceViewInjected
    }
  }
}
