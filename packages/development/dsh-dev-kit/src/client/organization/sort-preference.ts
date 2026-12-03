/** Browser-local list order; never changes the official browser's order or Host configuration. */
export type OrganizationSort = 'manual' | 'recent' | 'state'
export const ORGANIZATION_SORT_KEY = 'dev-kit.session-organization.sort.v1'
export const ATTENTION_SORT_KEY = 'dev-kit.session-organization.attention-sort.v1'

function readSort(key: string, fallback: OrganizationSort, storage?: Pick<Storage, 'getItem'>): OrganizationSort {
  try {
    const value = storage?.getItem(key)
    return value === 'manual' || value === 'state' || value === 'recent' ? value : fallback
  } catch {
    return fallback
  }
}
function writeSort(key: string, sort: OrganizationSort, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(key, sort)
  } catch {
    // A blocked origin/quota costs the preference on reload, not the in-memory selection.
  }
}

/** Invalid, unavailable or old storage leaves the existing manual-order default intact. */
export function readOrganizationSort(storage?: Pick<Storage, 'getItem'>): OrganizationSort {
  return readSort(ORGANIZATION_SORT_KEY, 'manual', storage)
}
/** Persist only explicit order choices, not row updates or server state. */
export function writeOrganizationSort(sort: OrganizationSort, storage?: Pick<Storage, 'setItem'>): void {
  writeSort(ORGANIZATION_SORT_KEY, sort, storage)
}
/** The separate flat view starts attention-first and never borrows the category preference. */
export function readAttentionSort(storage?: Pick<Storage, 'getItem'>): OrganizationSort {
  return readSort(ATTENTION_SORT_KEY, 'state', storage)
}
export function writeAttentionSort(sort: OrganizationSort, storage?: Pick<Storage, 'setItem'>): void {
  writeSort(ATTENTION_SORT_KEY, sort, storage)
}
