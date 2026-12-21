import { fallbackText, type LocaleKey, type Translate } from './locale.ts'
import { hostUrl } from './directory-store.ts'
import type {
  ForkResult,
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
]

function isMode(value: unknown): value is 'fixed' | 'auto' {
  return value === 'fixed' || value === 'auto'
}

/** Narrow a Host response before rendering it; malformed data is an error, not a fake node. */
export function parseNetworkState(value: unknown): NetworkStateResponse | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    record.schemaVersion !== 1 ||
    typeof record.enabled !== 'boolean' ||
    typeof record.sessionId !== 'string' ||
    !isMode(record.mode) ||
    typeof record.activeNode !== 'string' ||
    typeof record.localNode !== 'string' ||
    !Array.isArray(record.nodes) ||
    !Array.isArray(record.calls) ||
    !Array.isArray(record.notes)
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
      (node.sharedId !== undefined && node.sharedId !== null && typeof node.sharedId !== 'string')
    )
      return undefined
    nodes.push(node as unknown as NetworkNodeView)
  }
  const optionalNullableString = (value: unknown): boolean =>
    value === undefined || value === null || typeof value === 'string'
  if (
    !optionalNullableString(record.localCwd) ||
    !optionalNullableString(record.targetCwd) ||
    !optionalNullableString(record.sharedId) ||
    !optionalNullableString(record.localWorkspaceId) ||
    (record.workspaceLinked !== undefined && typeof record.workspaceLinked !== 'boolean') ||
    (record.calls as unknown[]).some((call) => typeof call !== 'object' || call === null)
  )
    return undefined
  const notes = record.notes.filter(
    (note): note is NetworkNote => typeof note === 'string' && NOTES.includes(note as NetworkNote),
  )
  return {
    ...(record as unknown as NetworkStateResponse),
    nodes,
    notes,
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
  return `${node.name} · ${statusLabel(node.status, t)}`
}

const NOTE_KEYS: Record<NetworkNote, LocaleKey> = {
  disabled: 'networkNoteDisabled',
  'token-missing': 'networkNoteTokenMissing',
  'peer-invalid': 'networkNotePeerInvalid',
  'node-unknown': 'networkNoteNodeUnknown',
  'node-offline': 'networkNoteNodeOffline',
  'fixed-node': 'networkNoteFixedNode',
  'workspace-share-missing': 'networkNoteWorkspaceShareMissing',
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
  return node.local || node.status === 'online'
}

/** A fork target must be another online node with a matching shared workspace. */
export function canForkNode(node: NetworkNodeView): boolean {
  return !node.local && node.status === 'online' && typeof node.workspace === 'string' && node.workspace !== ''
}
