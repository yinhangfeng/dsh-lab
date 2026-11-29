/**
 * Shared identity and the slice of the better-sidebar client service the Agent
 * file tree calls. The registration itself lives in `index.ts`, the bundle entry.
 */

/** Tab type identity; the package prefix keeps it clear of other plugins. */
export const TAB_ID = 'dev-kit:agent-tree'
/** The RPX configuration tab: one per session, switching projects inside it. */
export const RPX_TAB_ID = 'dev-kit:rpx'

export interface FileActionRowLike {
  path: string
  isDir: boolean
  root?: string | undefined
  sessionId?: string | undefined
}

export interface BetterSidebarTabs {
  registerTab(descriptor: {
    id: string
    title: string | (() => string)
    description?: string | (() => string)
    icon?: unknown
    order?: number
    single?: boolean
    component: (props: unknown) => unknown
    rightActions?: (ctx: unknown, scope: { sessionId: string }, state: unknown, tab: unknown, paneId: string) => unknown
  }): () => void
  /** Contribute a row-menu action to the file tree (feature `fileActions`). */
  registerFileAction?(descriptor: {
    id: string
    label: string | (() => string)
    icon?: unknown
    order?: number
    row?: boolean
    dirs?: boolean
    run: (row: { path: string; isDir: boolean; sessionId?: string }) => void | Promise<void>
  }): () => void
  openTab?(tab: { type: string; path: string; id: string; meta: { dir: boolean } }, target: { sessionId: string }): void
}
