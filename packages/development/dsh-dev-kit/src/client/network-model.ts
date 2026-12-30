import { fallbackText, type LocaleKey, type Translate } from './locale.ts'
import { hostUrl } from './directory-store.ts'
import { NETWORK_SCHEMA_VERSION } from '../network/types.js'
import { parseNodeCatalogSummary } from '../network/tool-catalog.js'
import type {
  ForkResult,
  NetworkDiagnostics,
  NetworkStateResponse,
  NetworkNodeView,
  NetworkPresetMatchStatus,
  NetworkPresetMatchView,
  NetworkSessionView,
  NetworkNote,
  NetworkNodeTransport,
  ForkOriginLink,
  ForkOriginRecord,
  NetworkRemoteWorkspaceSessions,
  NetworkRemoteWorkspaceNode,
  NetworkRemoteSessionSummary,
  NetworkRemoteSessionCategory,
  NetworkRemoteNodeInfo,
  NetworkRemoteNodeWorkspace,
  NetworkRemoteNodeWorkspaces,
  NetworkRemoteScope,
  NetworkRemoteScopeNode,
  ForkPresetRoster,
  ForkPullRequest,
  ForkPullResult,
} from '../network/types.js'

export function networkStateUrl(sessionId: string): string {
  return `${hostUrl('dev-kit/api/network')}?sessionId=${encodeURIComponent(sessionId)}`
}

export function networkForkUrl(): string {
  return hostUrl('dev-kit/api/network/fork')
}

export function networkDiagnosticsUrl(): string {
  return hostUrl('dev-kit/api/network/diagnostics')
}

export function networkEventsUrl(sessionId: string): string {
  return `${hostUrl('dev-kit/api/network/events')}?sessionId=${encodeURIComponent(sessionId)}`
}

export function networkRemoteSessionsUrl(workspaceId: string): string {
  return `${hostUrl('dev-kit/api/network/remote-sessions')}?workspaceId=${encodeURIComponent(workspaceId)}`
}

export function networkRemoteScopeUrl(): string {
  return hostUrl('dev-kit/api/network/remote-scope')
}

export function networkRemoteNodeUrl(nodeId: string): string {
  return `${hostUrl('dev-kit/api/network/remote-node')}?nodeId=${encodeURIComponent(nodeId)}`
}

export function networkForkPullUrl(): string {
  return hostUrl('dev-kit/api/network/fork-pull')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

const PRESET_MATCH_STATUSES: readonly NetworkPresetMatchStatus[] = ['matched', 'drifted', 'missing', 'broken', 'none']

function parsePresetMatch(value: unknown): NetworkPresetMatchView | undefined {
  if (!isRecord(value) || !PRESET_MATCH_STATUSES.includes(value.status as NetworkPresetMatchStatus)) return undefined
  if (!isNullableString(value.localPresetId)) return undefined
  if (
    (value.localDigest !== undefined && typeof value.localDigest !== 'string') ||
    (value.remotePresetId !== undefined && typeof value.remotePresetId !== 'string') ||
    (value.remoteDigest !== undefined && typeof value.remoteDigest !== 'string') ||
    (value.warning !== undefined && value.warning !== 'preset-drift')
  )
    return undefined
  return {
    status: value.status as NetworkPresetMatchStatus,
    localPresetId: value.localPresetId,
    ...(value.localDigest === undefined ? {} : { localDigest: value.localDigest }),
    ...(value.remotePresetId === undefined ? {} : { remotePresetId: value.remotePresetId }),
    ...(value.remoteDigest === undefined ? {} : { remoteDigest: value.remoteDigest }),
    ...(value.warning === undefined ? {} : { warning: value.warning }),
  }
}

const PEER_STATUSES = ['self', 'online', 'offline', 'unconfigured'] as const
const NODE_TRANSPORTS = ['local', 'lan', 'p2p', 'relay', 'none'] as const
const TRUST_STATES = ['trusted', 'pinned', 'identity-mismatch', 'disabled'] as const
const MEMBER_STATES = ['pending', 'authorized', 'paused', 'revoked'] as const
const CLIENT_STATES = [
  'offline',
  'connecting',
  'pending',
  'authorized',
  'paused',
  'revoked',
  'identity-mismatch',
] as const

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return isInteger(value) && value >= 0
}

