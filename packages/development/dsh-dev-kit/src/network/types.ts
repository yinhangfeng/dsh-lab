/** Shared contracts for Dev Kit's peer-node network. Every field here is safe to send over the wire. */

export const NETWORK_STATE_ROUTE = '/dev-kit/api/network'
export const NETWORK_WORKSPACES_ROUTE = '/dev-kit/api/network/workspaces'
export const NETWORK_HEALTH_ROUTE = '/dev-kit/api/network/health'
export const NETWORK_DIRECTORY_ROUTE = '/dev-kit/api/network/directory'
export const NETWORK_RPC_ROUTE = '/dev-kit/api/network/rpc'
export const NETWORK_FORK_ROUTE = '/dev-kit/api/network/fork'
export const NETWORK_SCHEMA_VERSION = 1
export const DEFAULT_EXEC_PORT = 39871

/** A peer node reachable over plain HTTP within the trusted LAN. Identity is self-reported by /health. */
export interface NetworkPeerConfig {
  url: string
}

/** Public configuration row; the Host normalizes it before use. */
export interface NetworkConfig {
  enabled: boolean
  /** Stable identity of this DSH node, declared by this node itself. */
  nodeId: string
  displayName: string
  /** Shared LAN secret; empty disables peer-authenticated endpoints. */
  token: string
  /** Base URL peers use to reach this node, for example http://192.168.1.20:3080. */
  advertiseUrl: string
  /** Optional coordinator node URL. Ordinary nodes remain directly callable. */
  hubUrl: string
  /** LAN port serving the authenticated execution-host channel on this node. */
  execPort?: number
  peers: NetworkPeerConfig[]
}

export const DEFAULT_NETWORK_CONFIG: NetworkConfig = Object.freeze({
  enabled: false,
  nodeId: 'local',
  displayName: '',
  token: '',
  advertiseUrl: '',
  hubUrl: '',
  execPort: DEFAULT_EXEC_PORT,
  peers: [],
})

export type NetworkMode = 'fixed' | 'auto'

/** Per-Session execution-node selection. */
export interface NetworkSessionState {
  mode: NetworkMode
  activeNode: string
  updatedAt: number
}

export type NetworkNodeStatus = 'self' | 'online' | 'offline' | 'unconfigured'

/** Node row consumed by the selector and by the model context. */
export interface NetworkNodeView {
  id: string
  name: string
  url: string | null
  local: boolean
  status: NetworkNodeStatus
  /** Resolved target workspace path for this Session, only when both nodes share the same workspace sharedId. */
  workspace?: string | null
  /** Logical shared workspace id when this node has a matching shared workspace for the Session. */
  sharedId?: string | null
}

/** Current selection for one Session plus the resolved shared workspace and available nodes. */
export interface NetworkSessionView {
  schemaVersion: 1
  enabled: boolean
  sessionId: string
  mode: NetworkMode
  activeNode: string
  localNode: string
  localCwd: string | null
  /** DSH Workspace.id owning this Session on the local node, when resolvable. */
  localWorkspaceId: string | null
  /** Shared id of the Session's local workspace; null when the workspace is not shared. */
  sharedId: string | null
  targetCwd: string | null
  /** Whether the selected node resolves the same shared workspace. */
  workspaceLinked: boolean
  nodes: NetworkNodeView[]
  /** Stable reason codes rendered by the client in its own locale. */
  notes: NetworkNote[]
}

/** Base state plus this Session's recorded tool-call attributions. */
export interface NetworkStateResponse extends NetworkSessionView {
  calls: ToolAttribution[]
}

export type NetworkNote =
  | 'disabled'
  | 'token-missing'
  | 'peer-invalid'
  | 'node-unknown'
  | 'node-offline'
  | 'fixed-node'
  | 'workspace-share-missing'

/** Attribution of one tool call to the node that actually ran it. */
export interface ToolAttribution {
  callId: string
  sessionId: string
  nodeId: string
  toolName: string
  cwd: string | null
  at: number
}

/** Optional hub directory: the hub itself plus the peer URLs it knows. Identity is still self-reported by each node. */
export interface NetworkDirectory {
  schemaVersion: 1
  nodeId: string
  displayName: string
  advertiseUrl: string
  peers: NetworkPeerConfig[]
}

/** One workspace this node shares with peers. Path is resolved by the node that owns it. */
export interface NetworkSharedWorkspace {
  sharedId: string
  path: string
  title?: string
}

/** Identity used to deduplicate a repeated fork import on the target node. */
export function forkImportKey(payload: Pick<ForkImportPayload, 'sourceNode' | 'sourceSession' | 'atSeq'>): string {
  return `${payload.sourceNode}\u0000${payload.sourceSession}\u0000${payload.atSeq}`
}

/** Result of a peer health probe; also the node's self-declared identity and shared workspaces. */
export interface NetworkHealth {
  schemaVersion: 1
  ok: true
  nodeId: string
  displayName: string
  workspaces: NetworkSharedWorkspace[]
}

/** Owned-peer RPC methods. */
export type NetworkRpcRequest =
  | { method: 'ping' }
  | { method: 'tools.catalog' }
  | { method: 'tools.execute'; toolName: string; arguments: unknown; cwd: string | null }
  | { method: 'fork.import'; payload: ForkImportPayload }

export interface NetworkRpcResponse {
  ok: boolean
  result?: unknown
  error?: string
}

/**
 * Cross-node fork payload: the source node runs DSH's native `buildForkSeed`, then
 * the target node resolves its own local path for the same shared workspace id and
 * creates a normal seeded child with that exact seed and inherited cut.
 *
 * Fork copies only the Session log (events up to `atSeq`). Workspace files are NOT
 * transferred between nodes: both nodes must already have the shared workspace on
 * their own disk (the sharedId only associates the two local paths). The target
 * treats `sourceNode + sourceSession + atSeq` as an idempotency key, so retrying the
 * same fork request returns the Session created by the first successful import.
 */
export interface ForkImportPayload {
  schemaVersion: 1
  atSeq: number
  inheritedEventCount: number
  sourceNode: string
  sourceSession: string
  sharedId: string
  /** Preset id of the source Session, so the target composes the same tool surface. */
  agentPreset?: string
  /** Raw DSH SessionEvent prefix plus synthetic fork marker/closers. */
  seed: unknown[]
}

export interface ForkImportResult {
  nodeId: string
  sessionId: string
  cwd: string
}

export interface ForkRequest {
  sessionId: string
  targetNode: string
  atSeq?: number
}

export interface ForkResult {
  targetNode: string
  targetSessionId: string
  cwd: string
  atSeq: number
}

/** Attribution stored by the Host for each Session's tool calls and served to the client. */
export interface NetworkSessionAttribution {
  sessionId: string
  calls: ToolAttribution[]
}

/** One workspace's node-sharing record. Keyed by DSH's stable Workspace.id. */
export interface WorkspaceShareRecord {
  workspaceId: string
  sharedId: string
}

/** Owner route response for workspace sharing settings. */
export interface WorkspaceShareView {
  workspaceId: string
  sharedId: string
  linkedNodes: Array<{ id: string; name: string }>
}

export interface WorkspaceSharesResponse {
  schemaVersion: 1
  networkEnabled: boolean
  workspaces: WorkspaceShareView[]
}
