/**
 * Which DevKit settings groups the reader left open.
 *
 * Expansion is a browser-local reading preference, not Host configuration: it survives
 * closing and reopening the settings panel, but it never enters the settings document,
 * another profile or another device. Nothing depends on it, so an unreadable or refused
 * storage costs the preference and leaves every group collapsed — the default.
 */
import { browserStorage } from './sidebar-default.ts'

/** Storage key for the open group keys; versioned so a rename can start from a clean slate. */
export const EXPANDED_GROUPS_KEY = 'dev-kit.settings.expanded-groups.v1'

/** The storage surface this module needs, so tests can pass a stub instead of a browser. */
export type ExpansionStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * Read the open groups.
 * @param storage - browser storage, or nothing where reaching it throws.
 * @returns the stored group keys; anything unreadable reads as "everything collapsed".
 */
export function readExpandedGroups(storage: ExpansionStorage | undefined = browserStorage()): ReadonlySet<string> {
  if (!storage) return new Set()
  let raw: string | null
  try {
    raw = storage.getItem(EXPANDED_GROUPS_KEY)
  } catch {
    return new Set()
  }
  if (raw === null) return new Set()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Set()
  }
  if (!Array.isArray(parsed)) return new Set()
  // A key that no longer names a group is harmless: it simply matches nothing.
  return new Set(parsed.filter((item): item is string => typeof item === 'string' && item !== ''))
}

/**
 * Persist the open groups.
 * @param groups - the group keys left open.
 * @param storage - browser storage, or nothing where reaching it throws.
 */
export function writeExpandedGroups(
  groups: ReadonlySet<string>,
  storage: ExpansionStorage | undefined = browserStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(EXPANDED_GROUPS_KEY, JSON.stringify([...groups].sort()))
  } catch {
    // Quota, private mode or a blocked origin: the panel still works, it just forgets next time.
  }
}
