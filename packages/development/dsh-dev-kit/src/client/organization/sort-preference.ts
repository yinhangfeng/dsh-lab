/** Browser-local list order; never changes the official browser's order or Host configuration. */
export type OrganizationSort = 'manual' | 'recent' | 'state'
export const ORGANIZATION_SORT_KEY = 'dev-kit.session-organization.sort.v1'

/** Invalid, unavailable or old storage leaves the existing manual-order default intact. */
export function readOrganizationSort(storage?: Pick<Storage, 'getItem'>): OrganizationSort {
  try {
    const value = storage?.getItem(ORGANIZATION_SORT_KEY)
    return value === 'state' || value === 'recent' ? value : 'manual'
  } catch {
    return 'manual'
  }
}

/** Persist only explicit order choices, not row updates or server state. */
export function writeOrganizationSort(sort: OrganizationSort, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(ORGANIZATION_SORT_KEY, sort)
  } catch {
    // A blocked origin/quota costs the preference on reload, not the in-memory selection.
  }
}
