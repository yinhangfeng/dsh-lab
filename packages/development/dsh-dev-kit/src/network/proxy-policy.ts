import type { NodeToolCallErrorCode, NodeToolExecutionOutcome } from './types.js'

/** Size and timing bounds for explicit proxy tool calls. */
export const PROXY_ARGUMENTS_MAX_BYTES = 256 * 1024
export const PROXY_RESULT_MAX_BYTES = 1024 * 1024
export const PROXY_TIMEOUT_DEFAULT_MS = 30_000
export const PROXY_TIMEOUT_MIN_MS = 100
export const PROXY_TIMEOUT_MAX_MS = 120_000
export const PROXY_CALL_ID_MAX = 128
export const PROXY_TOOL_NAME_MAX = 256
export const PROXY_ERROR_MESSAGE_MAX = 500

export const NODE_TOOL_CALL_ERROR_CODES: readonly NodeToolCallErrorCode[] = Object.freeze([
  'disabled',
  'invalid-request',
  'node-unknown',
  'node-offline',
  'peer-incompatible',
  'peer-untrusted',
  'preset-unavailable',
  'preset-mismatch',
  'scoped-execution-unavailable',
  'not-remote-callable',
  'tool-not-found',
  'needs-auth',
  'needs-permission',
  'needs-approval',
  'unavailable',
  'cancelled',
  'timeout',
  'result-too-large',
  'result-unsupported',
  'gateway-unknown',
  'gateway-action-unknown',
  'gateway-ambiguous',
])

export function isNodeToolCallErrorCode(value: unknown): value is NodeToolCallErrorCode {
  return typeof value === 'string' && (NODE_TOOL_CALL_ERROR_CODES as readonly string[]).includes(value)
}

/** Error codes a proxied tool outcome may carry; unknown internal codes collapse to tool-failed. */
const TOOL_OUTCOME_ERROR_CODES: readonly string[] = [...NODE_TOOL_CALL_ERROR_CODES, 'tool-failed']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True only for finite JSON values (no undefined, functions, symbols, bigint, cycles or NaN). */
export function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1))
  if (isRecord(value)) {
    return Object.keys(value).every((key) => isJsonValue(value[key], depth + 1))
  }
  return false
}

const encoder = new TextEncoder()

/** UTF-8 byte length of a JSON value, or undefined when the value is not valid JSON. */
export function jsonByteLength(value: unknown): number | undefined {
  if (!isJsonValue(value)) return undefined
  const encoded = JSON.stringify(value)
  return encoded === undefined ? undefined : encoder.encode(encoded).length
}

export function validProxyCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= PROXY_CALL_ID_MAX && !value.includes('\0')
}

export function validProxyToolName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= PROXY_TOOL_NAME_MAX && !value.includes('\0')
}

export function validProxyTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= PROXY_TIMEOUT_MIN_MS &&
    value <= PROXY_TIMEOUT_MAX_MS
  )
}

/** Keep a remote tool error code safe and bounded; unknown/internal codes collapse to tool-failed. */
export function sanitizeToolErrorCode(code: unknown): string {
  if (typeof code === 'string' && TOOL_OUTCOME_ERROR_CODES.includes(code)) return code
  return 'tool-failed'
}

/** Strip stack-like lines, control/ANSI sequences, local paths and bound an error message. */
export function sanitizeToolErrorMessage(message: unknown): string {
  if (typeof message !== 'string') return 'tool execution failed'
  const withoutAnsi = message.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ')
  const lines = withoutAnsi.split(/\r?\n/).filter((line) => !/^\s*at\s/.test(line))
  let text = lines
    .join(' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:file:\/\/\/?)?(?:[A-Za-z]:\\|\/)(?:[^\s()'":]+[\\/])+[^\s()'":]*(?::\d+(?::\d+)?)?/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) text = 'tool execution failed'
  return text.length > PROXY_ERROR_MESSAGE_MAX ? text.slice(0, PROXY_ERROR_MESSAGE_MAX) : text
}

/** Strictly parse a proxy tool outcome received over RPC. */
export function parseNodeToolExecutionOutcome(value: unknown): NodeToolExecutionOutcome | undefined {
  if (!isRecord(value) || typeof value.isError !== 'boolean') return undefined
  const size = jsonByteLength(value)
  if (size === undefined || size > PROXY_RESULT_MAX_BYTES) return undefined
  if (value.isError) {
    if (!isRecord(value.error)) return undefined
    const { code, message } = value.error
    if (typeof code !== 'string' || code.length === 0 || code.length > 64) return undefined
    if (typeof message !== 'string' || message.length > PROXY_ERROR_MESSAGE_MAX) return undefined
    return {
      isError: true,
      error: { code: sanitizeToolErrorCode(code), message: sanitizeToolErrorMessage(message) },
    }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'value') || !isJsonValue(value.value)) return undefined
  if (typeof value.text !== 'string') return undefined
  return { isError: false, value: value.value, text: value.text }
}
