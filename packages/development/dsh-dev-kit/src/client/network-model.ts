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

/** Parse the owner diagnostics snapshot defensively; unknown future fields are ignored. */
export function parseNetworkDiagnostics(value: unknown): NetworkDiagnostics | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    record.schemaVersion !== NETWORK_SCHEMA_VERSION ||
    typeof record.enabled !== 'boolean' ||
    typeof record.nodeId !== 'string' ||
    typeof record.displayName !== 'string' ||
    typeof record.advertiseUrl !== 'string' ||
    !Array.isArray(record.notes) ||
    !Array.isArray(record.peers) ||
    typeof record.hub !== 'object' ||
    record.hub === null ||
    Array.isArray(record.hub)
  )
    return undefined
  for (const row of record.peers) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
    const peer = row as Record<string, unknown>
    if (
      typeof peer.url !== 'string' ||
      (peer.source !== 'config' && peer.source !== 'hub') ||
      (peer.protocolVersion !== null && typeof peer.protocolVersion !== 'number') ||
      (peer.pluginVersion !== null && typeof peer.pluginVersion !== 'string') ||
      !Array.isArray(peer.capabilities) ||
      peer.capabilities.some((item) => typeof item !== 'string') ||
      (peer.compatible !== null && typeof peer.compatible !== 'boolean') ||
      (peer.incompatibleReason !== undefined && typeof peer.incompatibleReason !== 'string')
    )
      return undefined
  }
  return record as unknown as NetworkDiagnostics
}

export async function loadNetworkDiagnostics(): Promise<
  { ok: true; diagnostics: NetworkDiagnostics } | { ok: false; error: string }
> {
  try {
    const response = await globalThis.fetch(networkDiagnosticsUrl(), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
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
  'token-missing',
  'peer-invalid',
  'node-unknown',
  'node-offline',
  'fixed-node',
  'workspace-share-missing',
  'peer-incompatible',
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
      !['self', 'online', 'offline', 'unconfigured'].includes(String(node.status)) ||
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

export function nodeOptionLabel(node: NetworkNodeView, t: Translate = fallbackText): string {
  const base = `${node.name} · ${statusLabel(node.status, t)}`
  return node.compatible ? base : `${base} · ${t('networkIncompatible')}`
}

const NOTE_KEYS: Record<NetworkNote, LocaleKey> = {
  disabled: 'networkNoteDisabled',
  'token-missing': 'networkNoteTokenMissing',
  'peer-invalid': 'networkNotePeerInvalid',
  'node-unknown': 'networkNoteNodeUnknown',
  'node-offline': 'networkNoteNodeOffline',
  'fixed-node': 'networkNoteFixedNode',
  'workspace-share-missing': 'networkNoteWorkspaceShareMissing',
  'peer-incompatible': 'networkNotePeerIncompatible',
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
  'token-missing': 'networkReasonTokenMissing',
  'node-unknown': 'networkReasonNodeUnknown',
  'node-offline': 'networkReasonNodeOffline',
  'fixed-node': 'networkReasonFixedNode',
  'workspace-share-missing': 'networkReasonWorkspaceShareMissing',
  'peer-incompatible': 'networkReasonPeerIncompatible',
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
