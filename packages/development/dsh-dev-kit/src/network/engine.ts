import {
  fingerprint as keyFingerprint,
  gatewayAuthMessage,
  joinKeyProof,
  normalizeNodeId,
  signHex,
  type IdentityKeyPair,
} from './crypto.js'
import type { GatewayServer } from './gateway.js'
import { PeerSession, type PeerSessionEvent, type PeerTransportPath } from './peer-session.js'
import { PeerStream } from './peer-stream.js'
import {
  NETWORK_GATEWAY_WS_ROUTE,
  decodeWireFrame,
  endpointKey,
  parsePeerPresence,
  peerEndpoints,
  type GatewayMemberView,
  type PeerPresence,
  type UdpEndpoint,
  type WireFrame,
} from './protocol.js'
import type { NetworkStore, TrustPinRecord } from './store.js'
import {
  NETWORK_CAPABILITIES,
  NETWORK_PROTOCOL_VERSION,
  type NetworkClientDiagnostics,
  type NetworkConfig,
  type NodeCatalogSummary,
  type NetworkGatewayMemberDiagnostics,
  type NetworkNodeTransport,
  type NetworkPeerDiagnostics,
  type NetworkPresetAd,
  type NetworkSharedWorkspace,
  type PeerTrustState,
} from './types.js'
import { UdpTransport, classifyUdpEndpoint } from './udp.js'
import { connectWebSocket, MiniWebSocket } from './ws.js'

export interface PeerEngineOptions {
  config: NetworkConfig
  identity: IdentityKeyPair
  store: NetworkStore
  pluginVersion: string
  gateway?: GatewayServer
  getWorkspaces: () => NetworkSharedWorkspace[]
  /** Cached local preset advertisements; presence refresh must not scan preset definitions. */
  getPresets?: () => NetworkPresetAd[]
  /** Cached summary only; engines must never trigger a tool scan from presence refresh. */
  getToolCatalogSummary?: () => NodeCatalogSummary | undefined
  onRpcStream: (peerNodeId: string, stream: PeerStream) => boolean
  onExecStream: (peerNodeId: string, stream: PeerStream) => boolean
  onPeersChanged?: () => void
  log?: (message: string) => void
  now?: () => number
}

export interface EnginePeerSnapshot {
  nodeId: string
  displayName: string
  publicKeyHex: string
  online: boolean
  compatible: boolean
  incompatibleReason?: string
  transport: NetworkNodeTransport
  sessionStatus: 'none' | 'connecting' | 'open' | 'closed'
  rttMs: number | null
  trustState: PeerTrustState
  lastError: string | null
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  consecutiveFailures: number
  presence: PeerPresence | null
}

export interface EnginePeerRuntime {
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  consecutiveFailures: number
}

interface OpenWaiter {
  resolve: (session: PeerSession) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface GatewayChallenge {
  networkId: string
  challenge: string
  ts: number
  protocolVersion: number
}

const FATAL_CLIENT_ERRORS = new Set([
  'network-mismatch',
  'protocol-mismatch',
  'capabilities-mismatch',
  'join-key-required',
  'identity-invalid',
  'identity-mismatch',
  'signature-invalid',
  'revoked',
  'presence-invalid',
  'challenge-invalid',
  'auth-expired',
])

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function compatiblePresence(presence: PeerPresence): { compatible: boolean; reason?: string } {
  if (presence.protocolVersion !== NETWORK_PROTOCOL_VERSION) {
    return { compatible: false, reason: 'protocol-mismatch' }
  }
  if (!NETWORK_CAPABILITIES.every((capability) => presence.capabilities.includes(capability))) {
    return { compatible: false, reason: 'capabilities-mismatch' }
  }
  return { compatible: true }
}

function parseMembers(value: unknown): GatewayMemberView[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: GatewayMemberView[] = []
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null) return undefined
    const record = candidate as Record<string, unknown>
    const nodeId = normalizeNodeId(record.nodeId)
    if (nodeId === undefined || typeof record.displayName !== 'string' || typeof record.publicKeyHex !== 'string')
      return undefined
    if (!/^[0-9a-f]{64}$/.test(record.publicKeyHex)) return undefined
    if (
      record.state !== 'pending' &&
      record.state !== 'authorized' &&
      record.state !== 'paused' &&
      record.state !== 'revoked'
    )
      return undefined
    if (typeof record.online !== 'boolean') return undefined
    let presence: PeerPresence | null = null
    if (record.presence !== null) {
      const parsed = parsePeerPresence(record.presence)
      if (parsed === undefined || parsed.nodeId !== nodeId) return undefined
      presence = parsed
    }
    out.push({
      nodeId,
      displayName: record.displayName.slice(0, 128),
      publicKeyHex: record.publicKeyHex,
      state: record.state,
      online: record.online,
      presence,
    })
  }
  return out
}

/**
 * Node-side network engine: gateway client, UDP transport, TOFU trust pins, peer session
 * lifecycle and encrypted stream routing. Gateway control messages are metadata only; all
 * peer payloads stay inside PeerSession E2EE frames or opaque binary relay frames.
 */
function bareHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

