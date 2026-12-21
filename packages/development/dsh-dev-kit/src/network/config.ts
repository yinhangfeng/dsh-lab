import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_EXEC_PORT,
  DEFAULT_NETWORK_CONFIG,
  type NetworkConfig,
  type NetworkNote,
  type NetworkPeerConfig,
} from './types.js'

export const NetworkPeerConfigSchema: z<NetworkPeerConfig> = z.object({
  url: z.string().default(''),
})

export const NetworkConfigSchema: z<NetworkConfig> = z.object({
  enabled: z.boolean().default(false),
  nodeId: z.string().default('local'),
  displayName: z.string().default(''),
  token: z.string().default(''),
  advertiseUrl: z.string().default(''),
  hubUrl: z.string().default(''),
  execPort: z.number().step(1).min(1).max(65535).default(DEFAULT_EXEC_PORT),
  peers: z.array(NetworkPeerConfigSchema).default([]),
})

export interface NormalizedNetworkConfig {
  config: NetworkConfig
  notes: NetworkNote[]
}

export const NODE_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,64}$/
const NODE_ID = NODE_ID_PATTERN
const MAX_PATH = 4096
export const MAX_SHARED_ID = 64
/** Shared workspace id: trimmed, 1..64 chars, no control characters. Chinese/space are allowed. */
const SHARED_ID = /^[^\u0000-\u001f\u007f]{1,64}$/

/** Accept only an http(s) base URL without credentials, query, hash or nested path. */
export function normalizeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    if (url.pathname !== '/' && url.pathname !== '') return undefined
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

/**
 * Normalize the row before the Host acts on it. Invalid peers are dropped
 * rather than partially applied; every drop leaves a stable note for the UI.
 * Peer identity is not configured here: it is discovered from each peer's /health.
 */
export function normalizeNetworkConfig(raw: NetworkConfig | undefined): NormalizedNetworkConfig {
  const notes: NetworkNote[] = []
  if (raw === undefined || raw === null) return { config: { ...DEFAULT_NETWORK_CONFIG, peers: [] }, notes }
  const rawId = typeof raw.nodeId === 'string' ? raw.nodeId.trim() : ''
  const nodeId = NODE_ID.test(rawId) ? rawId : DEFAULT_NETWORK_CONFIG.nodeId
  const rawName = typeof raw.displayName === 'string' ? raw.displayName.trim() : ''
  const displayName = rawName.slice(0, 128) || nodeId
  const token = typeof raw.token === 'string' ? raw.token.trim() : ''
  const advertiseUrl = normalizeBaseUrl(raw.advertiseUrl) ?? ''
  const hubUrl = normalizeBaseUrl(raw.hubUrl) ?? ''
  const rawPort = typeof raw.execPort === 'number' ? raw.execPort : DEFAULT_EXEC_PORT
  const execPort = Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_EXEC_PORT
  if (raw.execPort !== undefined && execPort !== raw.execPort) notes.push('peer-invalid')
  if ((raw.advertiseUrl ?? '').trim() !== '' && advertiseUrl === '') notes.push('peer-invalid')
  if ((raw.hubUrl ?? '').trim() !== '' && hubUrl === '') notes.push('peer-invalid')

  const peers: NetworkPeerConfig[] = []
  const seen = new Set<string>()
  for (const candidate of Array.isArray(raw.peers) ? raw.peers : []) {
    const url = normalizeBaseUrl((candidate as { url?: unknown } | undefined)?.url)
    if (url === undefined || url === advertiseUrl || seen.has(url)) {
      notes.push('peer-invalid')
      continue
    }
    peers.push({ url })
    seen.add(url)
  }

  const enabled = raw.enabled === true
  if (!enabled) notes.push('disabled')
  if (enabled && token === '') notes.push('token-missing')

  return {
    config: {
      enabled,
      nodeId,
      displayName,
      token,
      advertiseUrl,
      hubUrl,
      execPort,
      peers,
    },
    notes: [...new Set(notes)],
  }
}
