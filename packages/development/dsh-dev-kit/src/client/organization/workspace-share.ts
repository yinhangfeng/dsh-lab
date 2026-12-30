import { WORKSPACE_SHARES_SCHEMA_VERSION } from '../../network/types.js'
import { hostUrl } from '../directory-store.ts'
import { invalidateNetworkState } from '../network-store.ts'

export const MAX_SHARED_ID = 64

export interface WorkspaceLinkedNode {
  id: string
  name: string
}

export interface WorkspaceShareEntry {
  workspaceId: string
  sharedId: string
  linkedNodes: WorkspaceLinkedNode[]
}

export interface WorkspaceSharedIdOption {
  sharedId: string
  nodes: string[]
}

export interface WorkspaceSharesSnapshot {
  networkEnabled: boolean
  workspaces: WorkspaceShareEntry[]
  /** Shared ids advertised by online compatible peer nodes. */
  sharedIdOptions: WorkspaceSharedIdOption[]
}

/** Default shared id offered when a workspace enables sharing. */
export function defaultSharedId(workspaceName: string): string {
  const trimmed = workspaceName.trim()
  const value = trimmed === '' ? 'workspace' : trimmed
  return value.length > MAX_SHARED_ID ? value.slice(0, MAX_SHARED_ID).trimEnd() : value
}

/** Client mirror of the Host's shared id validation (trimmed at submit time). */
export function validSharedIdInput(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_SHARED_ID) return false
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(trimmed)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseWorkspaceShares(value: unknown): WorkspaceSharesSnapshot | undefined {
  if (
    !record(value) ||
    value.schemaVersion !== WORKSPACE_SHARES_SCHEMA_VERSION ||
    typeof value.networkEnabled !== 'boolean' ||
    !Array.isArray(value.sharedIdOptions)
  )
    return undefined
  if (!Array.isArray(value.workspaces)) return undefined
  const workspaces: WorkspaceShareEntry[] = []
  for (const row of value.workspaces) {
    if (!record(row) || typeof row.workspaceId !== 'string' || typeof row.sharedId !== 'string') return undefined
    const linkedNodes: WorkspaceLinkedNode[] = []
    if (!Array.isArray(row.linkedNodes)) return undefined
    for (const node of row.linkedNodes) {
      if (!record(node) || typeof node.id !== 'string' || typeof node.name !== 'string') return undefined
      linkedNodes.push({ id: node.id, name: node.name })
    }
    workspaces.push({ workspaceId: row.workspaceId, sharedId: row.sharedId, linkedNodes })
  }
  const sharedIdOptions: WorkspaceSharedIdOption[] = []
  for (const row of value.sharedIdOptions) {
    if (!record(row) || typeof row.sharedId !== 'string' || !Array.isArray(row.nodes)) return undefined
    if (row.nodes.some((node) => typeof node !== 'string')) return undefined
    sharedIdOptions.push({ sharedId: row.sharedId, nodes: [...row.nodes] as string[] })
  }
  return {
    networkEnabled: value.networkEnabled,
    workspaces,
    sharedIdOptions,
  }
}

export async function loadWorkspaceShares(signal?: AbortSignal): Promise<WorkspaceSharesSnapshot> {
  const response = await globalThis.fetch(hostUrl('dev-kit/api/network/workspaces'), {
    headers: { Accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error('unavailable')
  const parsed = parseWorkspaceShares(await response.json())
  if (!parsed) throw new Error('invalid-response')
  return parsed
}

export type SaveWorkspaceShareResult = { ok: true; snapshot: WorkspaceSharesSnapshot } | { ok: false; error: string }

export async function saveWorkspaceShare(input: {
  workspaceId: string
  shared: boolean
  sharedId: string
}): Promise<SaveWorkspaceShareResult> {
  try {
    const response = await globalThis.fetch(hostUrl('dev-kit/api/network/workspaces'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        shared: input.shared,
        sharedId: input.shared ? input.sharedId.trim() : '',
      }),
    })
    const payload: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const error = record(payload) && typeof payload.error === 'string' ? payload.error : 'unavailable'
      return { ok: false, error }
    }
    const snapshot = parseWorkspaceShares(payload)
    if (!snapshot) return { ok: false, error: 'invalid-response' }
    // Sharing changes which peers match this workspace, so readers of the node state
    // refresh now instead of waiting for the next poll.
    invalidateNetworkState()
    return { ok: true, snapshot }
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}
