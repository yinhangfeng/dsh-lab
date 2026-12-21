import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  isAbsoluteWorkspacePath,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  normalizeSharedId,
  sameWorkspacePath,
  trimWorkspacePath,
  NODE_ID_PATTERN,
  type NormalizedNetworkConfig,
} from './config.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_PROTOCOL_VERSION,
  NETWORK_RPC_ROUTE,
  NETWORK_SCHEMA_VERSION,
  forkImportKey,
  type NetworkConfig,
  type NetworkDiagnostics,
  type NetworkDirectory,
  type NetworkExecHostDiagnostics,
  type NetworkHealth,
  type NetworkPeerDiagnostics,
  type NetworkSharedWorkspace,
  type SourceForkRecord,
} from './types.js'
import type { NetworkStore } from './store.js'
import { NETWORK_PLUGIN_VERSION } from './version.js'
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
  readonly protocolVersion: number
  readonly pluginVersion: string
  readonly capabilities: readonly string[]
  readonly compatible: boolean
  readonly incompatibleReason?: string
}

interface PeerHandshake {
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
  compatible: boolean
  incompatibleReason?: string
}

/**
 * Strict unpublished-stage handshake check: the peer must send the complete handshake,
 * speak the exact current protocol version, and advertise every required capability.
 * There is no legacy fallback or capability degradation.
 */
function parseHandshake(value: Record<string, unknown>): PeerHandshake {
  const rawProtocol = value.protocolVersion
  const rawPlugin = value.pluginVersion
  const rawCapabilities = value.capabilities
  const missing = rawProtocol === undefined || rawPlugin === undefined || rawCapabilities === undefined
  const protocolVersion = typeof rawProtocol === 'number' && Number.isSafeInteger(rawProtocol) ? rawProtocol : 0
  const pluginValid = typeof rawPlugin === 'string' && rawPlugin.trim() !== '' && rawPlugin.trim().length <= 128
  const pluginVersion = pluginValid
    ? (rawPlugin as string).trim()
    : typeof rawPlugin === 'string' && rawPlugin.trim() !== ''
      ? (rawPlugin as string).trim().slice(0, 128)
      : 'unknown'
  const capabilitiesValid =
    Array.isArray(rawCapabilities) &&
    rawCapabilities.length <= 64 &&
    rawCapabilities.every((item) => typeof item === 'string' && item !== '' && item.trim() === item)
  const capabilities = Array.isArray(rawCapabilities)
    ? [...new Set(rawCapabilities.filter((item): item is string => typeof item === 'string' && item !== ''))]
    : []
  let incompatibleReason: string | undefined
  if (missing) incompatibleReason = 'handshake-missing'
  else if (typeof rawProtocol !== 'number' || !Number.isSafeInteger(rawProtocol) || rawProtocol <= 0)
    incompatibleReason = 'protocol-invalid'
  else if (protocolVersion !== NETWORK_PROTOCOL_VERSION) incompatibleReason = 'protocol-mismatch'
  else if (!pluginValid) incompatibleReason = 'plugin-version-invalid'
  else if (!capabilitiesValid) incompatibleReason = 'capabilities-invalid'
  else if (NETWORK_CAPABILITIES.some((required) => !capabilities.includes(required)))
    incompatibleReason = 'capabilities-mismatch'
  return {
    protocolVersion,
    pluginVersion,
    capabilities,
    compatible: incompatibleReason === undefined,
    ...(incompatibleReason === undefined ? {} : { incompatibleReason }),
  }
}

export interface NetworkServiceOptions {
  readConfig: () => NetworkConfig | undefined
  store: NetworkStore
  workspaceShares?: WorkspaceShareProvider | undefined
  fetch?: typeof fetch
  now?: () => number
  probeTimeoutMs?: number
  /** How long a cached hub directory snapshot survives when the hub is unreachable. */
  hubTtlMs?: number
  log?: (message: string) => void
}

/** Consecutive failed probes after which a peer's stale health snapshot is dropped. */
export const OFFLINE_FORGET_THRESHOLD = 3

/** Default time-to-live for hub-discovered peers while the hub cannot be reached. */
export const DEFAULT_HUB_TTL_MS = 30_000

