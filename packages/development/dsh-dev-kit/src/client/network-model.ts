import { fallbackText, type LocaleKey, type Translate } from './locale.ts'
import { hostUrl } from './directory-store.ts'
import { NETWORK_SCHEMA_VERSION } from '../network/types.js'
import type {
  ForkResult,
  NetworkDiagnostics,
  NetworkStateResponse,
  NetworkNodeView,
  NetworkSessionView,
  NetworkNote,
  NetworkNodeTransport,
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
]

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
    nodes.push(node as unknown as NetworkNodeView)
  }
  const requiredNullableString = (value: unknown): boolean => value === null || typeof value === 'string'
  if (
    !requiredNullableString(record.localCwd) ||
    !requiredNullableString(record.targetCwd) ||
    !requiredNullableString(record.sharedId) ||
    !requiredNullableString(record.localWorkspaceId) ||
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
  return {
    ...(record as unknown as NetworkStateResponse),
    nodes,
    notes,
    forks,
  }
}

export function nodeName(view: Pick<NetworkSessionView, 'nodes'>, nodeId: string): string {
  return view.nodes.find((node) => node.id === nodeId)?.name ?? nodeId
}

/**
 * Trigger label. A remote active node also shows the resolved path on that node so the
 * user can tell local execution from remote execution; an unmatched remote says so.
 */
export function selectorLabel(
  view: Pick<NetworkSessionView, 'mode' | 'activeNode' | 'localNode' | 'nodes' | 'targetCwd' | 'workspaceLinked'>,
  t: Translate = fallbackText,
): string {
  const name = nodeName(view, view.activeNode)
  const key = view.mode === 'auto' ? 'networkAutoCurrent' : 'networkFixedCurrent'
  const base = t(key).replace('{node}', name)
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
  return node.compatible ? withTransport : `${withTransport} · ${t('networkIncompatible')}`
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