/** Parse the owner diagnostics snapshot strictly against the current schema. */
export function parseNetworkDiagnostics(value: unknown): NetworkDiagnostics | undefined {
  if (!isRecord(value)) return undefined
  if (
    value.schemaVersion !== NETWORK_SCHEMA_VERSION ||
    typeof value.generatedAt !== 'number' ||
    !Number.isFinite(value.generatedAt) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.nodeId !== 'string' ||
    typeof value.displayName !== 'string' ||
    (value.role !== 'gateway' && value.role !== 'member') ||
    typeof value.networkId !== 'string' ||
    !isStringArray(value.notes) ||
    !Array.isArray(value.peers) ||
    !isRecord(value.gateway) ||
    !isRecord(value.client) ||
    !isRecord(value.transport)
  )
    return undefined
  const gateway = value.gateway
  if (
    typeof gateway.running !== 'boolean' ||
    typeof gateway.bindHost !== 'string' ||
    !isInteger(gateway.port) ||
    !isNullableString(gateway.url) ||
    !isNullableString(gateway.invite) ||
    !isNullableString(gateway.lastError) ||
    !Array.isArray(gateway.members)
  )
    return undefined
  for (const row of gateway.members) {
    if (!isRecord(row)) return undefined
    if (
      typeof row.nodeId !== 'string' ||
      typeof row.displayName !== 'string' ||
      typeof row.publicKeyHex !== 'string' ||
      !MEMBER_STATES.includes(row.state as (typeof MEMBER_STATES)[number]) ||
      typeof row.online !== 'boolean'
    )
      return undefined
  }
  const client = value.client
  if (
    !CLIENT_STATES.includes(client.state as (typeof CLIENT_STATES)[number]) ||
    !isNullableString(client.gatewayUrl) ||
    !isNullableString(client.lastError) ||
    !isNullableNumber(client.lastConnectedAt) ||
    !isNonNegativeInteger(client.reconnectAttempt)
  )
    return undefined
  const transport = value.transport
  if (
    typeof transport.natType !== 'string' ||
    !isStringArray(transport.localEndpoints) ||
    !isNullableString(transport.publicEndpoint) ||
    !Array.isArray(transport.gatewayUdpPorts) ||
    transport.gatewayUdpPorts.some((port) => !isInteger(port))
  )
    return undefined
  for (const row of value.peers) {
    if (!isRecord(row)) return undefined
    if (
      typeof row.nodeId !== 'string' ||
      typeof row.name !== 'string' ||
      typeof row.description !== 'string' ||
      typeof row.autoSwitch !== 'boolean' ||
      !NODE_TRANSPORTS.includes(row.transport as (typeof NODE_TRANSPORTS)[number]) ||
      !PEER_STATUSES.includes(row.status as (typeof PEER_STATUSES)[number]) ||
      !isNullableNumber(row.lastAttemptAt) ||
      !isNullableNumber(row.lastSuccessAt) ||
      !isNullableString(row.lastError) ||
      !isNonNegativeInteger(row.consecutiveFailures) ||
      typeof row.execRegistered !== 'boolean' ||
      (row.protocolVersion !== null && !isInteger(row.protocolVersion)) ||
      !isNullableString(row.pluginVersion) ||
      !isStringArray(row.capabilities) ||
      (row.compatible !== null && typeof row.compatible !== 'boolean') ||
      (row.incompatibleReason !== undefined && typeof row.incompatibleReason !== 'string') ||
      !isNullableNumber(row.rttMs) ||
      typeof row.publicKeyFingerprint !== 'string' ||
      !TRUST_STATES.includes(row.trustState as (typeof TRUST_STATES)[number])
    )
      return undefined
  }
  if (value.execHost !== undefined) {
    if (!isRecord(value.execHost)) return undefined
    if (
      typeof value.execHost.available !== 'boolean' ||
      !isStringArray(value.execHost.registeredIds) ||
      !isNullableString(value.execHost.lastError) ||
      typeof value.execHost.retryScheduled !== 'boolean'
    )
      return undefined
  }
  const notes = value.notes.filter(
    (note): note is NetworkNote => typeof note === 'string' && NOTES.includes(note as NetworkNote),
  )
  return { ...(value as unknown as NetworkDiagnostics), notes }
}

export async function loadNetworkDiagnostics(
  signal?: AbortSignal,
): Promise<{ ok: true; diagnostics: NetworkDiagnostics } | { ok: false; error: string }> {
  try {
    const response = await globalThis.fetch(networkDiagnosticsUrl(), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) return { ok: false, error: response.status === 404 ? 'unavailable' : `HTTP ${response.status}` }
    const parsed = parseNetworkDiagnostics(await response.json())
    if (!parsed) return { ok: false, error: 'invalid-response' }
    return { ok: true, diagnostics: parsed }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

/** Parse a fork result only when every field the UI reports is present. */
export function parseForkResult(value: unknown): ForkResult | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.targetNode !== 'string' ||
    record.targetNode === '' ||
    typeof record.targetSessionId !== 'string' ||
    record.targetSessionId === '' ||
    typeof record.cwd !== 'string' ||
    record.cwd === '' ||
    typeof record.atSeq !== 'number' ||
    !Number.isSafeInteger(record.atSeq) ||
    record.atSeq < 0
  )
    return undefined
  return record as unknown as ForkResult
}