/** Upper bound of remembered fork imports (idempotency records). */
const FORK_IMPORT_LIMIT = 256
const FORK_IMPORT_CAPABILITY = 'fork.import'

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

interface ProbedHealth extends NetworkHealth {
  compatible: boolean
  incompatibleReason?: string
}

interface ProbeResult {
  health?: ProbedHealth
  error?: string
}

function displayNameForUrl(url: string): string {
  return url
}

export class NetworkService {
  private probes = new Map<string, NetworkNodeStatus>()
  private healths = new Map<string, ProbedHealth>()
  private failures = new Map<string, number>()
  private duplicatePeerUrls = new Set<string>()
  private discovered = new Map<string, NetworkPeerConfig>()
  private lastAttempts = new Map<string, number>()
  private lastSuccesses = new Map<string, number>()
  private lastErrors = new Map<string, string>()
  private hubTrack = {
    url: '',
    discoveredAt: undefined as number | undefined,
    lastAttemptAt: null as number | null,
    lastSuccessAt: null as number | null,
    lastError: null as string | null,
  }
  private execDiagnosticsProvider: (() => NetworkExecHostDiagnostics) | undefined
  private readonly peerListeners = new Set<() => void>()
  private readonly stateListeners = new Set<(sessionId?: string) => void>()
  private offWorkspaceShares: (() => void) | undefined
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
  private readonly hubTtlMs: number
  private readonly log: (message: string) => void

