/** Shared contracts for Dev Kit's peer-node network. Every field here is safe to send over the wire. */

export const NETWORK_STATE_ROUTE = '/dev-kit/api/network'
export const NETWORK_WORKSPACES_ROUTE = '/dev-kit/api/network/workspaces'
export const NETWORK_HEALTH_ROUTE = '/dev-kit/api/network/health'
export const NETWORK_DIRECTORY_ROUTE = '/dev-kit/api/network/directory'
export const NETWORK_RPC_ROUTE = '/dev-kit/api/network/rpc'
export const NETWORK_FORK_ROUTE = '/dev-kit/api/network/fork'
export const NETWORK_DIAGNOSTICS_ROUTE = '/dev-kit/api/network/diagnostics'
export const NETWORK_EVENTS_ROUTE = '/dev-kit/api/network/events'
export const NETWORK_EXEC_ROUTE = '/dev-kit/api/network/exec'
export const NETWORK_RELAY_CONTROL_ROUTE = '/dev-kit/api/network/relay/control'
export const NETWORK_RELAY_DATA_ROUTE = '/dev-kit/api/network/relay/data'
export const NETWORK_RELAY_FORWARD_ROUTE = '/dev-kit/api/network/relay/forward'

export const DEFAULT_NETWORK_PORT = 39871
export const DEFAULT_BIND_HOST = '0.0.0.0'

/**
 * Current wire schema version. This product is not released yet: there is deliberately no
 * backward-compatibility path for older schemas; a mismatch is rejected or marked incompatible.
 */
export const NETWORK_SCHEMA_VERSION = 3
export const WORKSPACE_SHARES_SCHEMA_VERSION = 1

/**
 * Current interop protocol version. Nodes must speak this exact version and advertise every
 * required capability; missing or mismatched handshakes are incompatible. Any protocol change
 * bumps this number instead of keeping compatibility branches.
 */
export const NETWORK_PROTOCOL_VERSION = 4

/** Required capabilities every compatible node must advertise during the handshake. */
export const NETWORK_CAPABILITIES: readonly string[] = Object.freeze([
  'health',
  'directory',
  'rpc.ping',
  'tools.catalog',
  'fork.import',
  'exec.upgrade',
  'relay.control',
  'relay.data',
  'relay.forward',
])

/** Complete handshake carried by health, directory and node views. */
export interface NetworkHandshake {
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
}

/** A peer node reachable over plain HTTP within the trusted LAN. Identity is self-reported by /health. */
export interface NetworkPeerConfig {
  url: string
}

/** Public configuration row; the Host normalizes it before use. */
export interface NetworkConfig {
  enabled: boolean
  /** Stable identity of this DSH node; empty means not yet configured (runtime fallback is service-scoped). */
  nodeId: string
  displayName: string
  /** Shared network secret; empty means unconfigured and disables the peer listener. */
  token: string
  /** Manual public origin override; empty means derived from bindHost / egress route / interfaces. */
  advertiseUrl: string
  /** Hub origin for a member node; empty for a Hub or manually connected node. */
  hubUrl: string
  /** Bind host: 0.0.0.0 or an IPv4 literal. */
  bindHost: string
  /** Single peer listener port (HTTP API, exec upgrade and relay). */
  port: number
  /** Manual direct peers; empty for ordinary Hub/Node flows. */
  peers: NetworkPeerConfig[]
}

