import type {
  NetworkImageMediaType,
  NodeToolCallErrorCode,
  NodeToolContentPart,
  NodeToolExecutionOutcome,
} from './types.js'

/** Size and timing bounds for explicit proxy tool calls. */
export const PROXY_ARGUMENTS_MAX_BYTES = 256 * 1024
export const PROXY_RESULT_MAX_BYTES = 1024 * 1024
/** Content-block and binary attachment bounds shared by remote tool outcomes. */
export const PROXY_CONTENT_BLOCKS_MAX = 32
export const PROXY_IMAGES_MAX = 8
export const PROXY_IMAGE_MAX_BYTES = 8 * 1024 * 1024
export const PROXY_FILE_MAX_BYTES = 8 * 1024 * 1024
export const PROXY_BINARY_TOTAL_MAX_BYTES = 16 * 1024 * 1024
export const PROXY_ATTACHMENT_NAME_MAX = 255
export const PROXY_IMAGE_MEDIA_TYPES: readonly NetworkImageMediaType[] = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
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
  if (value.isError) {
    const size = jsonByteLength(value)
    if (size === undefined || size > PROXY_RESULT_MAX_BYTES) return undefined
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
  const content = value.content === undefined ? undefined : parseNodeToolContent(value.content)
  if (value.content !== undefined && content === undefined) return undefined
  const metadata = {
    isError: false as const,
    value: value.value,
    text: value.text,
    ...(content === undefined
      ? {}
      : { content: content.map((part) => (part.type === 'text' ? part : { ...part, data: '' })) }),
  }
  const size = jsonByteLength(metadata)
  if (size === undefined || size > PROXY_RESULT_MAX_BYTES) return undefined
  return content === undefined
    ? { isError: false, value: value.value, text: value.text }
    : { isError: false, value: value.value, text: value.text, content }
}

function base64Sextet(code: number): number | undefined {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 97 + 26
  if (code >= 48 && code <= 57) return code - 48 + 52
  if (code === 43) return 62
  if (code === 47) return 63
  return undefined
}

/** Canonical (no whitespace, valid padding, zeroed trailing bits) base64 decoded byte length, or undefined. */
export function canonicalBase64Bytes(value: string): number | undefined {
  if (value.length % 4 !== 0) return undefined
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const contentLength = value.length - padding
  for (let index = 0; index < contentLength; index += 1) {
    if (base64Sextet(value.charCodeAt(index)) === undefined) return undefined
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return undefined
  }
  if (padding > 0 && contentLength > 0) {
    const last = base64Sextet(value.charCodeAt(contentLength - 1))
    if (last === undefined || (last & (padding === 2 ? 0x0f : 0x03)) !== 0) return undefined
  }
  return (value.length / 4) * 3 - padding
}

export function isNetworkImageMediaType(value: unknown): value is NetworkImageMediaType {
  return typeof value === 'string' && (PROXY_IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

/** Bounded, path-free attachment display name accepted from a peer. */
export function validAttachmentName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > PROXY_ATTACHMENT_NAME_MAX) return false
  if (value.trim() === '' || value.includes('/') || value.includes('\\')) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function parseNodeToolContent(raw: unknown): NodeToolContentPart[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PROXY_CONTENT_BLOCKS_MAX) return undefined
  const parts: NodeToolContentPart[] = []
  let images = 0
  let binaryBytes = 0
  for (const block of raw) {
    if (!isRecord(block)) return undefined
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return undefined
      parts.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      if (!isNetworkImageMediaType(block.mediaType) || typeof block.data !== 'string') return undefined
      const bytes = canonicalBase64Bytes(block.data)
      if (bytes === undefined || bytes > PROXY_IMAGE_MAX_BYTES) return undefined
      if (block.name !== undefined && !validAttachmentName(block.name)) return undefined
      images += 1
      binaryBytes += bytes
      if (images > PROXY_IMAGES_MAX || binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES) return undefined
      parts.push({
        type: 'image',
        mediaType: block.mediaType,
        data: block.data,
        ...(block.name === undefined ? {} : { name: block.name }),
      })
      continue
    }
    if (block.type === 'file') {
      if (typeof block.data !== 'string' || !validAttachmentName(block.name)) return undefined
      const bytes = canonicalBase64Bytes(block.data)
      if (bytes === undefined || bytes > PROXY_FILE_MAX_BYTES) return undefined
      binaryBytes += bytes
      if (binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES) return undefined
      parts.push({ type: 'file', data: block.data, name: block.name })
      continue
    }
    return undefined
  }
  return parts
}
