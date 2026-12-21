import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_BIND_HOST,
  DEFAULT_NETWORK_CONFIG,
  DEFAULT_NETWORK_PORT,
  type NetworkConfig,
  type NetworkNote,
  type NetworkPeerConfig,
  type NetworkSharedWorkspace,
} from './types.js'

export const NetworkPeerConfigSchema: z<NetworkPeerConfig> = z.object({
  url: z.string().default(''),
})

export const NetworkConfigSchema: z<NetworkConfig> = z.object({
  enabled: z.boolean().default(false),
  nodeId: z.string().default(''),
  displayName: z.string().default(''),
  token: z.string().default(''),
  advertiseUrl: z.string().default(''),
  hubUrl: z.string().default(''),
  bindHost: z.string().default(DEFAULT_BIND_HOST),
  port: z.number().step(1).min(1).max(65535).default(DEFAULT_NETWORK_PORT),
  peers: z.array(NetworkPeerConfigSchema).default([]),
})

export interface NormalizedNetworkConfig {
  config: NetworkConfig
  notes: NetworkNote[]
}

export const NODE_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,64}$/
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/
const NODE_ID = NODE_ID_PATTERN
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const MAX_PATH = 4096
export const MAX_SHARED_ID = 64
/** Shared workspace id: trimmed, 1..64 chars, no control characters. Chinese/space are allowed. */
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

/** Generate a fresh shared network token: 32 random bytes encoded as base64url. */
export function generateNetworkToken(): string {
  return base64url(randomBytes(32))
}

/** Generate a stable-looking node id from hostname plus four random hex digits. */
export function generateNodeId(hostnameValue: string, randomHex?: string): string {
  const sanitized = hostnameValue
    .trim()
    .replace(/[^A-Za-z0-9_.:@-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const prefix = (sanitized === '' ? 'dsh' : sanitized).slice(0, 59)
  const suffix =
    randomHex !== undefined
      ? randomHex
          .replace(/[^0-9a-fA-F]/g, '')
          .toLowerCase()
          .padEnd(4, '0')
          .slice(0, 4)
      : Array.from(randomBytes(2), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${prefix}-${suffix}`.slice(0, 64)
}

/**
 * Normalize the row before the Host acts on it. Invalid peers are dropped
 * rather than partially applied; every drop leaves a stable note for the UI.
 * Peer identity is not configured here: it is discovered from each peer's /health.
 */
export function normalizeNetworkConfig(raw: NetworkConfig | undefined): NormalizedNetworkConfig {
  const notes: NetworkNote[] = []
  if (raw === undefined || raw === null) return { config: { ...DEFAULT_NETWORK_CONFIG, peers: [] }, notes }

  const rawId = typeof raw.nodeId === 'string' ? raw.nodeId.trim() : ''
  let nodeId = ''
  if (rawId !== '') {
    if (NODE_ID.test(rawId)) nodeId = rawId
    else notes.push('node-id-invalid')
  }

  const rawName = typeof raw.displayName === 'string' ? raw.displayName.trim() : ''
  const displayName = rawName.slice(0, 128)

  const rawToken = typeof raw.token === 'string' ? raw.token.trim() : ''
  let token = ''
  if (rawToken !== '') {
    if (TOKEN_PATTERN.test(rawToken)) token = rawToken
    else notes.push('token-invalid')
  }

  let advertiseUrl = ''
  const rawAdvertise = typeof raw.advertiseUrl === 'string' ? raw.advertiseUrl.trim() : ''
  if (rawAdvertise !== '') {
    const normalized = normalizeBaseUrl(rawAdvertise)
    if (normalized === undefined) notes.push('advertise-invalid')
    else advertiseUrl = normalized
  }

  let hubUrl = ''
  const rawHubUrl = typeof raw.hubUrl === 'string' ? raw.hubUrl.trim() : ''
  if (rawHubUrl !== '') {
    const normalized = normalizeBaseUrl(rawHubUrl)
    if (normalized === undefined) notes.push('hub-invalid')
    else hubUrl = normalized
  }

  let bindHost = DEFAULT_BIND_HOST
  const rawBindHost = typeof raw.bindHost === 'string' ? raw.bindHost.trim() : ''
  if (rawBindHost !== '') {
    if (isIPv4Literal(rawBindHost)) bindHost = rawBindHost
    else notes.push('bind-host-invalid')
  } else if (raw.bindHost !== undefined) {
    notes.push('bind-host-invalid')
  }

  let port = DEFAULT_NETWORK_PORT
  const rawPort = raw.port
  if (typeof rawPort === 'number') {
    if (Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) port = rawPort
    else notes.push('port-invalid')
  } else if (rawPort !== undefined) {
    notes.push('port-invalid')
  }

  const peers: NetworkPeerConfig[] = []
  const seen = new Set<string>()
  for (const candidate of Array.isArray(raw.peers) ? raw.peers : []) {
    const url = normalizeBaseUrl((candidate as { url?: unknown } | undefined)?.url)
    if (url === undefined || (advertiseUrl !== '' && url === advertiseUrl) || seen.has(url)) {
      notes.push('peer-invalid')
      continue
    }
    peers.push({ url })
    seen.add(url)
  }

  const enabled = raw.enabled === true
  if (!enabled) notes.push('disabled')
  if (enabled && hubUrl !== '' && token === '' && !notes.includes('token-invalid')) notes.push('token-missing')

  return {
    config: {
      enabled,
      nodeId,
      displayName,
      token,
      advertiseUrl,
      hubUrl,
      bindHost,
      port,
      peers,
    },
    notes: [...new Set(notes)],
  }
}