  constructor(
    private readonly ctx: Context,
    private readonly options: NetworkServiceOptions,
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.probeTimeoutMs ?? 800
    this.hubTtlMs = options.hubTtlMs ?? DEFAULT_HUB_TTL_MS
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
    const shares = options.workspaceShares
    if (shares !== undefined) {
      this.offWorkspaceShares = shares.subscribe(() => this.notifyStateChanged())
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
      .map((peer) =>
        JSON.stringify([
          peer.url,
          peer.id,
          peer.name,
          peer.status,
          peer.known,
          peer.workspaces.map((workspace) => [workspace.sharedId, workspace.path]),
          peer.protocolVersion,
          peer.pluginVersion,
          peer.capabilities,
          peer.compatible,
          peer.incompatibleReason ?? null,
        ]),
      )
      .join('\u0001')
  }

  /** Notify the execution bridge when the reachable/self-identified peer set changes. */
  onPeersChanged(listener: () => void): () => void {
    this.peerListeners.add(listener)
    return () => this.peerListeners.delete(listener)
  }

  setExecDiagnosticsProvider(provider: (() => NetworkExecHostDiagnostics) | undefined): void {
    this.execDiagnosticsProvider = provider
  }

  private notifyPeersChanged(): void {
    for (const listener of this.peerListeners) {
      try {
        listener()
      } catch {
        // A listener failure must not break health probing.
      }
    }
    this.notifyStateChanged()
  }

  /** Subscribe to Session-visible state changes (undefined means any Session may have changed). */
  onStateChanged(listener: (sessionId?: string) => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  private notifyStateChanged(sessionId?: string): void {
    for (const listener of this.stateListeners) {
      try {
        listener(sessionId)
      } catch {
        // A listener failure must not break the service.
      }
    }
  }

  private expireHubSnapshot(): void {
    if (this.discovered.size === 0) {
      this.hubTrack.discoveredAt = undefined
      return
    }
    const discoveredAt = this.hubTrack.discoveredAt
    if (discoveredAt !== undefined && this.now() - discoveredAt <= this.hubTtlMs) return
    this.discovered.clear()
    this.hubTrack.discoveredAt = undefined
    this.log('network hub directory snapshot expired')
  }

  private hubFailure(message: string): void {
    this.hubTrack.lastError = message.slice(0, 200)
    this.expireHubSnapshot()
  }

  private async discoverHub(config: NetworkConfig, signal?: AbortSignal): Promise<void> {
    if (config.hubUrl !== this.hubTrack.url) {
      this.discovered.clear()
      this.hubTrack = {
        url: config.hubUrl,
        discoveredAt: undefined,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: null,
      }
    }
    if (config.hubUrl === '') {
      this.discovered.clear()
      return
    }
    this.hubTrack.lastAttemptAt = this.now()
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
        this.hubFailure(`HTTP ${response.status}`)
        return
      }
      const raw = (await response.json().catch(() => undefined)) as Partial<NetworkDirectory> | undefined
      if (raw?.schemaVersion !== NETWORK_SCHEMA_VERSION) {
        if (raw !== undefined) this.log(`network hub directory has unsupported schema: ${config.hubUrl}`)
        this.hubFailure(raw === undefined ? 'invalid-json' : 'unsupported-schema')
        return
      }
      const directoryHandshake = parseHandshake(raw as Record<string, unknown>)
      if (!directoryHandshake.compatible) {
        this.log(
          `network hub directory handshake incompatible: ${config.hubUrl} (${directoryHandshake.incompatibleReason ?? 'incompatible'})`,
        )
        this.hubFailure(`incompatible-peer: ${directoryHandshake.incompatibleReason ?? 'incompatible'}`)
        return
      }
      if (!Array.isArray(raw.peers)) {
        this.hubFailure('invalid-response')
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
      for (const peer of raw.peers) add((peer as { url?: unknown } | undefined)?.url)
      this.discovered = next
      this.hubTrack.discoveredAt = this.now()
      this.hubTrack.lastSuccessAt = this.hubTrack.discoveredAt
      this.hubTrack.lastError = null
    } catch (error) {
      const aborted = controller.signal.aborted
      if (aborted && !signal?.aborted) {
        this.log(`network hub directory unreachable: ${config.hubUrl} (timeout)`)
        this.hubFailure('timeout')
      } else if (!aborted) {
        this.log(`network hub directory unreachable: ${config.hubUrl} (${errorMessageOf(error)})`)
        this.hubFailure(`unreachable: ${errorMessageOf(error)}`)
      } else {
        this.hubFailure('aborted')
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

  private clearPeerRuntime(): void {
    this.probes.clear()
    this.healths.clear()
    this.failures.clear()
    this.lastAttempts.clear()
    this.lastSuccesses.clear()
    this.lastErrors.clear()
  }

  private async runRefreshHealth(signal?: AbortSignal): Promise<NetworkNodeView[]> {
    const { config } = this.normalized()
    const before = this.peerSignature()
    if (!config.enabled || config.token === '') {
      this.clearPeerRuntime()
      this.discovered.clear()
      if (config.hubUrl !== this.hubTrack.url) {
        this.hubTrack = {
          url: config.hubUrl,
          discoveredAt: undefined,
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastError: null,
        }
      }
      if (this.peerSignature() !== before) this.notifyPeersChanged()
      return this.nodes(undefined)
    }
    await this.discoverHub(config, signal)
    const peers = this.peerList()
    const urls = new Set(peers.map((peer) => peer.url))
    for (const url of [...this.probes.keys()]) if (!urls.has(url)) this.probes.delete(url)
    for (const url of [...this.healths.keys()]) if (!urls.has(url)) this.healths.delete(url)
    for (const url of [...this.failures.keys()]) if (!urls.has(url)) this.failures.delete(url)
    for (const url of [...this.lastAttempts.keys()]) if (!urls.has(url)) this.lastAttempts.delete(url)
    for (const url of [...this.lastSuccesses.keys()]) if (!urls.has(url)) this.lastSuccesses.delete(url)
    for (const url of [...this.lastErrors.keys()]) if (!urls.has(url)) this.lastErrors.delete(url)
    await Promise.all(
      peers.map(async (peer) => {
        this.lastAttempts.set(peer.url, this.now())
        const result = await this.probePeer(peer.url, config.token, signal)
        if (result.health !== undefined) {
          this.failures.delete(peer.url)
          this.lastErrors.delete(peer.url)
          this.lastSuccesses.set(peer.url, this.now())
          this.healths.set(peer.url, result.health)
          this.probes.set(peer.url, 'online')
        } else {
          const failures = (this.failures.get(peer.url) ?? 0) + 1
          this.failures.set(peer.url, failures)
          this.lastErrors.set(peer.url, result.error ?? 'unavailable')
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

  private async probePeer(url: string, token: string, signal?: AbortSignal): Promise<ProbeResult> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) return { error: 'aborted' }
      const response = await this.fetchImpl(`${url}${NETWORK_HEALTH_ROUTE}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) return { error: `HTTP ${response.status}` }
      let value: Partial<NetworkHealth>
      try {
        value = (await response.json()) as Partial<NetworkHealth>
      } catch {
        return { error: 'invalid-json' }
      }
      const { config } = this.normalized()
      if (value.schemaVersion !== NETWORK_SCHEMA_VERSION || value.ok !== true) return { error: 'unsupported-schema' }
      if (typeof value.nodeId !== 'string' || !NODE_ID_PATTERN.test(value.nodeId)) return { error: 'invalid-identity' }
      const handshake = parseHandshake(value as Record<string, unknown>)
      if (value.nodeId === config.nodeId) return { error: 'self-identity' }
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
      return {
        health: {
          schemaVersion: NETWORK_SCHEMA_VERSION,
          ok: true,
          nodeId: value.nodeId,
          displayName,
          workspaces,
          protocolVersion: handshake.protocolVersion,
          pluginVersion: handshake.pluginVersion,
          capabilities: handshake.capabilities,
          compatible: handshake.compatible,
          ...(handshake.incompatibleReason === undefined ? {} : { incompatibleReason: handshake.incompatibleReason }),
        },
      }
    } catch (error) {
      if (timedOut) return { error: 'timeout' }
      if (signal?.aborted) return { error: 'aborted' }
      return { error: errorMessageOf(error) }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Owner diagnostics snapshot: recent probe errors, hub directory freshness and native exec state. */
  diagnostics(): NetworkDiagnostics {
    const { config } = this.normalized()
    const configUrls = new Set(config.peers.map((peer) => peer.url))
    const peers = this.runtimePeers()
    const healthByUrl = new Map(peers.map((peer) => [peer.url, peer]))
    let execHost: NetworkExecHostDiagnostics | undefined
    if (this.execDiagnosticsProvider !== undefined) {
      try {
        execHost = this.execDiagnosticsProvider()
      } catch {
        execHost = { available: false, registeredIds: [], lastError: 'diagnostics-failed', retryScheduled: false }
      }
    }
    const registered = new Set(execHost?.registeredIds ?? [])
    const rows: NetworkPeerDiagnostics[] = this.peerList().map((peer) => {
      const runtime = healthByUrl.get(peer.url)
      const known = runtime?.known === true
      return {
        url: peer.url,
        source: configUrls.has(peer.url) ? 'config' : 'hub',
        nodeId: known ? (runtime?.id ?? null) : null,
        name: known ? (runtime?.name ?? null) : null,
        status: runtime?.status ?? 'offline',
        known,
        lastAttemptAt: this.lastAttempts.get(peer.url) ?? null,
        lastSuccessAt: this.lastSuccesses.get(peer.url) ?? null,
        lastError: this.lastErrors.get(peer.url) ?? null,
        consecutiveFailures: this.failures.get(peer.url) ?? 0,
        execRegistered: known && runtime !== undefined && registered.has(runtime.id),
        protocolVersion: known ? (runtime?.protocolVersion ?? null) : null,
        pluginVersion: known ? (runtime?.pluginVersion ?? null) : null,
        capabilities: known ? [...(runtime?.capabilities ?? [])] : [],
        compatible: known ? (runtime?.compatible ?? null) : null,
        ...(known && runtime?.incompatibleReason !== undefined
          ? { incompatibleReason: runtime.incompatibleReason }
          : {}),
      }
    })
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      generatedAt: this.now(),
      enabled: config.enabled,
      nodeId: config.nodeId,
      displayName: config.displayName,
      advertiseUrl: config.advertiseUrl,
      notes: this.baseNotes(),
      peers: rows,
      hub: {
        url: config.hubUrl === '' ? null : config.hubUrl,
        ttlMs: this.hubTtlMs,
        lastAttemptAt: this.hubTrack.lastAttemptAt,
        lastSuccessAt: this.hubTrack.lastSuccessAt,
        lastError: this.hubTrack.lastError,
        discoveredCount: this.discovered.size,
        snapshotExpiresAt:
          this.discovered.size > 0 && this.hubTrack.discoveredAt !== undefined
            ? this.hubTrack.discoveredAt + this.hubTtlMs
            : null,
      },
      ...(execHost === undefined ? {} : { execHost }),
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
      const handshake: PeerHandshake =
        health === undefined
          ? {
              protocolVersion: 0,
              pluginVersion: 'unknown',
              capabilities: [],
              compatible: false,
              incompatibleReason: 'handshake-missing',
            }
          : {
              protocolVersion: health.protocolVersion,
              pluginVersion: health.pluginVersion,
              capabilities: health.capabilities,
              compatible: health.compatible,
              ...(health.incompatibleReason === undefined ? {} : { incompatibleReason: health.incompatibleReason }),
            }
      rows.push({
        url: peer.url,
        id,
        name: health?.displayName ?? displayNameForUrl(peer.url),
        status,
        workspaces: health?.workspaces ?? [],
        known: health !== undefined,
        protocolVersion: handshake.protocolVersion,
        pluginVersion: handshake.pluginVersion,
        capabilities: handshake.capabilities,
        compatible: handshake.compatible,
        ...(handshake.incompatibleReason === undefined ? {} : { incompatibleReason: handshake.incompatibleReason }),
      })
    }
    return rows
  }

  /** Peers that are currently online with a self-reported identity, suitable for registering native execution hosts. */
  execPeers(): Array<{ id: string; name: string; url: string }> {
    return this.runtimePeers()
      .filter((peer) => peer.known && peer.status === 'online' && peer.compatible)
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
        protocolVersion: NETWORK_PROTOCOL_VERSION,
        pluginVersion: NETWORK_PLUGIN_VERSION,
        capabilities: [...NETWORK_CAPABILITIES],
        compatible: true,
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
        protocolVersion: peer.protocolVersion,
        pluginVersion: peer.pluginVersion,
        capabilities: [...peer.capabilities],
        compatible: peer.compatible,
        ...(peer.incompatibleReason === undefined ? {} : { incompatibleReason: peer.incompatibleReason }),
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
    if (state.activeNode !== config.nodeId) {
      const activePeer = this.runtimePeers().find((peer) => peer.id === state.activeNode)
      if (activePeer !== undefined && !activePeer.compatible) notes.push('peer-incompatible')
    }
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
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
    if (target !== config.nodeId) {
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
    const { config } = this.normalized()
    if (nodeId === config.nodeId) return this.localCwd(sessionId)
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
    if (!peer.compatible) throw new NetworkError('peer-incompatible')
    if (!peer.capabilities.includes(FORK_IMPORT_CAPABILITY)) {
      throw new NetworkError('peer-incompatible')
    }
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
      schemaVersion: NETWORK_SCHEMA_VERSION,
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
  async importFork(raw: unknown): Promise<ForkImportResult> {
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
    // Durable idempotency: after a Host restart the in-memory map is empty, so reuse the
    // persisted target Session while its workspace still knows about it.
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

  /**
   * Release one imported fork Session (for example, after the host disposed that Session).
   * Durable idempotency records are intentionally kept: Host shutdown may emit the same
   * event, and stale records are dropped lazily once their workspace no longer lists them.
   */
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
    this.offWorkspaceShares?.()
    this.offWorkspaceShares = undefined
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

  /** Shared ids advertised by online compatible peers, with their node names, for settings suggestions. */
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

  /** Durable source-side fork records for one Session (oldest first). */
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
      nodeId: config.nodeId,
      displayName: config.displayName,
      workspaces: this.sharedWorkspaces(),
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: NETWORK_PLUGIN_VERSION,
      capabilities: [...NETWORK_CAPABILITIES],
    }
  }

  directory(): NetworkDirectory {
    const { config } = this.normalized()
    return {
      schemaVersion: NETWORK_SCHEMA_VERSION,
      nodeId: config.nodeId,
      displayName: config.displayName,
      advertiseUrl: config.advertiseUrl,
      peers: this.peerList(),
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: NETWORK_PLUGIN_VERSION,
      capabilities: [...NETWORK_CAPABILITIES],
    }
  }
}
