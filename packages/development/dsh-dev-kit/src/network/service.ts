import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  isAbsoluteWorkspacePath,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  resolveMappedWorkspace,
  type NormalizedNetworkConfig,
} from './config.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RPC_ROUTE,
  type NetworkConfig,
  type NetworkDirectory,
  type NetworkHealth,
} from './types.js'
import type { NetworkStore } from './store.js'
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
} from './types.js'

export class NetworkError extends Error {
  constructor(
    readonly code: NetworkNote | 'invalid-request' | 'unavailable',
    message = code,
  ) {
    super(message)
  }
}

export interface NetworkServiceOptions {
  readConfig: () => NetworkConfig | undefined
  store: NetworkStore
  fetch?: typeof fetch
  now?: () => number
  probeTimeoutMs?: number
}

export class NetworkService {
  private probes = new Map<string, NetworkNodeStatus>()
  private discovered = new Map<string, NetworkPeerConfig>()
  private readonly peerListeners = new Set<() => void>()
  private forkHandles = new Map<string, { dispose(): Promise<void> }>()
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(
    private readonly ctx: Context,
    private readonly options: NetworkServiceOptions,
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.probeTimeoutMs ?? 800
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
    return this.normalized().notes
  }

  /** Peers from explicit configuration plus nodes discovered through the optional hub. */
  peerList(): NetworkPeerConfig[] {
    const { config } = this.normalized()
    const seen = new Set(config.peers.map((peer) => peer.id))
    const peers = [...config.peers]
    for (const peer of this.discovered.values()) {
      if (peer.id === config.nodeId || seen.has(peer.id)) continue
      seen.add(peer.id)
      peers.push(peer)
    }
    return peers
  }

  /** Notify the execution bridge when hub discovery changes the reachable peer set. */
  onPeersChanged(listener: () => void): () => void {
    this.peerListeners.add(listener)
    return () => this.peerListeners.delete(listener)
  }

