import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_BIND_HOST,
  DEFAULT_NETWORK_CONFIG,
  DEFAULT_NETWORK_PORT,
  type NetworkConfig,
  type NetworkNote,
  type NetworkRole,
  type NetworkSharedWorkspace,
} from './types.js'
import { sanitizeDisplayText } from './display-text.js'

export const NetworkConfigSchema: z<NetworkConfig> = z.object({
  enabled: z.boolean().default(false),
  displayName: z.string().default(''),
  description: z.string().default(''),
  role: z.union([z.const('gateway'), z.const('member')]).default('member'),
  gatewayUrl: z.string().default(''),
  networkId: z.string().default(''),
  joinKey: z.string().default(''),
  gatewayBindHost: z.string().default(DEFAULT_BIND_HOST),
  gatewayPort: z.number().step(1).min(1).max(65535).default(DEFAULT_NETWORK_PORT),
  pendingApproval: z.boolean().default(false),
})

export interface NormalizedNetworkConfig {
  config: NetworkConfig
  notes: NetworkNote[]
}

export const NETWORK_ID_PATTERN = /^[0-9a-f]{32}$/
export const JOIN_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const MAX_PATH = 4096
export const MAX_SHARED_ID = 64
/** Shared workspace id: trimmed, 1..64 chars, no control characters. Chinese/space are allowed. */
// eslint-disable-next-line no-control-regex
const SHARED_ID = /^[^\u0000-\u001f\u007f]{1,64}$/

/** Whether a string is an IPv4 literal in canonical dotted-quad form. */
export function isIPv4Literal(value: string): boolean {
  const match = IPV4_PATTERN.exec(value.trim())
  if (match === null) return false
  return match.slice(1).every((part) => {
    if (part.length > 1 && part.startsWith('0')) return false
    const number = Number(part)
    return number >= 0 && number <= 255
  })
}

/** Accept only an IPv4/domain http(s) base URL without credentials, query, hash or nested path. */
export function normalizeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    if (url.pathname !== '/' && url.pathname !== '') return undefined
    if (url.hostname === '' || url.hostname.includes(':') || url.hostname.startsWith('[')) return undefined
    if (url.hostname === '0.0.0.0') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** Absolute directory on a POSIX or Windows host; existence is checked at use time. */
export function isAbsoluteWorkspacePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_PATH || value.includes('\0')) return false
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/** Strip trailing separators except for filesystem roots, keeping the original separator style. */
export function trimWorkspacePath(value: string): string {
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) return value
  let trimmed = value.replace(/[\\/]+$/, '')
  if (trimmed === '') trimmed = value.slice(0, 1)
  return trimmed
}

/**
 * Canonical lexical form used only to compare two workspace paths across nodes/filesystems.
 * Handles Windows drive/UNC separators and case folding, duplicate slashes and `.`/`..`
 * segments. POSIX paths stay case-sensitive. Filesystem symlink resolution is a fallback
 * in the service where a live cwd is available.
 */
export function canonicalWorkspacePath(value: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
  if (windows) {
    let raw = value.replace(/\\/g, '/')
    const unc = raw.startsWith('//')
    let drive = ''
    if (!unc) {
      drive = raw.slice(0, 2).toUpperCase()
      raw = raw.slice(2)
    }
    const parts: string[] = []
    for (const segment of raw.split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') {
        parts.pop()
        continue
      }
      parts.push(segment)
    }
    const prefix = unc ? '//' : `${drive}/`
    return `${prefix}${parts.join('/')}`.toLowerCase()
  }
  const parts: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(segment)
  }
  return `/${parts.join('/')}`
}

export function sameWorkspacePath(left: string, right: string): boolean {
  return canonicalWorkspacePath(left) === canonicalWorkspacePath(right)
}

/** Validate and normalize a cross-node logical workspace shared id. */
export function normalizeSharedId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!SHARED_ID.test(trimmed)) return undefined
  if (trimmed.trim() !== trimmed) return undefined
  return trimmed
}

/** Whether a value is a valid shared id already. */
export function validSharedId(value: unknown): value is string {
  return normalizeSharedId(value) === value
}

