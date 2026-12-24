import type { CheckoutState, Coverage, DirectoryEntry, DirectorySummary } from '../types.js'

/** A separate lightweight wire contract; never inserted into a detail snapshot. */
export type ClientDirectorySummary = DirectorySummary
export interface DirectorySummaryState {
  status: DirectoryStatus
  summary: ClientDirectorySummary | undefined
}
export interface DirectorySummaryStore {
  getSnapshot(sessionId: string): DirectorySummaryState
  subscribe(sessionId: string, listener: () => void): () => void
  retain(sessionId: string): { value?: DirectorySummaryState; dispose(): void }
  refresh(sessionId: string): void
  dispose(): void
  size(): number
}

/** Browser consumes only these validated fields from the richer Host contract. */
export type ClientDirectory = Pick<
  DirectoryEntry,
  'id' | 'repo' | 'branch' | 'kind' | 'path' | 'presence' | 'lastTime' | 'written' | 'lastWrittenAt'
>
export interface ClientHistory {
  id: string
  directoryIds: string[]
  sourceSeq: number
  lastSourceSeq: number
  time: number
  lastTime: number
  evidence: string[]
}
export interface ClientAgent {
  sessionId: string
  label: string
  relation: 'seat' | 'subagent' | 'teammate'
  coverage: Coverage
  directories: ClientDirectory[]
  history: ClientHistory[]
  latestDirectoryIds: string[]
  unresolvedPaths: Array<{ path: string }>
  /** The committed cwd, canonical when the Host has resolved it. */
  currentCwd: string | null
  lastActivityTime?: number
  writtenWorkspace?: string
  writtenWorkspaceAt?: number
}
export interface ClientSnapshot {
  schemaVersion: 1
  sessionId: string
  revision: string
  /** Canonical spelling from the Host; checkout paths are realpaths too, so this is an identity. */
  workspaceRoot: string | null
  coverage: Coverage
  agents: ClientAgent[]
  gitStatus?: Record<string, CheckoutState>
}
export interface Marker {
  sessionId: string
  label: string
  relation: ClientAgent['relation']
  startOnly?: boolean
}
export interface DirectoryRow extends ClientDirectory {
  key: string
  lastTime: number
  newestSessionId: string
  markerAgents: Marker[]
  startOnly?: boolean
}
export type DirectoryStatus = 'loading' | 'ready' | 'unavailable' | 'invalid' | 'failed' | 'capacity'
export interface DirectoryState {
  status: DirectoryStatus
  snapshot: ClientSnapshot | undefined
}
export interface DirectoryResponse {
  ok: boolean
  status: number
  headers?: Pick<Headers, 'get'> | undefined
  text(): Promise<string>
  body?: ReadableStream<Uint8Array> | null | undefined
}
export type DirectoryFetch = (url: string, init: RequestInit) => Promise<DirectoryResponse>
export interface DirectoryStoreOptions {
  routeUrl(): string
  fetch: DirectoryFetch
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  interval?: number
  setTimeout?: typeof setTimeout
  clearTimeout?: typeof clearTimeout
}
export interface StoreEntry {
  sessionId: string
  value: DirectoryState
  users: number
  listeners: Set<() => void>
  generation: number
  touched: number
  /** Last time the Host acknowledged a checkout Git status renewal. */
  lastGitDemand: number
  /** A Git renewal was demanded but has not run yet. */
  pendingGitDemand: boolean
  /** The request currently in flight carries the Git renewal demand. */
  gitDemandInFlight: boolean
  timer?: ReturnType<typeof setTimeout> | undefined
  request?: AbortController | undefined
}
export interface DirectoryStore {
  getSnapshot(sessionId: string): DirectoryState
  subscribe(sessionId: string, listener: () => void): () => void
  retain(sessionId: string): { value?: DirectoryState; dispose(): void }
  refresh(sessionId: string): void
  dispose(): void
  size(): number
}
