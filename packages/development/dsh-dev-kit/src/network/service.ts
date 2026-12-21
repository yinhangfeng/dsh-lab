import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  isAbsoluteWorkspacePath,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  normalizeSharedId,
  trimWorkspacePath,
  NODE_ID_PATTERN,
  type NormalizedNetworkConfig,
} from './config.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RPC_ROUTE,
  forkImportKey,
  type NetworkConfig,
  type NetworkDirectory,
  type NetworkHealth,
  type NetworkSharedWorkspace,
} from './types.js'
import type { NetworkStore } from './store.js'
import type { WorkspaceShareProvider } from './workspace-shares.js'
import type {
  ForkImportPayload,
  ForkImportResult,
  ForkResult,
  NetworkMode,
  NetworkNodeStatus,
  NetworkNodeView,
  NetworkNote,
  NetworkPeerConfig,
  NetworkRpcResponse,
  NetworkSessionState,
  NetworkSessionView,
  ToolAttribution,
  WorkspaceShareRecord,
} from './types.js'

export class NetworkError extends Error {
  constructor(
    readonly code: NetworkNote | 'invalid-request' | 'unavailable',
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
  readonly url: string
  readonly id: string
  readonly name: string
  readonly status: NetworkNodeStatus
  readonly workspaces: readonly NetworkSharedWorkspace[]
  readonly known: boolean
}

export interface NetworkServiceOptions {
  readConfig: () => NetworkConfig | undefined
  store: NetworkStore
  workspaceShares?: WorkspaceShareProvider | undefined
  fetch?: typeof fetch
  now?: () => number
  probeTimeoutMs?: number
  log?: (message: string) => void
}

/** Consecutive failed probes after which a peer's stale health snapshot is dropped. */
export const OFFLINE_FORGET_THRESHOLD = 3

/** Upper bound of remembered fork imports (idempotency records). */
const FORK_IMPORT_LIMIT = 256

function sameWorkspacePath(left: string, right: string): boolean {
  const a = trimWorkspacePath(left)
  const b = trimWorkspacePath(right)
  return a === b
}

function displayNameForUrl(url: string): string {
  return url
}

export class NetworkService {
  private probes = new Map<string, NetworkNodeStatus>()
  private healths = new Map<string, NetworkHealth>()
  private failures = new Map<string, number>()
  private duplicatePeerUrls = new Set<string>()
  private discovered = new Map<string, NetworkPeerConfig>()
  private readonly peerListeners = new Set<() => void>()
  private forkHandles = new Map<string, { dispose(): Promise<void> }>()
  private forkImports = new Map<string, ForkImportResult>()
  /** In-flight imports keyed by the same idempotency key as `forkImports`, so concurrent retries share one Session. */
  private readonly forkImporting = new Map<string, Promise<ForkImportResult>>()
  private disposed = false
  private refreshing: Promise<NetworkNodeView[]> | undefined
  private offSessionDisposed: (() => void) | undefined
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly log: (message: string) => void

  constructor(
    private readonly ctx: Context,
    private readonly options: NetworkServiceOptions,
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.probeTimeoutMs ?? 800
    this.log = options.log ?? (() => undefined)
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
  }

  normalized(): NormalizedNetworkConfig {
    return normalizeNetworkConfig(this.options.readConfig())
  }

  get config(): NetworkConfig {
    return this.normalized().config
  }

  get localNodeId(): string {
    return this.config.nodeId
  }

  private baseNotes(): NetworkNote[] {
    const notes = this.normalized().notes
    if (this.duplicatePeerUrls.size > 0) notes.push('peer-invalid')
    return [...new Set(notes)]
  }

  /** Peer URLs from explicit configuration plus nodes discovered through the optional hub. */
  peerList(): NetworkPeerConfig[] {
    const { config } = this.normalized()
    const seen = new Set<string>()
    const peers: NetworkPeerConfig[] = []
    const add = (peer: NetworkPeerConfig): void => {
      if (seen.has(peer.url) || peer.url === config.advertiseUrl) return
      seen.add(peer.url)
      peers.push(peer)
    }
    for (const peer of config.peers) add(peer)
    for (const peer of this.discovered.values()) add(peer)
    return peers
  }

  private peerSignature(): string {
    return this.runtimePeers()
      .map((peer) => `${peer.url}\u0000${peer.id}\u0000${peer.name}\u0000${peer.status}`)
      .join('\u0001')
  }