const NOTES: readonly NetworkNote[] = [
  'disabled',
  'network-id-invalid',
  'join-key-invalid',
  'gateway-invalid',
  'bind-host-invalid',
  'port-invalid',
  'network-incomplete',
  'node-unknown',
  'node-offline',
  'fixed-node',
  'workspace-share-missing',
  'peer-incompatible',
  'peer-untrusted',
  'node-excluded',
  'preset-unavailable',
  'category-unavailable',
]

function parseOriginLink(value: unknown): ForkOriginLink | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.nodeId !== 'string' ||
    typeof value.nodeName !== 'string' ||
    typeof value.sessionId !== 'string' ||
    typeof value.title !== 'string' ||
    !isNonNegativeInteger(value.atSeq)
  )
    return undefined
  return {
    nodeId: value.nodeId,
    nodeName: value.nodeName,
    sessionId: value.sessionId,
    title: value.title,
    atSeq: value.atSeq,
  }
}

export function parseForkOrigin(value: unknown): ForkOriginRecord | null | undefined {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return undefined
  const source = parseOriginLink(value.source)
  if (source === undefined) return undefined
  if (!Array.isArray(value.ancestors)) return undefined
  const ancestors: ForkOriginLink[] = []
  for (const item of value.ancestors) {
    const link = parseOriginLink(item)
    if (link === undefined) return undefined
    ancestors.push(link)
  }
  if (
    typeof value.sessionId !== 'string' ||
    typeof value.sharedId !== 'string' ||
    !isNullableString(value.sourceCwd) ||
    typeof value.targetCwd !== 'string' ||
    value.targetCwd === '' ||
    !isNullableString(value.sourceCategory) ||
    !isNullableString(value.sourcePreset) ||
    !isNonNegativeInteger(value.createdAt) ||
    typeof value.noticeInjected !== 'boolean'
  )
    return undefined
  return {
    sessionId: value.sessionId,
    source,
    ancestors,
    sharedId: value.sharedId,
    sourceCwd: value.sourceCwd,
    targetCwd: value.targetCwd,
    sourceCategory: value.sourceCategory,
    sourcePreset: value.sourcePreset,
    createdAt: value.createdAt,
    noticeInjected: value.noticeInjected,
  }
}

function parseRemoteSession(value: unknown): NetworkRemoteSessionSummary | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.sessionId !== 'string' ||
    value.sessionId === '' ||
    typeof value.title !== 'string' ||
    !isNullableString(value.agentPreset) ||
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt) ||
    typeof value.forkable !== 'boolean' ||
    !isNullableNumber(value.forkSeq)
  )
    return undefined
  if (value.forkable) {
    if (!isNonNegativeInteger(value.forkSeq)) return undefined
  } else if (value.forkSeq !== null) {
    return undefined
  }
  let category: NetworkRemoteSessionSummary['category'] = null
  if (value.category !== null && value.category !== undefined) {
    if (!isRecord(value.category) || typeof value.category.id !== 'string' || typeof value.category.name !== 'string')
      return undefined
    category = { id: value.category.id, name: value.category.name }
  }
  let route: NetworkRemoteSessionSummary['route'] = null
  if (value.route !== null && value.route !== undefined) {
    if (!isRecord(value.route) || typeof value.route.provider !== 'string' || typeof value.route.model !== 'string')
      return undefined
    route = { provider: value.route.provider, model: value.route.model }
  }
  if (value.reason !== undefined && value.reason !== 'fork-no-completed-turn') return undefined
  return {
    sessionId: value.sessionId,
    title: value.title,
    category,
    agentPreset: value.agentPreset,
    route,
    updatedAt: value.updatedAt,
    forkable: value.forkable,
    forkSeq: value.forkSeq,
    ...(value.forkable ? {} : { reason: 'fork-no-completed-turn' as const }),
  }
}

