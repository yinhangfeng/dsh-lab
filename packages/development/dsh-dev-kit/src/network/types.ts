/** Shared contracts for Dev Kit's peer-node network. Every field here is safe to send over the wire. */

export const NETWORK_STATE_ROUTE = '/dev-kit/api/network'
export const NETWORK_HEALTH_ROUTE = '/dev-kit/api/network/health'
export const NETWORK_DIRECTORY_ROUTE = '/dev-kit/api/network/directory'
export const NETWORK_RPC_ROUTE = '/dev-kit/api/network/rpc'
export const NETWORK_FORK_ROUTE = '/dev-kit/api/network/fork'
export const NETWORK_SCHEMA_VERSION = 1
export const DEFAULT_EXEC_PORT = 39871

/** A peer node reachable over plain HTTP within the trusted LAN. */
export interface NetworkPeerConfig {
  id: string
  name: string
  url: string
}

/** One explicit local-to-target workspace correspondence. */
export interface NetworkMapping {
  node: string
  local: string
  remote: string
}

/** Public configuration row; the Host normalizes it before use. */
export interface NetworkConfig {
  enabled: boolean
  /** Stable identity of this DSH node. */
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
  mappings: NetworkMapping[]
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
  mappings: [],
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
  /** Resolved workspace for this Session, only when a mapping exists. */
  workspace?: string | null
}

/** Current selection for one Session plus the resolved mapping and available nodes. */
export interface NetworkSessionView {
  schemaVersion: 1
  enabled: boolean
  sessionId: string
  mode: NetworkMode
  activeNode: string
  localNode: string
  localCwd: string | null
  targetCwd: string | null
  mappingConfigured: boolean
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
  | 'mapping-invalid'
  | 'node-unknown'
  | 'node-offline'
  | 'fixed-node'
  | 'workspace-mapping-missing'

/** Attribution of one tool call to the node that actually ran it. */
export interface ToolAttribution {
  callId: string
  sessionId: string
  nodeId: string
  toolName: string
  cwd: string | null
  at: number
}

/** Optional hub directory: the hub itself plus the peers it knows. */
export interface NetworkDirectory {
  schemaVersion: 1
  nodeId: string
  displayName: string
  advertiseUrl: string
  peers: NetworkPeerConfig[]
}

/** Result of a peer health probe. */
export interface NetworkHealth {
  schemaVersion: 1
  ok: true
  nodeId: string
  displayName: string
}

/** Owned-peer RPC methods. The catalog and ping are implemented first; later revisions add execution. */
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
 * the target node creates a normal seeded child with that exact seed and inherited cut.
 */
export interface ForkImportPayload {
  schemaVersion: 1
  atSeq: number
  inheritedEventCount: number
  sourceNode: string
  sourceSession: string
  targetCwd: string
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
