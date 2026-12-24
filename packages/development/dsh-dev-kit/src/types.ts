/** Public read-only wire contract. Never use a browse root as execution cwd or authorization. */
export const DIRECTORIES_ROUTE = '/dev-kit/api/directories'
export const DIRECTORY_SUMMARY_ROUTE = '/dev-kit/api/directory-summary'
export const SCHEMA_VERSION = 1
export type Presence = 'present' | 'removed' | 'inaccessible' | 'unresolved'
export type Evidence = 'cwd-change' | 'execution-directory' | 'file-path' | 'shell-literal' | 'provider-start'
export interface Coverage {
  status: 'complete' | 'partial' | 'start-only' | 'unavailable'
  /** Inclusive source event watermark; -1 means no events. */
  throughSeq: number
  sourceThroughSeq: number
  inheritedEventCount: number
  truncated: boolean
  unknownExecutions: number
  unresolvedPaths: number
  notes: string[]
}
export interface DirectoryEntry {
  id: string
  /** Canonical Git common directory: repository identity, not a remote URL. */
  repositoryId: string
  repo: string
  branch: string | null
  kind: 'primary' | 'worktree' | 'submodule'
  path: string
  presence: Presence
  firstSourceSeq: number
  lastSourceSeq: number
  /** Last confirmed use time, retained independently of clipped switch intervals. */
  lastTime?: number
  uses: number
  /** Confirmed past file mutation by this Agent in this exact checkout; absence is unknown. */
  written?: true
  /** Unix milliseconds when the confirming result was appended to the Session, not an IO clock. */
  lastWrittenAt?: number
}
export interface HistoryEntry {
  id: string
  /** Simultaneous group in stable adapter field order, not a fabricated A → B sequence. */
  directoryIds: string[]
  /** Convenience only for a single-directory interval. */
  directoryId?: string
  sourceSeq: number
  lastSourceSeq: number
  time: number
  lastTime: number
  evidence: Evidence[]
  count: number
}
export interface UnresolvedPath {
  path: string
  inputPath: string
  sourceSeq: number
  presence: Presence
}
export interface AgentDirectories {
  sessionId: string
  label: string
  relation: 'seat' | 'subagent' | 'teammate'
  coverage: Coverage
  directories: DirectoryEntry[]
  history: HistoryEntry[]
  unresolvedPaths: UnresolvedPath[]
  latestDirectoryId?: string
  latestDirectoryIds: string[]
  /** Only committed Session cwd, canonical when the Host has resolved it. */
  currentCwd: string | null
  startCwd?: string
  /** Latest committed event time from this Agent's own Session, excluding inherited history. */
  lastActivityTime?: number
  /** Confirmed mutation of workspace-root files, not of a nested checkout. */
  writtenWorkspace?: string
  writtenWorkspaceAt?: number
}
export interface CheckoutTracking {
  /** Compared only against local cached upstream refs; never contacts a remote. */
  state: 'synced' | 'ahead' | 'behind' | 'diverged' | 'no-upstream' | 'detached' | 'unborn' | 'unknown'
  ahead?: number
  behind?: number
}
export interface CheckoutState {
  state: 'clean' | 'dirty' | 'unknown' | 'non-git'
  tracking?: CheckoutTracking
  checkedAt: number
  /**
   * The observation outlived its freshness window and no replacement has landed yet.
   * It is still shown — a badge that blanks out is worse than a slightly old one — but
   * the reader must present it as an earlier reading, never as the current state.
   */
  stale?: true
}
export interface DirectorySnapshot {
  /** Transient shared checkout status, never persisted with activity history. */
  gitStatus?: Record<string, CheckoutState>
  schemaVersion: 1
  sessionId: string
  /**
   * The workspace root as the reader must compare it: the physical path when the Host
   * could resolve one, never the operator's spelling of a symlink. Checkout paths are
   * realpaths, so containment and "same directory" are identity tests, not text tests.
   */
  workspaceRoot: string | null
  agents: AgentDirectories[]
  /** Opaque content revision, never a cross-Agent execution order. */
  revision: string
  coverage: Coverage
}
/** Cheap committed-cwd summary. It never implies complete checkout/history coverage. */
export interface DirectorySummary {
  schemaVersion: 1
  sessionId: string
  state: 'loading' | 'ready' | 'unavailable'
  /** Same canonical spelling as `DirectorySnapshot.workspaceRoot`. */
  workspaceRoot: string | null
  /** The committed cwd, canonical when the Host has resolved it. */
  currentCwd: string | null
  /** Only an unambiguous root from the cached index, otherwise null. */
  checkoutRoot: string | null
  /**
   * Newest-first checkouts this Session observed; the workspace root is excluded.
   * Optional so a browser bundle newer than its Host still reads the summary.
   */
  recent?: RecentDirectory[]
  revision: string
}

/** One observed checkout in `DirectorySummary.recent`, newest first. */
export interface RecentDirectory {
  /** Absolute checkout path. */
  path: string
  /** Last confirmed use time in unix milliseconds; 0 when the source carried none. */
  lastTime: number
  repo: string
  branch: string | null
  /** Confirmed past file mutation in this exact checkout; absence is unknown. */
  written?: true
}
export interface DirectoryReadOptions {
  refreshGit?: boolean
}

/** GET ?sessionId=<seat>[&revision=<opaque>][&git=1]; unchanged response is HTTP 304 (no body). */
export interface DirectoryError {
  error: 'invalid-request' | 'forbidden' | 'not-found' | 'unavailable'
}

export interface SourceEvent {
  seq: number
  time: number
  type: string
  data: unknown
}
export interface SessionSource {
  sessionId: string
  workspaceRoot: string | null
  inheritedEventCount: number
  sourceThroughSeq: number
  events: readonly SourceEvent[]
}
export interface PathUse {
  inputPath: string
  path: string
  evidence: Evidence
  /** Reduced actual mutation proof; never persists file bodies or requested write intent. */
  written?: true
  /** Committed result time, never the call start time or a metadata-probe clock. */
  writtenAt?: number
  /** Identity was refused by the cache budget; never probe this historical use later. */
  identityOmitted?: true
}
/** Only minimal execution facts are persisted: never command text, tool content or file bodies. */
export interface ExecutionReceipt {
  callId: string
  rootCallId: string
  tool: string
  sourceSeq: number
  time: number
  status: 'confirmed' | 'denied' | 'unknown'
  paths: PathUse[]
  incompleteShell: boolean
  /** Result append time; omitted when only a live canonical value is known (not IO completion). */
  completedTime?: number
}
export interface CheckoutIdentity {
  id: string
  repositoryId: string
  repo: string
  branch: string | null
  kind: DirectoryEntry['kind']
  path: string
  presence: Presence
}
export interface PathResolution {
  path: string
  inputPath: string
  presence: Presence
  checkout?: CheckoutIdentity
  /** False means Git metadata could not be established, not positively non-Git. */
  resolved: boolean
}
export interface Ownership {
  sessionId: string
  label: string
  relation: 'subagent' | 'teammate'
  startCwd?: string
  startOnly?: boolean
  sourceSeq: number
}
