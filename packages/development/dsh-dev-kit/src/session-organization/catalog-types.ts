/** Pure catalog contract shared by Host HTTP and Client; no services, Node or dispatch dependencies. */
export const ORGANIZATION_CATALOG_ROUTE = '/dev-kit/api/session-organization/models'
export const ORGANIZATION_CATALOG_LIMITS = Object.freeze({
  providers: 32,
  choices: 512,
  identity: 256,
  label: 400,
  bodyBytes: 8 * 1024 * 1024,
  timeoutMs: 10_000,
})
export type OrganizationCatalogErrorCode =
  | 'unavailable'
  | 'partial'
  | 'invalid-request'
  | 'not-found'
  | 'timeout'
  | 'cancelled'
export interface OrganizationModelChoice {
  readonly provider: string
  readonly model: string
  readonly label: string
}
export interface OrganizationCatalogResponse {
  readonly choices: readonly OrganizationModelChoice[]
  readonly available: boolean
  readonly error?: OrganizationCatalogErrorCode
}
export function validOrganizationCatalogText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    !value.includes('\0')
  )
}
const CODES: readonly OrganizationCatalogErrorCode[] = [
  'unavailable',
  'partial',
  'invalid-request',
  'not-found',
  'timeout',
  'cancelled',
]
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const keys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key))
/** Exact finite public DTO; private model capabilities/credentials/unknown fields never enter the Client graph. */
export function validOrganizationCatalog(value: unknown): value is OrganizationCatalogResponse {
  if (
    !record(value) ||
    !keys(value, ['choices', 'available', 'error']) ||
    typeof value.available !== 'boolean' ||
    !Array.isArray(value.choices) ||
    value.choices.length > ORGANIZATION_CATALOG_LIMITS.choices ||
    (value.error !== undefined && !CODES.includes(value.error as OrganizationCatalogErrorCode)) ||
    (value.available
      ? value.error !== undefined && value.error !== 'partial'
      : value.choices.length !== 0 || value.error === undefined || value.error === 'partial')
  )
    return false
  const seen = new Set<string>()
  for (const choice of value.choices) {
    if (
      !record(choice) ||
      !keys(choice, ['provider', 'model', 'label']) ||
      !validOrganizationCatalogText(choice.provider, ORGANIZATION_CATALOG_LIMITS.identity) ||
      !validOrganizationCatalogText(choice.model, ORGANIZATION_CATALOG_LIMITS.identity) ||
      !validOrganizationCatalogText(choice.label, ORGANIZATION_CATALOG_LIMITS.label)
    )
      return false
    const key = JSON.stringify([choice.provider, choice.model])
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}
