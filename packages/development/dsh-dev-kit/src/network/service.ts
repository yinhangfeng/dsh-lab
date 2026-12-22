import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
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
import type { NetworkStore } from './store.js'
import { NETWORK_PLUGIN_VERSION } from './version.js'
import type { WorkspaceShareProvider } from './workspace-shares.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  NETWORK_SCHEMA_VERSION,
  forkImportKey,
  type ForkImportPayload,
  type ForkImportResult,
  type ForkResult,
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
  type NetworkRpcRequest,
  type NetworkRpcResponse,
  type NetworkSessionState,
  type NetworkSessionView,
  type NetworkSharedWorkspace,
  type NetworkTransportDiagnostics,
  type PeerTrustState,
  type SourceForkRecord,
  type ToolAttribution,
  type WorkspaceShareRecord,
} from './types.js'

export class NetworkError extends Error {
  constructor(
    readonly code: NetworkNote | 'invalid-request' | 'unavailable' | 'fork-no-completed-turn',
    message = code,
  ) {
    super(message)
  }
}

/** Minimal workspace registry face used by the network service. */
export interface WorkspaceRegistryEntry {
  readonly id: string
  readonly path: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
  /** Account a newly created Session to this workspace (DSH Workspace entity method). */
  attachSession?(sessionId: SessionId): Promise<void>
}

export interface WorkspaceRegistryFace {
  list(): readonly WorkspaceRegistryEntry[]
  get?(id: string): WorkspaceRegistryEntry | undefined
}

/** Runtime peer row used by the selector, native execution bridge and fork flow. */
export interface RuntimePeer {
  readonly id: string
  readonly name: string
  readonly status: NetworkNodeStatus
  readonly transport: NetworkNodeTransport
  readonly workspaces: readonly NetworkSharedWorkspace[]
  readonly known: boolean
  readonly protocolVersion: number
  readonly pluginVersion: string
  readonly capabilities: readonly string[]
  readonly compatible: boolean
  readonly incompatibleReason?: string
  readonly rttMs?: number | null
  readonly trustState?: PeerTrustState
}

export interface NetworkServiceOptions {
  readConfig: () => NetworkConfig | undefined
  store: NetworkStore
  identity: IdentityKeyPair
  pluginVersion?: string
  workspaceShares?: WorkspaceShareProvider | undefined
  now?: () => number
  hostname?: () => string
  advertiseDeps?: AdvertiseDeps
  log?: (message: string) => void
}

/** Upper bound of remembered fork imports (idempotency records). */
const FORK_IMPORT_LIMIT = 256
const FORK_IMPORT_CAPABILITY = 'fork.import'
const CONTROL_TOOLS = new Set(['switch_machine', 'fork_session', 'dev_kit_network_state'])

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

