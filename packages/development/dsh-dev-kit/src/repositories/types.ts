/**
 * Read-only repository index wire contract.
 *
 * Paths here are display and pick values only: the index never authorizes an
 * execution directory, a cwd change or a checkout mutation.
 */
export const REPOSITORIES_ROUTE = '/dev-kit/api/repositories'
export const REPOSITORY_SCHEMA_VERSION = 1

export const REPOSITORY_LIMITS = {
  /** Directories below the scan root; the owner/repository layout nests two levels. */
  depth: 4,
  /** Hard ceiling so a pathological tree cannot turn one request into an unbounded walk. */
  checkouts: 400,
  directories: 5_000,
  entries: 20_000,
  metadataFileBytes: 64 * 1024,
  metadataTotalBytes: 8 * 1024 * 1024,
  timeMs: 3_000,
  /** Stable reason codes kept on the wire; user content never enters `notes`. */
  notes: 8,
} as const

export type CheckoutKind = 'primary' | 'worktree' | 'submodule'

export interface RepositoryCheckout {
  /** Absolute checkout path exactly as found on disk. */
  path: string
  kind: CheckoutKind
  /** Checked-out branch; null when detached, unborn or unreadable. */
  branch: string | null
}

export interface RepositoryEntry {
  /** `owner/name` from the origin when it parses, otherwise the primary directory name. */
  id: string
  name: string
  owner: string | null
  host: string | null
  /** Deliberately null on the discovery wire: Git remotes can contain credentials. */
  origin: string | null
  /** The checkout owning the common Git directory; null when it lives outside the scanned root. */
  primary: string | null
  /** Primary first, then worktrees by branch; never empty. */
  checkouts: RepositoryCheckout[]
}

export interface RepositoryIndex {
  schemaVersion: 1
  /** The directory this index was scanned from. */
  root: string
  scannedAt: number
  repos: RepositoryEntry[]
  notes: string[]
}

export interface RepositoryError {
  error: 'invalid-request' | 'forbidden' | 'not-found' | 'unavailable'
}
