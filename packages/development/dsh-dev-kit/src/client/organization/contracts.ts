import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { MenuResolution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { TaskStateController } from './task-state-controller.ts'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '../sidebar-shell/contract/slots.ts'
import type {} from '../sidebar-shell/contract/views.ts'
import type { OrganizationClientController } from '../../session-organization/types.ts'
import type { ORGANIZATION_NS } from './locale.ts'

export const ORGANIZATION_SECONDARY = 'dev-kit.session-organization.row.secondary'
export const ORGANIZATION_SECONDARY_DEFAULT = 'dev-kit:assignment-summary'
export const ORGANIZATION_TOOLBAR = 'dev-kit.session-organization.toolbar'
export const ORGANIZATION_TOOLBAR_DEFAULT = 'dev-kit:batch-organization'
export interface OrganizationSecondaryOwnerProps {
  readonly sessionId: string
  readonly workspaceId: string
  readonly taskSetId: string | null
}
/** One workspace toolbar occurrence; activity and geometry are independent, truthful facts. */
export interface OrganizationToolbarOwnerProps {
  readonly workspaceId: string
  readonly active: boolean
  readonly wide: boolean
  /** Exact eligible root Sessions; 0 hides the action. */
  readonly unclassified: number
  readonly sessionIds: readonly string[]
  /** The header menu owns the trigger; the panel follows this state. */
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** Refresh the owned list after acknowledged Host application, never roll back assignments. */
  readonly onApplied: () => void
}
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Owned classified rows only. Root scope deliberately establishes no Session binding. */
    'dev-kit.session-organization.row.secondary': {
      kind: 'list'
      scope: 'root'
      owner: OrganizationSecondaryOwnerProps
    }
    /** Workspace-level owned actions, not a private native Row or Session binding. */
    'dev-kit.session-organization.toolbar': {
      kind: 'list'
      scope: 'root'
      owner: OrganizationToolbarOwnerProps
    }
  }
}
export interface OrganizationViewInjected {
  /** Adds a Workspace through the public directory flow; absent when it is unavailable. */
  readonly onAddWorkspace?: () => Promise<boolean>
  /**
   * Moves a Workspace in the public registry order; absent when the Host service cannot.
   * The registry order is shared with the official browser, so this is the same write.
   */
  readonly onReorderWorkspace?: (workspaceId: string, beforeWorkspaceId?: string) => Promise<boolean>

  readonly controller: OrganizationClientController
  /** Host-owned working/pending/idle mirror; the browser never owns this marker. */
  readonly states: TaskStateController
  readonly hooks: { readonly details: HostObservable<boolean> }
  readonly onOpenSession: (sessionId: string) => void
  /** Starts a blank Session in this workspace; the list then assigns it to the category. */
  readonly onStartSession: (workspaceId: string) => void
  /** Reports a live approval/input block so the Host can persist `waiting`. */
  readonly onReportWaiting: (sessionId: string, waiting: boolean) => void
  /** Tells the Host a Session was opened (`unviewed` → `unacknowledged`). */
  readonly onViewSession: (sessionId: string) => void
  readonly rememberMenu: (target: ContextMenuTarget) => void
  readonly closeOwnedMenu: () => void
  /**
   * Resolve the shared `workspace` menu contributions without opening the shared popup, so
   * this tab shows the official rename and delete next to its own category actions. Absent
   * when the Host exposes no context-menu service.
   */
  readonly resolveWorkspaceMenu?: ((target: ContextMenuTarget) => MenuResolution) | undefined
}
export type OrganizationBodyProps = Pick<
  PropsRuntime<'sidebar.workspaces.view'>,
  'wide' | 'active' | 'useSectionScroller' | 'useWorkspaces' | 'useSessions' | 'useSessionStatus' | 'useContextMenu'
> &
  PropsLocale<typeof ORGANIZATION_NS> &
  PropsRenderFactories &
  PropsRenderSlots<typeof ORGANIZATION_SECONDARY | typeof ORGANIZATION_TOOLBAR> &
  InjectFace<OrganizationViewInjected>
export type OrganizationSecondaryProps = OrganizationSecondaryOwnerProps &
  Pick<PropsRuntime<typeof ORGANIZATION_SECONDARY>, 'useSessions'> &
  PropsLocale<typeof ORGANIZATION_NS> &
  Pick<OrganizationViewInjected, 'controller'>
