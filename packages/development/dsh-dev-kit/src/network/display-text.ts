/**
 * Single-line display text normalization for remote self-reported strings.
 * Strips ANSI escapes, control characters and bidi overrides, collapses whitespace
 * and bounds the result so untrusted node metadata cannot forge prompt lines.
 */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u200b-\u200d\ufeff]/g
const WHITESPACE_PATTERN = /\s+/g

export function sanitizeDisplayText(value: unknown, maxLength: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const cleaned = value.replace(ANSI_PATTERN, ' ').replace(CONTROL_PATTERN, ' ').replace(WHITESPACE_PATTERN, ' ').trim()
  if (cleaned === '') return fallback
  if (cleaned.length <= maxLength) return cleaned
  return maxLength <= 1 ? cleaned.slice(0, maxLength) : `${cleaned.slice(0, maxLength - 1)}…`
}

/** True when a tool name is single-line and free of control characters. */
export function validDisplayName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value) &&
    value.trim() === value
  )
}
