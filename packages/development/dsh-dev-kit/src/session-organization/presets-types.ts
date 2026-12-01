/** Pure preset catalog contract shared by Host HTTP and Client; no services or dispatch. */
export const ORGANIZATION_PRESETS_ROUTE = '/dev-kit/api/session-organization/presets'
export const ORGANIZATION_PRESETS_LIMITS = Object.freeze({
  presets: 200,
  identity: 256,
  name: 400,
  description: 1200,
  bodyBytes: 512 * 1024,
})
/** One selectable Agent preset as the Host registry reports it. */
export interface OrganizationPresetEntry {
  /** Stable identity written into the category or Workspace configuration. */
  readonly id: string
  readonly name?: string
  readonly description?: string
  /** Why this preset cannot compose a Session; absent when it can. */
  readonly broken?: string
  /** Whether a Session naming no preset composes this one. */
  readonly isDefault: boolean
}
export interface OrganizationPresetsResponse {
  /** False when this Host exposes no preset registry; the client then offers no choice. */
  readonly available: boolean
  readonly presets: readonly OrganizationPresetEntry[]
  readonly error?: 'unavailable' | 'invalid-request'
}
function bounded(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes('\0') &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  )
}
/** Client-side validation of the Host answer; unknown fields are ignored. */
export function validOrganizationPresets(value: unknown): value is OrganizationPresetsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (typeof item.available !== 'boolean' || !Array.isArray(item.presets)) return false
  if (item.presets.length > ORGANIZATION_PRESETS_LIMITS.presets) return false
  if (item.error !== undefined && item.error !== 'unavailable' && item.error !== 'invalid-request') return false
  const seen = new Set<string>()
  return item.presets.every((preset) => {
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) return false
    const row = preset as Record<string, unknown>
    if (!bounded(row.id, ORGANIZATION_PRESETS_LIMITS.identity) || seen.has(row.id)) return false
    seen.add(row.id)
    if (typeof row.isDefault !== 'boolean') return false
    if (row.name !== undefined && !bounded(row.name, ORGANIZATION_PRESETS_LIMITS.name)) return false
    if (row.description !== undefined && !bounded(row.description, ORGANIZATION_PRESETS_LIMITS.description))
      return false
    if (row.broken !== undefined && !bounded(row.broken, ORGANIZATION_PRESETS_LIMITS.description)) return false
    return true
  })
}