function parseForkPresetRoster(value: unknown): ForkPresetRoster | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.available !== 'boolean' ||
    !Array.isArray(value.presets) ||
    (value.error !== undefined && value.error !== 'unavailable' && value.error !== 'invalid-request')
  )
    return undefined
  const error = value.error as 'unavailable' | 'invalid-request' | undefined
  const presets: ForkPresetRoster['presets'] = []
  for (const row of value.presets) {
    if (!isRecord(row)) return undefined
    if (
      typeof row.id !== 'string' ||
      typeof row.isDefault !== 'boolean' ||
      (row.name !== undefined && typeof row.name !== 'string') ||
      (row.description !== undefined && typeof row.description !== 'string') ||
      (row.broken !== undefined && typeof row.broken !== 'string')
    )
      return undefined
    presets.push({
      id: row.id,
      ...(row.name === undefined ? {} : { name: row.name }),
      ...(row.description === undefined ? {} : { description: row.description }),
      ...(row.broken === undefined ? {} : { broken: row.broken }),
      isDefault: row.isDefault,
    })
  }
  return {
    available: value.available,
    presets,
    ...(error === undefined ? {} : { error }),
  }
}

function parseRemoteCategories(value: unknown): NetworkRemoteSessionCategory[] | undefined {
  if (!Array.isArray(value)) return undefined
  const categories: NetworkRemoteSessionCategory[] = []
  for (const row of value) {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.name !== 'string') return undefined
    categories.push({ id: row.id, name: row.name })
  }
  return categories
}

function parseRemoteSessions(value: unknown): NetworkRemoteSessionSummary[] | undefined {
  if (!Array.isArray(value)) return undefined
  const sessions: NetworkRemoteSessionSummary[] = []
  for (const row of value) {
    const parsed = parseRemoteSession(row)
    if (parsed === undefined) return undefined
    sessions.push(parsed)
  }
  return sessions
}

export function parseRemoteWorkspaceSessions(value: unknown): NetworkRemoteWorkspaceSessions | undefined {
  if (!isRecord(value) || value.schemaVersion !== NETWORK_SCHEMA_VERSION) return undefined
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.workspaceId !== 'string' ||
    !isNullableString(value.sharedId) ||
    !Array.isArray(value.nodes) ||
    !Array.isArray(value.categories) ||
    !isRecord(value.presets)
  )
    return undefined
  const nodes: NetworkRemoteWorkspaceNode[] = []
  for (const raw of value.nodes) {
    if (!isRecord(raw)) return undefined
    if (
      typeof raw.id !== 'string' ||
      typeof raw.name !== 'string' ||
      !PEER_STATUSES.includes(raw.status as (typeof PEER_STATUSES)[number]) ||
      !NODE_TRANSPORTS.includes(raw.transport as (typeof NODE_TRANSPORTS)[number]) ||
      typeof raw.compatible !== 'boolean' ||
      (raw.reason !== undefined && typeof raw.reason !== 'string') ||
      (raw.error !== undefined && typeof raw.error !== 'string')
    )
      return undefined
    const sessions = parseRemoteSessions(raw.sessions)
    if (sessions === undefined) return undefined
    nodes.push({
      id: raw.id,
      name: raw.name,
      status: raw.status as NetworkRemoteWorkspaceNode['status'],
      transport: raw.transport as NetworkRemoteWorkspaceNode['transport'],
      compatible: raw.compatible,
      ...(raw.reason === undefined ? {} : { reason: raw.reason }),
      sessions,
      ...(raw.error === undefined ? {} : { error: raw.error }),
    })
  }
  const categories = parseRemoteCategories(value.categories)
  if (categories === undefined) return undefined
  const presets = parseForkPresetRoster(value.presets)
  if (presets === undefined) return undefined
  return {
    schemaVersion: NETWORK_SCHEMA_VERSION,
    enabled: value.enabled,
    workspaceId: value.workspaceId,
    sharedId: value.sharedId,
    nodes,
    categories,
    presets,
  }
}

/** Parse the classified scope switcher's node list strictly against the current schema. */
export function parseRemoteScope(value: unknown): NetworkRemoteScope | undefined {
  if (!isRecord(value) || value.schemaVersion !== NETWORK_SCHEMA_VERSION) return undefined
  if (typeof value.enabled !== 'boolean' || !Array.isArray(value.nodes)) return undefined
  const nodes: NetworkRemoteScopeNode[] = []
  for (const raw of value.nodes) {
    if (!isRecord(raw)) return undefined
    if (
      typeof raw.id !== 'string' ||
      typeof raw.name !== 'string' ||
      !PEER_STATUSES.includes(raw.status as (typeof PEER_STATUSES)[number]) ||
      !NODE_TRANSPORTS.includes(raw.transport as (typeof NODE_TRANSPORTS)[number]) ||
      typeof raw.compatible !== 'boolean' ||
      !isNonNegativeInteger(raw.sharedWorkspaceCount) ||
      (raw.reason !== undefined && typeof raw.reason !== 'string')
    )
      return undefined
    nodes.push({
      id: raw.id,
      name: raw.name,
      status: raw.status as NetworkRemoteScopeNode['status'],
      transport: raw.transport as NetworkRemoteScopeNode['transport'],
      compatible: raw.compatible,
      ...(raw.reason === undefined ? {} : { reason: raw.reason }),
      sharedWorkspaceCount: raw.sharedWorkspaceCount,
    })
  }
  return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: value.enabled, nodes }
}