export const DEFAULT_NETWORK_CONFIG: NetworkConfig = Object.freeze({
  enabled: false,
  nodeId: '',
  displayName: '',
  token: '',
  advertiseUrl: '',
  hubUrl: '',
  bindHost: DEFAULT_BIND_HOST,
  port: DEFAULT_NETWORK_PORT,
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

export type NetworkNodeTransport = 'local' | 'direct' | 'relay'

/** Node row consumed by the selector and by the model context. */
export interface NetworkNodeView {
  id: string
  name: string
  url: string | null
  local: boolean
  status: NetworkNodeStatus
  transport: NetworkNodeTransport
  /** Resolved target workspace path for this Session, only when both nodes share the same workspace sharedId. */
  workspace?: string | null
  /** Logical shared workspace id when this node has a matching shared workspace for the Session. */
  sharedId?: string | null
  /** Complete handshake reported by this node (local node reports the current build). */
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
  /** False when the handshake is missing or incompatible with this build. */
  compatible: boolean
  incompatibleReason?: string
}

/** Current selection for one Session plus the resolved shared workspace and available nodes. */
export interface NetworkSessionView {
  schemaVersion: 3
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

/** Durable target-side idempotency record for one imported fork. */
export interface ForkImportRecord {
  sourceNode: string
  sourceSession: string
  atSeq: number
  sharedId: string
  nodeId: string
  sessionId: string
  cwd: string
  createdAt: number
}

/** Source-side record of a fork sent to another node. */
export interface SourceForkRecord {
  sourceSession: string
  targetNode: string
  targetSessionId: string
  cwd: string
  atSeq: number
  sharedId: string
  createdAt: number
}

/** Base state plus this Session's recorded tool-call attributions and source fork records. */
export interface NetworkStateResponse extends NetworkSessionView {
  calls: ToolAttribution[]
  forks: SourceForkRecord[]
}

export type NetworkNote =
  | 'disabled'
  | 'token-missing'
  | 'token-invalid'
  | 'node-id-invalid'
  | 'bind-host-invalid'
  | 'port-invalid'
  | 'advertise-invalid'
  | 'hub-invalid'
  | 'peer-invalid'
  | 'node-unknown'
  | 'node-offline'
  | 'fixed-node'
  | 'workspace-share-missing'
  | 'peer-incompatible'

/** Attribution of one tool call to the node that actually ran it. */
export interface ToolAttribution {
  callId: string
  sessionId: string
  nodeId: string
  toolName: string
  cwd: string | null
  at: number
}

/** One peer row in a hub directory. `relay` means the hub can forward a tunnel to this member. */
export interface NetworkDirectoryPeer {
  nodeId: string
  displayName: string
  url: string
  relay: boolean
}

/** Optional hub directory: the hub itself plus the peers it knows. Identity is still self-reported by each node. */
export interface NetworkDirectory extends NetworkHandshake {
  schemaVersion: 3
  nodeId: string
  displayName: string
  advertiseUrl: string
  peers: NetworkDirectoryPeer[]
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
export interface NetworkHealth extends NetworkHandshake {
  schemaVersion: 3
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
  schemaVersion: 3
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

export interface WorkspaceSharedIdOption {
  sharedId: string
  /** Names of online compatible nodes advertising this shared workspace id. */
  nodes: string[]
}

export interface WorkspaceSharesResponse {
  schemaVersion: 1
  networkEnabled: boolean
  workspaces: WorkspaceShareView[]
  sharedIdOptions: WorkspaceSharedIdOption[]
}

export type AdvertiseSource = 'manual' | 'bind' | 'hub-route' | 'default-route' | 'interface' | 'loopback'

/** Owner-facing diagnostics for recent probe errors, hub directory freshness and native exec-host state. */
export interface NetworkPeerDiagnostics {
  key: string
  url: string
  source: 'config' | 'hub' | 'relay'
  transport: 'direct' | 'relay'
  nodeId: string | null
  name: string | null
  status: NetworkNodeStatus
  known: boolean
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  consecutiveFailures: number
  execRegistered: boolean
  protocolVersion: number | null
  pluginVersion: string | null
  capabilities: string[]
  compatible: boolean | null
  incompatibleReason?: string
}

export interface NetworkHubDiagnostics {
  url: string | null
  ttlMs: number
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  discoveredCount: number
  /** Timestamp after which the cached directory snapshot is considered stale; null when empty. */
  snapshotExpiresAt: number | null
}

export interface NetworkExecHostDiagnostics {
  available: boolean
  registeredIds: string[]
  lastError: string | null
  retryScheduled: boolean
}

export interface NetworkListenerDiagnostics {
  listening: boolean
  bindHost: string
  port: number
  advertiseUrl: string
  advertiseSource: AdvertiseSource
  advertiseCandidates: string[]
  lastError: string | null
}

export interface NetworkRelayMemberDiagnostics {
  nodeId: string
  displayName: string
  advertiseUrl: string
  lastSeen: number
  relayPort: number
}

export interface NetworkRelayClientDiagnostics {
  connected: boolean
  hubUrl: string | null
  lastError: string | null
  lastConnectedAt: number | null
  reconnectAttempt: number
}

export interface NetworkDiagnostics {
  schemaVersion: 3
  generatedAt: number
  enabled: boolean
  nodeId: string
  displayName: string
  advertiseUrl: string
  notes: NetworkNote[]
  peers: NetworkPeerDiagnostics[]
  hub: NetworkHubDiagnostics
  listener: NetworkListenerDiagnostics
  relayMembers: NetworkRelayMemberDiagnostics[]
  relayClient: NetworkRelayClientDiagnostics
  execHost?: NetworkExecHostDiagnostics
}

/** Relay control-plane messages (JSON over the WebSocket control channel). */
export interface NetworkRelayHello {
  type: 'hello'
  nodeId: string
  displayName: string
  advertiseUrl: string
  port: number
  workspaces: NetworkSharedWorkspace[]
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
}

export interface NetworkRelayWelcome extends NetworkHandshake {
  type: 'welcome'
  hubNodeId: string
  hubDisplayName: string
}

export interface NetworkRelayHeartbeat {
  type: 'heartbeat'
  advertiseUrl: string
  workspaces: NetworkSharedWorkspace[]
  at: number
}

export interface NetworkRelayOpen {
  type: 'open'
  id: string
}

export interface NetworkRelayError {
  type: 'error'
  code: string
}

export type NetworkRelayClientMessage = NetworkRelayHello | NetworkRelayHeartbeat
export type NetworkRelayHubMessage = NetworkRelayWelcome | NetworkRelayOpen | NetworkRelayError
