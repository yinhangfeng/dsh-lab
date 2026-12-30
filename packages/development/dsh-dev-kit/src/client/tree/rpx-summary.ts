/** RPX discovery only: one owner-authenticated summary, indexed by directory. */
import { hostUrl } from '../directory-store.ts'

/** Options invalidate discovery; arbitrary filesystem paths never cross the request boundary. */
export interface RpxViewOptions {
  enabled?: boolean
  stateDirectory?: string
}

export interface RpxServiceView {
  uid: string
  id: string | null
  to: string | null
  url: string | null
  cwd?: string
  kind?: 'static' | 'managed' | 'ephemeral'
}

export interface RpxDirectoryView {
  path: string
  /** Host-admitted absolute path; a missing file can still open RPX's registry-only view. */
  configPath: string | null
  checkoutRoot: string | null
  hasConfig: boolean
  services: RpxServiceView[]
}

export interface RpxView {
  state: 'ready' | 'unavailable' | 'disabled'
  reason: string | undefined
  panelUrl: string | null
  partial?: boolean
  byPath: Map<string, RpxDirectoryView>
  /** Client read scope, used to reject an old externally supplied snapshot before render. */
  scopeKey?: string
}

const EMPTY: RpxView = { state: 'unavailable', reason: undefined, panelUrl: null, byPath: new Map() }

/** Navigation validation only, not a replacement for the Host's owner/admission checks. */
export function safeRpxUrl(raw: unknown): string | null {
  // eslint-disable-next-line no-control-regex -- navigation must reject controls and backslash normalization.
  if (typeof raw !== 'string' || !/^https?:\/\//.test(raw) || raw.length > 8192 || /[\x00-\x20\x7f-\x9f\\]/.test(raw))
    return null
  try {
    const url = new URL(raw)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password
      ? raw
      : null
  } catch {
    return null
  }
}

/** Preserve local path text (including spaces, Unicode, & and #), never parse it as a URL. */
function absolutePath(raw: unknown): string | null {
  // eslint-disable-next-line no-control-regex -- untrusted paths cannot contain controls or backslashes.
  if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x1f\x7f-\x9f\\]/.test(raw)) return null
  if (!raw.startsWith('/') && !/^[a-z]:\//i.test(raw)) return null
  const normalized = raw === '/' || /^[a-z]:\/$/i.test(raw) ? raw : raw.replace(/\/$/, '')
  const parts = normalized.split('/').slice(1)
  if (
    normalized !== '/' &&
    !/^[a-z]:\/$/i.test(normalized) &&
    parts.some((part) => !part || part === '.' || part === '..')
  )
    return null
  return normalized
}

/** rpx config candidates in the plugin's discovery order; the legacy TS file stays valid. */
const CONFIG_FILES = new Set(['rpx.config.yaml', 'rpx.config.yml', 'rpx.config.ts'])

/** Only the exact config filename inside this admitted directory can be embedded. */
export function rpxConfigPath(directory: Pick<RpxDirectoryView, 'path' | 'configPath'>): string | null {
  const path = absolutePath(directory.path)
  const configPath = absolutePath(directory.configPath)
  if (path === null || configPath === null || configPath !== directory.configPath) return null
  const prefix = path.endsWith('/') ? path : `${path}/`
  return configPath.startsWith(prefix) && CONFIG_FILES.has(configPath.slice(prefix.length)) ? configPath : null
}

function asService(raw: unknown): RpxServiceView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as { uid?: unknown; id?: unknown; to?: unknown; url?: unknown; cwd?: unknown; kind?: unknown }
  if (typeof value.uid !== 'string' || value.uid === '') return undefined
  return {
    uid: value.uid,
    id: typeof value.id === 'string' && value.id !== '' ? value.id : null,
    to: typeof value.to === 'string' && value.to !== '' ? value.to : null,
    url: safeRpxUrl(value.url),
    ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
    ...(value.kind === 'static' || value.kind === 'managed' || value.kind === 'ephemeral' ? { kind: value.kind } : {}),
  }
}

export function indexRpxSummary(raw: unknown): RpxView {
  if (typeof raw !== 'object' || raw === null) return EMPTY
  const body = raw as {
    state?: unknown
    reason?: unknown
    panelUrl?: unknown
    directories?: unknown
    partial?: unknown
  }
  const state = body.state === 'ready' || body.state === 'disabled' ? body.state : 'unavailable'
  const byPath = new Map<string, RpxDirectoryView>()
  if (Array.isArray(body.directories)) {
    for (const entry of body.directories) {
      if (typeof entry !== 'object' || entry === null) continue
      const value = entry as {
        path?: unknown
        configPath?: unknown
        checkoutRoot?: unknown
        hasConfig?: unknown
        services?: unknown
      }
      if (absolutePath(value.path) === null) continue
      const path = value.path as string
      const services = Array.isArray(value.services)
        ? value.services.map(asService).filter((service): service is RpxServiceView => service !== undefined)
        : []
      byPath.set(path, {
        path,
        configPath: rpxConfigPath({ path, configPath: typeof value.configPath === 'string' ? value.configPath : null }),
        checkoutRoot: absolutePath(value.checkoutRoot),
        hasConfig: value.hasConfig === true,
        services,
      })
    }
  }
  return {
    state,
    reason: typeof body.reason === 'string' ? body.reason : undefined,
    panelUrl: safeRpxUrl(body.panelUrl),
    ...(body.partial === true ? { partial: true } : {}),
    byPath,
  }
}

/** Failure stays local to RPX; unrelated tree browsing must remain available. */
export async function readRpxSummary(sessionId: string, signal: AbortSignal): Promise<RpxView> {
  try {
    const url = new URL(hostUrl('dev-kit/api/rpx'))
    url.searchParams.set('sessionId', sessionId)
    const response = await fetch(url.href, { credentials: 'same-origin', cache: 'no-store', signal })
    if (!response.ok) return { ...EMPTY, reason: 'request-failed' }
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || (body as { schemaVersion?: unknown }).schemaVersion !== 1)
      return { ...EMPTY, reason: 'request-failed' }
    return indexRpxSummary(body)
  } catch {
    return { ...EMPTY, reason: 'request-failed' }
  }
}
