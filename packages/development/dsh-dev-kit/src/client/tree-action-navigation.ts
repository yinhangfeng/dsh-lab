/** Optional, instance-owned handoff. Only explicit sidebar navigation may accept it. */
export interface TreeActionNavigation {
  signal: AbortSignal
  current(): boolean
  prepare(): boolean | Promise<boolean>
  accepted(kind: 'terminal' | 'codeServerSidebar' | 'file'): void
}
export interface TreeActionRow {
  path: string
  isDir: boolean
  sessionId?: string
  child?: string
  fail?: (message: string) => void
  navigation?: TreeActionNavigation
}
