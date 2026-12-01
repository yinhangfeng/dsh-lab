/**
 * Owner-only reference-recency contract.
 *
 * The picker records the checkout the operator just referenced, and the next open
 * ranks those ahead of the rest. This is user state, not derived activity: only an
 * explicit pick writes it, it never moves a cwd or a checkout, and it carries no
 * instruction a model could follow.
 */
export const REPOSITORY_REFERENCES_ROUTE = '/dev-kit/api/repository-references'
export const REPOSITORY_REFERENCES_SCHEMA_VERSION = 1

export const REFERENCE_LIMITS = {
  /** Workspaces remembered at once; the least recently touched one is dropped. */
  roots: 8,
  /** Referenced checkouts kept per workspace, newest first. */
  entries: 24,
  /** Longest accepted path, matching the directory contract's own bound. */
  pathLength: 4096,
  /** Largest accepted POST body; one session id and one path fit many times over. */
  bodyBytes: 8 * 1024,
} as const

/** One explicit pick. `at` orders picks; it is never an activity clock. */
export interface ReferenceEntry {
  path: string
  at: number
}

/** The persisted shape: bounded buckets, one per workspace root. */
export interface StoredReferences {
  schemaVersion: 1
  roots: Array<{ root: string; at: number; entries: ReferenceEntry[] }>
}

/** What the picker reads: newest-first paths for one workspace. */
export interface RepositoryReferencesPayload {
  schemaVersion: 1
  root: string
  paths: string[]
}

export interface RepositoryReferencesError {
  error: 'invalid-request' | 'forbidden' | 'not-found' | 'unavailable'
}

/** A stored path is a display key only; the route still checks it against the index. */
export function validReferencePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REFERENCE_LIMITS.pathLength &&
    !value.includes('\0')
  )
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function validReferenceEntry(candidate: unknown): candidate is ReferenceEntry {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
  const value = candidate as Record<string, unknown>
  return validReferencePath(value.path) && validTime(value.at)
}

/** Reject a corrupt record instead of trusting it as this Host's own ranking state. */
export function validStoredReferences(candidate: unknown): candidate is StoredReferences {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
  const value = candidate as Record<string, unknown>
  if (value.schemaVersion !== 1) return false
  if (!Array.isArray(value.roots) || value.roots.length > REFERENCE_LIMITS.roots) return false
  return value.roots.every((bucket) => {
    if (typeof bucket !== 'object' || bucket === null || Array.isArray(bucket)) return false
    const row = bucket as Record<string, unknown>
    if (!validReferencePath(row.root) || !validTime(row.at)) return false
    if (!Array.isArray(row.entries) || row.entries.length > REFERENCE_LIMITS.entries) return false
    return row.entries.every(validReferenceEntry)
  })
}