function parseRemoteNodeInfo(value: unknown): NetworkRemoteNodeInfo | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    !PEER_STATUSES.includes(value.status as (typeof PEER_STATUSES)[number]) ||
    !NODE_TRANSPORTS.includes(value.transport as (typeof NODE_TRANSPORTS)[number]) ||
    typeof value.compatible !== 'boolean' ||
    (value.reason !== undefined && typeof value.reason !== 'string')
  )
    return undefined
  return {
    id: value.id,
    name: value.name,
    status: value.status as NetworkRemoteNodeInfo['status'],
    transport: value.transport as NetworkRemoteNodeInfo['transport'],
    compatible: value.compatible,
    ...(value.reason === undefined ? {} : { reason: value.reason }),
  }
}

/** Parse one remote node's read-only workspace view strictly against the current schema. */
export function parseRemoteNodeWorkspaces(value: unknown): NetworkRemoteNodeWorkspaces | undefined {
  if (!isRecord(value) || value.schemaVersion !== NETWORK_SCHEMA_VERSION) return undefined
  if (typeof value.enabled !== 'boolean' || !Array.isArray(value.workspaces)) return undefined
  const node = parseRemoteNodeInfo(value.node)
  if (node === undefined) return undefined
  const presets = parseForkPresetRoster(value.presets)
  if (presets === undefined) return undefined
  const workspaces: NetworkRemoteNodeWorkspace[] = []
  for (const raw of value.workspaces) {
    if (!isRecord(raw)) return undefined
    if (
      typeof raw.workspaceId !== 'string' ||
      typeof raw.sharedId !== 'string' ||
      typeof raw.title !== 'string' ||
      (raw.error !== undefined && typeof raw.error !== 'string')
    )
      return undefined
    const categories = parseRemoteCategories(raw.categories)
    if (categories === undefined) return undefined
    const sessions = parseRemoteSessions(raw.sessions)
    if (sessions === undefined) return undefined
    workspaces.push({
      workspaceId: raw.workspaceId,
      sharedId: raw.sharedId,
      title: raw.title,
      categories,
      sessions,
      ...(raw.error === undefined ? {} : { error: raw.error }),
    })
  }
  return {
    schemaVersion: NETWORK_SCHEMA_VERSION,
    enabled: value.enabled,
    node,
    presets,
    workspaces,
  }
}

export function parseForkPullResult(value: unknown): ForkPullResult | undefined {
  const base = parseForkResult(value)
  if (base === undefined) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.sourceNode !== 'string' ||
    record.sourceNode === '' ||
    typeof record.sourceSessionId !== 'string' ||
    record.sourceSessionId === ''
  )
    return undefined
  if (record.origin !== undefined) {
    const origin = parseForkOrigin(record.origin)
    if (origin === undefined || origin === null) return undefined
  }
  if (record.alreadyExisted !== undefined && typeof record.alreadyExisted !== 'boolean') return undefined
  if (record.categoryApplied !== undefined && typeof record.categoryApplied !== 'boolean') return undefined
  if (record.categoryId !== undefined && !isNullableString(record.categoryId)) return undefined
  if (record.agentPreset !== undefined && !isNullableString(record.agentPreset)) return undefined
  return record as unknown as ForkPullResult
}

