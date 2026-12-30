import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { MenuResolution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { TaskStateController } from './task-state-controller.ts'
import type { OrganizationPresetsController } from './presets-controller.ts'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionSearchArchived } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '../session-status.ts'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '../sidebar-shell/contract/slots.ts'
import type {} from '../sidebar-shell/contract/views.ts'
import type { OrganizationClientController } from '../../session-organization/types.ts'
import type { ORGANIZATION_NS } from './locale.ts'
import type { WorkspaceDirectoryActions } from './WorkspaceDirectoryDialog.tsx'

import type { EntryTemplate, EntryTemplateOutcome } from './entry-template.ts'
export type { EntryTemplate, EntryTemplateOutcome } from './entry-template.ts'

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
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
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
  /** Public directory operations for this view's add-only interaction. */
  readonly workspaceDirectory: WorkspaceDirectoryActions
  /**
   * Moves a Workspace in the public registry order; absent when the Host service cannot.
   * The registry order is shared with the official browser, so this is the same write.
   */
  readonly onReorderWorkspace?: (workspaceId: string, beforeWorkspaceId?: string) => Promise<boolean>

  readonly controller: OrganizationClientController
  /** Host-owned working/pending/idle mirror; the browser never owns this marker. */
  readonly states: TaskStateController
  /** Read-only Agent-preset roster behind the two entry dialogs. */
  readonly presets: OrganizationPresetsController
  readonly hooks: {
    readonly details: HostObservable<boolean>
    /** Add operations are available while the composed picker and public registry are live. */
    readonly workspaceAddAvailable: HostObservable<boolean>
    /**
     * Session UI status, supplied from `uiSession.sessionStatus`. The Host no longer
     * publishes this as a standard prop on newer versions, so the renderer synthesizes
     * `useSessionStatus` from this observable instead.
     */
    readonly sessionStatus: HostObservable<SessionStatusSnapshot>
    /** Id of the row menu currently open, so the hover chrome stays visible while it is. */
    readonly contextMenuOpener: HostObservable<string | null>
  }
  readonly onOpenSession: (sessionId: string) => void
  /**
   * Starts a blank Session in this workspace, applying the resolved entry template.
   * Resolves with what happened to the prompt so the list can report a kept draft.
   */
  readonly onStartSession: (
    workspaceId: string,
    template?: EntryTemplate,
    signal?: AbortSignal,
  ) => Promise<EntryTemplateOutcome | undefined>
  /** File the exact created or reused blank, await Host acceptance, then prepare and open it. */
  readonly onStartCategorySession: (
    workspaceId: string,
    taskSetId: string,
    template?: EntryTemplate,
    signal?: AbortSignal,
  ) => Promise<EntryTemplateOutcome | undefined>
  /** Reports a live approval/input block so the Host can persist `waiting`. */
  readonly onReportWaiting: (sessionId: string, waiting: boolean) => void
  /** Tells the Host a Session was opened (`unviewed` → `unacknowledged`). */
  readonly onViewSession: (sessionId: string) => void
  /**
   * Claims, or drops, the engagement the Host reads when a turn ends: the Session the reader
   * is actually in front of, as opposed to the one a view merely holds.
   */
  readonly onEngageSession: (sessionId: string | null) => void
  /**
   * Renames one Session through the Host's Session controller, the same hop the official
   * title double-click uses. Absent when the client Session runtime is unavailable, which
   * leaves the row's title inert instead of opening a dialog that cannot write.
   */
  readonly onRenameSession?: ((sessionId: string, title: string) => Promise<void>) | undefined
  /**
   * The row's own archive and pin buttons. They are the same public Workspace calls the
   * native row-action slot entries make; DevKit renders the buttons itself because a sibling
   * view cannot render that slot.
   */
  readonly onArchiveSession?: ((sessionId: string) => Promise<'archived' | 'busy' | 'failed'>) | undefined
  readonly onStopAndArchiveSession?: ((sessionId: string) => Promise<boolean>) | undefined
  readonly onUnarchiveSession?: ((sessionId: string) => Promise<void>) | undefined
  readonly onPinSession?: ((sessionId: string) => Promise<void>) | undefined
  readonly onUnpinSession?: ((sessionId: string) => Promise<void>) | undefined
  /**
   * Searches Session *content* through the Host, the same call the official browser makes.
   * The classified list keeps its own grouping, so it only needs the matching ids plus the
   * Host's own bound. `archived` mirrors the view's archive filter, because the Host's
   * search window is taken before this view filters rows. Absent when the client Session
   * runtime cannot stream searches, which leaves the search matching titles only.
   */
  readonly onSearchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
        archived: SessionSearchArchived,
      ) => Promise<{
        readonly ids: readonly string[]
        readonly hasMore: boolean
        readonly available: boolean
        readonly limit: number
      }>)
    | undefined
  readonly rememberMenu: (target: ContextMenuTarget) => void
  readonly closeOwnedMenu: (expectedTarget?: ContextMenuTarget) => void
  /**
   * Resolve the shared `workspace` menu contributions without opening the shared popup, so
   * this tab shows the official rename and delete next to its own category actions. Absent
   * when the Host exposes no context-menu service.
   */
  readonly resolveWorkspaceMenu?: ((target: ContextMenuTarget) => MenuResolution) | undefined
}
export type OrganizationBodyProps = Pick<
  PropsRuntime<'sidebar.workspaces.view'>,
  'wide' | 'active' | 'useSectionScroller' | 'useWorkspaces' | 'useSessions' | 'useSessionAccess' | 'useContextMenu'
> &
  PropsLocale<typeof ORGANIZATION_NS> &
  PropsRenderFactories &
  PropsRenderSlots<typeof ORGANIZATION_SECONDARY | typeof ORGANIZATION_TOOLBAR> &
  InjectFace<OrganizationViewInjected>
export type OrganizationSecondaryProps = OrganizationSecondaryOwnerProps &
  Pick<PropsRuntime<typeof ORGANIZATION_SECONDARY>, 'useSessions'> &
  PropsLocale<typeof ORGANIZATION_NS> &
  Pick<OrganizationViewInjected, 'controller'>
