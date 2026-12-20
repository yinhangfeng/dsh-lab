import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_EXEC_PORT,
  DEFAULT_NETWORK_CONFIG,
  type NetworkConfig,
  type NetworkMapping,
  type NetworkNote,
  type NetworkPeerConfig,
} from './types.js'

export const NetworkPeerConfigSchema: z<NetworkPeerConfig> = z.object({
  id: z.string().default(''),
  name: z.string().default(''),
  url: z.string().default(''),
})

export const NetworkMappingSchema: z<NetworkMapping> = z.object({
  node: z.string().default(''),
  local: z.string().default(''),
  remote: z.string().default(''),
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
  mappings: z.array(NetworkMappingSchema).default([]),
})

export interface NormalizedNetworkConfig {
  config: NetworkConfig
  notes: NetworkNote[]
}

const NODE_ID = /^[A-Za-z0-9_.:@-]{1,64}$/
const MAX_PATH = 4096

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
 * Resolve one mapped target cwd.
 *
 * The longest matching local prefix wins, and only on a path boundary: a mapping for
 * `/work/app` must not capture `/work/application`. The suffix's own separator style
 * is preserved, so a Windows target can still receive a POSIX source path.
 */
export function resolveMappedWorkspace(
  mappings: readonly NetworkMapping[],
  nodeId: string,
  localCwd: string | null | undefined,
): string | undefined {
  if (localCwd === undefined || localCwd === null || !isAbsoluteWorkspacePath(localCwd)) return undefined
  const path = trimWorkspacePath(localCwd)
  let best: { mapping: NetworkMapping; prefix: string } | undefined
  for (const mapping of mappings) {
    if (mapping.node !== nodeId) continue
    const prefix = trimWorkspacePath(mapping.local)
    if (!samePathPrefix(path, prefix)) continue
    if (best === undefined || prefix.length > best.prefix.length) best = { mapping, prefix }
  }
  if (best === undefined) return undefined
  const suffix = path.slice(best.prefix.length)
  const target = trimWorkspacePath(best.mapping.remote)
  if (suffix === '') return target
  const separator = suffix.includes('\\') || best.mapping.remote.includes('\\') ? '\\' : '/'
  return `${target.replace(/[\\/]+$/, '')}${separator}${suffix.replace(/^[\\/]+/, '')}`
}

function samePathPrefix(path: string, prefix: string): boolean {
  if (path === prefix) return true
  if (!path.startsWith(prefix)) return false
  const next = path.charAt(prefix.length)
  const last = prefix.charAt(prefix.length - 1)
  return next === '/' || next === '\\' || last === '/' || last === '\\'
}

/**
 * Normalize the row before the Host acts on it. Invalid peers and mappings are dropped
 * rather than partially applied; every drop leaves a stable note for the UI.
 */
export function normalizeNetworkConfig(raw: NetworkConfig | undefined): NormalizedNetworkConfig {
  const notes: NetworkNote[] = []
  if (raw === undefined || raw === null)
    return { config: { ...DEFAULT_NETWORK_CONFIG, peers: [], mappings: [] }, notes }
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
    const id = typeof candidate?.id === 'string' ? candidate.id.trim() : ''
    const url = normalizeBaseUrl(candidate?.url)
    if (!NODE_ID.test(id) || id === nodeId || url === undefined || seen.has(id)) {
      notes.push('peer-invalid')
      continue
    }
    const name =
      typeof candidate?.name === 'string' && candidate.name.trim() !== '' ? candidate.name.trim().slice(0, 128) : id
    peers.push({ id, name, url })
    seen.add(id)
  }

  const mappings: NetworkMapping[] = []
  for (const candidate of Array.isArray(raw.mappings) ? raw.mappings : []) {
    const node = typeof candidate?.node === 'string' ? candidate.node.trim() : ''
    if (
      !NODE_ID.test(node) ||
      !isAbsoluteWorkspacePath(candidate?.local) ||
      !isAbsoluteWorkspacePath(candidate?.remote)
    ) {
      notes.push('mapping-invalid')
      continue
    }
    mappings.push({
      node,
      local: trimWorkspacePath(candidate.local),
      remote: trimWorkspacePath(candidate.remote),
    })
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
      mappings,
    },
    notes: [...new Set(notes)],
  }
}
