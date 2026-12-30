import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createOrganizationInput, isNonOrdinaryOrigin, reduceOrganizationInput } from '../session-organization/input.js'
import { projectPresetRoster, type PresetRegistryFace } from '../session-organization/presets-route.js'
import {
  isAbsoluteWorkspacePath,
  normalizeNetworkConfig,
  normalizeSharedId,
  normalizeSharedWorkspaces,
  sameWorkspacePath,
  trimWorkspacePath,
  type NormalizedNetworkConfig,
} from './config.js'
import { detectAdvertise, staticAdvertise, type AdvertiseDeps, type AdvertiseInfo } from './advertise.js'
import { currentHandshake } from './handshake.js'
import { fingerprint, type IdentityKeyPair } from './crypto.js'
import type { PeerEngine, EnginePeerSnapshot } from './engine.js'
import { formatInvite } from './invite.js'
import { PeerStream } from './peer-stream.js'
import { buildForkNotice, isForkNoticeEvent } from './fork-notice.js'
import type { NetworkStore } from './store.js'
import { NETWORK_PLUGIN_VERSION } from './version.js'
import type { WorkspaceShareProvider } from './workspace-shares.js'
import {
  NETWORK_CONTROL_TOOL_NAMES,
  briefToolCatalog,
  buildToolDescriptor,
  catalogDigestInput,
  isDevKitReservedToolName,
  parseNodeToolCatalog,
  parseNodeToolCatalogUnchanged,
  renderNodeCapabilityContext,
  summarizeToolCatalog,
  validToolScope,
  type CatalogToolShape,
  type ToolCatalogFilter,
} from './tool-catalog.js'
import {
  matchPreset,
  presetStatusAllowsScopedTools,
  readLocalPresetAds,
  type LocalPresetRegistryFace,
} from './preset-correspondence.js'
import { normalizeRemoteQuestions } from './interaction-policy.js'
import { ScopedToolError, ScopedToolExecutor } from './scoped-tool-executor.js'
import {
  PROXY_ARGUMENTS_MAX_BYTES,
  PROXY_TIMEOUT_DEFAULT_MS,
  isNodeToolCallErrorCode,
  jsonByteLength,
  parseNodeToolExecutionOutcome,
  sanitizeToolErrorCode,
  sanitizeToolErrorMessage,
  validProxyCallId,
  validProxyTimeout,
  validProxyToolName,
} from './proxy-policy.js'
import {
  admitRemoteToolOutcome,
  prepareRemoteToolOutcome,
  ToolResultContentError,
  type PreparedRemoteToolOutcome,
} from './tool-result-wire.js'
import { writeRpcResponse, type RpcResponsePayload } from './rpc-wire.js'
import { validGatewayActionName, validGatewayName } from './gateway-policy.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  NETWORK_SCHEMA_VERSION,
  forkImportKey,
  type ForkImportOptions,
  type ForkImportPayload,
  type ForkImportResult,
  type ForkOriginLink,
  type ForkOriginRecord,
  type ForkPresetRoster,
  type ForkPullCategoryChoice,
  type ForkPullPresetChoice,
  type ForkPullRequest,
  type ForkPullResult,
  type ForkResult,
  type NetworkRemoteNodeInfo,
  type NetworkRemoteNodeWorkspace,
  type NetworkRemoteNodeWorkspaces,
  type NetworkRemoteScope,
  type NetworkRemoteScopeNode,
  type NetworkRemoteSessionCategory,
  type NetworkRemoteSessionSummary,
  type NetworkRemoteWorkspaceNode,
  type NetworkRemoteWorkspaceSessions,
  type NetworkSharedSessionList,
  type NetworkClientDiagnostics,
  type NetworkConfig,
  type NetworkDiagnostics,
  type NetworkDirectory,
  type NetworkDirectoryPeer,
  type NetworkExecHostDiagnostics,
  type NetworkGatewayDiagnostics,
  type NetworkGatewayMemberDiagnostics,
  type NetworkHealth,
  type NetworkMode,
  type NetworkNodeStatus,
  type NetworkNodeTransport,
  type NetworkNodeView,
  type NetworkNote,
  type NetworkPeerDiagnostics,
  type NetworkPresetAd,
  type NetworkPresetMatchView,
  type NetworkRpcRequest,
  type NetworkRpcResponse,
  type NetworkSessionState,
  type NetworkSessionView,
  type NodeCatalogSummary,
  type NodeGatewayCallResult,
  type NodeToolCallErrorCode,
  type NodeToolCallRequest,
  type NodeToolCallResult,
  type NodeToolCatalog,
  type NodeToolDescriptor,
  type NodeToolResolvedOutcome,
  type ToolAttributionOutcome,
  type NetworkSharedWorkspace,
  type NetworkTransportDiagnostics,
  type PeerTrustState,
  type SourceForkRecord,
  type ToolAttribution,
  type WorkspaceShareRecord,
} from './types.js'

export class NetworkError extends Error {
  constructor(
    readonly code: NetworkNote | NodeToolCallErrorCode | 'fork-no-completed-turn' | 'not-implemented',
    message = code,
  ) {
    super(message)
  }
}

interface ProxyToolResultShape {
  readonly isError?: unknown
  readonly value?: unknown
  readonly content?: unknown
  readonly error?: { readonly message?: unknown; readonly info?: { readonly code?: unknown } }
}

interface ProxyToolBatchShape {
  readonly results?: readonly { readonly result?: ProxyToolResultShape }[]
}

/** Structural slice of ctx.tools used for proxy execution through the public pipeline. */
interface ProxyToolsFace {
  getAll?: (scope?: object) => readonly CatalogToolShape[]
  execute?: (input: {
    calls: readonly { type: 'tool-call'; id: ToolCallId; name: string; arguments: string }[]
    signal: AbortSignal
  }) => Promise<ProxyToolBatchShape>
}

/**
 * Minimal workspace registry face used by the network service.
 *
 * Host 0.3 exposed the directory directly as `path`; Host 0.4 moved it to the
 * workspace's default environment (`environments.mainDirectory(defaultEnvironmentId)`).
 */
export interface WorkspaceRegistryEntry {
  readonly id: string
  /** Host 0.3 workspace directory; absent on Host 0.4 workspace records. */
  readonly path?: string
  /** Host 0.4 default environment whose main directory is the workspace root. */
  readonly defaultEnvironmentId?: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
  /** Account a newly created Session to this workspace (DSH Workspace entity method). */
  attachSession?(sessionId: SessionId): Promise<void>
}

export interface WorkspaceEnvironmentsFace {
  mainDirectory(id: string): string
}

export interface WorkspaceRegistryFace {
  list(): readonly WorkspaceRegistryEntry[]
  get?(id: string): WorkspaceRegistryEntry | undefined
  environments?: WorkspaceEnvironmentsFace
}

/** Runtime peer row used by the selector, native execution bridge and fork flow. */
export interface RuntimePeer {
  readonly id: string
  readonly name: string
  /** Self-reported node description; empty when the node advertises none. */
  readonly description: string
  /** False when the owner excluded this node from automatic selection. */
  readonly autoSwitch: boolean
  readonly status: NetworkNodeStatus
  readonly transport: NetworkNodeTransport
  readonly workspaces: readonly NetworkSharedWorkspace[]
  readonly presets: readonly NetworkPresetAd[]
  readonly known: boolean
  readonly protocolVersion: number
  readonly pluginVersion: string
  readonly capabilities: readonly string[]
  readonly compatible: boolean
  readonly incompatibleReason?: string
  readonly rttMs?: number | null
  readonly trustState?: PeerTrustState
  readonly toolCatalog?: NodeCatalogSummary
}

interface PresetScopeLease {
  key: object
}

interface PresetScopeRegistryFace {
  acquireScope?: (id?: string) => Promise<PresetScopeLease>
}

interface CapabilityPromptContextFace {
  context?: (input: { name: string; order: number; text: string | (() => string); interpolate?: boolean }) => () => void
}

interface ForkSessionDataFace {
  readonly header: { readonly id: SessionId }
  close?: () => Promise<void>
}

interface ForkSessionDataServiceFace {
  create?: (
    id: SessionId,
    meta: { cwd: string; isSeeded: boolean; agentPreset?: string },
    options: { inheritedEventCount: SessionLogOffset; seed: readonly SessionEvent[] },
  ) => Promise<ForkSessionDataFace>
}

interface ForkAgentHandleFace {
  readonly agent: {
    readonly session: {
      readonly id: SessionId
      readEvents?: () => Promise<readonly unknown[]>
    }
    inject?: (message: unknown) => void
  }
  dispose(): Promise<void>
}

interface ForkAgentsFace {
  createFromData?: (
    data: ForkSessionDataFace,
    options: { mode?: 'create'; setup?: (agentCtx: unknown) => Promise<void> },
  ) => Promise<ForkAgentHandleFace>
}

interface CapabilityAgentFace {
  readonly ctx?: { readonly systemPrompt?: CapabilityPromptContextFace }
}

interface UserQuestionsFace {
  ask?: (input: { agent: unknown; questions: readonly unknown[]; signal: AbortSignal }) => Promise<unknown>
}

export interface ForkOrganizationSnapshotView {
  readonly classificationEnabled: boolean
  readonly rosterRevision: number
  readonly taskSets: readonly { readonly id: string; readonly name: string }[]
  readonly assignments: readonly { readonly sessionId: string; readonly taskSetId: string | null }[]
}

/** Narrow organization face the network service needs for fork placement. */
export interface ForkOrganizationBridge {
  snapshot(workspaceId: string): ForkOrganizationSnapshotView | undefined
  createTaskSet?(workspaceId: string, name: string): Promise<{ id: string; name: string } | undefined>
  assignSession?(workspaceId: string, sessionId: string, taskSetId: string | null): Promise<boolean>
}

export interface NetworkServiceOptions {
  readConfig: () => NetworkConfig | undefined
  store: NetworkStore
  identity: IdentityKeyPair
  pluginVersion?: string
  workspaceShares?: WorkspaceShareProvider | undefined
  organization?: (() => ForkOrganizationBridge | undefined) | undefined
  now?: () => number
  hostname?: () => string
  advertiseDeps?: AdvertiseDeps
  log?: (message: string) => void
}

/** Upper bound of remembered fork imports (idempotency records). */
const FORK_IMPORT_LIMIT = 256
const FORK_IMPORT_CAPABILITY = 'fork.import'
const FORK_EXPORT_CAPABILITY = 'fork.export'
const SESSIONS_LIST_CAPABILITY = 'sessions.list'
const MAX_REMOTE_SESSIONS = 100
const MAX_FORK_ANCESTORS = 16
const TASK_SET_NAME_MAX = 80
const SESSION_CACHE_LIMIT = 4096

function sameToolSnapshot(left: readonly CatalogToolShape[], right: readonly CatalogToolShape[]): boolean {
  if (left.length !== right.length) return false
  return left.every((tool, index) => {
    const next = right[index]
    return (
      tool === next ||
      (next !== undefined &&
        tool.name === next.name &&
        tool.description === next.description &&
        tool.parameters === next.parameters &&
        tool.host === next.host &&
        tool.origin === next.origin &&
        tool.remoteCallable === next.remoteCallable &&
        tool.approval === next.approval &&
        tool.gateway === next.gateway &&
        tool.gatewayAction === next.gatewayAction &&
        tool.tags === next.tags &&
        tool.availability === next.availability &&
        tool.availabilityReason === next.availabilityReason)
    )
  })
}

function realWorkspacePath(value: string): string {
  try {
    return realpathSync.native(value)
  } catch {
    return value
  }
}

function errorMessageOf(error: unknown, fallback = 'network-error'): string {
  return (error instanceof Error && error.message !== '' ? error.message : fallback).slice(0, 200)
}

function callerCallKey(nodeId: string, callId: string): string {
  return `${nodeId}\u0000${callId}`
}

function validCallerSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function presetAdsFingerprint(ads: readonly NetworkPresetAd[]): string {
  return JSON.stringify(
    [...ads]
      .map((ad) => ({
        id: ad.id,
        name: ad.name ?? null,
        isDefault: ad.isDefault,
        broken: ad.broken ?? null,
        definitionDigest: ad.definitionDigest ?? null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  )
}

function advertiseKeyFor(config: NetworkConfig): string {
  return JSON.stringify([config.enabled, config.role, config.gatewayUrl, config.gatewayBindHost, config.gatewayPort])
}

function networkNotesReady(notes: readonly NetworkNote[]): boolean {
  return !notes.some(
    (note) =>
      note === 'disabled' ||
      note === 'network-id-invalid' ||
      note === 'join-key-invalid' ||
      note === 'gateway-invalid' ||
      note === 'bind-host-invalid' ||
      note === 'port-invalid' ||
      note === 'network-incomplete',
  )
}

function isPreparedRpc(value: NetworkRpcResponse | RpcResponsePayload): value is RpcResponsePayload {
  return 'response' in value && 'blobs' in value
}

export class NetworkService {
  private engine: PeerEngine | undefined
  private execDiagnosticsProvider: (() => NetworkExecHostDiagnostics) | undefined
  private readonly peerListeners = new Set<() => void>()
  private readonly stateListeners = new Set<(sessionId?: string) => void>()
  private localCatalogSummary: NodeCatalogSummary | undefined
  private readonly liveAgents = new Map<string, CapabilityAgentFace>()
  private readonly capabilityContexts = new Map<string, { dispose: () => void; agent?: CapabilityAgentFace }>()
  /** Catalogs cached per Session, then per node id + requested scope. */
  private readonly sessionCatalogs = new Map<string, Map<string, NodeToolCatalog>>()
  /** Last resolved Session preset scope, used to pick the catalog shown in capability context. */
  private readonly sessionCapabilityScopes = new Map<string, string>()
  private readonly selectionGenerations = new Map<string, number>()
  private readonly localCatalogSnapshots = new Map<
    string,
    { raw: readonly CatalogToolShape[]; catalog: NodeToolCatalog }
  >()
  private offWorkspaceShares: (() => void) | undefined
  private forkHandles = new Map<string, { dispose(): Promise<void> }>()
  private forkImports = new Map<string, ForkImportResult>()
  /** In-flight imports keyed by the same idempotency key as `forkImports`, so concurrent retries share one Session. */
  private readonly forkImporting = new Map<string, Promise<ForkImportResult>>()
  private disposed = false
  private offSessionDisposed: (() => void) | undefined
  private readonly extraDisposers: Array<() => void> = []
  private readonly forkNoticeQueued = new Set<string>()
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly pluginVersion: string
  private readonly identity: IdentityKeyPair
  private advertiseState: AdvertiseInfo
  private advertiseKey = ''
  private localPresetAds: NetworkPresetAd[] = []
  private presetRefreshInFlight: Promise<void> | undefined
  private presetLastRefreshAt = 0
  /** Live/cache of Session preset ids, used for synchronous session/node views. */
  private readonly sessionPresetCache = new Map<string, string | null>()
  private scopedExecutor: ScopedToolExecutor | undefined
  /** In-flight caller tool executions that may receive forwarded interactions from the target node. */
  private readonly pendingCallerCalls = new Map<
    string,
    { agent: unknown; signal: AbortSignal; controller: AbortController; targetNodeId: string; sessionId: string }
  >()
  /** Last observed preset advertisement fingerprint per online compatible peer. */
  private readonly peerPresetFingerprints = new Map<string, string>()

  constructor(
    private readonly ctx: Context,
    private readonly options: NetworkServiceOptions,
  ) {
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    this.pluginVersion = options.pluginVersion ?? NETWORK_PLUGIN_VERSION
    const identity = options.identity
    if (identity === undefined || identity.publicKeyHex === '' || identity.nodeId === '') {
      throw new Error('Dev Kit network service requires a local node identity')
    }
    this.identity = identity
    const preliminary = this.config
    this.advertiseState = staticAdvertise(preliminary, options.advertiseDeps)
    this.advertiseKey = advertiseKeyFor(preliminary)

    const on = (ctx as unknown as { on?: (name: string, listener: (...args: unknown[]) => void) => unknown }).on
    if (typeof on === 'function') {
      try {
        const handle = on.call(ctx, 'session/disposed', (session: unknown) => {
          const id = (session as { id?: unknown } | undefined)?.id
          if (id !== undefined) {
            this.forkNoticeQueued.delete(String(id))
            this.disposeCapabilityContext(String(id))
            this.clearSessionCatalogs(String(id))
            this.selectionGenerations.delete(String(id))
            this.liveAgents.delete(String(id))
            void this.releaseForkSession(String(id))
          }
        })
        if (typeof handle === 'function') this.offSessionDisposed = handle as () => void
      } catch {
        // A host without session events still releases fork handles on module unload.
      }
      const listen = (name: string, listener: (...args: unknown[]) => void): void => {
        try {
          const handle = on.call(ctx, name, listener)
          if (typeof handle === 'function') this.extraDisposers.push(handle as () => void)
        } catch {
          // Optional observation hooks vary by Host; the fork itself stays usable.
        }
      }
      listen('session/event', (session, event) => {
        const id = (session as { id?: unknown } | undefined)?.id
        if (typeof id !== 'string') return
        const typedEvent = event as { type?: unknown; data?: { agentPreset?: unknown } } | undefined
        if (typedEvent?.type === 'agent-preset/selected') {
          const preset = typedEvent.data?.agentPreset
          this.sessionPresetCache.set(id, typeof preset === 'string' && validToolScope(preset) ? preset : null)
          this.clearSessionCatalogs(id)
          this.disposeCapabilityContext(id)
          void this.refreshSessionAfterPresetChange(id)
          return
        }
        if (!isForkNoticeEvent(event)) return
        this.forkNoticeQueued.delete(id)
        this.recordOriginNoticeInjected(id)
      })
      listen('agent/created', (payload) => {
        const agent = (payload as { agent?: unknown } | undefined)?.agent as CapabilityAgentFace | undefined
        if (agent !== undefined) {
          const id = (agent as { session?: { id?: unknown } }).session?.id
          if (id !== undefined) {
            this.liveAgents.set(String(id), agent)
            const preset = this.presetForLiveAgent(agent)
            if (preset !== undefined) this.sessionPresetCache.set(String(id), preset)
            this.ensureCapabilityContext(String(id), agent)
          }
          void this.maybeInjectForkNotice(agent)
        }
      })
      listen('agent/disposed', (payload) => {
        const id = (payload as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
        if (id !== undefined) {
          this.forkNoticeQueued.delete(String(id))
          this.liveAgents.delete(String(id))
          this.sessionPresetCache.delete(String(id))
          this.disposeCapabilityContext(String(id))
          this.clearSessionCatalogs(String(id))
        }
      })
    }
    this.scopedExecutor = new ScopedToolExecutor(ctx, {
      log: this.log,
      askCaller: (callerNodeId, callId, questions, signal) =>
        this.forwardQuestionToCaller(callerNodeId, callId, questions, signal),
    })
    const shares = options.workspaceShares
    if (shares !== undefined) {
      this.offWorkspaceShares = shares.subscribe(() => {
        this.notifyStateChanged()
        this.engine?.publishPresence()
      })
    }
    queueMicrotask(() => {
      if (!this.disposed) void this.refreshPresets(true)
    })
  }

  setEngine(engine: PeerEngine | undefined): void {
    this.engine = engine
  }

  get currentEngine(): PeerEngine | undefined {
    return this.engine
  }

  private hostname(): string {
    try {
      const value = this.options.hostname?.() ?? osHostname()
      return value.trim() === '' ? 'dsh' : value.trim()
    } catch {
      return 'dsh'
    }
  }

  /** Normalize configured fields and resolve effective runtime display name without writing it back. */
  normalized(): NormalizedNetworkConfig {
    const normalized = normalizeNetworkConfig(this.options.readConfig())
    const host = this.hostname().slice(0, 128)
    const displayName =
      normalized.config.displayName !== ''
        ? normalized.config.displayName
        : host !== ''
          ? host
          : `dsh-${this.identity.nodeId.slice(0, 4)}`
    return { config: { ...normalized.config, displayName }, notes: normalized.notes }
  }

  get config(): NetworkConfig {
    return this.normalized().config
  }

  get configNotes(): NetworkNote[] {
    return [...new Set(this.normalized().notes)]
  }

  get localNodeId(): string {
    return this.identity.nodeId
  }

  get localIdentity(): IdentityKeyPair {
    return this.identity
  }

  setExecDiagnosticsProvider(provider: (() => NetworkExecHostDiagnostics) | undefined): void {
    this.execDiagnosticsProvider = provider
  }

  /** Effective gateway advertise origin and how it was chosen. */
  advertiseInfo(): AdvertiseInfo {
    const config = this.config
    const key = advertiseKeyFor(config)
    if (this.advertiseKey === key) return this.advertiseState
    const staticInfo = staticAdvertise(config, this.options.advertiseDeps)
    if (
      !config.enabled ||
      config.role !== 'gateway' ||
      staticInfo.source === 'manual' ||
      staticInfo.source === 'bind'
    ) {
      this.advertiseKey = key
      this.advertiseState = staticInfo
      return staticInfo
    }
    return staticInfo
  }

  effectiveAdvertiseUrl(): string {
    return this.advertiseInfo().url
  }

  async refreshAdvertise(): Promise<AdvertiseInfo> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const config = this.config
      const key = advertiseKeyFor(config)
      if (!config.enabled || config.role !== 'gateway') {
        const info = staticAdvertise(config, this.options.advertiseDeps)
        this.advertiseKey = key
        this.advertiseState = info
        return info
      }
      const staticInfo = staticAdvertise(config, this.options.advertiseDeps)
      const info =
        staticInfo.source === 'manual' || staticInfo.source === 'bind'
          ? staticInfo
          : await detectAdvertise(config, this.options.advertiseDeps)
      const current = this.config
      if (advertiseKeyFor(current) !== key) continue
      const changed = this.advertiseKey !== key || this.advertiseState.url !== info.url
      this.advertiseKey = key
      this.advertiseState = info
      if (changed) this.notifyPeersChanged()
      return info
    }
    return this.advertiseInfo()
  }

  private baseNotes(): NetworkNote[] {
    return [...new Set(this.normalized().notes)]
  }

  onPeersChanged(listener: () => void): () => void {
    this.peerListeners.add(listener)
    return () => {
      this.peerListeners.delete(listener)
    }
  }

  /** Drop cached catalogs when a Session's active peer becomes offline, incompatible or untrusted. */
  private invalidateUnavailableRemoteCaches(): void {
    const sessionIds = new Set<string>([
      ...this.sessionCatalogs.keys(),
      ...this.sessionCapabilityScopes.keys(),
      ...this.capabilityContexts.keys(),
    ])
    if (sessionIds.size === 0) return
    const peers = new Map(this.runtimePeers().map((peer) => [peer.id, peer]))
    for (const sessionId of sessionIds) {
      const stored = this.options.store.getSession(sessionId)
      const active = stored?.activeNode
      if (active === undefined || active === this.identity.nodeId) continue
      const peer = peers.get(active)
      if (peer !== undefined && peer.status === 'online' && peer.compatible) continue
      this.clearSessionCatalogs(sessionId)
      if (this.sessionState(sessionId).activeNode === this.identity.nodeId) {
        this.disposeCapabilityContext(sessionId)
      }
    }
  }

  /** Clear cached catalogs and refresh capability context for Sessions targeting one node. */
  private invalidateRemoteCachesForNode(nodeId: string): void {
    const sessionIds = new Set<string>()
    for (const [sessionId, catalogs] of Array.from(this.sessionCatalogs)) {
      let changed = false
      for (const key of Array.from(catalogs.keys())) {
        if (!key.startsWith(`${nodeId}\u0000`)) continue
        catalogs.delete(key)
        changed = true
      }
      if (catalogs.size === 0) this.sessionCatalogs.delete(sessionId)
      if (changed) sessionIds.add(sessionId)
    }
    for (const sessionId of new Set([...this.sessionCapabilityScopes.keys(), ...this.capabilityContexts.keys()])) {
      if (this.options.store.getSession(sessionId)?.activeNode === nodeId) sessionIds.add(sessionId)
    }
    for (const sessionId of sessionIds) {
      this.clearSessionCatalogs(sessionId)
      this.notifyStateChanged(sessionId)
      void this.refreshSessionAfterPresetChange(sessionId).catch(() => undefined)
    }
  }

  /** Local preset definitions/ads changed: caller-side remote scope matches may all be stale. */
  private invalidateRemoteCachesForLocalPresetChange(): void {
    const sessionIds = new Set<string>([
      ...this.sessionCatalogs.keys(),
      ...this.sessionCapabilityScopes.keys(),
      ...this.capabilityContexts.keys(),
    ])
    for (const sessionId of sessionIds) {
      const active = this.options.store.getSession(sessionId)?.activeNode
      if (active === undefined || active === this.identity.nodeId) continue
      this.clearSessionCatalogs(sessionId)
      this.notifyStateChanged(sessionId)
      void this.refreshSessionAfterPresetChange(sessionId).catch(() => undefined)
    }
  }

  private hasRemoteCachesForNode(nodeId: string): boolean {
    const prefix = `${nodeId}\u0000`
    for (const catalogs of this.sessionCatalogs.values()) {
      for (const key of catalogs.keys()) {
        if (key.startsWith(prefix)) return true
      }
    }
    for (const sessionId of new Set([...this.sessionCapabilityScopes.keys(), ...this.capabilityContexts.keys()])) {
      if (this.options.store.getSession(sessionId)?.activeNode === nodeId) return true
    }
    return false
  }

  private invalidateChangedPeerPresetCaches(peers: readonly RuntimePeer[]): void {
    const online = new Set<string>()
    for (const peer of peers) {
      if (!peer.known || peer.status !== 'online' || !peer.compatible) continue
      online.add(peer.id)
      const fingerprint = presetAdsFingerprint(peer.presets)
      const previous = this.peerPresetFingerprints.get(peer.id)
      this.peerPresetFingerprints.set(peer.id, fingerprint)
      if (previous !== fingerprint && (previous !== undefined || this.hasRemoteCachesForNode(peer.id))) {
        this.invalidateRemoteCachesForNode(peer.id)
      }
    }
    for (const nodeId of Array.from(this.peerPresetFingerprints.keys())) {
      if (!online.has(nodeId)) this.peerPresetFingerprints.delete(nodeId)
    }
  }

  private abortPendingCallsForOfflinePeers(onlinePeerIds: ReadonlySet<string>): void {
    for (const [key, pending] of Array.from(this.pendingCallerCalls)) {
      if (onlinePeerIds.has(pending.targetNodeId)) continue
      this.pendingCallerCalls.delete(key)
      pending.controller.abort()
    }
  }

  /** Called by the engine whenever peer presence/path/session state changes. */
  notifyPeersChanged(): void {
    const peers = this.runtimePeers()
    this.invalidateChangedPeerPresetCaches(peers)
    this.invalidateUnavailableRemoteCaches()
    const onlinePeerIds = new Set(
      peers.filter((peer) => peer.known && peer.status === 'online' && peer.compatible).map((peer) => peer.id),
    )
    this.scopedExecutor?.retainPeers(onlinePeerIds)
    this.abortPendingCallsForOfflinePeers(onlinePeerIds)
    for (const listener of Array.from(this.peerListeners)) {
      try {
        listener()
      } catch (error) {
        this.log(`network peer listener failed: ${errorMessageOf(error)}`)
      }
    }
    this.notifyStateChanged()
  }

  onStateChanged(listener: (sessionId?: string) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  private notifyStateChanged(sessionId?: string): void {
    for (const listener of Array.from(this.stateListeners)) {
      try {
        listener(sessionId)
      } catch (error) {
        this.log(`network state listener failed: ${errorMessageOf(error)}`)
      }
    }
  }

  /** No blocking health probes are needed: peer presence comes from authenticated gateway metadata. */
  async refreshHealth(signal?: AbortSignal): Promise<NetworkNodeView[]> {
    if (signal?.aborted) return this.nodes(undefined)
    return this.nodes(undefined)
  }

  runtimePeers(): RuntimePeer[] {
    const notes = this.configNotes
    const ready = networkNotesReady(notes)
    const snapshots = this.engine?.peers() ?? []
    const rows: RuntimePeer[] = []
    for (const snapshot of snapshots) {
      if (snapshot.nodeId === this.identity.nodeId) continue
      if (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch') continue
      const presence = snapshot.presence
      const workspaces = normalizeSharedWorkspaces(presence?.workspaces ?? [])
      const presets = presence?.presets ?? []
      const known = presence !== null
      const compatible = known ? snapshot.compatible : false
      const reason = known ? snapshot.incompatibleReason : (snapshot.incompatibleReason ?? 'handshake-missing')
      rows.push({
        id: snapshot.nodeId,
        name: snapshot.displayName,
        description: presence?.description ?? '',
        autoSwitch: this.options.store.getTrustPin(snapshot.nodeId)?.autoSwitch !== false,
        status: !ready ? 'unconfigured' : snapshot.online ? 'online' : 'offline',
        transport: snapshot.sessionStatus === 'open' ? snapshot.transport : 'none',
        workspaces,
        presets,
        known,
        protocolVersion: presence?.protocolVersion ?? 0,
        pluginVersion: presence?.pluginVersion ?? 'unknown',
        capabilities: presence ? [...presence.capabilities] : [],
        compatible,
        ...(reason === undefined ? {} : { incompatibleReason: reason }),
        rttMs: snapshot.rttMs,
        trustState: snapshot.trustState,
        ...(presence?.toolCatalog === undefined ? {} : { toolCatalog: presence.toolCatalog }),
      })
    }
    return rows.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  }

  /** Online compatible trusted peers, suitable for registering native execution hosts. */
  execPeers(): Array<{ id: string; name: string }> {
    return this.runtimePeers()
      .filter((peer) => peer.known && peer.status === 'online' && peer.compatible)
      .map((peer) => ({ id: peer.id, name: peer.name }))
  }

  workspaceRegistry(): WorkspaceRegistryFace | undefined {
    const holder = this.ctx as unknown as {
      get?: (name: string) => unknown
      workspaceRegistry?: unknown
    }
    try {
      const value = typeof holder.get === 'function' ? holder.get('workspaceRegistry') : undefined
      return (value ?? holder.workspaceRegistry) as WorkspaceRegistryFace | undefined
    } catch {
      return undefined
    }
  }

  localCwd(sessionId: string): string | null {
    const live = (this.ctx.sessions as { get?: (id: SessionId) => { header?: { cwd?: string } } | undefined })?.get?.(
      SessionId(sessionId),
    )
    const cwd = live?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : null
  }

  /**
   * Resolve a workspace's main directory across Host versions.
   *
   * Host 0.3 workspace records carry `path`; Host 0.4 keeps the directory on the
   * default environment instead. Both forms are accepted; failures in the
   * environment lookup make the workspace unresolvable rather than throwing.
   */
  workspaceDirectory(workspace: WorkspaceRegistryEntry): string | undefined {
    if (isAbsoluteWorkspacePath(workspace.path)) return workspace.path
    const environmentId = workspace.defaultEnvironmentId
    if (typeof environmentId !== 'string' || environmentId === '') return undefined
    try {
      const directory = this.workspaceRegistry()?.environments?.mainDirectory(environmentId)
      return isAbsoluteWorkspacePath(directory) ? directory : undefined
    } catch {
      return undefined
    }
  }

  /** Resolve the local workspace record owning this Session. */
  localWorkspace(sessionId: string): WorkspaceRegistryEntry | undefined {
    const registry = this.workspaceRegistry()
    let rows: readonly WorkspaceRegistryEntry[] = []
    try {
      rows = registry?.list() ?? []
    } catch {
      rows = []
    }
    const bySession = rows.find((workspace) => workspace.sessionIds?.includes(sessionId) === true)
    if (bySession !== undefined) return bySession
    const cwd = this.localCwd(sessionId)
    if (cwd === null) return undefined
    const resolved = rows.flatMap((workspace) => {
      const directory = this.workspaceDirectory(workspace)
      return directory === undefined ? [] : [{ workspace, directory }]
    })
    const lexical = resolved.find(({ directory }) => sameWorkspacePath(directory, cwd))
    if (lexical !== undefined) return lexical.workspace
    const resolvedCwd = realWorkspacePath(cwd)
    return resolved.find(({ directory }) => sameWorkspacePath(realWorkspacePath(directory), resolvedCwd))?.workspace
  }

  /** Shared id of this Session's local workspace, or null when unshared/unresolvable. */
  sessionSharedId(sessionId: string): string | null {
    const workspace = this.localWorkspace(sessionId)
    if (workspace === undefined || this.options.workspaceShares === undefined) return null
    return this.options.workspaceShares.sharedIdFor(workspace.id) ?? null
  }

  private workspaceRows(): readonly WorkspaceRegistryEntry[] {
    try {
      return this.workspaceRegistry()?.list() ?? []
    } catch {
      return []
    }
  }

  /** Local workspace record sharing the given logical id, if any. */
  private sharedWorkspaceEntry(sharedId: string): WorkspaceRegistryEntry | undefined {
    const store = this.options.workspaceShares
    if (store === undefined) return undefined
    return this.workspaceRows().find(
      (workspace) => store.sharedIdFor(workspace.id) === sharedId && this.workspaceDirectory(workspace) !== undefined,
    )
  }

  /** Workspaces this node shares with peers, resolved from its own registry and share metadata. */
  sharedWorkspaces(): NetworkSharedWorkspace[] {
    const store = this.options.workspaceShares
    if (store === undefined) return []
    const shared: NetworkSharedWorkspace[] = []
    const seen = new Set<string>()
    for (const workspace of this.workspaceRows()) {
      const sharedId = store.sharedIdFor(workspace.id)
      if (sharedId === undefined || seen.has(sharedId)) continue
      const directory = this.workspaceDirectory(workspace)
      if (directory === undefined) continue
      seen.add(sharedId)
      shared.push({
        sharedId,
        path: trimWorkspacePath(directory),
        ...(typeof workspace.title === 'string' && workspace.title !== '' ? { title: workspace.title } : {}),
      })
    }
    return shared
  }

  /** Target-side shared workspace lookup by logical shared id. */
  resolveSharedWorkspace(sharedId: string): string | undefined {
    const normalized = normalizeSharedId(sharedId)
    if (normalized === undefined) return undefined
    return this.sharedWorkspaces().find((workspace) => workspace.sharedId === normalized)?.path
  }

  private presetRegistry(): LocalPresetRegistryFace | undefined {
    const holder = this.ctx as unknown as { get?: (name: string) => unknown; agentPresets?: unknown }
    try {
      return (holder.get?.('agentPresets') ?? holder.agentPresets) as LocalPresetRegistryFace | undefined
    } catch {
      return undefined
    }
  }

  /** Cached local preset advertisements; never scans preset definitions. */
  sharedPresetAds(): NetworkPresetAd[] {
    return this.localPresetAds.map((ad) => ({ ...ad }))
  }

  private presetForLiveAgent(agent: CapabilityAgentFace): string | null | undefined {
    const session = (agent as { session?: unknown }).session
    if (session === undefined) return undefined
    const registry = this.presetRegistry()
    try {
      if (typeof registry?.presetForSession === 'function') {
        const id = registry.presetForSession(session)
        if (typeof id === 'string' && validToolScope(id)) return id
        return null
      }
    } catch {
      // Fall through to the session header.
    }
    const header = (session as { header?: { agentPreset?: unknown } }).header
    return typeof header?.agentPreset === 'string' && validToolScope(header.agentPreset) ? header.agentPreset : null
  }

  /** Refresh local preset ads; publishes presence and resets scoped executors when they change. */
  async refreshPresets(force = false): Promise<void> {
    if (this.disposed) return
    if (this.presetRefreshInFlight !== undefined) return this.presetRefreshInFlight
    if (!force && this.now() - this.presetLastRefreshAt < 10_000) return
    const task = (async () => {
      const next = await readLocalPresetAds(this.presetRegistry())
      this.presetLastRefreshAt = this.now()
      const changed = JSON.stringify(next) !== JSON.stringify(this.localPresetAds)
      if (!changed) return
      this.localPresetAds = next
      this.localCatalogSnapshots.clear()
      const executor = this.scopedExecutor
      if (executor !== undefined) await executor.resetPresets().catch(() => undefined)
      this.invalidateRemoteCachesForLocalPresetChange()
      try {
        this.engine?.publishPresence()
      } catch {
        // Presence will be republished by the next periodic tick.
      }
      this.notifyStateChanged()
    })()
    this.presetRefreshInFlight = task
    try {
      await task
    } finally {
      if (this.presetRefreshInFlight === task) this.presetRefreshInFlight = undefined
    }
  }

  private localPresetById(id: string): { id: string; definitionDigest?: string } | null {
    const ad = this.localPresetAds.find((candidate) => candidate.id === id)
    if (ad === undefined) return null
    return { id: ad.id, ...(ad.definitionDigest === undefined ? {} : { definitionDigest: ad.definitionDigest }) }
  }

  /**
   * Target-side authorization for a named preset scope. The registry roster is authoritative
   * when it can advertise presets; hosts without a roster rely on the strict mount check.
   */
  private async validateLocalScopedPreset(scope: string): Promise<void> {
    if (scope === 'default') return
    await this.refreshPresets()
    const registry = this.presetRegistry()
    const canAdvertise =
      typeof registry?.compositionInventory === 'function' || typeof registry?.remoteExportList === 'function'
    if (!canAdvertise) return
    const ad = this.localPresetAds.find((candidate) => candidate.id === scope)
    if (ad === undefined || ad.broken !== undefined) throw new NetworkError('preset-unavailable')
  }

  private defaultLocalPreset(): { id: string; definitionDigest?: string } | null {
    const ad = this.localPresetAds.find((candidate) => candidate.isDefault)
    return ad === undefined ? null : this.localPresetById(ad.id)
  }

  /** Synchronously resolve the Session's effective local preset from live state, cache or default. */
  private localSessionPresetSync(sessionId: string): { id: string; definitionDigest?: string } | null {
    const live = this.agentForSession(sessionId)
    if (live !== undefined) {
      const id = this.presetForLiveAgent(live)
      if (id === null) {
        this.sessionPresetCache.set(sessionId, null)
        return null
      }
      if (id !== undefined) {
        this.sessionPresetCache.set(sessionId, id)
        return this.localPresetById(id)
      }
    }
    if (this.sessionPresetCache.has(sessionId)) {
      const id = this.sessionPresetCache.get(sessionId)
      return id === null || id === undefined ? null : this.localPresetById(id)
    }
    return this.defaultLocalPreset()
  }

  /** Resolve effective preset asynchronously, including persisted Sessions without a live Agent. */
  private async localSessionPreset(sessionId: string): Promise<{ id: string; definitionDigest?: string } | null> {
    const sync = this.localSessionPresetSync(sessionId)
    if (sync !== null) return sync
    if (this.sessionPresetCache.get(sessionId) === null) return null
    try {
      const projection = await this.readSessionProjection(sessionId)
      if (projection.agentPreset !== undefined && validToolScope(projection.agentPreset)) {
        this.sessionPresetCache.set(sessionId, projection.agentPreset)
        return this.localPresetById(projection.agentPreset)
      }
    } catch {
      // Hosts without sessionQuery use the synchronous view.
    }
    return this.defaultLocalPreset()
  }

  private presetMatchAgainst(
    local: { id: string; definitionDigest?: string } | null,
    ads: readonly NetworkPresetAd[],
  ): NetworkPresetMatchView {
    return matchPreset(local, ads)
  }

  /** Match a Session's effective local preset against one node's advertised presets. */
  async presetMatch(sessionId: string, nodeId?: string): Promise<NetworkPresetMatchView> {
    const target = nodeId ?? this.sessionState(sessionId).activeNode
    if (typeof target !== 'string' || target === '') throw new NetworkError('invalid-request')
    const local = await this.localSessionPreset(sessionId)
    if (target === this.identity.nodeId) return this.presetMatchAgainst(local, this.localPresetAds)
    const peer = this.peer(target)
    return this.presetMatchAgainst(local, peer.presets)
  }

  private async refreshSessionAfterPresetChange(sessionId: string): Promise<void> {
    if (this.disposed) return
    const state = this.sessionState(sessionId)
    if (state.activeNode === this.identity.nodeId) return
    this.ensureCapabilityContext(sessionId)
    try {
      await this.nodeTools(sessionId, state.activeNode)
    } catch {
      // Context reports loading; the next tool call can retry.
    }
  }

  nodes(sessionId: string | undefined): NetworkNodeView[] {
    const { config } = this.normalized()
    const localCwd = sessionId === undefined ? null : this.localCwd(sessionId)
    const sharedId = sessionId === undefined ? null : this.sessionSharedId(sessionId)
    const localPreset = sessionId === undefined ? null : this.localSessionPresetSync(sessionId)
    const rows: NetworkNodeView[] = [
      {
        id: this.identity.nodeId,
        name: config.displayName,
        description: config.description,
        autoSwitch: true,
        url: config.role === 'gateway' ? this.effectiveAdvertiseUrl() || null : null,
        local: true,
        status: 'self',
        transport: 'local',
        workspace: localCwd,
        sharedId,
        protocolVersion: NETWORK_PROTOCOL_VERSION,
        pluginVersion: this.pluginVersion,
        capabilities: [...NETWORK_CAPABILITIES],
        compatible: true,
        rttMs: null,
        ...(this.localCatalogSummary === undefined ? {} : { toolCatalog: this.localCatalogSummary }),
        preset: this.presetMatchAgainst(localPreset, this.localPresetAds),
      },
    ]
    for (const peer of this.runtimePeers()) {
      const matched =
        sharedId === null ? undefined : peer.workspaces.find((workspace) => workspace.sharedId === sharedId)
      rows.push({
        id: peer.id,
        name: peer.name,
        description: peer.description,
        autoSwitch: peer.autoSwitch,
        url: null,
        local: false,
        status: peer.status,
        transport: peer.transport,
        workspace: matched?.path ?? null,
        sharedId: matched?.sharedId ?? null,
        protocolVersion: peer.protocolVersion,
        pluginVersion: peer.pluginVersion,
        capabilities: [...peer.capabilities],
        compatible: peer.compatible,
        ...(peer.incompatibleReason === undefined ? {} : { incompatibleReason: peer.incompatibleReason }),
        rttMs: peer.rttMs ?? null,
        ...(peer.toolCatalog === undefined ? {} : { toolCatalog: peer.toolCatalog }),
        preset: this.presetMatchAgainst(localPreset, peer.presets),
      })
    }
    return rows
  }

  private knownNode(id: string): NetworkNodeView | undefined {
    return this.nodes(undefined).find((node) => node.id === id)
  }

  sessionState(sessionId: string): NetworkSessionState {
    const stored = this.options.store.getSession(sessionId)
    const local = this.localNodeId
    if (stored && (stored.activeNode === local || this.knownNode(stored.activeNode))) return stored
    return { mode: stored?.mode ?? 'fixed', activeNode: local, updatedAt: stored?.updatedAt ?? 0 }
  }

  view(sessionId: string): NetworkSessionView {
    const { config } = this.normalized()
    const runtime = this.runtimePeers()
    const state = this.sessionState(sessionId)
    const localCwd = this.localCwd(sessionId)
    const localWorkspace = this.localWorkspace(sessionId)
    const localPreset = this.localSessionPresetSync(sessionId)
    const sharedId =
      localWorkspace !== undefined && this.options.workspaceShares !== undefined
        ? (this.options.workspaceShares.sharedIdFor(localWorkspace.id) ?? null)
        : null
    const targetCwd =
      state.activeNode === this.identity.nodeId ? localCwd : (this.workspaceFor(sessionId, state.activeNode) ?? null)
    const notes: NetworkNote[] = [...this.baseNotes()]
    const stored = this.options.store.getSession(sessionId)
    if (stored && stored.activeNode !== state.activeNode) notes.push('node-unknown')
    if (state.activeNode !== this.identity.nodeId) {
      const activePeer = runtime.find((peer) => peer.id === state.activeNode)
      if (activePeer === undefined) {
        const snapshot = this.engine?.peers().find((peer) => peer.nodeId === state.activeNode)
        if (
          snapshot !== undefined &&
          (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')
        ) {
          notes.push('peer-untrusted')
        } else {
          notes.push('node-unknown')
        }
      } else {
        if (activePeer.status === 'offline' || activePeer.status === 'unconfigured') {
          notes.push('node-offline')
        } else if (!activePeer.compatible) {
          notes.push('peer-incompatible')
        }
        // Automatic mode only: the owner excluded the node this Session currently runs on, which
        // explains why the agent can no longer pick it again.
        if (state.mode === 'auto' && !activePeer.autoSwitch) notes.push('node-excluded')
      }
    }
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      enabled: config.enabled,
      sessionId,
      mode: state.mode,
      activeNode: state.activeNode,
      localNode: this.identity.nodeId,
      localCwd,
      agentPreset: localPreset?.id ?? null,
      ...(localPreset?.definitionDigest === undefined ? {} : { presetDigest: localPreset.definitionDigest }),
      localWorkspaceId: localWorkspace?.id ?? null,
      sharedId,
      targetCwd,
      workspaceLinked: targetCwd !== null,
      nodes: this.nodes(sessionId),
      notes: [...new Set(notes)],
    }
  }

  private autoSwitchExcluded(target: string): boolean {
    if (target === this.identity.nodeId) return false
    return this.options.store.getTrustPin(target)?.autoSwitch === false
  }

  private assertSelectableTarget(target: string): void {
    if (!this.knownNode(target)) {
      const snapshot = this.engine?.peers().find((node) => node.nodeId === target)
      if (
        snapshot !== undefined &&
        (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')
      ) {
        throw new NetworkError('peer-untrusted')
      }
      throw new NetworkError('node-unknown')
    }
    if (target === this.identity.nodeId) return
    const peer = this.runtimePeers().find((node) => node.id === target)
    if (peer === undefined) {
      const snapshot = this.engine?.peers().find((node) => node.nodeId === target)
      if (
        snapshot !== undefined &&
        (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')
      ) {
        throw new NetworkError('peer-untrusted')
      }
      throw new NetworkError('node-unknown')
    }
    if (peer.status === 'offline' || peer.status === 'unconfigured') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
  }

  private nextSelectionGeneration(sessionId: string): number {
    const generation = (this.selectionGenerations.get(sessionId) ?? 0) + 1
    if (!this.selectionGenerations.has(sessionId) && this.selectionGenerations.size >= SESSION_CACHE_LIMIT) {
      const oldest = this.selectionGenerations.keys().next().value
      if (oldest !== undefined) this.selectionGenerations.delete(oldest)
    }
    this.selectionGenerations.set(sessionId, generation)
    return generation
  }

  private isSelectionCurrent(sessionId: string, generation: number): boolean {
    return this.selectionGenerations.get(sessionId) === generation
  }

  async setSelection(
    sessionId: string,
    input: { mode: NetworkMode; activeNode?: string | undefined },
  ): Promise<NetworkSessionView> {
    if (input.mode !== 'fixed' && input.mode !== 'auto') throw new NetworkError('invalid-request')
    const current = this.sessionState(sessionId)
    const target = input.activeNode ?? (input.mode === 'auto' ? current.activeNode : undefined)
    if (target === undefined) throw new NetworkError('invalid-request')
    this.assertSelectableTarget(target)
    const generation = this.nextSelectionGeneration(sessionId)
    await this.options.store.setSession(sessionId, { mode: input.mode, activeNode: target, updatedAt: this.now() })
    await this.syncSelectionCapability(sessionId, current.activeNode, target, generation)
    if (this.isSelectionCurrent(sessionId, generation)) this.notifyStateChanged(sessionId)
    return this.view(sessionId)
  }

  /** Model-facing switch. It is unlocked only while the Session is in automatic mode. */
  async switchByAgent(sessionId: string, target: string): Promise<NetworkSessionView> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    const current = this.sessionState(sessionId)
    if (current.mode === 'fixed') throw new NetworkError('fixed-node')
    this.assertSelectableTarget(target)
    // Staying on the current node is a no-op even when the owner later excluded it.
    if (current.activeNode === target) return this.view(sessionId)
    if (this.autoSwitchExcluded(target)) throw new NetworkError('node-excluded')
    const generation = this.nextSelectionGeneration(sessionId)
    await this.options.store.setSession(sessionId, { mode: current.mode, activeNode: target, updatedAt: this.now() })
    await this.syncSelectionCapability(sessionId, current.activeNode, target, generation)
    if (this.isSelectionCurrent(sessionId, generation)) this.notifyStateChanged(sessionId)
    return this.view(sessionId)
  }

  /** Resolve the cwd for a bound workspace tool on the active node via matching shared id. */
  workspaceFor(sessionId: string, nodeId: string): string | null {
    if (nodeId === this.identity.nodeId) return this.localCwd(sessionId)
    const sharedId = this.sessionSharedId(sessionId)
    if (sharedId === null) return null
    const peer = this.runtimePeers().find((item) => item.id === nodeId)
    if (peer === undefined || !peer.compatible) return null
    return peer.workspaces.find((workspace) => workspace.sharedId === sharedId)?.path ?? null
  }

  /** Record which node owns a tool call. Called from the pre-execute hook. */
  async attribute(exec: Readonly<ToolExecution>): Promise<ToolAttribution | undefined> {
    const sessionId = exec.agent?.session?.id
    if (sessionId === undefined) return undefined
    // Control-plane tools run on this local Host, and proxy/gateway calls record their own
    // attribution with the target node/tool and catalog version; never misattribute either.
    if (NETWORK_CONTROL_TOOL_NAMES.has(exec.name)) return undefined
    const state = this.sessionState(String(sessionId))
    const attribution: ToolAttribution = {
      callId: String(exec.callId),
      sessionId: String(sessionId),
      nodeId: state.activeNode,
      toolName: exec.name,
      cwd: this.workspaceFor(String(sessionId), state.activeNode),
      at: this.now(),
    }
    const recorded = await this.options.store.recordCall(attribution)
    this.notifyStateChanged(String(sessionId))
    return recorded
  }

  attribution(sessionId: string): ToolAttribution[] {
    return this.options.store.listCalls(sessionId)
  }

  private peer(id: string): RuntimePeer {
    const peer = this.runtimePeers().find((item) => item.id === id)
    if (!peer) {
      const snapshot = this.engine?.peers().find((item) => item.nodeId === id)
      if (
        snapshot !== undefined &&
        (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')
      ) {
        throw new NetworkError('peer-untrusted')
      }
      throw new NetworkError('node-unknown')
    }
    return peer
  }

  private async requestPeerRpcRaw(
    nodeId: string,
    body: NetworkRpcRequest,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<RpcResponsePayload> {
    if (signal?.aborted) throw new NetworkError('cancelled')
    if (this.engine === undefined) throw new NetworkError('unavailable')
    let raw: unknown
    try {
      raw =
        signal === undefined
          ? await this.engine.requestRpc(nodeId, body, timeoutMs)
          : await this.engine.requestRpc(nodeId, body, timeoutMs, signal)
    } catch (error) {
      if (signal?.aborted) throw new NetworkError('cancelled')
      const message = errorMessageOf(error)
      if (message === 'cancelled') throw new NetworkError('cancelled')
      if (message === 'node-offline') throw new NetworkError('node-offline')
      if (message === 'identity-mismatch' || message === 'peer-identity-mismatch') {
        throw new NetworkError('peer-untrusted')
      }
      if (message === 'stream-timeout' && (body.method === 'tools.execute' || body.method === 'tools.gateway')) {
        throw new NetworkError('timeout')
      }
      throw new NetworkError('unavailable')
    }
    if (signal?.aborted) throw new NetworkError('cancelled')
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('unavailable')
    const rawRecord = raw as Record<string, unknown>
    const payload =
      'response' in rawRecord && 'blobs' in rawRecord
        ? (rawRecord as unknown as Partial<RpcResponsePayload>)
        : ({ response: rawRecord, blobs: [] } as unknown as Partial<RpcResponsePayload>)
    const value = payload.response
    if (typeof value !== 'object' || value === null || Array.isArray(value) || typeof value.ok !== 'boolean') {
      throw new NetworkError('unavailable')
    }
    if (!Array.isArray(payload.blobs) || !payload.blobs.every((blob) => blob instanceof Uint8Array)) {
      throw new NetworkError('unavailable')
    }
    if (!value.ok && (value.error === 'invalid-request' || value.error === 'unavailable')) {
      throw new NetworkError(value.error)
    }
    return {
      response: {
        ok: value.ok,
        ...(value.result === undefined ? {} : { result: value.result }),
        ...(typeof value.error === 'string' ? { error: value.error } : {}),
        ...(value.binary === undefined ? {} : { binary: value.binary }),
      },
      blobs: payload.blobs as Uint8Array[],
      ...(payload.blobHashesVerified === true ? { blobHashesVerified: true as const } : {}),
    }
  }

  private async requestPeerRpc(
    nodeId: string,
    body: NetworkRpcRequest,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<NetworkRpcResponse> {
    return (await this.requestPeerRpcRaw(nodeId, body, timeoutMs, signal)).response
  }

  /** Handle one peer RPC stream: read JSON request, run locally, write a framed response. */
  handleRpcStream(peerNodeId: string, stream: PeerStream): boolean {
    void (async () => {
      const controller = new AbortController()
      let closedDuringHandling = false
      if (typeof stream.onClose === 'function') {
        stream.onClose(() => {
          closedDuringHandling = true
          if (!controller.signal.aborted) controller.abort()
        })
      }
      let response: RpcResponsePayload | undefined
      try {
        const data = await stream.collect({ maxBytes: 32 * 1024 * 1024, timeoutMs: 30_000 })
        let request: unknown
        try {
          request = JSON.parse(data.toString('utf8')) as unknown
        } catch {
          throw new NetworkError('invalid-request')
        }
        const result = await this.handleRpcRequestInternal(request, peerNodeId, controller.signal)
        response = isPreparedRpc(result) ? result : { response: result, blobs: [] }
      } catch (error) {
        response = {
          response: { ok: false, error: error instanceof NetworkError ? error.code : 'unavailable' },
          blobs: [],
        }
      }
      if (stream.isClosed && !closedDuringHandling) return
      try {
        const writeSignal = controller.signal.aborted ? undefined : controller.signal
        await writeRpcResponse(stream, response.response, response.blobs, writeSignal)
      } catch {
        // Peer may have disconnected or cancelled the stream.
      }
    })()
    return true
  }

  async handleRpcRequest(
    raw: unknown,
    authenticatedPeerNodeId?: string,
    signal?: AbortSignal,
  ): Promise<NetworkRpcResponse> {
    const result = await this.handleRpcRequestInternal(raw, authenticatedPeerNodeId, signal)
    return isPreparedRpc(result) ? result.response : result
  }

  private preparedRpcResponse(prepared: PreparedRemoteToolOutcome): RpcResponsePayload {
    return {
      response: {
        ok: true,
        result: prepared.outcome,
        ...(prepared.binary.length === 0 ? {} : { binary: prepared.binary }),
      },
      blobs: prepared.blobs,
    }
  }

  private async handleRpcRequestInternal(
    raw: unknown,
    authenticatedPeerNodeId?: string,
    signal?: AbortSignal,
  ): Promise<NetworkRpcResponse | RpcResponsePayload> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: 'invalid-request' }
    }
    const request = raw as Record<string, unknown>
    try {
      switch (request.method) {
        case 'ping':
          return { ok: true, result: this.health() }
        case 'tools.catalog': {
          const scope = request.scope === undefined ? 'default' : request.scope
          if (!validToolScope(scope)) throw new NetworkError('invalid-request')
          if (
            request.ifVersion !== undefined &&
            (typeof request.ifVersion !== 'string' || request.ifVersion.length > 128)
          ) {
            throw new NetworkError('invalid-request')
          }
          const catalog = await this.toolCatalog(scope)
          if (request.ifVersion !== undefined && request.ifVersion === catalog.catalogVersion) {
            return {
              ok: true,
              result: { unchanged: true, scope, catalogVersion: catalog.catalogVersion },
            }
          }
          return { ok: true, result: catalog }
        }
        case 'tools.execute': {
          const scope = request.scope === undefined ? 'default' : request.scope
          if (!validToolScope(scope)) throw new NetworkError('invalid-request')
          if (!validProxyCallId(request.callId) || !validProxyToolName(request.toolName)) {
            throw new NetworkError('invalid-request')
          }
          const timeoutMs = request.timeoutMs === undefined ? PROXY_TIMEOUT_DEFAULT_MS : request.timeoutMs
          if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
          const argsSize = jsonByteLength(request.arguments)
          if (argsSize === undefined || argsSize > PROXY_ARGUMENTS_MAX_BYTES) {
            throw new NetworkError('invalid-request')
          }
          if (typeof request.arguments !== 'object' || request.arguments === null || Array.isArray(request.arguments)) {
            throw new NetworkError('invalid-request')
          }
          if (request.callerPresetId !== undefined && typeof request.callerPresetId !== 'string') {
            throw new NetworkError('invalid-request')
          }
          let prepared: PreparedRemoteToolOutcome
          if (scope === 'default') {
            if (request.callerPresetId !== undefined && request.callerPresetId !== 'default') {
              throw new NetworkError('preset-mismatch')
            }
            prepared = await this.executeLocalProxyTool(
              {
                callId: request.callId,
                toolName: request.toolName,
                arguments: request.arguments,
                scope,
                timeoutMs,
              },
              signal,
            )
          } else {
            prepared = await this.executeLocalScopedTool(
              {
                callId: request.callId,
                toolName: request.toolName,
                arguments: request.arguments,
                scope,
                timeoutMs,
                callerSessionId: request.callerSessionId,
                callerPresetId: request.callerPresetId,
                sharedId: request.sharedId,
              },
              authenticatedPeerNodeId,
              signal,
            )
          }
          return this.preparedRpcResponse(prepared)
        }
        case 'interaction.ask': {
          if (!validProxyCallId(request.callId)) throw new NetworkError('invalid-request')
          return this.handleRemoteInteraction(authenticatedPeerNodeId, request.callId, request.questions, signal)
        }
        case 'tools.gateway': {
          const scope = request.scope === undefined ? 'default' : request.scope
          if (!validToolScope(scope)) throw new NetworkError('invalid-request')
          if (
            !validProxyCallId(request.callId) ||
            !validGatewayName(request.gateway) ||
            !validGatewayActionName(request.action)
          ) {
            throw new NetworkError('invalid-request')
          }
          const timeoutMs = request.timeoutMs === undefined ? PROXY_TIMEOUT_DEFAULT_MS : request.timeoutMs
          if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
          const argsSize = jsonByteLength(request.arguments)
          if (argsSize === undefined || argsSize > PROXY_ARGUMENTS_MAX_BYTES) {
            throw new NetworkError('invalid-request')
          }
          if (typeof request.arguments !== 'object' || request.arguments === null || Array.isArray(request.arguments)) {
            throw new NetworkError('invalid-request')
          }
          const prepared = await this.executeLocalGatewayTool(
            {
              callId: request.callId,
              gateway: request.gateway,
              action: request.action,
              arguments: request.arguments,
              scope,
              timeoutMs,
            },
            signal,
          )
          return this.preparedRpcResponse(prepared)
        }
        case 'fork.import': {
          const result = await this.importFork(request.payload, authenticatedPeerNodeId)
          return { ok: true, result }
        }
        case 'fork.export': {
          if (
            typeof request.sharedId !== 'string' ||
            typeof request.sessionId !== 'string' ||
            (request.atSeq !== undefined && typeof request.atSeq !== 'number')
          ) {
            throw new NetworkError('invalid-request')
          }
          const result = await this.exportSharedFork(
            request.sharedId,
            request.sessionId,
            request.atSeq as number | undefined,
            authenticatedPeerNodeId,
          )
          return { ok: true, result }
        }
        case 'sessions.list': {
          if (typeof request.sharedId !== 'string') throw new NetworkError('invalid-request')
          const result = await this.listSharedSessions(request.sharedId, authenticatedPeerNodeId)
          return { ok: true, result }
        }
        default:
          throw new NetworkError('invalid-request')
      }
    } catch (error) {
      return {
        response: { ok: false, error: error instanceof NetworkError ? error.code : 'unavailable' },
        blobs: [],
      }
    }
  }

  async openExecStream(nodeId: string, timeoutMs = 10_000): Promise<PeerStream> {
    if (!this.config.enabled) throw new NetworkError('disabled')
    if (nodeId === this.identity.nodeId) throw new NetworkError('invalid-request')
    if (this.engine === undefined) throw new NetworkError('unavailable')
    const peer = this.peer(nodeId)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    try {
      return await this.engine.openExecStream(nodeId, timeoutMs)
    } catch (error) {
      const message = errorMessageOf(error)
      if (message === 'node-offline') throw new NetworkError('node-offline')
      if (message === 'identity-mismatch') throw new NetworkError('peer-untrusted')
      throw new NetworkError('unavailable')
    }
  }

  /** Choose the requested boundary or the latest completed turn, as native fork UIs do. */
  private forkBoundary(events: readonly SessionEvent[], requested: number | undefined): number {
    if (requested !== undefined) {
      if (!Number.isSafeInteger(requested) || requested < 0 || events[requested]?.seq !== requested)
        throw new NetworkError('invalid-request')
      return requested
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'turn/end') return events[index]!.seq
    }
    throw new NetworkError('fork-no-completed-turn')
  }

  private sessionQuery():
    | {
        readSession(id: SessionId): Promise<{
          events: SessionEvent[]
          session?: { agentPreset?: string; origin?: unknown; isSeeded?: boolean }
          inheritedEventCount?: number
        }>
      }
    | undefined {
    return (
      this.ctx as unknown as {
        sessionQuery?: {
          readSession(id: SessionId): Promise<{
            events: SessionEvent[]
            session?: { agentPreset?: string; origin?: unknown; isSeeded?: boolean }
            inheritedEventCount?: number
          }>
        }
      }
    ).sessionQuery
  }

  private organizationBridge(): ForkOrganizationBridge | undefined {
    try {
      return this.options.organization?.()
    } catch {
      return undefined
    }
  }

  private localCategories(workspaceId: string): NetworkRemoteSessionCategory[] {
    const snapshot = this.organizationBridge()?.snapshot(workspaceId)
    if (snapshot === undefined || !snapshot.classificationEnabled) return []
    return snapshot.taskSets
      .map((row) => ({ id: row.id, name: row.name }))
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  }

  private categoryFor(workspaceId: string, sessionId: string): NetworkRemoteSessionCategory | null {
    const snapshot = this.organizationBridge()?.snapshot(workspaceId)
    if (snapshot === undefined || !snapshot.classificationEnabled) return null
    const assignment = snapshot.assignments.find((row) => row.sessionId === sessionId)
    if (assignment?.taskSetId === null || assignment?.taskSetId === undefined) return null
    const taskSet = snapshot.taskSets.find((row) => row.id === assignment.taskSetId)
    return taskSet === undefined ? null : { id: taskSet.id, name: taskSet.name }
  }

  private async presetRoster(): Promise<ForkPresetRoster> {
    const holder = this.ctx as unknown as { get?: (name: string) => unknown }
    let registry: PresetRegistryFace | undefined
    try {
      registry = holder.get?.('agentPresets') as PresetRegistryFace | undefined
    } catch {
      registry = undefined
    }
    if (typeof registry?.remoteExportList !== 'function') return { available: false, presets: [] }
    try {
      const roster = projectPresetRoster(await registry.remoteExportList())
      return {
        available: true,
        presets: roster.map((preset) => ({
          id: preset.id,
          isDefault: preset.isDefault,
          ...(preset.name === undefined ? {} : { name: preset.name }),
          ...(preset.description === undefined ? {} : { description: preset.description }),
          ...(preset.broken === undefined ? {} : { broken: preset.broken }),
        })),
      }
    } catch {
      return { available: false, presets: [], error: 'unavailable' }
    }
  }

  private validatePresetId(roster: ForkPresetRoster, id: string): string {
    if (!roster.available) throw new NetworkError('preset-unavailable')
    const preset = roster.presets.find((row) => row.id === id)
    if (preset === undefined || preset.broken !== undefined) throw new NetworkError('preset-unavailable')
    return preset.id
  }

  private async readSessionProjection(sessionId: string): Promise<{
    events: readonly SessionEvent[]
    header: { agentPreset?: string; origin?: unknown; isSeeded?: boolean; cwd?: string }
    title: string
    agentPreset: string | undefined
    route: { provider: string; model: string } | null
    updatedAt: number
  }> {
    const query = this.sessionQuery()
    if (!query) throw new NetworkError('unavailable')
    const source = await query.readSession(SessionId(sessionId))
    const header = (source.session ?? {}) as {
      agentPreset?: string
      origin?: unknown
      isSeeded?: boolean
      cwd?: string
    }
    const events = source.events as readonly SessionEvent[]
    let state = createOrganizationInput(
      (source.session ?? undefined) as Parameters<typeof createOrganizationInput>[0],
      typeof source.inheritedEventCount === 'number' ? source.inheritedEventCount : undefined,
    )
    for (const event of events) state = reduceOrganizationInput(state, event)
    const directPreset =
      typeof (source.session as { agentPreset?: unknown } | undefined)?.agentPreset === 'string' &&
      (source.session as { agentPreset: string }).agentPreset !== ''
        ? (source.session as { agentPreset: string }).agentPreset
        : undefined
    const last = events.at(-1) as { time?: unknown } | undefined
    return {
      events,
      header,
      title: state.title?.title ?? '',
      agentPreset: state.agentPreset ?? directPreset,
      route: state.route,
      updatedAt: typeof last?.time === 'number' && Number.isFinite(last.time) ? last.time : 0,
    }
  }

  private peerSharesWorkspace(peerNodeId: string, sharedId: string): boolean {
    const peer = this.runtimePeers().find((row) => row.id === peerNodeId)
    return peer !== undefined && peer.compatible && peer.workspaces.some((workspace) => workspace.sharedId === sharedId)
  }

  private sharedWorkspaceForRpc(sharedId: string, authenticatedPeerNodeId?: string): WorkspaceRegistryEntry {
    if (typeof sharedId !== 'string' || sharedId === '' || normalizeSharedId(sharedId) !== sharedId) {
      throw new NetworkError('invalid-request')
    }
    if (authenticatedPeerNodeId !== undefined && !this.peerSharesWorkspace(authenticatedPeerNodeId, sharedId)) {
      throw new NetworkError('workspace-share-missing')
    }
    const workspace = this.sharedWorkspaceEntry(sharedId)
    if (workspace === undefined) throw new NetworkError('workspace-share-missing')
    return workspace
  }

  private sessionBelongsToWorkspace(workspace: WorkspaceRegistryEntry, sessionId: string): boolean {
    if (workspace.sessionIds !== undefined) return workspace.sessionIds.includes(sessionId)
    const local = this.localWorkspace(sessionId)
    return local?.id === workspace.id
  }

  /** Read-only peer RPC: summaries for Sessions in a shared workspace. */
  async listSharedSessions(sharedId: string, authenticatedPeerNodeId?: string): Promise<NetworkSharedSessionList> {
    const workspace = this.sharedWorkspaceForRpc(sharedId, authenticatedPeerNodeId)
    const ids: string[] = []
    if (workspace.sessionIds !== undefined) ids.push(...workspace.sessionIds)
    else {
      const live = (
        this.ctx as unknown as {
          sessions?: { list?: () => readonly { id?: unknown; header?: { cwd?: string } }[] }
        }
      ).sessions?.list?.()
      const directory = this.workspaceDirectory(workspace)
      for (const session of live ?? []) {
        const cwd = session.header?.cwd
        if (
          directory !== undefined &&
          typeof cwd === 'string' &&
          sameWorkspacePath(directory, cwd) &&
          typeof session.id === 'string'
        )
          ids.push(session.id)
      }
    }
    const rows: NetworkRemoteSessionSummary[] = []
    for (const sessionId of ids.slice(0, MAX_REMOTE_SESSIONS * 2)) {
      let projection: Awaited<ReturnType<NetworkService['readSessionProjection']>>
      try {
        projection = await this.readSessionProjection(sessionId)
      } catch {
        continue
      }
      if (isNonOrdinaryOrigin(projection.header.origin)) continue
      const forkSeq = this.latestCompletedSeq(projection.events)
      const category = this.categoryFor(workspace.id, sessionId)
      rows.push({
        sessionId,
        title: projection.title,
        category,
        agentPreset: projection.agentPreset ?? null,
        route: projection.route,
        updatedAt: projection.updatedAt,
        forkable: forkSeq !== null,
        forkSeq,
        ...(forkSeq === null ? { reason: 'fork-no-completed-turn' as const } : {}),
      })
      if (rows.length >= MAX_REMOTE_SESSIONS) break
    }
    rows.sort((left, right) => right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId))
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      nodeId: this.identity.nodeId,
      nodeName: this.config.displayName,
      sharedId,
      sessions: rows,
    }
  }

  private latestCompletedSeq(events: readonly SessionEvent[]): number | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'turn/end') return events[index]!.seq
    }
    return null
  }

  private forkAncestors(sessionId: string): ForkOriginLink[] {
    const origin = this.findForkOrigin(sessionId)
    if (origin === null) return []
    return [...origin.ancestors, origin.source].slice(-MAX_FORK_ANCESTORS)
  }

  private async buildForkPayload(
    workspace: WorkspaceRegistryEntry,
    sharedId: string,
    sessionId: string,
    atSeq?: number,
  ): Promise<ForkImportPayload> {
    const directory = this.workspaceDirectory(workspace)
    if (directory === undefined) throw new NetworkError('workspace-share-missing')
    const projection = await this.readSessionProjection(sessionId)
    const at = this.forkBoundary(projection.events, atSeq)
    const seed = buildForkSeed(projection.events as SessionEvent[], SessionSeq(at))
    const category = this.categoryFor(workspace.id, sessionId)
    const ancestors = this.forkAncestors(sessionId)
    const preset = projection.agentPreset
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      atSeq: at,
      inheritedEventCount: at + 1,
      sourceNode: this.identity.nodeId,
      sourceNodeName: this.config.displayName,
      sourceSession: sessionId,
      sourceTitle: projection.title || sessionId,
      sharedId,
      sourceCwd: trimWorkspacePath(directory),
      sourceCategory: category,
      sourcePreset: preset === undefined ? null : { id: preset },
      sourceRoute: projection.route,
      sourceAncestors: ancestors,
      ...(preset === undefined ? {} : { agentPreset: preset }),
      seed,
    }
  }

  /** Read-only peer RPC: export a bounded fork payload from a shared-workspace Session. */
  async exportSharedFork(
    sharedId: string,
    sessionId: string,
    atSeq?: number,
    authenticatedPeerNodeId?: string,
  ): Promise<ForkImportPayload> {
    if (typeof sessionId !== 'string' || sessionId === '') throw new NetworkError('invalid-request')
    if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) throw new NetworkError('invalid-request')
    const workspace = this.sharedWorkspaceForRpc(sharedId, authenticatedPeerNodeId)
    if (!this.sessionBelongsToWorkspace(workspace, sessionId)) throw new NetworkError('workspace-share-missing')
    return this.buildForkPayload(workspace, sharedId, sessionId, atSeq)
  }

  /** Fork this node's Session onto an associated peer using DSH's native seeded-fork log. */
  async forkToNode(sessionId: string, targetNode: string, atSeq?: number): Promise<ForkResult> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    if (targetNode === this.identity.nodeId) throw new NetworkError('invalid-request')
    const sharedId = this.sessionSharedId(sessionId)
    if (sharedId === null) throw new NetworkError('workspace-share-missing')
    const peer = this.peer(targetNode)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    if (!peer.capabilities.includes(FORK_IMPORT_CAPABILITY)) throw new NetworkError('peer-incompatible')
    if (!peer.workspaces.some((workspace) => workspace.sharedId === sharedId)) {
      throw new NetworkError('workspace-share-missing')
    }
    const workspace = this.sharedWorkspaceEntry(sharedId)
    if (workspace === undefined) throw new NetworkError('workspace-share-missing')
    const payload = await this.buildForkPayload(workspace, sharedId, sessionId, atSeq)
    const at = payload.atSeq
    const response = await this.requestPeerRpc(targetNode, { method: 'fork.import', payload })
    if (!response.ok) throw new NetworkError('unavailable')
    const result = response.result as Partial<ForkImportResult> | undefined
    if (
      typeof result?.sessionId !== 'string' ||
      result.sessionId === '' ||
      typeof result.cwd !== 'string' ||
      result.cwd === ''
    )
      throw new NetworkError('unavailable')
    const forkResult: ForkResult = { targetNode, targetSessionId: result.sessionId, cwd: result.cwd, atSeq: at }
    const sourceRecord: SourceForkRecord = {
      sourceSession: sessionId,
      targetNode,
      targetSessionId: result.sessionId,
      cwd: result.cwd,
      atSeq: at,
      sharedId,
      createdAt: this.now(),
    }
    try {
      await this.options.store.recordSourceFork(sourceRecord)
    } catch (error) {
      this.log(`network fork source record could not be persisted: ${errorMessageOf(error)}`)
    }
    this.notifyStateChanged(sessionId)
    return forkResult
  }

  private parseForkImportPayload(raw: unknown): ForkImportPayload {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const payload = raw as Partial<ForkImportPayload> & { targetCwd?: unknown }
    const bounded = (value: unknown, max: number): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
    const nullableBounded = (value: unknown, max: number): value is string | null =>
      value === null || (typeof value === 'string' && value.length <= max)
    const validLink = (value: unknown): value is ForkOriginLink => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
      const row = value as Record<string, unknown>
      return (
        bounded(row.nodeId, 128) &&
        bounded(row.nodeName, 256) &&
        bounded(row.sessionId, 256) &&
        bounded(row.title, 512) &&
        typeof row.atSeq === 'number' &&
        Number.isSafeInteger(row.atSeq) &&
        row.atSeq >= 0
      )
    }
    if (
      payload.schemaVersion !== NETWORK_SCHEMA_VERSION ||
      !Number.isSafeInteger(payload.atSeq) ||
      payload.atSeq! < 0 ||
      !Number.isSafeInteger(payload.inheritedEventCount) ||
      payload.inheritedEventCount !== payload.atSeq! + 1 ||
      typeof payload.sourceNode !== 'string' ||
      payload.sourceNode === '' ||
      typeof payload.sourceSession !== 'string' ||
      payload.sourceSession === '' ||
      typeof payload.sharedId !== 'string' ||
      normalizeSharedId(payload.sharedId) !== payload.sharedId ||
      (payload.agentPreset !== undefined &&
        (typeof payload.agentPreset !== 'string' || payload.agentPreset.length > 256)) ||
      (payload.sourceNodeName !== undefined && !bounded(payload.sourceNodeName, 256)) ||
      (payload.sourceTitle !== undefined && !bounded(payload.sourceTitle, 512)) ||
      (payload.sourceCwd !== undefined && !nullableBounded(payload.sourceCwd, 4096)) ||
      (payload.sourceCategory !== undefined &&
        payload.sourceCategory !== null &&
        !(
          typeof payload.sourceCategory === 'object' &&
          bounded((payload.sourceCategory as { id?: unknown }).id, 256) &&
          bounded((payload.sourceCategory as { name?: unknown }).name, 512)
        )) ||
      (payload.sourcePreset !== undefined &&
        payload.sourcePreset !== null &&
        !(typeof payload.sourcePreset === 'object' && bounded((payload.sourcePreset as { id?: unknown }).id, 256))) ||
      (payload.sourceRoute !== undefined &&
        payload.sourceRoute !== null &&
        !(
          typeof payload.sourceRoute === 'object' &&
          bounded((payload.sourceRoute as { provider?: unknown }).provider, 256) &&
          bounded((payload.sourceRoute as { model?: unknown }).model, 256)
        )) ||
      (payload.sourceAncestors !== undefined &&
        (!Array.isArray(payload.sourceAncestors) ||
          payload.sourceAncestors.length > MAX_FORK_ANCESTORS ||
          !payload.sourceAncestors.every(validLink))) ||
      !Array.isArray(payload.seed) ||
      payload.seed.length < payload.inheritedEventCount! ||
      payload.seed.length > 200_000
    )
      throw new NetworkError('invalid-request')
    if (
      payload.seed.some((event, index) => {
        if (typeof event !== 'object' || event === null || Array.isArray(event)) return true
        const record = event as Record<string, unknown>
        return record.seq !== index || typeof record.type !== 'string'
      })
    )
      throw new NetworkError('invalid-request')
    return payload as ForkImportPayload
  }

  private parseCategoryChoice(raw: unknown): ForkPullCategoryChoice {
    if (raw === undefined) return { mode: 'none' }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const value = raw as Record<string, unknown>
    if (value.mode === 'none') return { mode: 'none' }
    if (value.mode === 'existing' && typeof value.taskSetId === 'string' && value.taskSetId !== '') {
      return { mode: 'existing', taskSetId: value.taskSetId }
    }
    if (value.mode === 'create' && typeof value.name === 'string') {
      const name = value.name.trim()
      if (name === '' || name.length > TASK_SET_NAME_MAX || name.includes('\0')) {
        throw new NetworkError('invalid-request')
      }
      return { mode: 'create', name }
    }
    throw new NetworkError('invalid-request')
  }

  private parsePresetChoice(raw: unknown): ForkPullPresetChoice {
    if (raw === undefined) return { mode: 'source' }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const value = raw as Record<string, unknown>
    if (value.mode === 'source') return { mode: 'source' }
    if (value.mode === 'host-default') return { mode: 'host-default' }
    if (value.mode === 'set' && typeof value.id === 'string' && value.id !== '' && value.id.length <= 256) {
      return { mode: 'set', id: value.id }
    }
    throw new NetworkError('invalid-request')
  }

  /** Target-side peer RPC: resolve the same shared workspace locally and create a seeded DSH Session. */
  async importFork(
    raw: unknown,
    authenticatedPeerNodeId?: string,
    options?: ForkImportOptions,
  ): Promise<ForkImportResult> {
    const payload = this.parseForkImportPayload(raw)
    if (authenticatedPeerNodeId !== undefined && payload.sourceNode !== authenticatedPeerNodeId)
      throw new NetworkError('invalid-request')
    if (options !== undefined) {
      if (
        options.agentPreset !== undefined &&
        options.agentPreset !== null &&
        (typeof options.agentPreset !== 'string' || options.agentPreset.length > 256)
      ) {
        throw new NetworkError('invalid-request')
      }
      if (options.category !== undefined) this.parseCategoryChoice(options.category)
    }
    const key = forkImportKey(payload)
    const existing = this.forkImports.get(key)
    if (existing !== undefined) return { ...existing, alreadyExisted: true }
    const persisted = this.options.store.getForkImport(key)
    if (
      persisted !== undefined &&
      persisted.sourceNode === payload.sourceNode &&
      persisted.sourceSession === payload.sourceSession &&
      persisted.atSeq === payload.atSeq &&
      persisted.sharedId === payload.sharedId
    ) {
      const workspace = this.sharedWorkspaceEntry(payload.sharedId)
      const stillAttached = workspace?.sessionIds === undefined || workspace.sessionIds.includes(persisted.sessionId)
      if (stillAttached) {
        const result: ForkImportResult = {
          nodeId: persisted.nodeId,
          sessionId: persisted.sessionId,
          cwd: persisted.cwd,
          alreadyExisted: true,
        }
        this.forkImports.set(key, result)
        return result
      }
      try {
        await this.options.store.removeForkImport(key)
      } catch {
        // Best-effort cleanup; the stale record will be checked again next time.
      }
    }
    const inFlight = this.forkImporting.get(key)
    if (inFlight !== undefined) return inFlight
    if (this.disposed) throw new NetworkError('unavailable')
    const importing = this.createForkImport(payload, payload.seed, key, options)
    this.forkImporting.set(key, importing)
    try {
      return await importing
    } finally {
      if (this.forkImporting.get(key) === importing) this.forkImporting.delete(key)
    }
  }

  private async createForkImport(
    payload: ForkImportPayload,
    seed: unknown[],
    key: string,
    options?: ForkImportOptions,
  ): Promise<ForkImportResult> {
    const workspace = this.sharedWorkspaceEntry(payload.sharedId)
    const directory = workspace === undefined ? undefined : this.workspaceDirectory(workspace)
    const cwd = directory === undefined ? undefined : trimWorkspacePath(directory)
    if (cwd === undefined || workspace === undefined) throw new NetworkError('workspace-share-missing')
    try {
      const info = await stat(cwd)
      if (!info.isDirectory()) throw new Error('not a directory')
    } catch {
      throw new NetworkError('workspace-share-missing')
    }
    const holder = this.ctx as unknown as {
      get?: (name: string) => unknown
      agents?: ForkAgentsFace
      sessionData?: ForkSessionDataServiceFace
    }
    const lookup = (name: string): unknown => {
      try {
        return holder.get?.(name)
      } catch {
        return undefined
      }
    }
    const agents = (lookup('agents') ?? holder.agents) as ForkAgentsFace | undefined
    const sessionData = (lookup('sessionData') ?? holder.sessionData) as ForkSessionDataServiceFace | undefined
    if (typeof agents?.createFromData !== 'function' || typeof sessionData?.create !== 'function') {
      throw new NetworkError('unavailable')
    }
    const childId = SessionId(randomUUID())
    const requestedPreset = options?.agentPreset !== undefined ? options.agentPreset : payload.agentPreset
    let targetPreset =
      requestedPreset === undefined || requestedPreset === null || requestedPreset === '' ? undefined : requestedPreset
    const presets = this.presetRegistry()
    if (targetPreset !== undefined && typeof presets?.resolve === 'function') {
      try {
        const resolved = await presets.resolve(targetPreset)
        if (typeof resolved?.id !== 'string' || resolved.id === '') throw new Error('preset resolve returned no id')
        targetPreset = resolved.id
      } catch (error) {
        this.log(`network fork import could not resolve preset: ${errorMessageOf(error)}`)
        throw new NetworkError('unavailable')
      }
    }
    let handle: ForkAgentHandleFace
    let data: ForkSessionDataFace | undefined
    try {
      data = await sessionData.create(
        childId,
        {
          cwd,
          isSeeded: true,
          ...(targetPreset === undefined ? {} : { agentPreset: targetPreset }),
        },
        {
          inheritedEventCount: SessionLogOffset(payload.inheritedEventCount),
          seed: seed as SessionEvent[],
        },
      )
      handle = await agents.createFromData(data, {
        mode: 'create',
        setup: async (agentCtx) => {
          installModelSelection(agentCtx as Context)
          if (typeof presets?.mount === 'function') await presets.mount(agentCtx, targetPreset)
        },
      })
    } catch (error) {
      if (data?.close !== undefined) await data.close().catch(() => undefined)
      this.log(`network fork import could not create session: ${errorMessageOf(error)}`)
      throw new NetworkError('unavailable')
    }
    const sessionId = String(handle.agent.session.id ?? childId)
    const entity = this.workspaceRegistry()?.get?.(workspace.id)
    if (typeof entity?.attachSession === 'function') {
      try {
        await entity.attachSession(SessionId(sessionId))
      } catch (error) {
        await handle.dispose().catch(() => undefined)
        this.log(
          `network fork import could not attach session ${sessionId} to workspace ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`,
        )
        throw new NetworkError('unavailable')
      }
    }
    const result: ForkImportResult = { nodeId: this.identity.nodeId, sessionId, cwd }
    this.forkHandles.set(result.sessionId, handle)
    this.forkImports.set(key, result)
    if (this.forkImports.size > FORK_IMPORT_LIMIT) {
      const oldest = this.forkImports.keys().next().value
      if (oldest !== undefined) this.forkImports.delete(oldest)
    }
    try {
      await this.options.store.recordForkImport({
        sourceNode: payload.sourceNode,
        sourceSession: payload.sourceSession,
        atSeq: payload.atSeq,
        sharedId: payload.sharedId,
        nodeId: result.nodeId,
        sessionId: result.sessionId,
        cwd: result.cwd,
        createdAt: this.now(),
      })
    } catch (error) {
      this.log(`network fork import could not be persisted: ${errorMessageOf(error)}`)
    }
    const origin: ForkOriginRecord = {
      sessionId: result.sessionId,
      source: {
        nodeId: payload.sourceNode,
        nodeName: payload.sourceNodeName ?? payload.sourceNode,
        sessionId: payload.sourceSession,
        title: payload.sourceTitle ?? payload.sourceSession,
        atSeq: payload.atSeq,
      },
      ancestors: payload.sourceAncestors ?? [],
      sharedId: payload.sharedId,
      sourceCwd: payload.sourceCwd ?? null,
      targetCwd: cwd,
      sourceCategory: payload.sourceCategory?.name ?? null,
      sourcePreset: payload.sourcePreset?.id ?? payload.agentPreset ?? null,
      createdAt: this.now(),
      noticeInjected: false,
    }
    const originStore = this.options.store as Partial<NetworkStore>
    if (typeof originStore.recordForkOrigin === 'function') {
      try {
        await originStore.recordForkOrigin(origin)
      } catch (error) {
        this.log(`network fork origin could not be persisted: ${errorMessageOf(error)}`)
      }
    }
    void this.maybeInjectForkNotice(handle.agent)
    return result
  }

  private findForkOrigin(sessionId: string): ForkOriginRecord | null {
    const lookup = this.options.store as Partial<NetworkStore>
    if (typeof lookup.getForkOrigin !== 'function') return null
    try {
      return lookup.getForkOrigin(sessionId) ?? null
    } catch {
      return null
    }
  }

  forkOrigin(sessionId: string): ForkOriginRecord | null {
    return this.findForkOrigin(sessionId)
  }

  private recordOriginNoticeInjected(sessionId: string): void {
    this.forkNoticeQueued.delete(sessionId)
    const originStore = this.options.store as Partial<NetworkStore>
    if (typeof originStore.markForkOriginNotice !== 'function') return
    void originStore.markForkOriginNotice(sessionId, true).catch((error: unknown) => {
      this.log(`network fork notice marker could not be persisted: ${errorMessageOf(error)}`)
    })
  }

  private async maybeInjectForkNotice(agent: unknown): Promise<void> {
    const candidate = agent as {
      session?: { id?: unknown; readEvents?: () => Promise<readonly unknown[]> }
      inject?: (message: unknown) => void
    }
    const sessionId = typeof candidate.session?.id === 'string' ? candidate.session.id : undefined
    if (sessionId === undefined || typeof candidate.inject !== 'function') return
    const origin = this.findForkOrigin(sessionId)
    if (origin === null || origin.noticeInjected) return
    if (this.forkNoticeQueued.has(sessionId)) return
    this.forkNoticeQueued.add(sessionId)
    try {
      if (typeof candidate.session?.readEvents === 'function') {
        let events: readonly unknown[] | undefined
        try {
          events = await candidate.session.readEvents()
        } catch {
          events = undefined
        }
        if (Array.isArray(events) && events.some(isForkNoticeEvent)) {
          this.recordOriginNoticeInjected(sessionId)
          return
        }
      }
      candidate.inject(buildForkNotice(origin, { nodeId: this.identity.nodeId, nodeName: this.config.displayName }))
    } catch (error) {
      this.forkNoticeQueued.delete(sessionId)
      this.log(`network fork notice could not be injected: ${errorMessageOf(error)}`)
    }
  }

  private async applyForkCategory(
    workspaceId: string,
    sessionId: string,
    choice: ForkPullCategoryChoice,
  ): Promise<{ applied: boolean; id: string | null }> {
    if (choice.mode === 'none') return { applied: false, id: null }
    const bridge = this.organizationBridge()
    if (bridge === undefined) return { applied: false, id: null }
    try {
      if (choice.mode === 'existing') {
        const applied = await bridge.assignSession?.(workspaceId, sessionId, choice.taskSetId)
        return { applied: applied === true, id: applied === true ? choice.taskSetId : null }
      }
      const created = await bridge.createTaskSet?.(workspaceId, choice.name)
      if (created === undefined) return { applied: false, id: null }
      const applied = await bridge.assignSession?.(workspaceId, sessionId, created.id)
      return { applied: applied === true, id: applied === true ? created.id : created.id }
    } catch (error) {
      this.log(`network fork could not apply category: ${errorMessageOf(error)}`)
      return { applied: false, id: null }
    }
  }

  /** Fetch and validate the shared Session summary list from one peer. */
  private async fetchPeerSessionSummaries(
    peer: RuntimePeer,
    sharedId: string,
  ): Promise<{ sessions: NetworkRemoteSessionSummary[] } | { error: string }> {
    if (peer.status !== 'online') return { error: 'node-offline' }
    if (!peer.compatible) return { error: 'peer-incompatible' }
    if (!peer.capabilities.includes(SESSIONS_LIST_CAPABILITY)) return { error: 'peer-incompatible' }
    try {
      const response = await this.requestPeerRpc(peer.id, { method: 'sessions.list', sharedId }, 8000)
      if (!response.ok) return { error: response.error ?? 'unavailable' }
      const list = response.result as Partial<NetworkSharedSessionList> | undefined
      if (
        typeof list !== 'object' ||
        list === null ||
        list.schemaVersion !== NETWORK_SCHEMA_VERSION ||
        list.nodeId !== peer.id ||
        list.sharedId !== sharedId ||
        !Array.isArray(list.sessions)
      ) {
        return { error: 'unavailable' }
      }
      const sessions: NetworkRemoteSessionSummary[] = []
      for (const raw of list.sessions.slice(0, MAX_REMOTE_SESSIONS)) {
        if (typeof raw !== 'object' || raw === null) continue
        const row = raw as Partial<NetworkRemoteSessionSummary>
        if (
          typeof row.sessionId !== 'string' ||
          row.sessionId === '' ||
          typeof row.title !== 'string' ||
          typeof row.updatedAt !== 'number' ||
          typeof row.forkable !== 'boolean' ||
          (row.forkSeq !== null && (!Number.isSafeInteger(row.forkSeq) || row.forkSeq! < 0))
        ) {
          continue
        }
        const category =
          row.category &&
          typeof row.category === 'object' &&
          typeof row.category.id === 'string' &&
          typeof row.category.name === 'string'
            ? { id: row.category.id, name: row.category.name }
            : null
        const route =
          row.route &&
          typeof row.route === 'object' &&
          typeof row.route.provider === 'string' &&
          typeof row.route.model === 'string'
            ? { provider: row.route.provider, model: row.route.model }
            : null
        sessions.push({
          sessionId: row.sessionId,
          title: row.title,
          category,
          agentPreset: typeof row.agentPreset === 'string' && row.agentPreset !== '' ? row.agentPreset : null,
          route,
          updatedAt: row.updatedAt,
          forkable: row.forkable,
          forkSeq: row.forkSeq ?? null,
          ...(row.forkable ? {} : { reason: 'fork-no-completed-turn' as const }),
        })
      }
      return { sessions }
    } catch (error) {
      return { error: error instanceof NetworkError ? error.code : 'unavailable' }
    }
  }

  /** Peer nodes that share at least one workspace with this node, for the classified scope switcher. */
  async remoteScope(): Promise<NetworkRemoteScope> {
    const { config } = this.normalized()
    if (!config.enabled) return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: false, nodes: [] }
    const localSharedIds = new Set(this.sharedWorkspaces().map((entry) => entry.sharedId))
    const nodes: NetworkRemoteScopeNode[] = []
    for (const peer of this.runtimePeers()) {
      const sharedWorkspaceCount = new Set(
        peer.workspaces.map((entry) => entry.sharedId).filter((sharedId) => localSharedIds.has(sharedId)),
      ).size
      if (sharedWorkspaceCount === 0) continue
      nodes.push({
        id: peer.id,
        name: peer.name,
        status: peer.status,
        transport: peer.transport,
        compatible: peer.compatible,
        ...(peer.incompatibleReason === undefined ? {} : { reason: peer.incompatibleReason }),
        sharedWorkspaceCount,
      })
    }
    nodes.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: true, nodes }
  }

  /** Owner aggregate for one remote node: its shared workspaces, sessions and local fork mapping inputs. */
  async remoteNodeWorkspaces(nodeId: string): Promise<NetworkRemoteNodeWorkspaces> {
    if (typeof nodeId !== 'string' || !/^[0-9a-f]{16}$/.test(nodeId)) throw new NetworkError('invalid-request')
    const { config } = this.normalized()
    const peer = this.peer(nodeId)
    const node: NetworkRemoteNodeInfo = {
      id: peer.id,
      name: peer.name,
      status: peer.status,
      transport: peer.transport,
      compatible: peer.compatible,
      ...(peer.incompatibleReason === undefined ? {} : { reason: peer.incompatibleReason }),
    }
    const presets = await this.presetRoster()
    if (!config.enabled) {
      return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: false, node, presets, workspaces: [] }
    }
    const store = this.options.workspaceShares
    if (store === undefined) {
      return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: true, node, presets, workspaces: [] }
    }
    const matches: Array<{ workspace: WorkspaceRegistryEntry; sharedId: string; peerTitle?: string }> = []
    const seen = new Set<string>()
    for (const workspace of this.workspaceRows()) {
      const sharedId = store.sharedIdFor(workspace.id)
      if (sharedId === undefined || seen.has(sharedId)) continue
      if (this.workspaceDirectory(workspace) === undefined) continue
      seen.add(sharedId)
      const peerEntry = peer.workspaces.find((entry) => entry.sharedId === sharedId)
      if (peerEntry === undefined) continue
      matches.push({
        workspace,
        sharedId,
        ...(typeof peerEntry.title === 'string' && peerEntry.title.trim() !== ''
          ? { peerTitle: peerEntry.title.trim() }
          : {}),
      })
    }
    const workspaces = await Promise.all(
      matches.map(async ({ workspace, sharedId, peerTitle }): Promise<NetworkRemoteNodeWorkspace> => {
        const localTitle =
          typeof workspace.title === 'string' && workspace.title.trim() !== '' ? workspace.title.trim() : sharedId
        const base: NetworkRemoteNodeWorkspace = {
          workspaceId: workspace.id,
          sharedId,
          title: peerTitle ?? localTitle,
          categories: this.localCategories(workspace.id),
          sessions: [],
        }
        if (peer.status !== 'online') return { ...base, error: 'node-offline' }
        if (!peer.compatible) return { ...base, error: 'peer-incompatible' }
        const fetched = await this.fetchPeerSessionSummaries(peer, sharedId)
        return 'error' in fetched ? { ...base, error: fetched.error } : { ...base, sessions: fetched.sessions }
      }),
    )
    return { schemaVersion: NETWORK_SCHEMA_VERSION, enabled: true, node, presets, workspaces }
  }

  /** Owner aggregate: peers sharing this workspace, their Session summaries and local mapping inputs. */
  async remoteWorkspaceSessions(workspaceId: string): Promise<NetworkRemoteWorkspaceSessions> {
    const { config } = this.normalized()
    const registry = this.workspaceRegistry()
    let workspace: WorkspaceRegistryEntry | undefined
    try {
      workspace = registry?.get?.(workspaceId) ?? registry?.list().find((row) => row.id === workspaceId)
    } catch {
      workspace = undefined
    }
    if (workspace === undefined) throw new NetworkError('invalid-request')
    const sharedId = this.options.workspaceShares?.sharedIdFor(workspace.id) ?? null
    const categories = this.localCategories(workspace.id)
    const presets = await this.presetRoster()
    if (!config.enabled || sharedId === null) {
      return {
        schemaVersion: NETWORK_SCHEMA_VERSION,
        enabled: config.enabled,
        workspaceId,
        sharedId,
        nodes: [],
        categories,
        presets,
      }
    }
    const peers = this.runtimePeers().filter((peer) => peer.workspaces.some((entry) => entry.sharedId === sharedId))
    const nodes = await Promise.all(
      peers.map(async (peer): Promise<NetworkRemoteWorkspaceNode> => {
        const base: NetworkRemoteWorkspaceNode = {
          id: peer.id,
          name: peer.name,
          status: peer.status,
          transport: peer.transport,
          compatible: peer.compatible,
          ...(peer.incompatibleReason === undefined ? {} : { reason: peer.incompatibleReason }),
          sessions: [],
        }
        if (peer.status !== 'online') return base
        if (!peer.compatible) return base
        const fetched = await this.fetchPeerSessionSummaries(peer, sharedId)
        if ('error' in fetched) return { ...base, error: fetched.error }
        return { ...base, sessions: fetched.sessions }
      }),
    )
    nodes.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      enabled: config.enabled,
      workspaceId,
      sharedId,
      nodes,
      categories,
      presets,
    }
  }

  /** Pull a remote Session from a peer into this node's matching shared workspace. */
  async pullForkFromNode(request: ForkPullRequest): Promise<ForkPullResult> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    if (typeof request !== 'object' || request === null || Array.isArray(request))
      throw new NetworkError('invalid-request')
    const { workspaceId, sourceNode, sessionId, atSeq } = request
    if (
      typeof workspaceId !== 'string' ||
      workspaceId === '' ||
      typeof sourceNode !== 'string' ||
      sourceNode === '' ||
      typeof sessionId !== 'string' ||
      sessionId === '' ||
      (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0))
    )
      throw new NetworkError('invalid-request')
    if (sourceNode === this.identity.nodeId) throw new NetworkError('invalid-request')
    const registry = this.workspaceRegistry()
    const workspace = registry?.get?.(workspaceId) ?? registry?.list().find((row) => row.id === workspaceId)
    if (workspace === undefined) throw new NetworkError('invalid-request')
    const sharedId = this.options.workspaceShares?.sharedIdFor(workspace.id) ?? null
    if (sharedId === null) throw new NetworkError('workspace-share-missing')
    const peer = this.peer(sourceNode)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    if (!peer.capabilities.includes(FORK_EXPORT_CAPABILITY)) throw new NetworkError('peer-incompatible')
    if (!peer.workspaces.some((entry) => entry.sharedId === sharedId)) {
      throw new NetworkError('workspace-share-missing')
    }
    const presetChoice = this.parsePresetChoice((request as { preset?: unknown }).preset)
    const categoryChoice = this.parseCategoryChoice((request as { category?: unknown }).category)
    const roster = await this.presetRoster()
    let presetOverride: string | null | undefined
    if (presetChoice.mode === 'host-default') presetOverride = null
    else if (presetChoice.mode === 'set') presetOverride = this.validatePresetId(roster, presetChoice.id)
    else presetOverride = undefined

    let effectiveCategory: ForkPullCategoryChoice = categoryChoice
    if (categoryChoice.mode === 'existing' || categoryChoice.mode === 'create') {
      const snapshot = this.organizationBridge()?.snapshot(workspace.id)
      if (snapshot === undefined || !snapshot.classificationEnabled) {
        throw new NetworkError('category-unavailable')
      }
      if (categoryChoice.mode === 'existing') {
        if (!snapshot.taskSets.some((row) => row.id === categoryChoice.taskSetId)) {
          throw new NetworkError('category-unavailable')
        }
      } else {
        const key = categoryChoice.name.trim().toLowerCase()
        const match = snapshot.taskSets.find((row) => row.name.trim().toLowerCase() === key)
        if (match !== undefined) effectiveCategory = { mode: 'existing', taskSetId: match.id }
      }
    }

    let response: NetworkRpcResponse
    try {
      response = await this.requestPeerRpc(sourceNode, {
        method: 'fork.export',
        sharedId,
        sessionId,
        ...(atSeq === undefined ? {} : { atSeq }),
      })
    } catch (error) {
      if (error instanceof NetworkError) throw error
      throw new NetworkError('unavailable')
    }
    if (!response.ok) {
      if (response.error === 'fork-no-completed-turn') throw new NetworkError('fork-no-completed-turn')
      if (response.error === 'workspace-share-missing') throw new NetworkError('workspace-share-missing')
      if (response.error === 'invalid-request') throw new NetworkError('invalid-request')
      if (response.error === 'unavailable') throw new NetworkError('unavailable')
      throw new NetworkError('unavailable')
    }
    const payload = this.parseForkImportPayload(response.result)
    if (payload.sourceNode !== sourceNode || payload.sharedId !== sharedId) {
      throw new NetworkError('unavailable')
    }
    if (atSeq !== undefined && payload.atSeq !== atSeq) throw new NetworkError('unavailable')
    if (presetOverride === undefined) {
      if (payload.agentPreset === undefined || payload.agentPreset === '') presetOverride = null
      else presetOverride = this.validatePresetId(roster, payload.agentPreset)
    }
    const imported = await this.importFork(payload, sourceNode, {
      agentPreset: presetOverride,
      category: effectiveCategory,
    })
    const category = await this.applyForkCategory(workspace.id, imported.sessionId, effectiveCategory)
    const origin = this.findForkOrigin(imported.sessionId) ?? undefined
    this.notifyStateChanged(imported.sessionId)
    const result: ForkPullResult = {
      targetNode: this.identity.nodeId,
      targetSessionId: imported.sessionId,
      cwd: imported.cwd,
      atSeq: payload.atSeq,
      sourceNode: payload.sourceNode,
      sourceSessionId: payload.sourceSession,
      ...(origin === undefined ? {} : { origin }),
      ...(imported.alreadyExisted === true ? { alreadyExisted: true } : {}),
      categoryApplied: category.applied,
      categoryId: category.id,
      agentPreset: presetOverride !== undefined ? presetOverride : (payload.agentPreset ?? null),
    }
    return result
  }

  async releaseForkSession(sessionId: string): Promise<void> {
    this.forkNoticeQueued.delete(sessionId)
    const handle = this.forkHandles.get(sessionId)
    if (handle !== undefined) {
      this.forkHandles.delete(sessionId)
      await handle.dispose().catch(() => undefined)
    }
    for (const [key, result] of Array.from(this.forkImports)) {
      if (result.sessionId === sessionId) this.forkImports.delete(key)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const sessionId of Array.from(this.capabilityContexts.keys())) this.disposeCapabilityContext(sessionId)
    this.sessionCatalogs.clear()
    this.sessionCapabilityScopes.clear()
    this.selectionGenerations.clear()
    this.localCatalogSnapshots.clear()
    this.liveAgents.clear()
    this.offSessionDisposed?.()
    this.offSessionDisposed = undefined
    for (const stop of this.extraDisposers.splice(0).reverse()) stop()
    this.forkNoticeQueued.clear()
    this.offWorkspaceShares?.()
    this.offWorkspaceShares = undefined
    this.engine = undefined
    for (const pending of this.pendingCallerCalls.values()) pending.controller.abort()
    this.pendingCallerCalls.clear()
    this.peerPresetFingerprints.clear()
    this.sessionPresetCache.clear()
    this.localPresetAds = []
    const executor = this.scopedExecutor
    this.scopedExecutor = undefined
    if (executor !== undefined) await executor.close().catch(() => undefined)
    await Promise.allSettled(this.forkImporting.values())
    this.forkImporting.clear()
    this.forkImports.clear()
    const handles = [...this.forkHandles.values()]
    this.forkHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.dispose()))
  }

  private async scopedTools(scope: string): Promise<readonly CatalogToolShape[]> {
    const tools = this.ctx.tools as { getAll?: (scope?: object) => readonly CatalogToolShape[] } | undefined
    if (typeof tools?.getAll !== 'function') return []
    if (scope === 'default') return tools.getAll()
    await this.validateLocalScopedPreset(scope)
    const executor = this.scopedExecutor
    if (executor !== undefined) {
      try {
        return await executor.listTools(scope)
      } catch (error) {
        if (error instanceof ScopedToolError) {
          if (error.code === 'scoped-execution-unavailable' || error.code === 'unavailable') {
            // Fall back to a cold preset scope lease on hosts without ephemeral Agent creation.
          } else {
            throw new NetworkError('preset-unavailable')
          }
        } else {
          throw new NetworkError('preset-unavailable')
        }
      }
    }
    const holder = this.ctx as unknown as { get?: (name: string) => unknown }
    const presets = holder.get?.('agentPresets') as PresetScopeRegistryFace | undefined
    if (typeof presets?.acquireScope !== 'function') throw new NetworkError('preset-unavailable')
    let lease: PresetScopeLease
    try {
      lease = await presets.acquireScope(scope)
    } catch {
      throw new NetworkError('preset-unavailable')
    }
    try {
      return tools.getAll(lease.key)
    } catch {
      throw new NetworkError('preset-unavailable')
    } finally {
      try {
        const asyncDispose = (Symbol as unknown as { asyncDispose?: symbol }).asyncDispose
        const disposer =
          asyncDispose === undefined
            ? undefined
            : (lease as unknown as Record<symbol, (() => Promise<unknown>) | undefined>)[asyncDispose]
        if (typeof disposer === 'function') await disposer.call(lease)
      } catch {
        // Releasing a preset scope lease must not fail the catalog response.
      }
    }
  }

  /** On-demand catalog; never invoked by session lifecycle or presence refresh. */
  async toolCatalog(scope = 'default'): Promise<NodeToolCatalog> {
    if (!validToolScope(scope)) throw new NetworkError('invalid-request')
    const raw = await this.scopedTools(scope)
    const snapshot = this.localCatalogSnapshots.get(scope)
    if (snapshot !== undefined && sameToolSnapshot(snapshot.raw, raw)) return snapshot.catalog
    let rootToolNames: ReadonlySet<string> | undefined
    if (scope !== 'default') {
      const rootRaw = await this.scopedTools('default')
      rootToolNames = new Set(
        rootRaw
          .filter((tool) => typeof tool?.name === 'string' && tool.name !== '' && !isDevKitReservedToolName(tool.name))
          .map((tool) => tool.name),
      )
    }
    const seen = new Set<string>()
    const entries: NodeToolDescriptor[] = []
    for (const tool of raw) {
      if (typeof tool?.name !== 'string' || tool.name === '' || isDevKitReservedToolName(tool.name)) continue
      if (seen.has(tool.name)) continue
      seen.add(tool.name)
      entries.push(buildToolDescriptor(tool, scope, rootToolNames === undefined ? {} : { rootToolNames }))
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    const catalogVersion = createHash('sha256').update(catalogDigestInput(entries)).digest('hex')
    const generatedAt = this.now()
    const summary = summarizeToolCatalog(entries)
    const catalog: NodeToolCatalog = {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      nodeId: this.identity.nodeId,
      scope,
      catalogVersion,
      generatedAt,
      entries,
      summary,
    }
    if (this.localCatalogSnapshots.size >= SESSION_CACHE_LIMIT && !this.localCatalogSnapshots.has(scope)) {
      const oldest = this.localCatalogSnapshots.keys().next().value
      if (oldest !== undefined) this.localCatalogSnapshots.delete(oldest)
    }
    this.localCatalogSnapshots.set(scope, { raw, catalog })
    if (scope === 'default') {
      const nextSummary: NodeCatalogSummary = {
        version: catalogVersion,
        scope,
        toolCount: entries.length,
        tags: summary.tags,
        updatedAt: generatedAt,
      }
      const previous = this.localCatalogSummary
      this.localCatalogSummary = nextSummary
      if (previous?.version !== nextSummary.version || previous?.scope !== nextSummary.scope) {
        for (const key of Array.from(this.localCatalogSnapshots.keys())) {
          if (key !== 'default') this.localCatalogSnapshots.delete(key)
        }
        try {
          this.engine?.publishPresence()
        } catch {
          // Presence will pick up the summary on the next periodic publish.
        }
      }
    }
    return catalog
  }

  /** Cached summary only; presence refresh must not scan tools. */
  cachedLocalCatalogSummary(): NodeCatalogSummary | undefined {
    return this.localCatalogSummary
  }

  /**
   * Execute one resolved node tool through DSH's public tools.execute pipeline with
   * bounded JSON output, timeout and cancellation. Callers validate catalog eligibility.
   */
  private async executeToolPipeline(
    input: {
      callId: string
      toolName: string
      arguments: unknown
      timeoutMs: number
    },
    signal?: AbortSignal,
  ): Promise<PreparedRemoteToolOutcome> {
    if (signal?.aborted) throw new NetworkError('cancelled')
    const tools = this.ctx.tools as ProxyToolsFace | undefined
    if (typeof tools?.execute !== 'function') throw new NetworkError('unavailable')

    const controller = new AbortController()
    let timedOut = false
    let cancelled = false
    const onAbort = (): void => {
      cancelled = true
      controller.abort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, input.timeoutMs)
    timer.unref?.()
    try {
      const batch = await tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: input.callId as ToolCallId,
            name: input.toolName,
            arguments: JSON.stringify(input.arguments),
          },
        ],
        signal: controller.signal,
      })
      if (timedOut) throw new NetworkError('timeout')
      if (cancelled || signal?.aborted) throw new NetworkError('cancelled')
      const result = batch?.results?.[0]?.result
      if (result === undefined || typeof result !== 'object') throw new NetworkError('unavailable')
      if (result.isError === true) {
        return {
          outcome: {
            isError: true,
            error: {
              code: sanitizeToolErrorCode(result.error?.info?.code),
              message: sanitizeToolErrorMessage(result.error?.message),
            },
          },
          binary: [],
          blobs: [],
        }
      }
      if (result.isError !== false) throw new NetworkError('unavailable')
      const blocks = Array.isArray(result.content) ? result.content : []
      const value = result.value === undefined ? null : result.value
      try {
        return await prepareRemoteToolOutcome({ ctx: this.ctx, blocks, value, signal: controller.signal })
      } catch (error) {
        if (error instanceof ToolResultContentError) throw new NetworkError(error.code)
        throw error
      }
    } catch (error) {
      if (timedOut) throw new NetworkError('timeout')
      if (cancelled || signal?.aborted) throw new NetworkError('cancelled')
      if (error instanceof NetworkError) throw error
      if (error instanceof ToolResultContentError) throw new NetworkError(error.code)
      throw new NetworkError('unavailable')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private checkCallableEntry(entry: NodeToolDescriptor): void {
    if (entry.approval !== undefined && entry.approval !== 'none') throw new NetworkError('needs-approval')
    if (entry.availability === 'needs-auth') throw new NetworkError('needs-auth')
    if (entry.availability === 'needs-permission') throw new NetworkError('needs-permission')
    if (entry.availability !== 'ready') throw new NetworkError('unavailable')
  }

  private checkScopedCallableEntry(entry: NodeToolDescriptor): void {
    // Structured user questions are forwarded to the caller Session, but the separate
    // DSH approval waterfall is not bridged for scoped tools, so non-'none' stays rejected.
    if (entry.approval !== undefined && entry.approval !== 'none') throw new NetworkError('needs-approval')
    if (entry.availability === 'needs-auth') throw new NetworkError('needs-auth')
    if (entry.availability === 'needs-permission') throw new NetworkError('needs-permission')
    if (entry.availability !== 'ready') throw new NetworkError('unavailable')
  }

  /**
   * Execute one explicit remoteCallable proxy tool on its own node through DSH's public
   * tools.execute pipeline. Runs only in the root/default scope without an Agent context.
   */
  private async executeLocalProxyTool(
    request: NodeToolCallRequest,
    signal?: AbortSignal,
  ): Promise<PreparedRemoteToolOutcome> {
    const scope = request.scope ?? 'default'
    if (scope !== 'default') throw new NetworkError('not-remote-callable')
    const catalog = await this.toolCatalog(scope)
    const entry = catalog.entries.find((candidate) => candidate.name === request.toolName)
    if (entry === undefined) throw new NetworkError('tool-not-found')
    if (entry.execution !== 'proxy' || !entry.remoteCallable) throw new NetworkError('not-remote-callable')
    this.checkCallableEntry(entry)
    const timeoutMs = request.timeoutMs ?? PROXY_TIMEOUT_DEFAULT_MS
    if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
    return this.executeToolPipeline(
      {
        callId: request.callId,
        toolName: request.toolName,
        arguments: request.arguments,
        timeoutMs,
      },
      signal,
    )
  }

  private async executeLocalScopedTool(
    request: {
      callId: string
      toolName: string
      arguments: unknown
      scope: string
      timeoutMs: number
      callerSessionId?: unknown
      callerPresetId?: unknown
      sharedId?: unknown
    },
    authenticatedPeerNodeId?: string,
    signal?: AbortSignal,
  ): Promise<PreparedRemoteToolOutcome> {
    if (typeof request.callerPresetId !== 'string' || request.callerPresetId !== request.scope) {
      throw new NetworkError('preset-mismatch')
    }
    if (!validCallerSessionId(request.callerSessionId)) throw new NetworkError('invalid-request')
    await this.validateLocalScopedPreset(request.scope)
    let cwd: string | undefined
    if (request.sharedId !== undefined) {
      if (typeof request.sharedId !== 'string') throw new NetworkError('invalid-request')
      const normalized = normalizeSharedId(request.sharedId)
      if (normalized === undefined) throw new NetworkError('invalid-request')
      if (authenticatedPeerNodeId !== undefined && !this.peerSharesWorkspace(authenticatedPeerNodeId, normalized)) {
        throw new NetworkError('workspace-share-missing')
      }
      const resolved = this.resolveSharedWorkspace(normalized)
      if (resolved === undefined) throw new NetworkError('workspace-share-missing')
      cwd = resolved
    }
    const catalog = await this.toolCatalog(request.scope)
    const entry = catalog.entries.find((candidate) => candidate.name === request.toolName)
    if (entry === undefined) throw new NetworkError('tool-not-found')
    if (entry.execution !== 'scoped-proxy' || !entry.remoteCallable) throw new NetworkError('not-remote-callable')
    this.checkScopedCallableEntry(entry)
    if (signal?.aborted) throw new NetworkError('cancelled')
    const executor = this.scopedExecutor
    if (executor === undefined) throw new NetworkError('scoped-execution-unavailable')
    try {
      return await executor.executePrepared({
        callerNodeId: authenticatedPeerNodeId ?? this.identity.nodeId,
        callerSessionId: request.callerSessionId,
        scope: request.scope,
        ...(cwd === undefined ? {} : { cwd }),
        callId: request.callId,
        toolName: request.toolName,
        arguments: request.arguments,
        timeoutMs: request.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (error instanceof ScopedToolError) throw new NetworkError(error.code)
      if (error instanceof NetworkError) throw error
      throw new NetworkError('unavailable')
    }
  }

  private userQuestions(): UserQuestionsFace | undefined {
    const holder = this.ctx as unknown as { get?: (name: string) => unknown; userQuestions?: unknown }
    try {
      return (holder.get?.('userQuestions') ?? holder.userQuestions) as UserQuestionsFace | undefined
    } catch {
      return undefined
    }
  }

  private async forwardQuestionToCaller(
    callerNodeId: string,
    callId: string,
    questions: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      const response = await this.requestPeerRpc(
        callerNodeId,
        { method: 'interaction.ask', callId, questions },
        10 * 60_000,
        signal,
      )
      if (!response.ok) {
        throw new ScopedToolError(response.error === 'cancelled' ? 'cancelled' : 'needs-approval')
      }
      const result = response.result as { answer?: unknown } | undefined
      if (result === undefined || result.answer === undefined) throw new ScopedToolError('needs-approval')
      return result.answer
    } catch (error) {
      if (error instanceof ScopedToolError) throw error
      if (signal.aborted) throw new ScopedToolError('cancelled')
      if (error instanceof NetworkError && error.code === 'cancelled') throw new ScopedToolError('cancelled')
      throw new ScopedToolError('needs-approval')
    }
  }

  private async handleRemoteInteraction(
    peerNodeId: string | undefined,
    callId: string,
    rawQuestions: unknown,
    signal?: AbortSignal,
  ): Promise<NetworkRpcResponse> {
    if (peerNodeId === undefined) return { ok: false, error: 'needs-approval' }
    const pending = this.pendingCallerCalls.get(callerCallKey(peerNodeId, callId))
    if (pending === undefined || pending.targetNodeId !== peerNodeId || pending.agent === undefined) {
      return { ok: false, error: 'needs-approval' }
    }
    if (pending.signal.aborted || signal?.aborted === true) return { ok: false, error: 'cancelled' }
    const questions = normalizeRemoteQuestions(rawQuestions)
    if (questions === undefined) return { ok: false, error: 'invalid-request' }
    const service = this.userQuestions()
    if (typeof service?.ask !== 'function') return { ok: false, error: 'needs-approval' }
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    pending.signal.addEventListener('abort', abort, { once: true })
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const answer = await service.ask({ agent: pending.agent, questions, signal: controller.signal })
      return { ok: true, result: { answer } }
    } catch {
      return { ok: false, error: pending.signal.aborted || Boolean(signal?.aborted) ? 'cancelled' : 'needs-approval' }
    } finally {
      pending.signal.removeEventListener('abort', abort)
      signal?.removeEventListener('abort', abort)
    }
  }

  private resolveGatewayEntry(catalog: NodeToolCatalog, gateway: string, action: string): NodeToolDescriptor {
    const family = catalog.entries.filter((entry) => entry.execution === 'gateway' && entry.gateway === gateway)
    if (family.length === 0) throw new NetworkError('gateway-unknown')
    const matches = family.filter((entry) => (entry.gatewayAction ?? entry.name) === action)
    if (matches.length === 0) throw new NetworkError('gateway-action-unknown')
    if (matches.length > 1) throw new NetworkError('gateway-ambiguous')
    return matches[0]!
  }

  /**
   * Execute one explicitly declared gateway action on the local node. Gateway tools are
   * root/default-scope stable action entries; dispatch still uses the public tools
   * pipeline so the same result/error/size bounds apply as proxy calls.
   */
  private async executeLocalGatewayTool(
    request: {
      callId: string
      gateway: string
      action: string
      arguments: unknown
      scope?: string
      timeoutMs?: number
    },
    signal?: AbortSignal,
  ): Promise<PreparedRemoteToolOutcome> {
    const scope = request.scope ?? 'default'
    if (scope !== 'default') throw new NetworkError('not-remote-callable')
    const catalog = await this.toolCatalog(scope)
    const entry = this.resolveGatewayEntry(catalog, request.gateway, request.action)
    if (!entry.remoteCallable) throw new NetworkError('not-remote-callable')
    this.checkCallableEntry(entry)
    const timeoutMs = request.timeoutMs ?? PROXY_TIMEOUT_DEFAULT_MS
    if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
    return this.executeToolPipeline(
      {
        callId: request.callId,
        toolName: entry.name,
        arguments: request.arguments,
        timeoutMs,
      },
      signal,
    )
  }

  private requireRemoteNode(sessionId: string, nodeId?: string): string {
    const target = nodeId ?? this.sessionState(sessionId).activeNode
    if (typeof target !== 'string' || target === '') throw new NetworkError('invalid-request')
    if (target === this.identity.nodeId) throw new NetworkError('not-remote-callable')
    const snapshot = this.engine?.peers().find((candidate) => candidate.nodeId === target)
    if (snapshot !== undefined && (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')) {
      throw new NetworkError('peer-untrusted')
    }
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    const peer = this.peer(target)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    return target
  }

  private async settleCallOutcome(sessionId: string, callId: string, outcome: ToolAttributionOutcome): Promise<void> {
    try {
      const store = this.options.store as NetworkStore & {
        updateCallOutcome?: (id: string, value: ToolAttributionOutcome) => Promise<ToolAttribution | undefined>
      }
      if (typeof store.updateCallOutcome === 'function') await store.updateCallOutcome(callId, outcome)
    } catch (error) {
      this.log(`network call outcome could not be recorded: ${errorMessageOf(error)}`)
    }
    this.notifyStateChanged(sessionId)
  }

  private failureOutcome(code: unknown): ToolAttributionOutcome {
    if (code === 'cancelled') return 'cancelled'
    if (code === 'timeout') return 'timeout'
    return 'failed'
  }

  /**
   * Explicitly invoke one callable proxy/scoped-proxy tool on a peer node. Root tools use
   * the default scope; preset-scoped tools execute only when the Session's preset matches
   * (or drifts from) a preset advertised by the target node. Never falls back locally.
   */
  async callNodeTool(
    sessionId: string,
    input: {
      toolName: string
      arguments: unknown
      nodeId?: string
      /** Legacy compatibility only: callers cannot choose a target preset scope. */
      scope?: string
      timeoutMs?: number
      callId?: string
      signal?: AbortSignal
      /** Calling Session's live Agent, used only as the UI/approval answerer for forwarded questions. */
      agent?: unknown
    },
  ): Promise<NodeToolCallResult> {
    if (!this.config.enabled) throw new NetworkError('disabled')
    if (!validProxyToolName(input.toolName)) throw new NetworkError('invalid-request')
    if (input.scope !== undefined) {
      if (!validToolScope(input.scope)) throw new NetworkError('invalid-request')
      if (input.scope !== 'default') throw new NetworkError('not-remote-callable')
    }
    const timeoutMs = input.timeoutMs ?? PROXY_TIMEOUT_DEFAULT_MS
    if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
    if (typeof input.arguments !== 'object' || input.arguments === null || Array.isArray(input.arguments)) {
      throw new NetworkError('invalid-request')
    }
    const argsSize = jsonByteLength(input.arguments)
    if (argsSize === undefined || argsSize > PROXY_ARGUMENTS_MAX_BYTES) throw new NetworkError('invalid-request')
    const callId = input.callId ?? randomUUID()
    if (!validProxyCallId(callId)) throw new NetworkError('invalid-request')
    if (input.signal?.aborted) throw new NetworkError('cancelled')
    const target = this.requireRemoteNode(sessionId, input.nodeId)
    const match = await this.presetMatch(sessionId, target)
    const catalog = await this.nodeTools(sessionId, target)
    const scope = catalog.scope
    const entry = catalog.entries.find((candidate) => candidate.name === input.toolName)
    if (entry === undefined) {
      // With a missing/broken target preset the root catalog is still queryable,
      // but preset-scoped tools cannot be resolved there. Report that explicitly
      // instead of making the failure look like a typo in the tool name.
      if (match.localPresetId !== null && !presetStatusAllowsScopedTools(match.status)) {
        throw new NetworkError('preset-unavailable')
      }
      throw new NetworkError('tool-not-found')
    }
    if (entry.execution !== 'proxy' && entry.execution !== 'scoped-proxy') {
      throw new NetworkError('not-remote-callable')
    }
    if (!entry.remoteCallable) throw new NetworkError('not-remote-callable')
    const scoped = entry.execution === 'scoped-proxy'
    if (scoped) {
      if (scope === 'default') throw new NetworkError('not-remote-callable')
      if (!presetStatusAllowsScopedTools(match.status)) throw new NetworkError('not-remote-callable')
      this.checkScopedCallableEntry(entry)
    } else {
      this.checkCallableEntry(entry)
    }
    if (input.signal?.aborted) throw new NetworkError('cancelled')

    const pendingKey = callerCallKey(target, callId)
    if (this.pendingCallerCalls.has(pendingKey)) throw new NetworkError('invalid-request')
    const pendingController = new AbortController()
    const abortPending = (): void => pendingController.abort()
    input.signal?.addEventListener('abort', abortPending, { once: true })
    this.pendingCallerCalls.set(pendingKey, {
      agent: input.agent,
      signal: pendingController.signal,
      controller: pendingController,
      targetNodeId: target,
      sessionId,
    })
    try {
      await this.options.store.recordCall({
        callId,
        sessionId,
        nodeId: target,
        toolName: input.toolName,
        cwd: null,
        at: this.now(),
        catalogVersion: catalog.catalogVersion,
        execution: entry.execution,
        ...(scoped ? { scope, presetStatus: match.status } : {}),
        outcome: 'pending',
      })
      this.notifyStateChanged(sessionId)
      const sharedId = scoped ? this.sessionSharedId(sessionId) : null
      let payload: RpcResponsePayload
      try {
        payload = await this.requestPeerRpcRaw(
          target,
          {
            method: 'tools.execute',
            callId,
            toolName: input.toolName,
            arguments: input.arguments,
            scope: scoped ? scope : 'default',
            ...(scoped
              ? {
                  callerSessionId: sessionId,
                  callerPresetId: scope,
                  ...(sharedId === null ? {} : { sharedId }),
                }
              : {}),
            timeoutMs,
          },
          timeoutMs + 2_000,
          input.signal,
        )
      } catch (error) {
        const code = error instanceof NetworkError ? error.code : 'unavailable'
        await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
        throw error
      }
      const response = payload.response
      if (!response.ok) {
        const code =
          response.error !== undefined && isNodeToolCallErrorCode(response.error) ? response.error : 'unavailable'
        await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
        throw new NetworkError(code)
      }
      const outcome = parseNodeToolExecutionOutcome(response.result, response.binary)
      if (outcome === undefined) {
        await this.settleCallOutcome(sessionId, callId, 'failed')
        throw new NetworkError('unavailable')
      }
      let resolved: NodeToolResolvedOutcome
      try {
        resolved = await admitRemoteToolOutcome({
          ctx: this.ctx,
          outcome,
          binary: response.binary,
          blobs: payload.blobs,
          blobHashesVerified: payload.blobHashesVerified === true,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        const code = error instanceof ToolResultContentError ? error.code : 'unavailable'
        await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
        throw new NetworkError(code)
      }
      await this.settleCallOutcome(sessionId, callId, resolved.isError ? 'tool-error' : 'ok')
      return {
        nodeId: target,
        toolName: input.toolName,
        execution: entry.execution,
        catalogVersion: catalog.catalogVersion,
        ...(scoped ? { scope, presetStatus: match.status } : {}),
        ...resolved,
      }
    } finally {
      input.signal?.removeEventListener('abort', abortPending)
      if (this.pendingCallerCalls.get(pendingKey)?.signal === pendingController.signal) {
        this.pendingCallerCalls.delete(pendingKey)
      }
    }
  }

  /**
   * Explicitly invoke one action in a remote node gateway family. The node pre-declares
   * gateway tools through defineGatewayTool; failures use stable codes and never fall back locally.
   */
  async callNodeGateway(
    sessionId: string,
    input: {
      gateway: string
      action: string
      arguments: unknown
      nodeId?: string
      scope?: string
      timeoutMs?: number
      callId?: string
      signal?: AbortSignal
    },
  ): Promise<NodeGatewayCallResult> {
    if (!this.config.enabled) throw new NetworkError('disabled')
    if (!validGatewayName(input.gateway) || !validGatewayActionName(input.action)) {
      throw new NetworkError('invalid-request')
    }
    if (input.scope !== undefined) {
      if (!validToolScope(input.scope)) throw new NetworkError('invalid-request')
      if (input.scope !== 'default') throw new NetworkError('not-remote-callable')
    }
    const timeoutMs = input.timeoutMs ?? PROXY_TIMEOUT_DEFAULT_MS
    if (!validProxyTimeout(timeoutMs)) throw new NetworkError('invalid-request')
    if (typeof input.arguments !== 'object' || input.arguments === null || Array.isArray(input.arguments)) {
      throw new NetworkError('invalid-request')
    }
    const argsSize = jsonByteLength(input.arguments)
    if (argsSize === undefined || argsSize > PROXY_ARGUMENTS_MAX_BYTES) throw new NetworkError('invalid-request')
    const callId = input.callId ?? randomUUID()
    if (!validProxyCallId(callId)) throw new NetworkError('invalid-request')
    if (input.signal?.aborted) throw new NetworkError('cancelled')
    const target = this.requireRemoteNode(sessionId, input.nodeId)
    const scope = 'default'
    const catalog = await this.fetchNodeCatalog(sessionId, target, scope)
    const entry = this.resolveGatewayEntry(catalog, input.gateway, input.action)
    if (!entry.remoteCallable) throw new NetworkError('not-remote-callable')
    this.checkCallableEntry(entry)
    if (input.signal?.aborted) throw new NetworkError('cancelled')
    await this.options.store.recordCall({
      callId,
      sessionId,
      nodeId: target,
      toolName: entry.name,
      cwd: null,
      at: this.now(),
      catalogVersion: catalog.catalogVersion,
      execution: 'gateway',
      gateway: input.gateway,
      gatewayAction: input.action,
      outcome: 'pending',
    })
    this.notifyStateChanged(sessionId)
    let payload: RpcResponsePayload
    try {
      payload = await this.requestPeerRpcRaw(
        target,
        {
          method: 'tools.gateway',
          callId,
          gateway: input.gateway,
          action: input.action,
          arguments: input.arguments,
          scope,
          timeoutMs,
        },
        timeoutMs + 2_000,
        input.signal,
      )
    } catch (error) {
      const code = error instanceof NetworkError ? error.code : 'unavailable'
      await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
      throw error
    }
    const response = payload.response
    if (!response.ok) {
      const code =
        response.error !== undefined && isNodeToolCallErrorCode(response.error) ? response.error : 'unavailable'
      await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
      throw new NetworkError(code)
    }
    const outcome = parseNodeToolExecutionOutcome(response.result, response.binary)
    if (outcome === undefined) {
      await this.settleCallOutcome(sessionId, callId, 'failed')
      throw new NetworkError('unavailable')
    }
    let resolved: NodeToolResolvedOutcome
    try {
      resolved = await admitRemoteToolOutcome({
        ctx: this.ctx,
        outcome,
        binary: response.binary,
        blobs: payload.blobs,
        blobHashesVerified: payload.blobHashesVerified === true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch (error) {
      const code = error instanceof ToolResultContentError ? error.code : 'unavailable'
      await this.settleCallOutcome(sessionId, callId, this.failureOutcome(code))
      throw new NetworkError(code)
    }
    await this.settleCallOutcome(sessionId, callId, resolved.isError ? 'tool-error' : 'ok')
    return {
      nodeId: target,
      toolName: entry.name,
      execution: 'gateway',
      gateway: input.gateway,
      action: input.action,
      catalogVersion: catalog.catalogVersion,
      ...resolved,
    }
  }

  /** Resolve the caller Session's preset against a node and the target-side catalog scope. */
  private async resolveNodeScope(
    sessionId: string,
    target: string,
  ): Promise<{ scope: string; match: NetworkPresetMatchView }> {
    const local = await this.localSessionPreset(sessionId)
    if (target === this.identity.nodeId) {
      const match = this.presetMatchAgainst(local, this.localPresetAds)
      const scope = presetStatusAllowsScopedTools(match.status) && local !== null ? local.id : 'default'
      return { scope, match }
    }
    const peer = this.peer(target)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    const match = this.presetMatchAgainst(local, peer.presets)
    const scope = presetStatusAllowsScopedTools(match.status) && local !== null ? local.id : 'default'
    return { scope, match }
  }

  /** Fetch one node catalog for an explicit resolved scope, with Session cache/ifVersion. */
  private async fetchNodeCatalog(
    sessionId: string,
    target: string,
    resolvedScope: string,
    selectionGeneration?: number,
  ): Promise<NodeToolCatalog> {
    if (!validToolScope(resolvedScope)) throw new NetworkError('invalid-request')
    const snapshot = this.engine?.peers().find((candidate) => candidate.nodeId === target)
    if (snapshot !== undefined && (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')) {
      throw new NetworkError('peer-untrusted')
    }
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    if (target === this.identity.nodeId) return this.toolCatalog(resolvedScope)
    const peer = this.peer(target)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    const cached = this.getSessionCatalog(sessionId, target, resolvedScope)
    const request: NetworkRpcRequest = {
      method: 'tools.catalog',
      scope: resolvedScope,
      ...(cached === undefined ? {} : { ifVersion: cached.catalogVersion }),
    }
    const response = await this.requestPeerRpc(target, request)
    if (!response.ok) {
      if (response.error === 'preset-unavailable') throw new NetworkError('preset-unavailable')
      throw new NetworkError('unavailable')
    }
    const unchanged = parseNodeToolCatalogUnchanged(response.result, resolvedScope)
    if (unchanged !== undefined) {
      if (cached === undefined || cached.catalogVersion !== unchanged.catalogVersion) {
        throw new NetworkError('unavailable')
      }
      this.rememberSessionCatalog(sessionId, target, cached, true, selectionGeneration)
      return cached
    }
    const catalog = parseNodeToolCatalog(response.result, target, NETWORK_SCHEMA_VERSION, resolvedScope)
    if (catalog === undefined) throw new NetworkError('unavailable')
    this.rememberSessionCatalog(sessionId, target, catalog, true, selectionGeneration)
    return catalog
  }

  /** Query one online, compatible node's tool catalog using the Session's auto-matched preset scope. */
  async nodeTools(sessionId: string, nodeId?: string, selectionGeneration?: number): Promise<NodeToolCatalog> {
    const target = nodeId ?? this.sessionState(sessionId).activeNode
    if (typeof target !== 'string' || target === '') throw new NetworkError('invalid-request')
    const snapshot = this.engine?.peers().find((candidate) => candidate.nodeId === target)
    if (snapshot !== undefined && (snapshot.trustState === 'disabled' || snapshot.trustState === 'identity-mismatch')) {
      throw new NetworkError('peer-untrusted')
    }
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    const { scope } = await this.resolveNodeScope(sessionId, target)
    return this.fetchNodeCatalog(sessionId, target, scope, selectionGeneration)
  }

  /** Brief catalog + preset correspondence for model-facing dev_kit_node_tools. */
  async nodeToolBrief(
    sessionId: string,
    nodeId?: string,
    filter: ToolCatalogFilter = {},
  ): Promise<ReturnType<typeof briefToolCatalog>> {
    const target = nodeId ?? this.sessionState(sessionId).activeNode
    const catalog = await this.nodeTools(sessionId, target)
    const match = await this.presetMatch(sessionId, target)
    const brief = briefToolCatalog(catalog, filter)
    const warnings = match.status === 'drifted' ? ['preset-drift'] : undefined
    const presetHints: string[] = []
    if (match.status === 'drifted') {
      presetHints.push('preset-drift: target preset definition differs from the local preset; calls are still allowed.')
    } else if (match.status === 'missing') {
      presetHints.push('preset-missing: target lacks the Session preset; only root-scope tools are available.')
    } else if (match.status === 'broken') {
      presetHints.push('preset-broken: target Session preset failed to load; only root-scope tools are available.')
    }
    const hint = [brief.hint, ...presetHints]
      .filter((part): part is string => part !== undefined && part !== '')
      .join(' ')
    return {
      ...brief,
      ...(hint === '' ? {} : { hint }),
      preset: match,
      ...(warnings === undefined ? {} : { warnings }),
    }
  }

  /** Return the already-fetched catalog for a node/Session scope without another RPC. */
  cachedNodeTools(sessionId: string, nodeId?: string): NodeToolCatalog | undefined {
    const target = nodeId ?? this.sessionState(sessionId).activeNode
    if (typeof target !== 'string' || target === '') return undefined
    const scope = this.sessionCapabilityScopes.get(sessionId) ?? 'default'
    return this.getSessionCatalog(sessionId, target, scope)
  }

  private catalogCacheKey(nodeId: string, scope: string): string {
    return `${nodeId}\u0000${scope}`
  }

  private getSessionCatalog(sessionId: string, nodeId: string, scope: string): NodeToolCatalog | undefined {
    return this.sessionCatalogs.get(sessionId)?.get(this.catalogCacheKey(nodeId, scope))
  }

  private clearSessionCatalogs(sessionId: string): void {
    this.sessionCatalogs.delete(sessionId)
    this.sessionCapabilityScopes.delete(sessionId)
  }

  private rememberSessionCatalog(
    sessionId: string,
    target: string,
    catalog: NodeToolCatalog,
    isSessionScope: boolean,
    selectionGeneration?: number,
  ): void {
    if (selectionGeneration !== undefined && !this.isSelectionCurrent(sessionId, selectionGeneration)) return
    if (this.sessionState(sessionId).activeNode !== target) return
    let catalogs = this.sessionCatalogs.get(sessionId)
    if (catalogs === undefined) {
      if (this.sessionCatalogs.size >= SESSION_CACHE_LIMIT) {
        const oldest = this.sessionCatalogs.keys().next().value
        if (oldest !== undefined) this.clearSessionCatalogs(oldest)
      }
      catalogs = new Map()
      this.sessionCatalogs.set(sessionId, catalogs)
    }
    catalogs.set(this.catalogCacheKey(target, catalog.scope), catalog)
    if (isSessionScope) {
      this.sessionCapabilityScopes.set(sessionId, catalog.scope)
      this.ensureCapabilityContext(sessionId)
    }
  }

  private disposeCapabilityContext(sessionId: string): void {
    const current = this.capabilityContexts.get(sessionId)
    if (current === undefined) return
    this.capabilityContexts.delete(sessionId)
    try {
      current.dispose()
    } catch {
      // Agent teardown may have already unwound the scoped registration.
    }
  }

  private capabilityContextText(sessionId: string): string {
    const state = this.sessionState(sessionId)
    if (state.activeNode === this.identity.nodeId) return ''
    const node = this.nodes(sessionId).find((candidate) => candidate.id === state.activeNode)
    if (node === undefined) return ''
    const scope = this.sessionCapabilityScopes.get(sessionId) ?? 'default'
    const catalogForNode = this.getSessionCatalog(sessionId, node.id, scope)
    let catalogStatus: 'ready' | 'loading' | 'stale' = catalogForNode === undefined ? 'loading' : 'ready'
    if (
      catalogForNode !== undefined &&
      (node.status !== 'online' ||
        !node.compatible ||
        (node.toolCatalog !== undefined && node.toolCatalog.version !== catalogForNode.catalogVersion))
    ) {
      catalogStatus = 'stale'
    }
    const view = this.view(sessionId)
    return renderNodeCapabilityContext({
      nodeId: node.id,
      nodeName: node.name,
      transport: node.transport,
      compatible: node.compatible,
      status: node.status,
      workspaceLinked: view.workspaceLinked,
      ...(catalogForNode === undefined ? {} : { catalog: catalogForNode }),
      catalogStatus,
      presetMatch: node.preset,
    })
  }

  private ensureCapabilityContext(sessionId: string, providedAgent?: CapabilityAgentFace): void {
    const state = this.sessionState(sessionId)
    if (state.activeNode === this.identity.nodeId) {
      this.disposeCapabilityContext(sessionId)
      return
    }
    const agent = providedAgent ?? this.agentForSession(sessionId)
    if (agent === undefined) return
    const existing = this.capabilityContexts.get(sessionId)
    if (existing !== undefined) {
      if (existing.agent === undefined || existing.agent === agent) return
      this.disposeCapabilityContext(sessionId)
    }
    if (this.capabilityContexts.size >= SESSION_CACHE_LIMIT) {
      const oldest = this.capabilityContexts.keys().next().value
      if (oldest !== undefined) this.disposeCapabilityContext(oldest)
    }
    const prompt = agent.ctx?.systemPrompt
    if (typeof prompt?.context !== 'function') return
    try {
      const dispose = prompt.context({
        name: 'dev-kit:node-capability',
        order: 205,
        interpolate: false,
        text: () => this.capabilityContextText(sessionId),
      })
      this.capabilityContexts.set(sessionId, { dispose, agent })
    } catch {
      // Hosts without a scoped system-prompt service still expose the on-demand catalog.
    }
  }

  private agentForSession(sessionId: string): CapabilityAgentFace | undefined {
    const known = this.liveAgents.get(sessionId)
    if (known !== undefined) return known
    try {
      const holder = this.ctx as unknown as {
        get?: (name: string) => unknown
        agents?: { get?: (id: unknown) => unknown }
      }
      const agents = (holder.get?.('agents') ?? holder.agents) as { get?: (id: unknown) => unknown } | undefined
      const found = agents?.get?.(SessionId(sessionId)) as CapabilityAgentFace | undefined
      if (found !== undefined) this.liveAgents.set(sessionId, found)
      return found
    } catch {
      return undefined
    }
  }

  private async syncSelectionCapability(
    sessionId: string,
    previousNode: string,
    target: string,
    generation: number,
  ): Promise<void> {
    if (!this.isSelectionCurrent(sessionId, generation)) return
    if (target === this.identity.nodeId) {
      this.disposeCapabilityContext(sessionId)
      this.clearSessionCatalogs(sessionId)
      return
    }
    if (previousNode !== target) this.clearSessionCatalogs(sessionId)
    if (!this.isSelectionCurrent(sessionId, generation)) return
    this.ensureCapabilityContext(sessionId)
    try {
      await this.nodeTools(sessionId, target, generation)
    } catch {
      // The switch still succeeds; the capability block reports loading and dev_kit_node_tools can retry.
    }
  }

  linkedNodesFor(sharedId: string): Array<{ id: string; name: string }> {
    return this.runtimePeers()
      .filter(
        (peer) =>
          peer.status === 'online' &&
          peer.compatible &&
          peer.workspaces.some((workspace) => workspace.sharedId === sharedId),
      )
      .map((peer) => ({ id: peer.id, name: peer.name }))
  }

  workspaceShares(): readonly WorkspaceShareRecord[] {
    return this.options.workspaceShares?.list() ?? []
  }

  sharedIdOptions(): Array<{ sharedId: string; nodes: string[] }> {
    const bySharedId = new Map<string, string[]>()
    for (const peer of this.runtimePeers()) {
      if (peer.status !== 'online' || !peer.compatible) continue
      for (const workspace of peer.workspaces) {
        const nodes = bySharedId.get(workspace.sharedId) ?? []
        if (!nodes.includes(peer.name)) nodes.push(peer.name)
        bySharedId.set(workspace.sharedId, nodes)
      }
    }
    return [...bySharedId.entries()]
      .map(([sharedId, nodes]) => ({ sharedId, nodes: nodes.sort((left, right) => left.localeCompare(right)) }))
      .sort((left, right) => left.sharedId.localeCompare(right.sharedId))
  }

  sourceForks(sessionId: string): SourceForkRecord[] {
    try {
      return this.options.store.listSourceForks(sessionId)
    } catch {
      return []
    }
  }

  health(): NetworkHealth {
    const { config } = this.normalized()
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      ok: true,
      nodeId: this.identity.nodeId,
      displayName: config.displayName,
      workspaces: this.sharedWorkspaces(),
      presets: this.sharedPresetAds(),
      ...currentHandshake(this.pluginVersion),
    }
  }

  private directoryPeers(): NetworkDirectoryPeer[] {
    const engine = this.engine
    if (engine === undefined) return []
    const peers: NetworkDirectoryPeer[] = []
    for (const peer of engine.peers()) {
      if (peer.nodeId === this.identity.nodeId) continue
      if (!peer.online || !peer.compatible) continue
      if (peer.trustState === 'disabled' || peer.trustState === 'identity-mismatch') continue
      peers.push({
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        publicKeyHex: peer.publicKeyHex,
        online: true,
        path: peer.sessionStatus === 'open' ? peer.transport : 'none',
      })
    }
    return peers
  }

  directory(): NetworkDirectory {
    const { config } = this.normalized()
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      nodeId: this.identity.nodeId,
      displayName: config.displayName,
      peers: this.directoryPeers(),
      ...currentHandshake(this.pluginVersion),
    }
  }

  private gatewayDiagnostics(config: NetworkConfig): NetworkGatewayDiagnostics {
    const engine = this.engine
    const running = config.role === 'gateway' && engine?.gatewayRunning === true
    const advertise = this.advertiseInfo()
    const invite =
      running && config.networkId !== '' && config.joinKey !== ''
        ? formatInvite(advertise.url, config.networkId, config.joinKey)
        : null
    return {
      running,
      bindHost: config.gatewayBindHost,
      port: config.gatewayPort,
      url: running ? advertise.url : null,
      invite,
      lastError: config.role === 'gateway' ? (engine?.gatewayLastError ?? null) : null,
      members: running ? (engine?.gatewayMemberDiagnostics() ?? []) : [],
    }
  }

  private clientDiagnostics(config: NetworkConfig): NetworkClientDiagnostics {
    if (this.engine !== undefined) return this.engine.clientDiagnostics
    return {
      state: 'offline',
      gatewayUrl: config.role === 'member' && config.gatewayUrl !== '' ? config.gatewayUrl : null,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    }
  }

  private transportDiagnostics(): NetworkTransportDiagnostics {
    if (this.engine !== undefined) return this.engine.transportSnapshot()
    return { natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] }
  }

  diagnostics(): NetworkDiagnostics {
    const config = this.config
    const notes = this.baseNotes()
    const engine = this.engine
    let execHost: NetworkExecHostDiagnostics | undefined
    if (this.execDiagnosticsProvider !== undefined) {
      try {
        execHost = this.execDiagnosticsProvider()
      } catch {
        execHost = { available: false, registeredIds: [], lastError: 'diagnostics-failed', retryScheduled: false }
      }
    }
    const registered = new Set(execHost?.registeredIds ?? [])
    const rows: NetworkPeerDiagnostics[] = (engine?.peerDiagnostics() ?? []).map((row) => ({
      ...row,
      execRegistered: registered.has(row.nodeId),
    }))
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      generatedAt: this.now(),
      enabled: config.enabled,
      nodeId: this.identity.nodeId,
      displayName: config.displayName,
      description: config.description,
      role: config.role,
      networkId: config.networkId,
      notes,
      peers: rows,
      gateway: this.gatewayDiagnostics(config),
      client: this.clientDiagnostics(config),
      transport: this.transportDiagnostics(),
      ...(execHost === undefined ? {} : { execHost }),
    }
  }

  /** Owner-only gateway member administration. */
  async gatewayAction(
    action: 'approve' | 'pause' | 'revoke' | 'remove',
    nodeId: string,
  ): Promise<NetworkGatewayMemberDiagnostics[]> {
    if (this.engine === undefined) throw new NetworkError('unavailable')
    try {
      await this.engine.gatewayAction(action, nodeId)
    } catch (error) {
      const message = errorMessageOf(error)
      if (message === 'member-not-found' || message === 'cannot-change-self') {
        throw new NetworkError('invalid-request')
      }
      throw new NetworkError('unavailable')
    }
    this.notifyPeersChanged()
    return this.engine.gatewayMemberDiagnostics()
  }

  /** Owner-only preference: keep a trusted peer in or out of agent-driven automatic switching. */
  async setTrustAutoSwitch(nodeId: string, autoSwitch: boolean): Promise<void> {
    if (this.engine === undefined) throw new NetworkError('unavailable')
    let changed: boolean
    try {
      changed = await this.engine.setTrustAutoSwitch(nodeId, autoSwitch)
    } catch (error) {
      const message = errorMessageOf(error)
      if (message === 'identity-invalid' || message === 'peer-unknown') throw new NetworkError('invalid-request')
      throw new NetworkError('unavailable')
    }
    if (changed) this.notifyPeersChanged()
  }

  /** Owner-only TOFU re-pin/disable/enable for a peer. */
  async trustPeer(action: 'repin' | 'disable' | 'enable', nodeId: string): Promise<void> {
    if (this.engine === undefined) throw new NetworkError('unavailable')
    try {
      await this.engine.trustPeer(nodeId, action)
    } catch (error) {
      const message = errorMessageOf(error)
      if (message === 'identity-invalid' || message === 'peer-unknown') throw new NetworkError('invalid-request')
      throw new NetworkError('unavailable')
    }
    this.notifyPeersChanged()
  }

  enginePeerSnapshot(nodeId: string): EnginePeerSnapshot | undefined {
    return this.engine?.peers().find((peer) => peer.nodeId === nodeId)
  }

  peerPublicKeyFingerprint(nodeId: string): string {
    const snapshot = this.enginePeerSnapshot(nodeId)
    return snapshot === undefined ? '' : fingerprint(snapshot.publicKeyHex)
  }
}