/** Validate and normalize a list of shared workspaces reported by a peer. */
export function normalizeSharedWorkspaces(value: unknown): NetworkSharedWorkspace[] {
  const workspaces: NetworkSharedWorkspace[] = []
  const seen = new Set<string>()
  for (const candidate of Array.isArray(value) ? value : []) {
    const item = candidate as { sharedId?: unknown; path?: unknown; title?: unknown } | undefined
    const sharedId = normalizeSharedId(item?.sharedId)
    if (sharedId === undefined || seen.has(sharedId) || !isAbsoluteWorkspacePath(item?.path)) continue
    seen.add(sharedId)
    workspaces.push({
      sharedId,
      path: trimWorkspacePath(item!.path),
      ...(typeof item?.title === 'string' && item.title.trim() !== ''
        ? { title: item.title.trim().slice(0, 128) }
        : {}),
    })
  }
  return workspaces
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  const source = (
    globalThis as {
      crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array }
    }
  ).crypto
  if (typeof source?.getRandomValues === 'function') {
    source.getRandomValues(bytes)
    return bytes
  }
  for (let index = 0; index < length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  return bytes
}

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Generate a random network id: 16 bytes as 32 lowercase hex characters. */
export function generateNetworkId(): string {
  return Array.from(randomBytes(16), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Generate a fresh join key: 32 random bytes encoded as base64url (43 chars). */
export function generateJoinKey(): string {
  return base64url(randomBytes(32))
}

/**
 * Normalize the row before the Host acts on it. All fields are strict: this product is
 * unreleased and does not keep legacy configuration compatibility.
 */
export function normalizeNetworkConfig(raw: NetworkConfig | undefined): NormalizedNetworkConfig {
  const notes: NetworkNote[] = []
  if (raw === undefined || raw === null) return { config: { ...DEFAULT_NETWORK_CONFIG }, notes: ['disabled'] }

  const enabled = raw.enabled === true
  const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim().slice(0, 128) : ''
  const description = sanitizeDisplayText(raw.description, 200, '')

  let role: NetworkRole = 'member'
  if (raw.role === 'gateway' || raw.role === 'member') role = raw.role

  const rawNetworkId = typeof raw.networkId === 'string' ? raw.networkId.trim().toLowerCase() : ''
  let networkId = ''
  if (rawNetworkId !== '') {
    if (NETWORK_ID_PATTERN.test(rawNetworkId)) networkId = rawNetworkId
    else notes.push('network-id-invalid')
  }

  const rawJoinKey = typeof raw.joinKey === 'string' ? raw.joinKey.trim() : ''
  let joinKey = ''
  if (rawJoinKey !== '') {
    if (JOIN_KEY_PATTERN.test(rawJoinKey)) joinKey = rawJoinKey
    else notes.push('join-key-invalid')
  }

  let gatewayUrl = ''
  const rawGatewayUrl = typeof raw.gatewayUrl === 'string' ? raw.gatewayUrl.trim() : ''
  if (rawGatewayUrl !== '') {
    const normalized = normalizeBaseUrl(rawGatewayUrl)
    if (normalized === undefined) notes.push('gateway-invalid')
    else gatewayUrl = normalized
  }

  let gatewayBindHost = DEFAULT_BIND_HOST
  const rawBindHost = typeof raw.gatewayBindHost === 'string' ? raw.gatewayBindHost.trim() : ''
  if (rawBindHost !== '') {
    if (isIPv4Literal(rawBindHost)) gatewayBindHost = rawBindHost
    else notes.push('bind-host-invalid')
  } else if (raw.gatewayBindHost !== undefined) {
    notes.push('bind-host-invalid')
  }

  let gatewayPort = DEFAULT_NETWORK_PORT
  if (typeof raw.gatewayPort === 'number') {
    if (Number.isSafeInteger(raw.gatewayPort) && raw.gatewayPort >= 1 && raw.gatewayPort <= 65535) {
      gatewayPort = raw.gatewayPort
    } else {
      notes.push('port-invalid')
    }
  } else if (raw.gatewayPort !== undefined) {
    notes.push('port-invalid')
  }

  if (!enabled) notes.push('disabled')
  if (enabled && (networkId === '' || joinKey === '' || (role === 'member' && gatewayUrl === ''))) {
    notes.push('network-incomplete')
  }

  return {
    config: {
      enabled,
      displayName,
      description,
      role,
      gatewayUrl,
      networkId,
      joinKey,
      gatewayBindHost,
      gatewayPort,
      pendingApproval: raw.pendingApproval === true,
    },
    notes: [...new Set(notes)],
  }
}