  private peerSignature(): string {
    return this.peerList()
      .map((peer) => `${peer.id}\u0000${peer.name}\u0000${peer.url}`)
      .join('\u0001')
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
      if (!response.ok) return
      const raw = (await response.json().catch(() => undefined)) as Partial<NetworkDirectory> | undefined
      if (raw?.schemaVersion !== 1) return
      const next = new Map<string, NetworkPeerConfig>()
      const add = (id: unknown, name: unknown, url: unknown): void => {
        const peerId = typeof id === 'string' ? id.trim() : ''
        const peerUrl = normalizeBaseUrl(url)
        if (!/^[A-Za-z0-9_.:@-]{1,64}$/.test(peerId) || peerId === config.nodeId || peerUrl === undefined) return
        if (next.has(peerId)) return
        const peerName = typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, 128) : peerId
        next.set(peerId, { id: peerId, name: peerName, url: peerUrl })
      }
      add(raw.nodeId, raw.displayName, raw.advertiseUrl)
      for (const peer of Array.isArray(raw.peers) ? raw.peers : []) add(peer?.id, peer?.name, peer?.url)
      this.discovered = next
    } catch {
      // The previous directory snapshot stays until the hub answers again.
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Probe every configured or hub-discovered peer and publish the latest online set. */
  async refreshHealth(signal?: AbortSignal): Promise<NetworkNodeView[]> {
    const { config } = this.normalized()
    if (!config.enabled || config.token === '') {
      this.probes.clear()
      this.discovered.clear()
      return this.nodes(undefined)
    }
    const before = this.peerSignature()
    await this.discoverHub(config, signal)
    const peers = this.peerList()
    if (this.peerSignature() !== before) {
      for (const listener of this.peerListeners) {
        try {
          listener()
        } catch {
          // A listener failure must not break health probing.
        }
      }
    }
    const ids = new Set(peers.map((peer) => peer.id))
    for (const id of this.probes.keys()) if (!ids.has(id)) this.probes.delete(id)
    await Promise.all(
      peers.map(async (peer) => {
        const ok = await this.probePeer(peer.url, peer.id, config.token, signal)
        this.probes.set(peer.id, ok ? 'online' : 'offline')
      }),
    )
    return this.nodes(undefined)
  }

  private async probePeer(url: string, expectedId: string, token: string, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) return false
      const response = await this.fetchImpl(`${url}${NETWORK_HEALTH_ROUTE}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) return false
      const value = (await response.json()) as Partial<NetworkHealth>
      return value.ok === true && value.nodeId === expectedId
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  localCwd(sessionId: string): string | null {
    const live = (this.ctx.sessions as { get?: (id: SessionId) => { header?: { cwd?: string } } | undefined })?.get?.(
      SessionId(sessionId),
    )
    const cwd = live?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : null
  }

  nodes(sessionId: string | undefined): NetworkNodeView[] {
    const { config } = this.normalized()
    const localCwd = sessionId === undefined ? null : this.localCwd(sessionId)
    const rows: NetworkNodeView[] = [
      {
        id: config.nodeId,
        name: config.displayName,
        url: config.advertiseUrl || null,
        local: true,
        status: 'self',
        workspace: localCwd,
      },
    ]
    for (const peer of this.peerList()) {
      const status: NetworkNodeStatus = !config.enabled ? 'unconfigured' : (this.probes.get(peer.id) ?? 'offline')
      rows.push({
        id: peer.id,
        name: peer.name,
        url: peer.url,
        local: false,
        status,
        workspace:
          sessionId === undefined ? null : (resolveMappedWorkspace(config.mappings, peer.id, localCwd) ?? null),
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
    const targetCwd =
      state.activeNode === config.nodeId
        ? localCwd
        : (resolveMappedWorkspace(config.mappings, state.activeNode, localCwd) ?? null)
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
      targetCwd,
      mappingConfigured: targetCwd !== null,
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
      const peer = this.nodes(undefined).find((node) => node.id === target)
      if (config.enabled && peer?.status === 'offline') throw new NetworkError('node-offline')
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
      const peer = this.nodes(undefined).find((node) => node.id === target)
      if (peer?.status === 'offline') throw new NetworkError('node-offline')
    }
    if (current.activeNode === target) return this.view(sessionId)
    await this.options.store.setSession(sessionId, { mode: current.mode, activeNode: target, updatedAt: this.now() })
    return this.view(sessionId)
  }

  workspaceFor(sessionId: string, nodeId: string): string | null {
    const { config } = this.normalized()
    if (nodeId === config.nodeId) return this.localCwd(sessionId)
    return resolveMappedWorkspace(config.mappings, nodeId, this.localCwd(sessionId)) ?? null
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

  private peer(id: string): NetworkPeerConfig {
    const peer = this.peerList().find((item) => item.id === id)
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
    const peer = this.peer(targetNode)
    if ((this.probes.get(targetNode) ?? 'offline') !== 'online') throw new NetworkError('node-offline')
    const targetCwd = this.workspaceFor(sessionId, targetNode)
    if (targetCwd === null) throw new NetworkError('workspace-mapping-missing')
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
      targetCwd,
      ...(typeof agentPreset === 'string' && agentPreset !== '' ? { agentPreset } : {}),
      seed,
    }
    const response = await this.postRpc(peer, { method: 'fork.import', payload })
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

  /** Target-side peer RPC: validate and create a normal seeded DSH Session at the mapped cwd. */
  async importFork(raw: unknown): Promise<ForkImportResult> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NetworkError('invalid-request')
    const payload = raw as Partial<ForkImportPayload>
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
      (payload.agentPreset !== undefined &&
        (typeof payload.agentPreset !== 'string' || payload.agentPreset.length > 256)) ||
      !isAbsoluteWorkspacePath(payload.targetCwd) ||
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
    const cwd = payload.targetCwd!
    try {
      const info = await stat(cwd)
      if (!info.isDirectory()) throw new Error('not a directory')
    } catch {
      throw new NetworkError('workspace-mapping-missing')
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
    this.forkHandles.set(String(childId), handle)
    return { nodeId: this.localNodeId, sessionId: String(handle.agent.session.id ?? childId), cwd }
  }

  /** Dispose live agents created by fork imports before this module instance unloads. */
  async dispose(): Promise<void> {
    const handles = [...this.forkHandles.values()]
    this.forkHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.dispose()))
  }

  /** Tool definitions exposed to an associated peer. Control-plane tools stay local. */
  toolCatalog(): Array<{ name: string; description: string; parameters: unknown }> {
    const control = new Set(['switch_machine', 'dev_kit_network_state'])
    const tools =
      (
        this.ctx.tools as { getAll?: () => readonly { name: string; description: string; parameters: unknown }[] }
      )?.getAll?.() ?? []
    return tools
      .filter((tool) => !control.has(tool.name))
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  }

  health(): NetworkHealth {
    const { config } = this.normalized()
    return { schemaVersion: 1, ok: true, nodeId: config.nodeId, displayName: config.displayName }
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
