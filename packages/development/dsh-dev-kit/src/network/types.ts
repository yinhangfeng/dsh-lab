/** Shared contracts for Dev Kit's encrypted peer-node network. Every field here is safe to send over the wire. */

export const NETWORK_STATE_ROUTE = '/dev-kit/api/network'
export const NETWORK_WORKSPACES_ROUTE = '/dev-kit/api/network/workspaces'
export const NETWORK_FORK_ROUTE = '/dev-kit/api/network/fork'
export const NETWORK_FORK_PULL_ROUTE = '/dev-kit/api/network/fork-pull'
export const NETWORK_REMOTE_SESSIONS_ROUTE = '/dev-kit/api/network/remote-sessions'
export const NETWORK_REMOTE_SCOPE_ROUTE = '/dev-kit/api/network/remote-scope'
export const NETWORK_REMOTE_NODE_ROUTE = '/dev-kit/api/network/remote-node'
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
export const NETWORK_SCHEMA_VERSION = 10
export const WORKSPACE_SHARES_SCHEMA_VERSION = 1

/**
 * Current interop protocol version. Nodes must speak this exact version and advertise every
 * required capability; missing or mismatched handshakes are incompatible.
 */
export const NETWORK_PROTOCOL_VERSION = 14

/** Required capabilities every compatible node must advertise during the handshake. */
export const NETWORK_CAPABILITIES: readonly string[] = Object.freeze([
  'health',
  'directory',
  'rpc.ping',
  'tools.catalog',
  'tools.proxy',
  'tools.gateway',
  'tools.scoped',
  'tools.content-blocks',
  'tools.binary-content',
  'presets',
  'fork.import',
  'fork.export',
  'sessions.list',
  'exec.stream',
  'gateway.relay',
  'gateway.punch',
  'e2ee.peer',
  'mux.stream',
  'transport.arq-sack',
  'transport.jumbo-relay',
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
  /** Free-form node description broadcast to peers and shown to agents choosing a node. */
  description: string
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
  description: '',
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

export interface NetworkPresetAd {
  id: string
  name?: string
  isDefault: boolean
  broken?: string
  /** Local definition contract digest; used only for drift warnings, never as an identity or security boundary. */
  definitionDigest?: string
}

export type NetworkPresetMatchStatus = 'matched' | 'drifted' | 'missing' | 'broken' | 'none'

export interface NetworkPresetMatchView {
  status: NetworkPresetMatchStatus
  localPresetId: string | null
  localDigest?: string
  remotePresetId?: string
  remoteDigest?: string
  warning?: 'preset-drift'
}

export const NODE_TOOL_EXECUTIONS = ['bound', 'proxy', 'scoped-proxy', 'gateway', 'fork-required'] as const
export type NodeToolExecution = (typeof NODE_TOOL_EXECUTIONS)[number]

export const NODE_TOOL_AVAILABILITIES = ['ready', 'needs-auth', 'needs-permission', 'unavailable'] as const
export type NodeToolAvailability = (typeof NODE_TOOL_AVAILABILITIES)[number]

export type NodeToolSource = 'host' | 'agent' | 'preset' | 'mcp' | 'connector'

/** One discoverable tool on a node, scoped to the node's root or a preset/agent scope. */
export interface NodeToolDescriptor {
  name: string
  description: string
  parameters: unknown
  source: NodeToolSource
  scope: string
  execution: NodeToolExecution
  remoteCallable: boolean
  availability: NodeToolAvailability
  availabilityReason?: string
  tags?: string[]
  approval?: 'none' | 'node-local' | 'remote-prompt'
  /** Gateway family id when execution is `gateway`. */
  gateway?: string
  /** Action id within the gateway family; defaults to a gateway tool's own name for display. */
  gatewayAction?: string
}

export interface NodeToolSummary {
  total: number
  byExecution: Record<NodeToolExecution, number>
  byAvailability: Record<NodeToolAvailability, number>
  tags: string[]
}

/** Full on-demand catalog for one node and one scope; never broadcast in presence. */
export interface NodeToolCatalog {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  nodeId: string
  scope: string
  catalogVersion: string
  generatedAt: number
  entries: NodeToolDescriptor[]
  summary: NodeToolSummary
}

/** Lightweight presence/node-view hint; full entries remain available only through tools.catalog. */
export interface NodeCatalogSummary {
  version: string
  scope: string
  toolCount: number
  tags: string[]
  updatedAt: number
}

export interface NodeToolBriefEntry {
  name: string
  description: string
  execution: NodeToolExecution
  availability: NodeToolAvailability
  remoteCallable: boolean
  gateway?: string
  gatewayAction?: string
}

/** Compact model-facing result of dev_kit_node_tools; parameters stay in the full catalog. */
export interface NodeToolBrief {
  nodeId: string
  scope: string
  catalogVersion: string
  catalogTotal: number
  summary: NodeToolSummary
  tools: NodeToolBriefEntry[]
  hint?: string
  preset?: NetworkPresetMatchView
  warnings?: string[]
}

/** Node row consumed by the selector and by the model context. */
export interface NetworkNodeView {
  id: string
  name: string
  /** Self-reported node description; empty when the node has none. */
  description: string
  /** False when the owner excluded this node from automatic selection. */
  autoSwitch: boolean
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
  /** Cached summary of this node's catalog; absent until queried at least once. */
  toolCatalog?: NodeCatalogSummary
  /** Match between this Session's effective preset and this node's advertised presets. */
  preset: NetworkPresetMatchView
}

/** Current selection for one Session plus the resolved shared workspace and available nodes. */
export interface NetworkSessionView {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  enabled: boolean
  sessionId: string
  mode: NetworkMode
  activeNode: string
  localNode: string
  localCwd: string | null
  /** Effective local preset id for this Session; null when no preset registry/default exists. */
  agentPreset: string | null
  /** Local definition contract digest of `agentPreset`, when available. */
  presetDigest?: string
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
  origin: ForkOriginRecord | null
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
  | 'node-excluded'
  | 'preset-unavailable'
  | 'category-unavailable'

export const TOOL_ATTRIBUTION_OUTCOMES = ['pending', 'ok', 'tool-error', 'failed', 'cancelled', 'timeout'] as const
export type ToolAttributionOutcome = (typeof TOOL_ATTRIBUTION_OUTCOMES)[number]

/** Attribution of one tool call to the node that actually ran it. */
export interface ToolAttribution {
  callId: string
  sessionId: string
  nodeId: string
  toolName: string
  cwd: string | null
  at: number
  /** Catalog version on the executing node when the call was a proxy call. */
  catalogVersion?: string
  /** Execution family recorded for the attributed call (proxy/gateway calls include this field). */
  execution?: NodeToolExecution
  /** Gateway family/action when execution is `gateway`. */
  gateway?: string
  gatewayAction?: string
  /** Resolved executor scope for scoped-proxy calls. */
  scope?: string
  /** Preset correspondence status at call time for scoped-proxy calls. */
  presetStatus?: NetworkPresetMatchStatus
  /** Result status for proxy/gateway attempts; pending until the RPC settles. */
  outcome?: ToolAttributionOutcome
}

/** Stable error codes for proxied tool execution; never carries node-local stack traces. */
export type NodeToolCallErrorCode =
  | 'disabled'
  | 'invalid-request'
  | 'node-unknown'
  | 'node-offline'
  | 'peer-incompatible'
  | 'peer-untrusted'
  | 'preset-unavailable'
  | 'preset-mismatch'
  | 'scoped-execution-unavailable'
  | 'not-remote-callable'
  | 'tool-not-found'
  | 'needs-auth'
  | 'needs-permission'
  | 'needs-approval'
  | 'unavailable'
  | 'cancelled'
  | 'timeout'
  | 'result-too-large'
  | 'result-unsupported'
  | 'gateway-unknown'
  | 'gateway-action-unknown'
  | 'gateway-ambiguous'

/** Request payload for `tools.execute`; only explicit remoteCallable proxy tools are eligible. */
export interface NodeToolCallRequest {
  callId: string
  toolName: string
  arguments: unknown
  scope?: string
  timeoutMs?: number
  /** Logical shared workspace id used to resolve the ephemeral Agent cwd on the target node. */
  sharedId?: string
  /** Calling Session id; used only to isolate target execution agents. */
  callerSessionId?: string
  /** Caller-side scope echo; target rejects mismatch between scope and this value. */
  callerPresetId?: string
}

/** Image media types accepted by the attachment service and the remote content wire. */
export type NetworkImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** Node-local durable image reference; never accepted from a peer as an identity to reuse. */
export interface NetworkImageAttachmentRef {
  attachmentId: string
  mediaType: NetworkImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
  originalDimensions?: { width: number; height: number }
}

/** Node-local durable file reference; never accepted from a peer as an identity to reuse. */
export interface NetworkFileAttachmentRef {
  attachmentId: string
  name: string
  bytes: number
}

/** Binary payload metadata carried in an RPC response header, before the raw blob tail. */
export interface NetworkBinaryMeta {
  bytes: number
  sha256: string
}

/** Ordered wire content returned by a remote tool; binary payloads live in the RPC blob tail. */
export type NodeToolContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: NetworkImageMediaType; blobIndex: number; name?: string }
  | { type: 'file'; name: string; blobIndex: number }

/** Ordered caller-resolved content: binary data is stored locally and replaced by its reference. */
export type NodeToolResolvedContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: NetworkImageAttachmentRef }
  | { type: 'file'; attachment: NetworkFileAttachmentRef }

/** Tool outcome returned by the executing node; transport-level failures use NetworkRpcResponse.error. */
export type NodeToolExecutionOutcome =
  | { isError: false; value: unknown; text: string; content?: NodeToolContentPart[] }
  | { isError: true; error: { code: string; message: string } }

/** Tool outcome after the caller has admitted remote images and files into its own attachment store. */
export type NodeToolResolvedOutcome =
  | { isError: false; value: unknown; text: string; content?: NodeToolResolvedContentPart[] }
  | { isError: true; error: { code: string; message: string } }

/** Client-side record of one completed or failed proxy call. */
export type NodeToolCallResult = NodeToolResolvedOutcome & {
  nodeId: string
  toolName: string
  execution: 'proxy' | 'scoped-proxy'
  catalogVersion: string
  scope?: string
  presetStatus?: NetworkPresetMatchStatus
}

/** Request payload for `tools.gateway`; calls one declared action in a node gateway family. */
export interface NodeGatewayCallRequest {
  callId: string
  gateway: string
  action: string
  arguments: unknown
  scope?: string
  timeoutMs?: number
}

/** Client-side record of one completed or failed gateway call. */
export type NodeGatewayCallResult = NodeToolResolvedOutcome & {
  nodeId: string
  toolName: string
  execution: 'gateway'
  gateway: string
  action: string
  catalogVersion: string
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
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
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
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  ok: true
  nodeId: string
  displayName: string
  workspaces: NetworkSharedWorkspace[]
  presets: NetworkPresetAd[]
}

/** Owned-peer RPC methods. */
export type NetworkRpcRequest =
  | { method: 'ping' }
  | { method: 'tools.catalog'; scope?: string; ifVersion?: string }
  | ({ method: 'tools.execute' } & NodeToolCallRequest)
  | ({ method: 'tools.gateway' } & NodeGatewayCallRequest)
  | { method: 'fork.import'; payload: ForkImportPayload; options?: ForkImportOptions }
  | { method: 'fork.export'; sharedId: string; sessionId: string; atSeq?: number }
  | { method: 'sessions.list'; sharedId: string }
  | { method: 'interaction.ask'; callId: string; questions: unknown }

export interface NetworkRpcResponse {
  ok: boolean
  result?: unknown
  error?: string
  /** Raw binary blobs appended after the framed JSON header, in this order. */
  binary?: NetworkBinaryMeta[]
}

/** One node/session link in a fork provenance chain. */
export interface ForkOriginLink {
  nodeId: string
  nodeName: string
  sessionId: string
  title: string
  atSeq: number
}

/** Durable provenance for a Session created by a cross-node fork. */
export interface ForkOriginRecord {
  sessionId: string
  source: ForkOriginLink
  /** Earlier ancestors, oldest first, excluding the immediate source. */
  ancestors: ForkOriginLink[]
  sharedId: string
  sourceCwd: string | null
  targetCwd: string
  sourceCategory: string | null
  sourcePreset: string | null
  createdAt: number
  noticeInjected: boolean
}

export interface NetworkRemoteSessionCategory {
  id: string
  name: string
}

export interface NetworkRemoteSessionSummary {
  sessionId: string
  title: string
  category: NetworkRemoteSessionCategory | null
  agentPreset: string | null
  route: { provider: string; model: string } | null
  updatedAt: number
  forkable: boolean
  forkSeq: number | null
  reason?: 'fork-no-completed-turn'
}

export interface NetworkSharedSessionList {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  nodeId: string
  nodeName: string
  sharedId: string
  sessions: NetworkRemoteSessionSummary[]
}

export interface ForkPresetOption {
  id: string
  name?: string
  description?: string
  broken?: string
  isDefault: boolean
}

export interface ForkPresetRoster {
  available: boolean
  presets: ForkPresetOption[]
  error?: 'unavailable' | 'invalid-request'
}

export interface NetworkRemoteWorkspaceNode {
  id: string
  name: string
  status: NetworkNodeStatus
  transport: NetworkNodeTransport
  compatible: boolean
  reason?: string
  sessions: NetworkRemoteSessionSummary[]
  error?: string
}

/** Owner aggregate for one local Workspace: shared peers, their sessions and local mapping inputs. */
export interface NetworkRemoteWorkspaceSessions {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  enabled: boolean
  workspaceId: string
  sharedId: string | null
  nodes: NetworkRemoteWorkspaceNode[]
  categories: NetworkRemoteSessionCategory[]
  presets: ForkPresetRoster
}

export interface NetworkRemoteScopeNode {
  id: string
  name: string
  status: NetworkNodeStatus
  transport: NetworkNodeTransport
  compatible: boolean
  reason?: string
  sharedWorkspaceCount: number
}

/** Owner aggregate for the classified view's node scope switcher. */
export interface NetworkRemoteScope {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  enabled: boolean
  nodes: NetworkRemoteScopeNode[]
}

export interface NetworkRemoteNodeInfo {
  id: string
  name: string
  status: NetworkNodeStatus
  transport: NetworkNodeTransport
  compatible: boolean
  reason?: string
}

/** One local shared workspace as observed from a remote node. */
export interface NetworkRemoteNodeWorkspace {
  workspaceId: string
  sharedId: string
  title: string
  categories: NetworkRemoteSessionCategory[]
  sessions: NetworkRemoteSessionSummary[]
  error?: string
}

/** Owner aggregate for one peer node: its shared workspaces, sessions and local fork mapping inputs. */
export interface NetworkRemoteNodeWorkspaces {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  enabled: boolean
  node: NetworkRemoteNodeInfo
  presets: ForkPresetRoster
  workspaces: NetworkRemoteNodeWorkspace[]
}

export type ForkPullCategoryChoice =
  | { mode: 'none' }
  | { mode: 'existing'; taskSetId: string }
  | { mode: 'create'; name: string }

export type ForkPullPresetChoice = { mode: 'source' } | { mode: 'host-default' } | { mode: 'set'; id: string }

export interface ForkPullRequest {
  workspaceId: string
  sourceNode: string
  sessionId: string
  atSeq?: number
  category?: ForkPullCategoryChoice
  preset?: ForkPullPresetChoice
}

export interface ForkPullResult extends ForkResult {
  sourceNode: string
  sourceSessionId: string
  origin?: ForkOriginRecord
  alreadyExisted?: boolean
  categoryApplied?: boolean
  categoryId?: string | null
  agentPreset?: string | null
}

export interface ForkImportOptions {
  /** undefined keeps the payload's preset, null requests the host default. */
  agentPreset?: string | null
  category?: ForkPullCategoryChoice
}

/**
 * Cross-node fork payload: the source node runs DSH's native `buildForkSeed`, then
 * the target node resolves its own local path for the same shared workspace id.
 * Only the Session log is copied; workspace files are never transferred.
 */
export interface ForkImportPayload {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  atSeq: number
  inheritedEventCount: number
  sourceNode: string
  sourceSession: string
  sharedId: string
  sourceNodeName?: string
  sourceTitle?: string
  sourceCwd?: string | null
  sourceCategory?: NetworkRemoteSessionCategory | null
  sourcePreset?: { id: string } | null
  sourceRoute?: { provider: string; model: string } | null
  sourceAncestors?: ForkOriginLink[]
  agentPreset?: string
  seed: unknown[]
}

export interface ForkImportResult {
  nodeId: string
  sessionId: string
  cwd: string
  alreadyExisted?: boolean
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
  /** Self-reported node description, or empty when the peer advertises none. */
  description: string
  /** Owner preference for automatic switching; false excludes the node from agent-driven selection. */
  autoSwitch: boolean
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
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  generatedAt: number
  enabled: boolean
  nodeId: string
  displayName: string
  description: string
  role: NetworkRole
  networkId: string
  notes: NetworkNote[]
  peers: NetworkPeerDiagnostics[]
  gateway: NetworkGatewayDiagnostics
  client: NetworkClientDiagnostics
  transport: NetworkTransportDiagnostics
  execHost?: NetworkExecHostDiagnostics
}