export class PeerEngine {
  readonly identity: IdentityKeyPair
  readonly config: NetworkConfig
  private readonly options: PeerEngineOptions
  private readonly store: NetworkStore
  private readonly gatewayServer: GatewayServer | undefined
  private readonly now: () => number
  private readonly udp: UdpTransport
  private started = false
  private stopped = false
  private gatewayWs: MiniWebSocket | undefined
  private connectAbort: AbortController | undefined
  private authTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined
  private clientState: NetworkClientDiagnostics['state'] = 'offline'
  private clientLastError: string | null = null
  private lastConnectedAt: number | null = null
  private reconnectAttempt = 0
  private fatalClientError: string | null = null
  private challenge: GatewayChallenge | undefined
  private members = new Map<string, GatewayMemberView>()
  private presenceByNode = new Map<string, PeerPresence>()
  private trustPins = new Map<string, TrustPinRecord>()
  private mismatchByNode = new Map<string, { observedPublicKeyHex: string; displayName: string }>()
  private incompatibleReasons = new Map<string, string>()
  private desiredPeers = new Map<string, PeerPresence>()
  private sessions = new Map<string, PeerSession>()
  private waiters = new Map<string, OpenWaiter[]>()
  private peerRuntime = new Map<string, EnginePeerRuntime>()
  private trustWrite: Promise<void> = Promise.resolve()
  private lastPresenceSentAt = 0

  constructor(options: PeerEngineOptions) {
    this.options = options
    this.identity = options.identity
    this.config = options.config
    this.store = options.store
    this.gatewayServer = options.gateway
    this.now = options.now ?? Date.now
    for (const pin of options.store.listTrustPins()) this.trustPins.set(pin.nodeId, pin)
    this.udp = new UdpTransport({
      localNodeId: this.identity.nodeId,
      networkId: this.config.networkId,
      identity: this.identity,
      onFrame: (frame, endpoint) => this.handleUdpFrame(frame, endpoint),
      onMappingChanged: () => {
        this.publishPresence()
        this.options.onPeersChanged?.()
      },
      log: (message) => this.log(message),
    })
  }

  get nodeId(): string {
    return this.identity.nodeId
  }

  get displayName(): string {
    return this.config.displayName.trim() === ''
      ? `dsh-${this.identity.nodeId.slice(0, 4)}`
      : this.config.displayName.trim()
  }

  get clientDiagnostics(): NetworkClientDiagnostics {
    return {
      state: this.clientState,
      gatewayUrl: this.clientGatewayUrl() ?? null,
      lastError: this.clientLastError,
      lastConnectedAt: this.lastConnectedAt,
      reconnectAttempt: this.reconnectAttempt,
    }
  }

  get gatewayLastError(): string | null {
    return this.gatewayServer?.lastError ?? null
  }

  get gatewayRunning(): boolean {
    return this.gatewayServer?.running === true
  }

  get gatewayBoundUrl(): string {
    return this.gatewayServer?.boundUrl ?? `http://127.0.0.1:${this.config.gatewayPort}`
  }

  gatewayMembers(): GatewayMemberView[] {
    return this.gatewayServer?.members() ?? []
  }

  gatewayMemberDiagnostics(): NetworkGatewayMemberDiagnostics[] {
    return this.gatewayMembers().map((member) => ({
      nodeId: member.nodeId,
      displayName: member.displayName,
      publicKeyHex: member.publicKeyHex,
      state: member.state,
      online: member.online,
    }))
  }

  get isAuthorized(): boolean {
    return this.clientState === 'authorized' && this.gatewayWs?.open === true
  }

  get currentGatewayWebSocketUrl(): string | undefined {
    return this.clientGatewayUrl()
  }

  transportSnapshot(): {
    natType: string
    localEndpoints: string[]
    publicEndpoint: string | null
    gatewayUdpPorts: number[]
  } {
    const endpoints = this.udp.endpoints
    const localEndpoints = endpoints.lan.map(endpointKey)
    const mapped = this.udp.mappedEndpoint
    return {
      natType: this.udp.gatewayNatType,
      localEndpoints,
      publicEndpoint: mapped === null ? null : endpointKey(mapped),
      gatewayUdpPorts: this.targetUdpPorts(),
    }
  }

  localUdpAddresses(): string[] {
    return this.udp.localAddresses
  }

  async start(): Promise<void> {
    if (this.started) return
    this.stopped = false
    this.started = true
    if (!this.config.enabled || this.config.networkId === '' || this.config.joinKey === '') {
      this.started = false
      this.clientState = 'offline'
      this.clientLastError = 'network-incomplete'
      return
    }
    if (this.config.role === 'member' && this.config.gatewayUrl === '') {
      this.started = false
      this.clientState = 'offline'
      this.clientLastError = 'gateway-invalid'
      return
    }
    if (this.gatewayServer !== undefined) {
      try {
        await this.gatewayServer.start()
      } catch (error) {
        this.started = false
        this.clientLastError = `gateway-listen-failed: ${errorMessage(error)}`
        throw error
      }
    }
    try {
      await this.udp.start()
    } catch (error) {
      this.log(`udp socket unavailable, relay-only mode: ${errorMessage(error)}`)
    }
    this.maintenanceTimer = setInterval(() => this.maintenance(), 2_000)
    this.maintenanceTimer.unref?.()
    this.connectGateway()
    void this.probeStun()
  }

