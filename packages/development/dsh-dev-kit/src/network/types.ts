/** Shared contracts for Dev Kit's encrypted peer-node network. Every field here is safe to send over the wire. */

export const NETWORK_STATE_ROUTE = '/dev-kit/api/network'
export const NETWORK_WORKSPACES_ROUTE = '/dev-kit/api/network/workspaces'
export const NETWORK_FORK_ROUTE = '/dev-kit/api/network/fork'
export const NETWORK_DIAGNOSTICS_ROUTE = '/dev-kit/api/network/diagnostics'
export const NETWORK_EVENTS_ROUTE = '/dev-kit/api/network/events'
export const NETWORK_GATEWAY_MEMBERS_ROUTE = '/dev-kit/api/network/gateway/members'
export const NETWORK_TRUST_ROUTE = '/dev-kit/api/network/trust'

export const DEFAULT_NETWORK_PORT = 39871
export const DEFAULT_BIND_HOST = '0.0.0.0'

/**
 * Current wire schema version. This product is not released yet: there is deliberately no
 * backward-compatibility path for older schemas; a mismatch is rejected or marked incompatible.
 */
export const NETWORK_SCHEMA_VERSION = 4
export const WORKSPACE_SHARES_SCHEMA_VERSION = 1

/**
 * Current interop protocol version. Nodes must speak this exact version and advertise every
 * required capability; missing or mismatched handshakes are incompatible.
 */
export const NETWORK_PROTOCOL_VERSION = 5

/** Required capabilities every compatible node must advertise during the handshake. */
export const NETWORK_CAPABILITIES: readonly string[] = Object.freeze([
  'health',
  'directory',
  'rpc.ping',
  'tools.catalog',
  'fork.import',
  'exec.stream',
  'gateway.relay',
  'gateway.punch',
  'e2ee.peer',
  'mux.stream',
])

/** Complete handshake carried by health, directory and node views. */
export interface NetworkHandshake {
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
}

export type NetworkRole = 'gateway' | 'member'

/** Public configuration row; the Host normalizes it before use. */
export interface NetworkConfig {
  enabled: boolean
  displayName: string
  role: NetworkRole
  /** Gateway HTTP(S) origin for member nodes; optional public origin override for a gateway. */
  gatewayUrl: string
  /** 32 lowercase hex characters. Generated when creating a network, copied from the invite when joining. */
  networkId: string
  /** Shared enrollment secret; kept in the invite fragment and used only for gateway join proof. */
  joinKey: string
  /** Gateway TCP listener bind host (0.0.0.0 or an IPv4 literal). */
  gatewayBindHost: string
  /** Gateway TCP listener port (WSS upgrade). UDP STUN uses this port and the next one when available. */
  gatewayPort: number
  /** When true, new joiners require owner approval before they become authorized members. */
  pendingApproval: boolean
}

export const DEFAULT_NETWORK_CONFIG: NetworkConfig = Object.freeze({
  enabled: false,
  displayName: '',
  role: 'member',
  gatewayUrl: '',
  networkId: '',
  joinKey: '',
  gatewayBindHost: DEFAULT_BIND_HOST,
  gatewayPort: DEFAULT_NETWORK_PORT,
  pendingApproval: false,
})

export type NetworkMode = 'fixed' | 'auto'

/** Per-Session execution-node selection. */
export interface NetworkSessionState {
  mode: NetworkMode
  activeNode: string
  updatedAt: number
}

export type NetworkNodeStatus = 'self' | 'online' | 'offline' | 'unconfigured'

export type NetworkNodeTransport = 'local' | 'lan' | 'p2p' | 'relay' | 'none'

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
  /** Latest measured RTT on the active peer path. */
  rttMs?: number | null
}

/** Current selection for one Session plus the resolved shared workspace and available nodes. */
export interface NetworkSessionView {
  schemaVersion: 4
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
  | 'network-id-invalid'
  | 'join-key-invalid'
  | 'gateway-invalid'
  | 'bind-host-invalid'
  | 'port-invalid'
  | 'network-incomplete'
  | 'node-unknown'
  | 'node-offline'
  | 'fixed-node'
  | 'workspace-share-missing'
  | 'peer-incompatible'
  | 'peer-untrusted'

/** Attribution of one tool call to the node that actually ran it. */
export interface ToolAttribution {
  callId: string
  sessionId: string
  nodeId: string
  toolName: string
  cwd: string | null
  at: number
}

/** One authorized member row known through the gateway. */
export interface NetworkDirectoryPeer {
  nodeId: string
  displayName: string
  publicKeyHex: string
  online: boolean
  path: NetworkNodeTransport
}

/** Directory snapshot: this node plus authorized gateway members. */
export interface NetworkDirectory extends NetworkHandshake {
  schemaVersion: 4
  nodeId: string
  displayName: string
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
  schemaVersion: 4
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
 * the target node resolves its own local path for the same shared workspace id.
 * Only the Session log is copied; workspace files are never transferred.
 */
export interface ForkImportPayload {
  schemaVersion: 4
  atSeq: number
  inheritedEventCount: number
  sourceNode: string
  sourceSession: string
  sharedId: string
  agentPreset?: string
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

export type PeerTrustState = 'trusted' | 'pinned' | 'identity-mismatch' | 'disabled'

/** Owner-facing diagnostics for one discovered peer. */
export interface NetworkPeerDiagnostics {
  nodeId: string
  name: string
  transport: NetworkNodeTransport
  status: NetworkNodeStatus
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
  rttMs: number | null
  publicKeyFingerprint: string
  trustState: PeerTrustState
}

export interface NetworkGatewayMemberDiagnostics {
  nodeId: string
  displayName: string
  publicKeyHex: string
  state: 'pending' | 'authorized' | 'paused' | 'revoked'
  online: boolean
}

export interface NetworkGatewayDiagnostics {
  running: boolean
  bindHost: string
  port: number
  url: string | null
  invite: string | null
  lastError: string | null
  members: NetworkGatewayMemberDiagnostics[]
}

export interface NetworkClientDiagnostics {
  state: 'offline' | 'connecting' | 'pending' | 'authorized' | 'paused' | 'revoked' | 'identity-mismatch'
  gatewayUrl: string | null
  lastError: string | null
  lastConnectedAt: number | null
  reconnectAttempt: number
}

export interface NetworkTransportDiagnostics {
  natType: string
  localEndpoints: string[]
  publicEndpoint: string | null
  gatewayUdpPorts: number[]
}

export interface NetworkExecHostDiagnostics {
  available: boolean
  registeredIds: string[]
  lastError: string | null
  retryScheduled: boolean
}

export interface NetworkDiagnostics {
  schemaVersion: 4
  generatedAt: number
  enabled: boolean
  nodeId: string
  displayName: string
  role: NetworkRole
  networkId: string
  notes: NetworkNote[]
  peers: NetworkPeerDiagnostics[]
  gateway: NetworkGatewayDiagnostics
  client: NetworkClientDiagnostics
  transport: NetworkTransportDiagnostics
  execHost?: NetworkExecHostDiagnostics
}