export async function fetchRemoteWorkspaceSessions(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; data: NetworkRemoteWorkspaceSessions } | { ok: false; error: string }> {
  try {
    const response = await globalThis.fetch(networkRemoteSessionsUrl(workspaceId), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      return {
        ok: false,
        error: isRecord(payload) && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
      }
    }
    const parsed = parseRemoteWorkspaceSessions(await response.json())
    if (parsed === undefined) return { ok: false, error: 'invalid-response' }
    return { ok: true, data: parsed }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

export async function fetchRemoteScope(
  signal?: AbortSignal,
): Promise<{ ok: true; data: NetworkRemoteScope } | { ok: false; error: string }> {
  try {
    const response = await globalThis.fetch(networkRemoteScopeUrl(), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      return {
        ok: false,
        error: isRecord(payload) && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
      }
    }
    const parsed = parseRemoteScope(await response.json())
    if (parsed === undefined) return { ok: false, error: 'invalid-response' }
    return { ok: true, data: parsed }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

export async function fetchRemoteNodeWorkspaces(
  nodeId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; data: NetworkRemoteNodeWorkspaces } | { ok: false; error: string }> {
  try {
    const response = await globalThis.fetch(networkRemoteNodeUrl(nodeId), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      return {
        ok: false,
        error: isRecord(payload) && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
      }
    }
    const parsed = parseRemoteNodeWorkspaces(await response.json())
    if (parsed === undefined) return { ok: false, error: 'invalid-response' }
    return { ok: true, data: parsed }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

export async function pullForkFromNode(
  request: ForkPullRequest,
  signal?: AbortSignal,
): Promise<{ ok: true; result: ForkPullResult } | { ok: false; error: string }> {
  try {
    const response = await globalThis.fetch(networkForkPullUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify(request),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      return {
        ok: false,
        error: isRecord(payload) && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
      }
    }
    const parsed = parseForkPullResult(await response.json())
    if (parsed === undefined) return { ok: false, error: 'invalid-response' }
    return { ok: true, result: parsed }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

function isMode(value: unknown): value is 'fixed' | 'auto' {
  return value === 'fixed' || value === 'auto'
}

/** Narrow a Host response before rendering it; malformed data is an error, not a fake node. */
export function parseNetworkState(value: unknown): NetworkStateResponse | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    record.schemaVersion !== NETWORK_SCHEMA_VERSION ||
    typeof record.enabled !== 'boolean' ||
    typeof record.sessionId !== 'string' ||
    !isMode(record.mode) ||
    typeof record.activeNode !== 'string' ||
    typeof record.localNode !== 'string' ||
    !Array.isArray(record.nodes) ||
    !Array.isArray(record.calls) ||
    !Array.isArray(record.notes) ||
    !Array.isArray(record.forks)
  )
    return undefined
  const nodes: NetworkNodeView[] = []
  for (const row of record.nodes) {
    if (typeof row !== 'object' || row === null) return undefined
    const node = row as Record<string, unknown>
    if (
      typeof node.id !== 'string' ||
      typeof node.name !== 'string' ||
      typeof node.description !== 'string' ||
      typeof node.autoSwitch !== 'boolean' ||
      (node.url !== null && typeof node.url !== 'string') ||
      typeof node.local !== 'boolean' ||
      !PEER_STATUSES.includes(node.status as (typeof PEER_STATUSES)[number]) ||
      !NODE_TRANSPORTS.includes(node.transport as (typeof NODE_TRANSPORTS)[number]) ||
      (node.rttMs !== undefined &&
        node.rttMs !== null &&
        (typeof node.rttMs !== 'number' || !Number.isFinite(node.rttMs))) ||
      (node.workspace !== undefined && node.workspace !== null && typeof node.workspace !== 'string') ||
      (node.sharedId !== undefined && node.sharedId !== null && typeof node.sharedId !== 'string') ||
      typeof node.protocolVersion !== 'number' ||
      !Number.isSafeInteger(node.protocolVersion) ||
      typeof node.pluginVersion !== 'string' ||
      !Array.isArray(node.capabilities) ||
      node.capabilities.some((item) => typeof item !== 'string') ||
      typeof node.compatible !== 'boolean' ||
      (node.incompatibleReason !== undefined && typeof node.incompatibleReason !== 'string')
    )
      return undefined
    const preset = parsePresetMatch(node.preset)
    if (preset === undefined) return undefined
    const toolCatalog = node.toolCatalog === undefined ? undefined : parseNodeCatalogSummary(node.toolCatalog)
    const { toolCatalog: _rawToolCatalog, preset: _rawPreset, ...nodeRest } = node
    nodes.push({
      ...(nodeRest as unknown as NetworkNodeView),
      preset,
      ...(toolCatalog === undefined ? {} : { toolCatalog }),
    })
  }
  const requiredNullableString = (value: unknown): boolean => value === null || typeof value === 'string'
  if (
    !requiredNullableString(record.localCwd) ||
    !requiredNullableString(record.targetCwd) ||
    !requiredNullableString(record.sharedId) ||
    !requiredNullableString(record.localWorkspaceId) ||
    !requiredNullableString(record.agentPreset) ||
    (record.presetDigest !== undefined && typeof record.presetDigest !== 'string') ||
    typeof record.workspaceLinked !== 'boolean' ||
    (record.calls as unknown[]).some((call) => typeof call !== 'object' || call === null)
  )
    return undefined
  const notes = record.notes.filter(
    (note): note is NetworkNote => typeof note === 'string' && NOTES.includes(note as NetworkNote),
  )
  const forks: NetworkStateResponse['forks'] = []
  for (const row of record.forks) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
    const fork = row as Record<string, unknown>
    if (
      typeof fork.sourceSession !== 'string' ||
      typeof fork.targetNode !== 'string' ||
      typeof fork.targetSessionId !== 'string' ||
      typeof fork.cwd !== 'string' ||
      typeof fork.atSeq !== 'number' ||
      !Number.isSafeInteger(fork.atSeq) ||
      typeof fork.sharedId !== 'string' ||
      typeof fork.createdAt !== 'number' ||
      !Number.isSafeInteger(fork.createdAt)
    )
      return undefined
    forks.push({
      sourceSession: fork.sourceSession,
      targetNode: fork.targetNode,
      targetSessionId: fork.targetSessionId,
      cwd: fork.cwd,
      atSeq: fork.atSeq,
      sharedId: fork.sharedId,
      createdAt: fork.createdAt,
    })
  }
  const origin = parseForkOrigin(record.origin)
  if (origin === undefined) return undefined
  return {
    ...(record as unknown as NetworkStateResponse),
    nodes,
    notes,
    forks,
    origin,
  }
}

export function nodeName(view: Pick<NetworkSessionView, 'nodes'>, nodeId: string): string {
  return view.nodes.find((node) => node.id === nodeId)?.name ?? nodeId
}

/**
 * Compact trigger label: mode and active node only. Remote workspace paths stay in
 * the menu and tooltip so the composer toolbar keeps room for other controls.
 */
export function selectorLabel(
  view: Pick<NetworkSessionView, 'mode' | 'activeNode' | 'localNode' | 'nodes'>,
  t: Translate = fallbackText,
): string {
  const name = nodeName(view, view.activeNode)
  const key = view.mode === 'auto' ? 'networkAutoCurrent' : 'networkFixedCurrent'
  return t(key).replace('{node}', name)
}

/** Full trigger description (visible label + remote workspace resolution) for tooltip/a11y. */
export function selectorTitle(
  view: Pick<NetworkSessionView, 'mode' | 'activeNode' | 'localNode' | 'nodes' | 'targetCwd' | 'workspaceLinked'>,
  t: Translate = fallbackText,
): string {
  const base = selectorLabel(view, t)
  if (view.activeNode === view.localNode) return base
  if (view.workspaceLinked && typeof view.targetCwd === 'string' && view.targetCwd !== '') {
    return `${base} · ${view.targetCwd}`
  }
  return `${base} · ${t('networkRemoteUnmatched')}`
}

export function statusLabel(status: NetworkNodeView['status'], t: Translate = fallbackText): string {
  if (status === 'online') return t('networkOnline')
  if (status === 'offline') return t('networkOffline')
  if (status === 'unconfigured') return t('networkUnconfigured')
  return t('networkLocal')
}

export function transportLabel(transport: NetworkNodeTransport, t: Translate = fallbackText): string {
  if (transport === 'local') return t('networkTransportLocal')
  if (transport === 'lan') return t('networkTransportLan')
  if (transport === 'p2p') return t('networkTransportP2p')
  if (transport === 'relay') return t('networkTransportRelay')
  return t('networkTransportNone')
}

export function nodeOptionLabel(node: NetworkNodeView, t: Translate = fallbackText): string {
  const base = `${node.name} · ${statusLabel(node.status, t)}`
  const withTransport =
    node.transport === 'local' || node.transport === 'none' ? base : `${base} · ${transportLabel(node.transport, t)}`
  const withTools =
    node.toolCatalog === undefined
      ? withTransport
      : `${withTransport} · ${t('networkToolCatalogCount').replace('{count}', String(node.toolCatalog.toolCount))}`
  const withCompatibility = node.compatible ? withTools : `${withTools} · ${t('networkIncompatible')}`
  const withAutoSwitch = node.autoSwitch ? withCompatibility : `${withCompatibility} · ${t('networkAutoSwitchBadge')}`
  if (node.status !== 'online') return withAutoSwitch
  if (node.preset.status === 'drifted') return `${withAutoSwitch} · ${t('networkPresetDrifted')}`
  if (node.preset.status === 'missing') return `${withAutoSwitch} · ${t('networkPresetMissing')}`
  if (node.preset.status === 'broken') return `${withAutoSwitch} · ${t('networkPresetBroken')}`
  return withAutoSwitch
}

const NOTE_KEYS: Record<NetworkNote, LocaleKey> = {
  disabled: 'networkNoteDisabled',
  'network-id-invalid': 'networkNoteNetworkIdInvalid',
  'join-key-invalid': 'networkNoteJoinKeyInvalid',
  'gateway-invalid': 'networkNoteGatewayInvalid',
  'bind-host-invalid': 'networkNoteBindHostInvalid',
  'port-invalid': 'networkNotePortInvalid',
  'network-incomplete': 'networkNoteNetworkIncomplete',
  'node-unknown': 'networkNoteNodeUnknown',
  'node-offline': 'networkNoteNodeOffline',
  'fixed-node': 'networkNoteFixedNode',
  'workspace-share-missing': 'networkNoteWorkspaceShareMissing',
  'peer-incompatible': 'networkNotePeerIncompatible',
  'peer-untrusted': 'networkNotePeerUntrusted',
  'node-excluded': 'networkNoteNodeExcluded',
  'preset-unavailable': 'networkNotePresetUnavailable',
  'category-unavailable': 'networkNoteCategoryUnavailable',
}

export function notesLabel(notes: readonly NetworkNote[], t: Translate = fallbackText): string {
  if (notes.length === 0) return ''
  return t('networkNotes').replace('{notes}', notes.map((note) => t(NOTE_KEYS[note])).join(', '))
}

const REASON_KEYS: Record<string, LocaleKey> = {
  'invalid-request': 'networkReasonInvalidRequest',
  unavailable: 'networkReasonUnavailable',
  'invalid-response': 'networkReasonInvalidResponse',
  disabled: 'networkReasonDisabled',
  'network-id-invalid': 'networkReasonNetworkIdInvalid',
  'join-key-invalid': 'networkReasonJoinKeyInvalid',
  'gateway-invalid': 'networkReasonGatewayInvalid',
  'network-incomplete': 'networkReasonNetworkIncomplete',
  'node-unknown': 'networkReasonNodeUnknown',
  'node-offline': 'networkReasonNodeOffline',
  'fixed-node': 'networkReasonFixedNode',
  'workspace-share-missing': 'networkReasonWorkspaceShareMissing',
  'peer-incompatible': 'networkReasonPeerIncompatible',
  'peer-untrusted': 'networkReasonPeerUntrusted',
  'node-excluded': 'networkReasonNodeExcluded',
  'preset-unavailable': 'networkReasonPresetUnavailable',
  'preset-mismatch': 'networkReasonPresetMismatch',
  'scoped-execution-unavailable': 'networkReasonScopedExecutionUnavailable',
  'not-remote-callable': 'networkReasonNotRemoteCallable',
  'tool-not-found': 'networkReasonToolNotFound',
  'needs-auth': 'networkReasonNeedsAuth',
  'needs-permission': 'networkReasonNeedsPermission',
  'needs-approval': 'networkReasonNeedsApproval',
  cancelled: 'networkReasonCancelled',
  timeout: 'networkReasonTimeout',
  'result-too-large': 'networkReasonResultTooLarge',
  'result-unsupported': 'networkReasonResultUnsupported',
  'gateway-unknown': 'networkReasonGatewayUnknown',
  'gateway-action-unknown': 'networkReasonGatewayActionUnknown',
  'gateway-ambiguous': 'networkReasonGatewayAmbiguous',
  'invite-invalid': 'networkInviteInvalid',
  'invite-network-invalid': 'networkInviteNetworkInvalid',
  'invite-join-key-invalid': 'networkInviteJoinKeyInvalid',
  'fork-no-completed-turn': 'networkForkNoCompletedTurn',
}

/** Translate one Host error code into user-facing text instead of showing the raw code. */
export function reasonLabel(reason: string, t: Translate = fallbackText): string {
  return t(REASON_KEYS[reason] ?? 'networkReasonUnknown')
}

/** Menu selection ids: `auto` or `node:<id>`. */
export function selectedMenuId(view: Pick<NetworkSessionView, 'mode' | 'activeNode'>): string {
  return view.mode === 'auto' ? 'auto' : `node:${view.activeNode}`
}

export function selectionPayload(id: string): { mode: 'auto' } | { mode: 'fixed'; activeNode: string } | undefined {
  if (id === 'auto') return { mode: 'auto' }
  if (id.startsWith('node:') && id.length > 'node:'.length)
    return { mode: 'fixed', activeNode: id.slice('node:'.length) }
  return undefined
}

export function canChooseNode(node: NetworkNodeView): boolean {
  return node.compatible && (node.local || node.status === 'online')
}

/** A fork target must be another compatible online node with a matching shared workspace. */
const FORK_IMPORT_CAPABILITY = 'fork.import'
export function canForkNode(node: NetworkNodeView): boolean {
  if (node.local || !node.compatible || node.status !== 'online') return false
  if (!node.capabilities.includes(FORK_IMPORT_CAPABILITY)) return false
  return typeof node.workspace === 'string' && node.workspace !== ''
}