  async stop(): Promise<void> {
    if (!this.started && !this.gatewayServer?.running) return
    this.stopped = true
    this.started = false
    if (this.maintenanceTimer !== undefined) clearInterval(this.maintenanceTimer)
    this.maintenanceTimer = undefined
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    if (this.authTimer !== undefined) clearTimeout(this.authTimer)
    this.authTimer = undefined
    this.connectAbort?.abort()
    this.connectAbort = undefined
    const ws = this.gatewayWs
    this.gatewayWs = undefined
    if (ws !== undefined) {
      try {
        ws.destroy()
      } catch {
        // ignore
      }
    }
    for (const waiter of [...this.waiters.values()].flat()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('engine-stopped'))
    }
    this.waiters.clear()
    for (const session of this.sessions.values()) session.close(false, 'engine-stopped')
    this.sessions.clear()
    this.desiredPeers.clear()
    this.members.clear()
    this.presenceByNode.clear()
    this.clientState = 'offline'
    this.udp.close()
    if (this.gatewayServer !== undefined) await this.gatewayServer.stop().catch(() => undefined)
    await this.trustWrite.catch(() => undefined)
  }

  private log(message: string): void {
    this.options.log?.(message)
  }

  private notify(): void {
    try {
      this.options.onPeersChanged?.()
    } catch (error) {
      this.log(`peer changed callback failed: ${errorMessage(error)}`)
    }
  }

  private clientGatewayUrl(): string | undefined {
    if (this.config.role === 'gateway') {
      const host = this.config.gatewayBindHost === '0.0.0.0' ? '127.0.0.1' : this.config.gatewayBindHost
      return `http://${host}:${this.config.gatewayPort}`
    }
    return this.config.gatewayUrl === '' ? undefined : this.config.gatewayUrl
  }

  private gatewayWebSocketUrl(): string | undefined {
    const origin = this.clientGatewayUrl()
    if (origin === undefined) return undefined
    try {
      const url = new URL(origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.pathname = NETWORK_GATEWAY_WS_ROUTE
      url.search = ''
      url.hash = ''
      return url.toString()
    } catch {
      return undefined
    }
  }

  private targetUdpTarget(): { host: string; ports: number[] } | undefined {
    if (this.config.role === 'gateway') {
      const ports = this.gatewayServer?.boundUdpPorts ?? []
      if (ports.length === 0) return undefined
      let host =
        this.config.gatewayBindHost === '0.0.0.0'
          ? '127.0.0.1'
          : this.config.gatewayBindHost === '::' || this.config.gatewayBindHost === ''
            ? '::1'
            : this.config.gatewayBindHost
      if (this.config.gatewayUrl !== '') {
        try {
          host = bareHostname(new URL(this.config.gatewayUrl).hostname)
        } catch {
          // keep bind host fallback
        }
      }
      return { host: bareHostname(host), ports }
    }
    if (this.config.gatewayUrl === '') return undefined
    try {
      const url = new URL(this.config.gatewayUrl)
      if (url.protocol === 'https:' && url.port === '') return undefined
      const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
      const ports = [port, port + 1].filter((candidate) => candidate >= 1 && candidate <= 65535)
      return { host: bareHostname(url.hostname), ports }
    } catch {
      return undefined
    }
  }

  private targetUdpPorts(): number[] {
    if (this.config.role === 'gateway') return this.gatewayServer?.boundUdpPorts ?? []
    return this.targetUdpTarget()?.ports ?? []
  }

  private async probeStun(): Promise<void> {
    if (this.stopped) return
    const target = this.targetUdpTarget()
    if (target === undefined) return
    await this.udp.probeStun(target.host, target.ports).catch((error) => {
      this.log(`stun probe failed: ${errorMessage(error)}`)
    })
    this.publishPresence()
  }

  private buildPresence(): PeerPresence {
    const toolCatalog = this.options.getToolCatalogSummary?.()
    return {
      nodeId: this.identity.nodeId,
      displayName: this.displayName,
      ...(this.config.description.trim() === '' ? {} : { description: this.config.description.trim() }),
      publicKeyHex: this.identity.publicKeyHex,
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: this.options.pluginVersion,
      capabilities: [...NETWORK_CAPABILITIES],
      workspaces: this.options.getWorkspaces(),
      presets: this.options.getPresets?.() ?? [],
      ...(toolCatalog === undefined ? {} : { toolCatalog }),
      endpoints: this.udp.endpoints,
      natType: this.udp.gatewayNatType,
      updatedAt: this.now(),
    }
  }

  publishPresence(): void {
    if (this.stopped || this.clientState !== 'authorized' || this.gatewayWs === undefined || !this.gatewayWs.open)
      return
    try {
      this.gatewayWs.sendText(JSON.stringify({ type: 'presence', presence: this.buildPresence() }))
      this.lastPresenceSentAt = this.now()
    } catch (error) {
      this.clientLastError = errorMessage(error)
    }
  }

  private connectGateway(): void {
    if (this.stopped || this.gatewayWs !== undefined) return
    const wsUrl = this.gatewayWebSocketUrl()
    if (wsUrl === undefined) {
      this.clientLastError = 'gateway-invalid'
      return
    }
    this.fatalClientError = null
    this.clientState = 'connecting'
    this.clientLastError = null
    this.challenge = undefined
    const abort = new AbortController()
    this.connectAbort = abort
    connectWebSocket(wsUrl, { timeoutMs: 8_000, maxMessageBytes: 512 * 1024, signal: abort.signal })
      .then((ws) => {
        this.connectAbort = undefined
        if (this.stopped) {
          ws.destroy()
          return
        }
        this.gatewayWs = ws
        this.attachGatewaySocket(ws)
      })
      .catch((error) => {
        this.connectAbort = undefined
        if (this.stopped) return
        this.clientLastError = errorMessage(error)
        this.clientState = 'offline'
        this.scheduleReconnect()
        this.notify()
      })
  }

  private attachGatewaySocket(ws: MiniWebSocket): void {
    if (this.authTimer !== undefined) clearTimeout(this.authTimer)
    this.authTimer = setTimeout(() => {
      if (this.gatewayWs !== ws) return
      this.clientLastError = 'auth-timeout'
      try {
        ws.destroy()
      } catch {
        // ignore
      }
    }, 10_000)
    this.authTimer.unref?.()
    ws.on('message', (data: string | Buffer) => {
      if (this.gatewayWs !== ws) return
      if (Buffer.isBuffer(data)) {
        this.handleGatewayBinaryFrame(data)
        return
      }
      let message: Record<string, unknown>
      try {
        const parsed = JSON.parse(data) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch {
        return
      }
      this.handleGatewayMessage(ws, message)
    })
    ws.on('error', (error: Error) => {
      if (this.gatewayWs === ws) this.clientLastError = errorMessage(error)
    })
    ws.on('close', () => {
      if (this.gatewayWs !== ws) return
      this.gatewayWs = undefined
      this.challenge = undefined
      if (this.authTimer !== undefined) clearTimeout(this.authTimer)
      this.authTimer = undefined
      if (this.stopped) return
      this.clientState = this.fatalClientError === 'revoked' ? 'revoked' : 'offline'
      if (this.fatalClientError !== null) {
        if (this.fatalClientError === 'identity-mismatch') this.clientState = 'identity-mismatch'
        this.clientLastError = this.fatalClientError
        this.members.clear()
        this.presenceByNode.clear()
        this.desiredPeers.clear()
        this.closeSessions('gateway-fatal')
      } else {
        this.scheduleReconnect()
      }
      for (const waiter of [...this.waiters.values()].flat()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('gateway-disconnected'))
      }
      this.waiters.clear()
      this.notify()
    })
  }

  private handleGatewayMessage(ws: MiniWebSocket, message: Record<string, unknown>): void {
    switch (message.type) {
      case 'challenge':
        this.handleChallenge(ws, message)
        break
      case 'welcome':
        this.handleWelcome(message)
        break
      case 'state':
        this.handleClientStateMessage(message)
        break
      case 'members': {
        const members = parseMembers(message.members)
        if (members === undefined) return
        this.members = new Map(members.map((member) => [member.nodeId, member]))
        this.syncPresenceFromMembers()
        this.reconcilePeers()
        this.notify()
        break
      }
      case 'presence':
        this.handlePresenceMessage(message)
        break
      case 'error':
        if (typeof message.code === 'string') {
          this.clientLastError = message.code
          if (FATAL_CLIENT_ERRORS.has(message.code)) {
            this.fatalClientError = message.code
            if (message.code === 'revoked') this.clientState = 'revoked'
            if (message.code === 'identity-mismatch') this.clientState = 'identity-mismatch'
          }
          this.notify()
        }
        break
      default:
        break
    }
  }

  private handleChallenge(ws: MiniWebSocket, message: Record<string, unknown>): void {
    if (
      typeof message.challenge !== 'string' ||
      !/^[0-9a-f]{32,128}$/.test(message.challenge) ||
      message.networkId !== this.config.networkId ||
      typeof message.ts !== 'number'
    ) {
      this.clientLastError = message.networkId !== this.config.networkId ? 'network-mismatch' : 'challenge-invalid'
      this.fatalClientError = this.clientLastError
      ws.destroy()
      return
    }
    if (message.protocolVersion !== NETWORK_PROTOCOL_VERSION) {
      this.clientLastError = 'protocol-mismatch'
      this.fatalClientError = 'protocol-mismatch'
      ws.destroy()
      return
    }
    const challenge = message.challenge
    this.challenge = {
      networkId: this.config.networkId,
      challenge,
      ts: message.ts,
      protocolVersion: NETWORK_PROTOCOL_VERSION,
    }
    const presence = this.buildPresence()
    const ts = this.now()
    const auth = {
      type: 'auth',
      networkId: this.config.networkId,
      nodeId: this.identity.nodeId,
      publicKeyHex: this.identity.publicKeyHex,
      displayName: presence.displayName,
      // Carried on the bootstrap frame too, so a gateway member is described before its first presence.
      ...(presence.description === undefined ? {} : { description: presence.description }),
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: this.options.pluginVersion,
      capabilities: [...NETWORK_CAPABILITIES],
      workspaces: presence.workspaces,
      presets: presence.presets,
      endpoints: presence.endpoints,
      natType: presence.natType,
      ts,
      challenge,
      signature: signHex(gatewayAuthMessage(this.config.networkId, this.identity.nodeId, challenge, ts), this.identity),
      joinKeyProof: joinKeyProof(this.config.joinKey, this.config.networkId, this.identity.nodeId, challenge),
    }
    try {
      ws.sendText(JSON.stringify(auth))
    } catch (error) {
      this.clientLastError = errorMessage(error)
      ws.destroy()
    }
  }

  private handleWelcome(message: Record<string, unknown>): void {
    if (this.authTimer !== undefined) clearTimeout(this.authTimer)
    this.authTimer = undefined
    if (message.networkId !== this.config.networkId) {
      this.clientLastError = 'network-mismatch'
      this.fatalClientError = 'network-mismatch'
      this.gatewayWs?.destroy()
      return
    }
    const state = message.state
    if (state !== 'pending' && state !== 'authorized' && state !== 'paused' && state !== 'revoked') return
    this.clientState = state
    this.clientLastError = null
    this.lastConnectedAt = this.now()
    this.reconnectAttempt = 0
    this.fatalClientError = null
    if (state === 'authorized') {
      this.publishPresence()
      this.reconcilePeers()
      // Refresh STUN mapping shortly after a reconnect as NAT bindings may have changed.
      void this.probeStun()
    } else {
      this.closeSessions('not-authorized')
      this.desiredPeers.clear()
    }
    this.notify()
  }

  private handleClientStateMessage(message: Record<string, unknown>): void {
    const state = message.state
    if (state !== 'pending' && state !== 'authorized' && state !== 'paused' && state !== 'revoked') return
    this.clientState = state
    if (state === 'revoked') {
      this.fatalClientError = 'revoked'
      this.closeSessions('revoked')
      this.desiredPeers.clear()
    } else if (state === 'paused' || state === 'pending') {
      this.closeSessions('paused')
      this.desiredPeers.clear()
    } else {
      this.publishPresence()
      this.reconcilePeers()
    }
    this.notify()
  }

  private syncPresenceFromMembers(): void {
    if (this.clientState !== 'authorized') {
      this.presenceByNode.clear()
      return
    }
    const next = new Map<string, PeerPresence>()
    for (const member of this.members.values()) {
      if (member.nodeId === this.identity.nodeId) continue
      if (member.state === 'authorized' && member.presence !== null) next.set(member.nodeId, member.presence)
    }
    this.presenceByNode = next
  }

  private handlePresenceMessage(message: Record<string, unknown>): void {
    const nodeId = normalizeNodeId(message.nodeId)
    if (nodeId === undefined || nodeId === this.identity.nodeId) return
    if (this.clientState !== 'authorized') return
    if (message.presence === null) {
      this.presenceByNode.delete(nodeId)
      const member = this.members.get(nodeId)
      if (member !== undefined) this.members.set(nodeId, { ...member, online: false, presence: null })
      this.reconcilePeers()
      this.notify()
      return
    }
    const presence = parsePeerPresence(message.presence)
    if (presence === undefined || presence.nodeId !== nodeId) return
    this.presenceByNode.set(nodeId, presence)
    const member = this.members.get(nodeId)
    if (member !== undefined) {
      this.members.set(nodeId, {
        ...member,
        displayName: presence.displayName,
        publicKeyHex: presence.publicKeyHex,
        online: true,
        presence,
      })
    }
    this.reconcilePeers()
    this.notify()
  }

  private handleGatewayBinaryFrame(data: Buffer): void {
    const frame = decodeWireFrame(data)
    if (frame === undefined || frame.dst !== this.identity.nodeId) return
    this.handlePeerFrame(frame, { kind: 'gateway' })
  }

  private handleUdpFrame(raw: Buffer, endpoint: UdpEndpoint): void {
    const frame = decodeWireFrame(raw)
    if (frame === undefined || frame.dst !== this.identity.nodeId) return
    this.handlePeerFrame(frame, { kind: 'udp', endpoint })
  }

  private handlePeerFrame(frame: WireFrame, via: { kind: 'gateway' } | { kind: 'udp'; endpoint: UdpEndpoint }): void {
    if (this.stopped) return
    const nodeId = frame.src
    let session = this.sessions.get(nodeId)
    if (session === undefined) {
      if (!this.desiredPeers.has(nodeId) && !this.presenceByNode.has(nodeId)) return
      this.reconcilePeers()
      session = this.sessions.get(nodeId)
    }
    if (session === undefined) return
    if (via.kind === 'udp') session.handleRaw(frame, { kind: 'udp', endpoint: via.endpoint })
    else session.handleRaw(frame, { kind: 'gateway' })
  }

  private pinOrVerify(
    nodeId: string,
    publicKeyHex: string,
    displayName: string,
  ): { ok: boolean; state: PeerTrustState } {
    const existing = this.trustPins.get(nodeId)
    if (existing === undefined) {
      const now = this.now()
      const record: TrustPinRecord = {
        nodeId,
        displayName,
        publicKeyHex,
        pinnedAt: now,
        updatedAt: now,
        disabled: false,
        trusted: false,
        autoSwitch: true,
      }
      this.trustPins.set(nodeId, record)
      this.persistTrust(record)
      this.mismatchByNode.delete(nodeId)
      return { ok: true, state: 'pinned' }
    }
    if (existing.disabled) return { ok: false, state: 'disabled' }
    if (existing.publicKeyHex !== publicKeyHex) {
      this.mismatchByNode.set(nodeId, { observedPublicKeyHex: publicKeyHex, displayName })
      return { ok: false, state: 'identity-mismatch' }
    }
    this.mismatchByNode.delete(nodeId)
    return { ok: true, state: existing.trusted ? 'trusted' : 'pinned' }
  }

  private persistTrust(record: TrustPinRecord): void {
    this.trustWrite = this.trustWrite
      .then(async () => {
        await this.store.setTrustPin(record)
      })
      .catch((error) => {
        this.log(`trust pin persist failed: ${errorMessage(error)}`)
      })
  }

  private trustStateFor(nodeId: string): PeerTrustState {
    if (this.mismatchByNode.has(nodeId)) return 'identity-mismatch'
    const pin = this.trustPins.get(nodeId)
    if (pin === undefined) {
      const member = this.members.get(nodeId)
      return member?.presence !== null && member?.presence !== undefined ? 'pinned' : 'disabled'
    }
    if (pin.disabled) return 'disabled'
    return pin.trusted ? 'trusted' : 'pinned'
  }

  private reconcilePeers(): void {
    if (this.stopped) return
    if (this.clientState !== 'authorized' || this.gatewayWs?.open !== true) {
      this.desiredPeers = new Map()
      this.closeSessions('not-authorized')
      return
    }
    const nextDesired = new Map<string, PeerPresence>()
    this.incompatibleReasons.clear()
    for (const [nodeId, presence] of this.presenceByNode) {
      if (nodeId === this.identity.nodeId) continue
      const compatibility = compatiblePresence(presence)
      if (!compatibility.compatible) {
        this.incompatibleReasons.set(nodeId, compatibility.reason ?? 'protocol-mismatch')
        continue
      }
      const trust = this.pinOrVerify(nodeId, presence.publicKeyHex, presence.displayName)
      if (!trust.ok) continue
      nextDesired.set(nodeId, presence)
    }
    let changed = false
    for (const [nodeId, session] of [...this.sessions]) {
      if (!nextDesired.has(nodeId)) {
        this.sessions.delete(nodeId)
        this.rejectWaiters(nodeId, new Error('peer-unavailable'))
        session.close(false, 'peer-unavailable')
        changed = true
      }
    }
    for (const [nodeId, presence] of nextDesired) {
      const runtime = this.runtimeState(nodeId)
      let session = this.sessions.get(nodeId)
      if (session === undefined) {
        const peer = {
          nodeId,
          publicKeyHex: presence.publicKeyHex,
          displayName: presence.displayName,
        }
        let nextSession!: PeerSession
        nextSession = new PeerSession({
          local: this.identity,
          networkId: this.config.networkId,
          peer,
          now: this.now,
          sendGateway: (frame) => this.sendGatewayFrame(frame),
          sendUdp: (frame, endpoint) => this.udp.send(frame, endpoint),
          isGatewayReady: () => this.gatewayWs?.open === true && this.clientState === 'authorized',
          verifyPeerKey: (candidateNodeId, publicKeyHex) => {
            const member = this.members.get(candidateNodeId)
            if (member === undefined || member.state !== 'authorized') return false
            if (member.publicKeyHex !== publicKeyHex) return false
            return this.pinOrVerify(candidateNodeId, publicKeyHex, member.displayName).ok
          },
          classifyUdp: (endpoint) => classifyUdpEndpoint(endpoint.host, this.udp.localAddresses),
          onOpenStream: (kind, stream) => {
            if (kind === 'rpc') return this.options.onRpcStream(nodeId, stream)
            if (kind === 'exec') return this.options.onExecStream(nodeId, stream)
            return false
          },
          onEvent: (event) => this.handleSessionEvent(nodeId, nextSession, event),
          log: (message) => this.log(message),
        })
        session = nextSession
        this.sessions.set(nodeId, session)
        runtime.lastAttemptAt = this.now()
        runtime.lastError = null
        changed = true
      }
      const endpoints = peerEndpoints(presence)
      session.setUdpEndpoints(endpoints)
      session.start()
    }
    this.desiredPeers = nextDesired
    this.prunePeerDiagnostics()
    if (changed) this.notify()
  }

  private prunePeerDiagnostics(): void {
    const active = new Set<string>([...this.members.keys(), ...this.presenceByNode.keys(), ...this.sessions.keys()])
    for (const nodeId of [...this.peerRuntime.keys()]) {
      if (!active.has(nodeId)) this.peerRuntime.delete(nodeId)
    }
    for (const nodeId of [...this.mismatchByNode.keys()]) {
      if (!active.has(nodeId)) this.mismatchByNode.delete(nodeId)
    }
    for (const nodeId of [...this.incompatibleReasons.keys()]) {
      if (!active.has(nodeId)) this.incompatibleReasons.delete(nodeId)
    }
  }

  private sendGatewayFrame(frame: Buffer): boolean {
    const ws = this.gatewayWs
    if (ws === undefined || !ws.open || this.clientState !== 'authorized') return false
    try {
      return ws.sendBinary(frame)
    } catch {
      return false
    }
  }

  private runtimeState(nodeId: string): EnginePeerRuntime {
    let state = this.peerRuntime.get(nodeId)
    if (state === undefined) {
      state = { lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0 }
      this.peerRuntime.set(nodeId, state)
    }
    return state
  }

  private handleSessionEvent(nodeId: string, session: PeerSession, event: PeerSessionEvent): void {
    if (this.sessions.get(nodeId) !== session) return
    const runtime = this.runtimeState(nodeId)
    if (event.type === 'open') {
      runtime.lastSuccessAt = this.now()
      runtime.lastError = null
      runtime.consecutiveFailures = 0
      this.resolveWaiters(nodeId, session)
      this.notify()
      return
    }
    if (event.type === 'path' || event.type === 'rtt') {
      this.notify()
      return
    }
    if (event.type === 'error') {
      runtime.lastError = event.error?.message ?? 'peer-error'
      this.notify()
      return
    }
    if (event.type === 'close') {
      this.sessions.delete(nodeId)
      const reason = event.reason ?? 'closed'
      if (reason !== 'peer-unavailable' && !reason.startsWith('engine-') && reason !== 'not-authorized') {
        runtime.consecutiveFailures += 1
        runtime.lastError = reason
      }
      this.rejectWaiters(nodeId, new Error(reason))
      this.notify()
    }
  }

  private resolveWaiters(nodeId: string, session: PeerSession): void {
    const list = this.waiters.get(nodeId)
    if (list === undefined) return
    this.waiters.delete(nodeId)
    for (const waiter of list) {
      clearTimeout(waiter.timer)
      waiter.resolve(session)
    }
  }

  private rejectWaiters(nodeId: string, error: Error): void {
    const list = this.waiters.get(nodeId)
    if (list === undefined) return
    this.waiters.delete(nodeId)
    for (const waiter of list) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  private ensureSession(nodeId: string, timeoutMs = 6_000): Promise<PeerSession> {
    if (this.stopped) return Promise.reject(new Error('engine-stopped'))
    const existing = this.sessions.get(nodeId)
    if (existing?.isOpen === true) return Promise.resolve(existing)
    if (!this.desiredPeers.has(nodeId) && !this.presenceByNode.has(nodeId)) {
      return Promise.reject(new Error('node-offline'))
    }
    // Re-evaluate presence/trust so disabled and incompatible peers are rejected consistently.
    if (!this.desiredPeers.has(nodeId)) this.reconcilePeers()
    const session = this.sessions.get(nodeId)
    if (session?.isOpen === true) return Promise.resolve(session)
    if (session === undefined) return Promise.reject(new Error('node-offline'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(nodeId)
        if (list !== undefined) {
          const index = list.indexOf(waiter)
          if (index >= 0) list.splice(index, 1)
          if (list.length === 0) this.waiters.delete(nodeId)
        }
        reject(new Error('node-offline'))
      }, timeoutMs)
      timer.unref?.()
      const waiter: OpenWaiter = { resolve, reject, timer }
      const list = this.waiters.get(nodeId) ?? []
      list.push(waiter)
      this.waiters.set(nodeId, list)
      session.start()
    })
  }

  async requestRpc(
    nodeId: string,
    body: unknown,
    timeoutMs = 30_000,
    signal?: AbortSignal,
    options: { idleTimeoutMs?: number } = {},
  ): Promise<unknown> {
    if (signal?.aborted) throw new Error('cancelled')
    if (!this.desiredPeers.has(nodeId)) throw new Error('node-offline')
    const session = await this.awaitAbortable(this.ensureSession(nodeId, Math.min(timeoutMs, 8_000)), signal)
    if (signal === undefined) return session.requestRpc(body, timeoutMs, undefined, options)
    return session.requestRpc(body, timeoutMs, signal, options)
  }

  private awaitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(new Error('cancelled'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        cleanup()
        reject(new Error('cancelled'))
      }
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error: unknown) => {
          cleanup()
          reject(error)
        },
      )
    })
  }

  async openExecStream(nodeId: string, timeoutMs = 10_000): Promise<PeerStream> {
    if (!this.desiredPeers.has(nodeId)) throw new Error('node-offline')
    const session = await this.ensureSession(nodeId, timeoutMs)
    return session.openStream('exec', timeoutMs)
  }

  sessionFor(nodeId: string): PeerSession | undefined {
    return this.sessions.get(nodeId)
  }

  private closeSessions(reason: string): void {
    const current = [...this.sessions.values()]
    this.sessions.clear()
    for (const session of current) {
      try {
        session.close(false, reason)
      } catch {
        // ignore
      }
    }
    for (const nodeId of [...this.waiters.keys()]) this.rejectWaiters(nodeId, new Error(reason))
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined || this.fatalClientError !== null) return
    if (this.clientState === 'revoked' || this.clientState === 'paused' || this.clientState === 'pending') return
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5))
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.stopped) return
      this.connectGateway()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private maintenance(): void {
    if (this.stopped) return
    if (this.gatewayWs === undefined && this.reconnectTimer === undefined && this.fatalClientError === null) {
      if (this.clientState === 'offline' || this.clientState === 'connecting') this.scheduleReconnect()
    }
    if (this.clientState === 'authorized' && this.gatewayWs?.open === true) {
      this.reconcilePeers()
      if (this.now() - this.lastPresenceSentAt >= 20_000) this.publishPresence()
      this.gatewayWs.ping()
    }
  }

  async trustPeer(nodeId: string, action: 'repin' | 'disable' | 'enable'): Promise<void> {
    const normalized = normalizeNodeId(nodeId)
    if (normalized === undefined) throw new Error('identity-invalid')
    const now = this.now()
    const observed =
      this.mismatchByNode.get(normalized) ??
      (() => {
        const presence = this.presenceByNode.get(normalized) ?? this.members.get(normalized)?.presence
        if (presence === null || presence === undefined) return undefined
        return { observedPublicKeyHex: presence.publicKeyHex, displayName: presence.displayName }
      })()
    const existing = this.trustPins.get(normalized)
    if (action === 'repin') {
      if (observed === undefined) throw new Error('peer-unknown')
      const record: TrustPinRecord = {
        nodeId: normalized,
        displayName: observed.displayName,
        publicKeyHex: observed.observedPublicKeyHex,
        pinnedAt: existing?.pinnedAt ?? now,
        updatedAt: now,
        disabled: false,
        trusted: true,
        // Re-pinning restores trust in the key, not the owner's switching preference.
        autoSwitch: existing?.autoSwitch ?? true,
      }
      this.trustPins.set(normalized, record)
      this.mismatchByNode.delete(normalized)
      const runtime = this.peerRuntime.get(normalized)
      if (runtime !== undefined) runtime.consecutiveFailures = 0
      await this.store.setTrustPin(record).catch((error) => {
        this.log(`trust pin persist failed: ${errorMessage(error)}`)
      })
      this.reconcilePeers()
      this.notify()
      return
    }
    if (action === 'disable') {
      if (existing === undefined) throw new Error('peer-unknown')
      const record: TrustPinRecord = { ...existing, disabled: true, updatedAt: now }
      this.trustPins.set(normalized, record)
      await this.store.setTrustPin(record).catch((error) => {
        this.log(`trust pin persist failed: ${errorMessage(error)}`)
      })
      const session = this.sessions.get(normalized)
      if (session !== undefined) {
        this.sessions.delete(normalized)
        this.rejectWaiters(normalized, new Error('trust-disabled'))
        session.close(false, 'trust-disabled')
      }
      const runtime = this.runtimeState(normalized)
      runtime.lastError = 'trust-disabled'
      this.reconcilePeers()
      this.notify()
      return
    }
    // enable
    if (existing === undefined) {
      if (observed === undefined) throw new Error('peer-unknown')
      const record: TrustPinRecord = {
        nodeId: normalized,
        displayName: observed.displayName,
        publicKeyHex: observed.observedPublicKeyHex,
        pinnedAt: now,
        updatedAt: now,
        disabled: false,
        trusted: true,
        autoSwitch: true,
      }
      this.trustPins.set(normalized, record)
      await this.store.setTrustPin(record).catch((error) => {
        this.log(`trust pin persist failed: ${errorMessage(error)}`)
      })
    } else {
      const record: TrustPinRecord = { ...existing, disabled: false, trusted: true, updatedAt: now }
      this.trustPins.set(normalized, record)
      await this.store.setTrustPin(record).catch((error) => {
        this.log(`trust pin persist failed: ${errorMessage(error)}`)
      })
    }
    const runtime = this.runtimeState(normalized)
    runtime.lastError = null
    runtime.consecutiveFailures = 0
    this.reconcilePeers()
    this.notify()
  }

  /**
   * Owner preference: keep a trusted peer in or out of agent-driven automatic switching.
   * Writes the persisted pin and the engine copy together, so diagnostics never report the
   * previous value after a toggle.
   * @returns whether the preference actually changed.
   */
  async setTrustAutoSwitch(nodeId: string, autoSwitch: boolean): Promise<boolean> {
    const normalized = normalizeNodeId(nodeId)
    if (normalized === undefined) throw new Error('identity-invalid')
    const existing = this.trustPins.get(normalized)
    if (existing === undefined) throw new Error('peer-unknown')
    if (existing.autoSwitch === autoSwitch) return false
    const record: TrustPinRecord = { ...existing, autoSwitch, updatedAt: this.now() }
    this.trustPins.set(normalized, record)
    await this.store.setTrustPin(record).catch((error) => {
      this.log(`trust pin persist failed: ${errorMessage(error)}`)
    })
    this.notify()
    return true
  }

  async gatewayAction(action: 'approve' | 'pause' | 'revoke' | 'remove', nodeId: string): Promise<GatewayMemberView[]> {
    if (this.gatewayServer === undefined) throw new Error('gateway-not-running')
    switch (action) {
      case 'approve':
        return this.gatewayServer.approveMember(nodeId)
      case 'pause':
        return this.gatewayServer.pauseMember(nodeId)
      case 'revoke':
        return this.gatewayServer.revokeMember(nodeId)
      case 'remove':
        return this.gatewayServer.removeMember(nodeId)
    }
  }

  peers(): EnginePeerSnapshot[] {
    const peers: EnginePeerSnapshot[] = []
    for (const [nodeId, member] of this.members) {
      if (nodeId === this.identity.nodeId) continue
      if (member.state !== 'authorized' && member.state !== 'paused') continue
      const presence = this.presenceByNode.get(nodeId) ?? null
      const session = this.sessions.get(nodeId)
      const runtime = this.peerRuntime.get(nodeId)
      const compatibility =
        presence === null
          ? {
              compatible: this.incompatibleReasons.get(nodeId) === undefined,
              reason: this.incompatibleReasons.get(nodeId),
            }
          : compatiblePresence(presence)
      const transport = this.sessionTransport(session)
      const trustState = this.trustStateFor(nodeId)
      const currentError =
        trustState === 'identity-mismatch'
          ? 'identity-mismatch'
          : (session?.lastFailure?.message ?? runtime?.lastError ?? compatibility.reason ?? null)
      peers.push({
        nodeId,
        displayName: presence?.displayName ?? member.displayName,
        publicKeyHex: presence?.publicKeyHex ?? member.publicKeyHex,
        online: presence !== null && member.state === 'authorized',
        compatible: compatibility.compatible,
        ...(compatibility.reason !== undefined ? { incompatibleReason: compatibility.reason } : {}),
        transport: trustState === 'disabled' || trustState === 'identity-mismatch' ? 'none' : transport,
        sessionStatus: session === undefined ? 'none' : session.status,
        rttMs: session?.currentRttMs ?? null,
        trustState,
        lastError: currentError,
        lastAttemptAt: runtime?.lastAttemptAt ?? null,
        lastSuccessAt: runtime?.lastSuccessAt ?? null,
        consecutiveFailures: runtime?.consecutiveFailures ?? 0,
        presence,
      })
    }
    return peers.sort(
      (left, right) => left.displayName.localeCompare(right.displayName) || left.nodeId.localeCompare(right.nodeId),
    )
  }

  peerDiagnostics(): NetworkPeerDiagnostics[] {
    return this.peers().map((peer) => ({
      nodeId: peer.nodeId,
      name: peer.displayName,
      description: peer.presence?.description ?? '',
      autoSwitch: this.trustPins.get(peer.nodeId)?.autoSwitch !== false,
      transport: peer.sessionStatus === 'open' ? peer.transport : 'none',
      status: peer.online ? 'online' : 'offline',
      lastAttemptAt: peer.lastAttemptAt,
      lastSuccessAt: peer.lastSuccessAt,
      lastError: peer.online ? peer.lastError : (peer.lastError ?? 'peer-offline'),
      consecutiveFailures: peer.consecutiveFailures,
      execRegistered: peer.sessionStatus === 'open',
      protocolVersion: peer.presence?.protocolVersion ?? null,
      pluginVersion: peer.presence?.pluginVersion ?? null,
      capabilities: peer.presence?.capabilities ?? [],
      compatible: peer.presence === null ? null : peer.compatible,
      ...(peer.incompatibleReason !== undefined ? { incompatibleReason: peer.incompatibleReason } : {}),
      rttMs: peer.rttMs,
      publicKeyFingerprint: keyFingerprint(peer.publicKeyHex),
      trustState: peer.trustState,
    }))
  }

  private sessionTransport(session: PeerSession | undefined): NetworkNodeTransport {
    if (session === undefined || !session.isOpen) return 'none'
    const path: PeerTransportPath = session.transport
    if (path === 'lan' || path === 'p2p' || path === 'relay') return path
    return 'none'
  }
}
