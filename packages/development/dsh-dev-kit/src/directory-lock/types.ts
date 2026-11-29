/** Owner-only directory lock route: one small user-owned record per Session. */
export const DIRECTORY_LOCK_ROUTE = '/dev-kit/api/directory-lock'

export const LOCK_LIMITS = {
  /** Longest accepted absolute path, matching the directory contract's own bound. */
  pathLength: 4096,
  /** Distinct Sessions that may hold a lock; oldest untouched records are not evicted silently. */
  sessions: 4096,
} as const

/**
 * A directory the operator pinned for one Session. This is user state, not derived
 * activity: it never changes because the Agent moved, and only the operator writes it.
 */
export interface DirectoryLock {
  /** Absolute directory the operator pinned for this Session. */
  path: string
  /** Unix milliseconds when the operator set the lock; never an activity clock. */
  at: number
}
