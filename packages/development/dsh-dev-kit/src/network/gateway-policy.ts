/**
 * Browser-safe validation helpers for explicit node gateway families and action ids.
 * Gateway ids are stable wire identifiers, not arbitrary user text.
 */
export const GATEWAY_NAME_MAX = 64
export const GATEWAY_ACTION_MAX = 64

const GATEWAY_ID_PATTERN = /^[a-z][a-z0-9._-]*$/

export function validGatewayName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= GATEWAY_NAME_MAX && GATEWAY_ID_PATTERN.test(value)
  )
}

export function validGatewayActionName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= GATEWAY_ACTION_MAX &&
    GATEWAY_ID_PATTERN.test(value)
  )
}