  /** Notify the execution bridge when the reachable/self-identified peer set changes. */
  onPeersChanged(listener: () => void): () => void {
    this.peerListeners.add(listener)
    return () => this.peerListeners.delete(listener)
  }

  private notifyPeersChanged(): void {
    for (const listener of this.peerListeners) {
      try {
        listener()
      } catch {
        // A listener failure must not break health probing.
      }
    }
  }

  private async discoverHub(config: NetworkConfig, signal?: AbortSignal): Promise<void> {
    if (config.hubUrl === '') {
      this.discovered.clear()
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) return
      const response = await this.fetchImpl(`${config.hubUrl}${NETWORK_DIRECTORY_ROUTE}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        this.log(`network hub directory request failed: ${config.hubUrl} (HTTP ${response.status})`)
        return
      }
      const raw = (await response.json().catch(() => undefined)) as Partial<NetworkDirectory> | undefined
      if (raw?.schemaVersion !== 1) {
        if (raw !== undefined) this.log(`network hub directory has unsupported schema: ${config.hubUrl}`)
        return
      }
      const next = new Map<string, NetworkPeerConfig>()
      const add = (url: unknown): void => {
        const peerUrl = normalizeBaseUrl(url)
        if (peerUrl === undefined || peerUrl === config.advertiseUrl || next.has(peerUrl)) return
        next.set(peerUrl, { url: peerUrl })
      }
      // The hub itself is an ordinary node; its directory advertises its own URL plus peer URLs.
      add(raw.advertiseUrl ?? config.hubUrl)
      for (const peer of Array.isArray(raw.peers) ? raw.peers : []) add((peer as { url?: unknown } | undefined)?.url)
      this.discovered = next
    } catch (error) {
      // The previous directory snapshot stays until the hub answers again.
      if (!controller.signal.aborted) {
        this.log(
          `network hub directory unreachable: ${config.hubUrl} (${error instanceof Error ? error.message : String(error)})`,
        )
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Probe every configured or hub-discovered peer and publish the latest online set. */
  async refreshHealth(signal?: AbortSignal): Promise<NetworkNodeView[]> {
    // A scheduled poll that overlaps an unfinished round reuses that round instead of
    // doubling probe traffic against a slow peer.
    if (this.refreshing !== undefined) return this.refreshing
    const round = this.runRefreshHealth(signal)
    this.refreshing = round
    try {
      return await round
    } finally {
      if (this.refreshing === round) this.refreshing = undefined
    }
  }

  private async runRefreshHealth(signal?: AbortSignal): Promise<NetworkNodeView[]> {
    const { config } = this.normalized()
    const before = this.peerSignature()
    if (!config.enabled || config.token === '') {
      this.probes.clear()
      this.healths.clear()
      this.failures.clear()
      this.discovered.clear()
      if (this.peerSignature() !== before) this.notifyPeersChanged()
      return this.nodes(undefined)
    }
    await this.discoverHub(config, signal)
    const peers = this.peerList()
    const urls = new Set(peers.map((peer) => peer.url))
    for (const url of [...this.probes.keys()]) if (!urls.has(url)) this.probes.delete(url)
    for (const url of [...this.healths.keys()]) if (!urls.has(url)) this.healths.delete(url)
    for (const url of [...this.failures.keys()]) if (!urls.has(url)) this.failures.delete(url)
    await Promise.all(
      peers.map(async (peer) => {
        const health = await this.probePeer(peer.url, config.token, signal)
        if (health !== undefined) {
          this.failures.delete(peer.url)
          this.healths.set(peer.url, health)
          this.probes.set(peer.url, 'online')
        } else {
          const failures = (this.failures.get(peer.url) ?? 0) + 1
          this.failures.set(peer.url, failures)
          // Drop the stale snapshot (identity, name, shared workspaces) once a peer has been
          // unreachable for several consecutive rounds, so it stops advertising old paths.
          if (failures >= OFFLINE_FORGET_THRESHOLD) this.healths.delete(peer.url)
          if (this.probes.get(peer.url) !== 'offline' && !signal?.aborted) {
            this.log(`network peer probe failed: ${peer.url}`)
          }
          this.probes.set(peer.url, 'offline')
        }
      }),
    )
    if (this.peerSignature() !== before) this.notifyPeersChanged()
    return this.nodes(undefined)
  }

  private async probePeer(url: string, token: string, signal?: AbortSignal): Promise<NetworkHealth | undefined> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) return undefined
      const response = await this.fetchImpl(`${url}${NETWORK_HEALTH_ROUTE}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) return undefined
      const value = (await response.json()) as Partial<NetworkHealth>
      const { config } = this.normalized()
      if (
        value.schemaVersion !== 1 ||
        value.ok !== true ||
        typeof value.nodeId !== 'string' ||
        !NODE_ID_PATTERN.test(value.nodeId) ||
        value.nodeId === config.nodeId
      )
        return undefined
      const displayName =
        typeof value.displayName === 'string' && value.displayName.trim() !== ''
          ? value.displayName.trim().slice(0, 128)
          : value.nodeId
      const workspaces: NetworkSharedWorkspace[] = []
      const seen = new Set<string>()
      for (const candidate of Array.isArray(value.workspaces) ? value.workspaces : []) {
        const sharedId = normalizeSharedId(candidate?.sharedId)
        if (sharedId === undefined || seen.has(sharedId) || !isAbsoluteWorkspacePath(candidate?.path)) continue
        seen.add(sharedId)
        workspaces.push({
          sharedId,
          path: trimWorkspacePath(candidate.path),
          ...(typeof candidate.title === 'string' && candidate.title.trim() !== ''
            ? { title: candidate.title.trim().slice(0, 128) }
            : {}),
        })
      }
      return { schemaVersion: 1, ok: true, nodeId: value.nodeId, displayName, workspaces }
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Runtime peers keyed by self-reported node id; never relies on locally assigned peer names. */
  runtimePeers(): RuntimePeer[] {
    const { config } = this.normalized()
    const rows: RuntimePeer[] = []
    const seenIds = new Set<string>([config.nodeId])
    this.duplicatePeerUrls.clear()
    for (const peer of this.peerList()) {
      const health = this.healths.get(peer.url)
      if (health !== undefined && health.nodeId === config.nodeId) continue
      const id = health?.nodeId ?? peer.url
      if (seenIds.has(id)) {
        this.duplicatePeerUrls.add(peer.url)
        continue
      }
      seenIds.add(id)
      const status: NetworkNodeStatus = !config.enabled ? 'unconfigured' : (this.probes.get(peer.url) ?? 'offline')
      rows.push({
        url: peer.url,
        id,
        name: health?.displayName ?? displayNameForUrl(peer.url),
        status,
        workspaces: health?.workspaces ?? [],
        known: health !== undefined,
      })
    }
    return rows
  }

  /** Peers that are currently online with a self-reported identity, suitable for registering native execution hosts. */
  execPeers(): Array<{ id: string; name: string; url: string }> {
    return this.runtimePeers()
      .filter((peer) => peer.known && peer.status === 'online')
      .map((peer) => ({ id: peer.id, name: peer.name, url: peer.url }))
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
    return rows.find((workspace) => sameWorkspacePath(workspace.path, cwd))
  }

  /** Shared id of this Session's local workspace, or null when unshared/unresolvable. */
  sessionSharedId(sessionId: string): string | null {
    const workspace = this.localWorkspace(sessionId)
    if (workspace === undefined || this.options.workspaceShares === undefined) return null
    return this.options.workspaceShares.sharedIdFor(workspace.id) ?? null
  }

  /** Registry rows plus the workspace entity lookup used to attach imported Sessions. */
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
        id: config.nodeId,
        name: config.displayName,
        url: config.advertiseUrl || null,
        local: true,
        status: 'self',
        workspace: localCwd,
        sharedId,
      },
    ]
    for (const peer of this.runtimePeers()) {
      const matched =
        sharedId === null ? undefined : peer.workspaces.find((workspace) => workspace.sharedId === sharedId)
      rows.push({
        id: peer.id,
        name: peer.name,
        url: peer.url,
        local: false,
        status: peer.status,
        workspace: matched?.path ?? null,
        sharedId: matched?.sharedId ?? null,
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
    if (stored && this.knownNode(stored.activeNode)) return stored
    return { mode: stored?.mode ?? 'fixed', activeNode: local, updatedAt: stored?.updatedAt ?? 0 }
  }

  view(sessionId: string): NetworkSessionView {
    const { config } = this.normalized()
    const state = this.sessionState(sessionId)
    const localCwd = this.localCwd(sessionId)
    const localWorkspace = this.localWorkspace(sessionId)
    const sharedId =
      localWorkspace !== undefined && this.options.workspaceShares !== undefined
        ? (this.options.workspaceShares.sharedIdFor(localWorkspace.id) ?? null)
        : null
    const targetCwd =
      state.activeNode === config.nodeId ? localCwd : (this.workspaceFor(sessionId, state.activeNode) ?? null)
    const notes = [...this.baseNotes()]
    const stored = this.options.store.getSession(sessionId)
    if (stored && stored.activeNode !== state.activeNode) notes.push('node-unknown')
    return {
      schemaVersion: 1,
      enabled: config.enabled,
      sessionId,
      mode: state.mode,
      activeNode: state.activeNode,
      localNode: config.nodeId,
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
    if (target !== config.nodeId) {
      const peer = this.runtimePeers().find((node) => node.id === target)
      if (peer === undefined) throw new NetworkError('node-unknown')
      if (peer.status === 'offline') throw new NetworkError('node-offline')
    }
    await this.options.store.setSession(sessionId, { mode: input.mode, activeNode: target, updatedAt: this.now() })
    return this.view(sessionId)
  }

  /** Model-facing switch. It is unlocked only while the Session is in automatic mode. */
  async switchByAgent(sessionId: string, target: string): Promise<NetworkSessionView> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    const current = this.sessionState(sessionId)
    if (current.mode === 'fixed') throw new NetworkError('fixed-node')
    if (!this.knownNode(target)) throw new NetworkError('node-unknown')
    if (target !== config.nodeId) {
      const peer = this.runtimePeers().find((node) => node.id === target)
      if (peer === undefined) throw new NetworkError('node-unknown')
      if (peer.status === 'offline' || peer.status === 'unconfigured') throw new NetworkError('node-offline')
    }
    if (current.activeNode === target) return this.view(sessionId)
    await this.options.store.setSession(sessionId, { mode: current.mode, activeNode: target, updatedAt: this.now() })
    return this.view(sessionId)
  }

  /** Resolve the cwd for a bound workspace tool on the active node via matching shared id. */
  workspaceFor(sessionId: string, nodeId: string): string | null {
    const { config } = this.normalized()
    if (nodeId === config.nodeId) return this.localCwd(sessionId)
    const sharedId = this.sessionSharedId(sessionId)
    if (sharedId === null) return null
    const peer = this.runtimePeers().find((item) => item.id === nodeId)
    return peer?.workspaces.find((workspace) => workspace.sharedId === sharedId)?.path ?? null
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
    return this.options.store.recordCall(attribution)
  }

  attribution(sessionId: string): ToolAttribution[] {
    return this.options.store.listCalls(sessionId)
  }

  private peer(id: string): RuntimePeer {
    const peer = this.runtimePeers().find((item) => item.id === id)
    if (!peer) throw new NetworkError('node-unknown')
    return peer
  }

  private async postRpc(peer: NetworkPeerConfig, body: unknown, timeoutMs = 30_000): Promise<NetworkRpcResponse> {
    const { config } = this.normalized()
    if (config.token === '') throw new NetworkError('token-missing')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.fetchImpl(`${peer.url}${NETWORK_RPC_ROUTE}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const value = (await response.json().catch(() => undefined)) as NetworkRpcResponse | undefined
      if (!response.ok || value?.ok !== true) {
        throw new NetworkError(
          typeof value?.error === 'string' && (value.error === 'invalid-request' || value.error === 'unavailable')
            ? value.error
            : 'unavailable',
        )
      }
      return value
    } catch (error) {
      if (error instanceof NetworkError) throw error
      throw new NetworkError('unavailable')
    } finally {
      clearTimeout(timer)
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
    throw new NetworkError('invalid-request')
  }

  /** Fork this node's Session onto an associated peer using DSH's native seeded-fork log. */
  async forkToNode(sessionId: string, targetNode: string, atSeq?: number): Promise<ForkResult> {
    const { config } = this.normalized()
    if (!config.enabled) throw new NetworkError('disabled')
    if (targetNode === config.nodeId) throw new NetworkError('invalid-request')
    const sharedId = this.sessionSharedId(sessionId)
    if (sharedId === null) throw new NetworkError('workspace-share-missing')
    const peer = this.peer(targetNode)
    if (peer.status !== 'online') throw new NetworkError('node-offline')
    if (!peer.workspaces.some((workspace) => workspace.sharedId === sharedId))
      throw new NetworkError('workspace-share-missing')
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
      schemaVersion: 1,
      atSeq: at,
      inheritedEventCount: at + 1,
      sourceNode: config.nodeId,
      sourceSession: sessionId,
      sharedId,
      ...(typeof agentPreset === 'string' && agentPreset !== '' ? { agentPreset } : {}),
      seed,
    }
    const response = await this.postRpc({ url: peer.url }, { method: 'fork.import', payload })
    const result = response.result as Partial<ForkImportResult> | undefined
    if (
      typeof result?.sessionId !== 'string' ||
      result.sessionId === '' ||
      typeof result.cwd !== 'string' ||
      result.cwd === ''
    )
      throw new NetworkError('unavailable')
    return { targetNode, targetSessionId: result.sessionId, cwd: result.cwd, atSeq: at }
  }

  /** Target-side peer RPC: resolve the same shared workspace locally and create a seeded DSH Session. */
  async importFork(raw: unknown): Promise<ForkImportResult> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const payload = raw as Partial<ForkImportPayload> & { targetCwd?: unknown }
    if (
      payload.schemaVersion !== 1 ||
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
    const seed = payload.seed as unknown[]
    if (
      seed.some((event, index) => {
        if (typeof event !== 'object' || event === null || Array.isArray(event)) return true
        const record = event as Record<string, unknown>
        return record.seq !== index || typeof record.type !== 'string'
      })
    )
      throw new NetworkError('invalid-request')
    // Idempotency: a repeated fork request for the same source session and boundary returns
    // the Session created by the first successful import instead of creating a duplicate.
    // Concurrent retries share the in-flight import so only one Session is ever created.
    const key = forkImportKey(payload as Pick<ForkImportPayload, 'sourceNode' | 'sourceSession' | 'atSeq'>)
    const existing = this.forkImports.get(key)
    if (existing !== undefined) return existing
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
    const handle = await agents.create({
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
    const sessionId = String(handle.agent.session.id ?? childId)
    // Account the imported Session to the target Workspace immediately so it is visible
    // in the target node's workspace list just like DSH's native fork path.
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
    const result: ForkImportResult = { nodeId: this.localNodeId, sessionId, cwd }
    this.forkHandles.set(result.sessionId, handle)
    this.forkImports.set(key, result)
    if (this.forkImports.size > FORK_IMPORT_LIMIT) {
      const oldest = this.forkImports.keys().next().value
      if (oldest !== undefined) this.forkImports.delete(oldest)
    }
    return result
  }

  /** Release one imported fork Session (for example, after the host disposed that Session). */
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

  /** Dispose live agents created by fork imports before this module instance unloads. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.offSessionDisposed?.()
    this.offSessionDisposed = undefined
    // Let in-flight imports settle so any Session they create is disposed below.
    await Promise.allSettled([...this.forkImporting.values()])
    this.forkImports.clear()
    const handles = [...this.forkHandles.values()]
    this.forkHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.dispose()))
  }

  /** Tool definitions exposed to an associated peer. Control-plane tools stay local. */
  toolCatalog(): Array<{ name: string; description: string; parameters: unknown }> {
    const control = new Set(['switch_machine', 'fork_session', 'dev_kit_network_state'])
    const tools =
      (
        this.ctx.tools as { getAll?: () => readonly { name: string; description: string; parameters: unknown }[] }
      )?.getAll?.() ?? []
    return tools
      .filter((tool) => !control.has(tool.name))
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  }

  /** Peers that currently advertise the same shared workspace id and are online. */
  linkedNodesFor(sharedId: string): Array<{ id: string; name: string }> {
    return this.runtimePeers()
      .filter(
        (peer) => peer.status === 'online' && peer.workspaces.some((workspace) => workspace.sharedId === sharedId),
      )
      .map((peer) => ({ id: peer.id, name: peer.name }))
  }

  workspaceShares(): readonly WorkspaceShareRecord[] {
    return this.options.workspaceShares?.list() ?? []
  }

  health(): NetworkHealth {
    const { config } = this.normalized()
    return {
      schemaVersion: 1,
      ok: true,
      nodeId: config.nodeId,
      displayName: config.displayName,
      workspaces: this.sharedWorkspaces(),
    }
  }

  directory(): NetworkDirectory {
    const { config } = this.normalized()
    return {
      schemaVersion: 1,
      nodeId: config.nodeId,
      displayName: config.displayName,
      advertiseUrl: config.advertiseUrl,
      peers: this.peerList(),
    }
  }
}
