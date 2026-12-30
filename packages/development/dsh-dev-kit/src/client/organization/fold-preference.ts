/**
 * Browser-local fold state: which Workspaces are open and which categories are folded.
 * It is a display preference of this browser profile, never Host configuration and never
 * a change to the official browser's own list.
 *
 * Only explicit choices are stored. A category with no entry keeps the list's own default
 * (an empty category folds itself), so a category created later cannot inherit a stale
 * fold from a name it happens to reuse.
 */
export interface OrganizationFolds {
  /** Workspace key (`workspaceId`, `__ungrouped__` or a remote-scoped key) → expanded. */
  readonly workspaces: Readonly<Record<string, boolean>>
  /** Category key (`task-set:<id>`, `uncategorized` or a remote-scoped key) → folded. */
  readonly categories: Readonly<Record<string, boolean>>
}
export const ORGANIZATION_FOLDS_KEY = 'dev-kit.session-organization.folds.v1'
/** Enough for a very large profile without letting a corrupt value bloat the entry. */
const MAX_ENTRIES = 500
const EMPTY: OrganizationFolds = Object.freeze({ workspaces: Object.freeze({}), categories: Object.freeze({}) })

function readRecord(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, flag]) => key.length > 0 && key.length <= 200 && typeof flag === 'boolean')
    .slice(0, MAX_ENTRIES)
  return Object.fromEntries(entries as [string, boolean][])
}

/** Invalid, unavailable or stale storage leaves every default intact. */
export function readOrganizationFolds(storage?: Pick<Storage, 'getItem'>): OrganizationFolds {
  try {
    const raw = storage?.getItem(ORGANIZATION_FOLDS_KEY)
    if (raw === null || raw === undefined) return EMPTY
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return EMPTY
    const { workspaces, categories } = parsed as Record<string, unknown>
    return { workspaces: readRecord(workspaces), categories: readRecord(categories) }
  } catch {
    return EMPTY
  }
}

/** Persist only explicit choices; a blocked or full storage costs the preference, not the view. */
export function writeOrganizationFolds(folds: OrganizationFolds, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(
      ORGANIZATION_FOLDS_KEY,
      JSON.stringify({ workspaces: readRecord(folds.workspaces), categories: readRecord(folds.categories) }),
    )
  } catch {
    // The in-memory state stays correct for this session.
  }
}

/** Merge one Workspace's explicit state into whatever another Workspace already stored. */
export function withWorkspaceExpanded(folds: OrganizationFolds, key: string, expanded: boolean): OrganizationFolds {
  return { workspaces: { ...folds.workspaces, [key]: expanded }, categories: folds.categories }
}

/** Merge one category's explicit fold into the stored set. */
export function withCategoryFolded(folds: OrganizationFolds, key: string, folded: boolean): OrganizationFolds {
  return { workspaces: folds.workspaces, categories: { ...folds.categories, [key]: folded } }
}

/** Read, merge one explicit choice and persist it, leaving all other scopes untouched. */
export function updateOrganizationFolds(
  update: (folds: OrganizationFolds) => OrganizationFolds,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): void {
  writeOrganizationFolds(update(readOrganizationFolds(storage)), storage)
}