export class NetworkService {
  private engine: PeerEngine | undefined
  private execDiagnosticsProvider: (() => NetworkExecHostDiagnostics) | undefined
  private readonly peerListeners = new Set<() => void>()
  private readonly stateListeners = new Set<(sessionId?: string) => void>()
  private offWorkspaceShares: (() => void) | undefined
  private forkHandles = new Map<string, { dispose(): Promise<void> }>()
  private forkImports = new Map<string, ForkImportResult>()
  /** In-flight imports keyed by the same idempotency key as `forkImports`, so concurrent retries share one Session. */
  private readonly forkImporting = new Map<string, Promise<ForkImportResult>>()
  private disposed = false
  private offSessionDisposed: (() => void) | undefined
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly pluginVersion: string
  private readonly identity: IdentityKeyPair
  private advertiseState: AdvertiseInfo
  private advertiseKey = ''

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
          if (id !== undefined) void this.releaseForkSession(String(id))
        })
        if (typeof handle === 'function') this.offSessionDisposed = handle as () => void
      } catch {
        // A host without session events still releases fork handles on module unload.
      }
    }
    const shares = options.workspaceShares
    if (shares !== undefined) {
      this.offWorkspaceShares = shares.subscribe(() => {
        this.notifyStateChanged()
        this.engine?.publishPresence()
      })
    }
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
        const changed = this.advertiseKey !== key || this.advertiseState.url !== info.url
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

  /** Called by the engine whenever peer presence/path/session state changes. */
  notifyPeersChanged(): void {
    for (const listener of [...this.peerListeners]) {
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
    for (const listener of [...this.stateListeners]) {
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
      const known = presence !== null
      const compatible = known ? snapshot.compatible : false
      const reason = known ? snapshot.incompatibleReason : (snapshot.incompatibleReason ?? 'handshake-missing')
      rows.push({
        id: snapshot.nodeId,
        name: snapshot.displayName,
        status: !ready ? 'unconfigured' : snapshot.online ? 'online' : 'offline',
        transport: snapshot.sessionStatus === 'open' ? snapshot.transport : 'none',
        workspaces,
        known,
        protocolVersion: presence?.protocolVersion ?? 0,
        pluginVersion: presence?.pluginVersion ?? 'unknown',
        capabilities: presence ? [...presence.capabilities] : [],
        compatible,
        ...(reason === undefined ? {} : { incompatibleReason: reason }),
        rttMs: snapshot.rttMs,
        trustState: snapshot.trustState,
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
    const lexical = rows.find((workspace) => sameWorkspacePath(workspace.path, cwd))
    if (lexical !== undefined) return lexical
    const resolvedCwd = realWorkspacePath(cwd)
    return rows.find((workspace) => sameWorkspacePath(realWorkspacePath(workspace.path), resolvedCwd))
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
      (workspace) => store.sharedIdFor(workspace.id) === sharedId && isAbsoluteWorkspacePath(workspace.path),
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
      if (sharedId === undefined || seen.has(sharedId) || !isAbsoluteWorkspacePath(workspace.path)) continue
      seen.add(sharedId)
      shared.push({
        sharedId,
        path: trimWorkspacePath(workspace.path),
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

  nodes(sessionId: string | undefined): NetworkNodeView[] {
    const { config } = this.normalized()
    const localCwd = sessionId === undefined ? null : this.localCwd(sessionId)
    const sharedId = sessionId === undefined ? null : this.sessionSharedId(sessionId)
    const rows: NetworkNodeView[] = [
      {
        id: this.identity.nodeId,
        name: config.displayName,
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
      },
    ]
    for (const peer of this.runtimePeers()) {
      const matched =
        sharedId === null ? undefined : peer.workspaces.find((workspace) => workspace.sharedId === sharedId)
      rows.push({
        id: peer.id,
        name: peer.name,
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
        if (activePeer.status === 'offline' || activePeer.status === 'unconfigured') notes.push('node-offline')
        if (!activePeer.compatible) notes.push('peer-incompatible')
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
      localWorkspaceId: localWorkspace?.id ?? null,
      sharedId,
      targetCwd,
      workspaceLinked: targetCwd !== null,
      nodes: this.nodes(sessionId),
      notes: [...new Set(notes)],
    }
  }

  async setSelection(
    sessionId: string,
    input: { mode: NetworkMode; activeNode?: string | undefined },
  ): Promise<NetworkSessionView> {
    const { config } = this.normalized()
    if (input.mode !== 'fixed' && input.mode !== 'auto') throw new NetworkError('invalid-request')
    const current = this.sessionState(sessionId)
    const target = input.activeNode ?? (input.mode === 'auto' ? current.activeNode : undefined)
    if (target === undefined) throw new NetworkError('invalid-request')
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    if (target !== this.identity.nodeId) {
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
    await this.options.store.setSession(sessionId, { mode: input.mode, activeNode: target, updatedAt: this.now() })
    this.notifyStateChanged(sessionId)
    return this.view(sessionId)
  }

  /** Model-facing switch. It is unlocked only while the Session is in automatic mode. */
  async switchByAgent(sessionId: string, target: string): Promise<NetworkSessionView> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    const current = this.sessionState(sessionId)
    if (current.mode === 'fixed') throw new NetworkError('fixed-node')
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    if (target !== this.identity.nodeId) {
      const peer = this.runtimePeers().find((node) => node.id === target)
      if (peer === undefined) throw new NetworkError('node-unknown')
      if (peer.status === 'offline' || peer.status === 'unconfigured') throw new NetworkError('node-offline')
      if (!peer.compatible) throw new NetworkError('peer-incompatible')
    }
    if (current.activeNode === target) return this.view(sessionId)
    await this.options.store.setSession(sessionId, { mode: current.mode, activeNode: target, updatedAt: this.now() })
    this.notifyStateChanged(sessionId)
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

  private async requestPeerRpc(
    nodeId: string,
    body: NetworkRpcRequest,
    timeoutMs = 30_000,
  ): Promise<NetworkRpcResponse> {
    if (this.engine === undefined) throw new NetworkError('unavailable')
    let raw: unknown
    try {
      raw = await this.engine.requestRpc(nodeId, body, timeoutMs)
    } catch (error) {
      const message = errorMessageOf(error)
      if (message === 'node-offline') throw new NetworkError('node-offline')
      if (message === 'identity-mismatch' || message === 'peer-identity-mismatch') {
        throw new NetworkError('peer-untrusted')
      }
      throw new NetworkError('unavailable')
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('unavailable')
    const value = raw as Partial<NetworkRpcResponse>
    if (typeof value.ok !== 'boolean') throw new NetworkError('unavailable')
    if (!value.ok && (value.error === 'invalid-request' || value.error === 'unavailable')) {
      throw new NetworkError(value.error)
    }
    return {
      ok: value.ok,
      ...(value.result === undefined ? {} : { result: value.result }),
      ...(typeof value.error === 'string' ? { error: value.error } : {}),
    }
  }

  /** Handle one peer RPC stream: read JSON request, run locally, write one JSON response. */
  handleRpcStream(peerNodeId: string, stream: PeerStream): boolean {
    void (async () => {
      try {
        const data = await stream.collect({ maxBytes: 32 * 1024 * 1024, timeoutMs: 30_000 })
        let request: unknown
        try {
          request = JSON.parse(data.toString('utf8')) as unknown
        } catch {
          throw new NetworkError('invalid-request')
        }
        const response = await this.handleRpcRequest(request, peerNodeId)
        if (!stream.isClosed) {
          stream.write(JSON.stringify(response))
          stream.end()
        }
      } catch (error) {
        const response: NetworkRpcResponse = {
          ok: false,
          error: error instanceof NetworkError ? error.code : 'unavailable',
        }
        if (!stream.isClosed) {
          try {
            stream.write(JSON.stringify(response))
            stream.end()
          } catch {
            // Peer may have disconnected.
          }
        }
      }
    })()
    return true
  }

  async handleRpcRequest(raw: unknown, authenticatedPeerNodeId?: string): Promise<NetworkRpcResponse> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, error: 'invalid-request' }
    }
    const request = raw as Record<string, unknown>
    try {
      switch (request.method) {
        case 'ping':
          return { ok: true, result: this.health() }
        case 'tools.catalog':
          return { ok: true, result: this.toolCatalog() }
        case 'tools.execute':
          if (typeof request.toolName !== 'string' || request.toolName === '') {
            throw new NetworkError('invalid-request')
          }
          return { ok: false, error: 'not-implemented' }
        case 'fork.import': {
          const result = await this.importFork(request.payload, authenticatedPeerNodeId)
          return { ok: true, result }
        }
        default:
          throw new NetworkError('invalid-request')
      }
    } catch (error) {
      return { ok: false, error: error instanceof NetworkError ? error.code : 'unavailable' }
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
    const query = (
      this.ctx as unknown as {
        sessionQuery?: {
          readSession(id: SessionId): Promise<{ events: SessionEvent[]; session?: { agentPreset?: string } }>
        }
      }
    ).sessionQuery
    if (!query) throw new NetworkError('unavailable')
    const source = await query.readSession(SessionId(sessionId))
    const at = this.forkBoundary(source.events, atSeq)
    const seed = buildForkSeed(source.events, SessionSeq(at))
    const agentPreset = source.session?.agentPreset
    const payload: ForkImportPayload = {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      atSeq: at,
      inheritedEventCount: at + 1,
      sourceNode: this.identity.nodeId,
      sourceSession: sessionId,
      sharedId,
      ...(typeof agentPreset === 'string' && agentPreset !== '' ? { agentPreset } : {}),
      seed,
    }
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

  /** Target-side peer RPC: resolve the same shared workspace locally and create a seeded DSH Session. */
  async importFork(raw: unknown, authenticatedPeerNodeId?: string): Promise<ForkImportResult> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const payload = raw as Partial<ForkImportPayload> & { targetCwd?: unknown }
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
      !Array.isArray(payload.seed) ||
      payload.seed.length < payload.inheritedEventCount! ||
      payload.seed.length > 200_000
    )
      throw new NetworkError('invalid-request')
    if (authenticatedPeerNodeId !== undefined && payload.sourceNode !== authenticatedPeerNodeId)
      throw new NetworkError('invalid-request')
    const seed = payload.seed as unknown[]
    if (
      seed.some((event, index) => {
        if (typeof event !== 'object' || event === null || Array.isArray(event)) return true
        const record = event as Record<string, unknown>
        return record.seq !== index || typeof record.type !== 'string'
      })
    )
      throw new NetworkError('invalid-request')
    const key = forkImportKey(payload as Pick<ForkImportPayload, 'sourceNode' | 'sourceSession' | 'atSeq'>)
    const existing = this.forkImports.get(key)
    if (existing !== undefined) return existing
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
    const importing = this.createForkImport(payload, seed, key)
    this.forkImporting.set(key, importing)
    try {
      return await importing
    } finally {
      if (this.forkImporting.get(key) === importing) this.forkImporting.delete(key)
    }
  }

  private async createForkImport(
    payload: Partial<ForkImportPayload>,
    seed: unknown[],
    key: string,
  ): Promise<ForkImportResult> {
    const workspace = this.sharedWorkspaceEntry(payload.sharedId!)
    const cwd = workspace === undefined ? undefined : trimWorkspacePath(workspace.path)
    if (cwd === undefined || workspace === undefined) throw new NetworkError('workspace-share-missing')
    try {
      const info = await stat(cwd)
      if (!info.isDirectory()) throw new Error('not a directory')
    } catch {
      throw new NetworkError('workspace-share-missing')
    }
    const agents = (
      this.ctx as unknown as {
        agents?: {
          create(options: {
            sessionId: SessionId
            meta: { cwd: string; isSeeded: boolean }
            inheritedEventCount: SessionLogOffset
            seed: readonly SessionEvent[]
          }): Promise<{ agent: { session: { id: SessionId } }; dispose(): Promise<void> }>
        }
      }
    ).agents
    if (!agents) throw new NetworkError('unavailable')
    const childId = SessionId(randomUUID())
    let handle: { agent: { session: { id: SessionId } }; dispose(): Promise<void> }
    try {
      handle = await agents.create({
        sessionId: childId,
        meta: {
          cwd,
          isSeeded: true,
          ...(payload.agentPreset === undefined || payload.agentPreset === ''
            ? {}
            : { agentPreset: payload.agentPreset }),
        },
        inheritedEventCount: SessionLogOffset(payload.inheritedEventCount!),
        seed: seed as SessionEvent[],
      })
    } catch (error) {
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
        sourceNode: payload.sourceNode!,
        sourceSession: payload.sourceSession!,
        atSeq: payload.atSeq!,
        sharedId: payload.sharedId!,
        nodeId: result.nodeId,
        sessionId: result.sessionId,
        cwd: result.cwd,
        createdAt: this.now(),
      })
    } catch (error) {
      this.log(`network fork import could not be persisted: ${errorMessageOf(error)}`)
    }
    return result
  }

  async releaseForkSession(sessionId: string): Promise<void> {
    const handle = this.forkHandles.get(sessionId)
    if (handle !== undefined) {
      this.forkHandles.delete(sessionId)
      await handle.dispose().catch(() => undefined)
    }
    for (const [key, result] of [...this.forkImports]) {
      if (result.sessionId === sessionId) this.forkImports.delete(key)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.offSessionDisposed?.()
    this.offSessionDisposed = undefined
    this.offWorkspaceShares?.()
    this.offWorkspaceShares = undefined
    this.engine = undefined
    await Promise.allSettled([...this.forkImporting.values()])
    this.forkImports.clear()
    const handles = [...this.forkHandles.values()]
    this.forkHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.dispose()))
  }

  toolCatalog(): Array<{ name: string; description: string; parameters: unknown }> {
    const tools =
      (
        this.ctx.tools as { getAll?: () => readonly { name: string; description: string; parameters: unknown }[] }
      )?.getAll?.() ?? []
    return tools
      .filter((tool) => !CONTROL_TOOLS.has(tool.name))
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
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
