import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createSocket, type Socket as UdpSocket } from 'node:dgram'
import {
  gatewayAuthMessage,
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  randomHex,
  stunMessage,
  verifyHexSignature,
  verifyJoinKeyProof,
  verifySelfCertifyingNodeId,
  type IdentityKeyPair,
} from './crypto.js'
import {
  MAX_WIRE_FRAME_BYTES,
  NETWORK_GATEWAY_WS_ROUTE,
  WIRE_HEADER_BYTES,
  decodeWireHeaderOnly,
  parsePeerPresence,
  type GatewayMemberView,
  type PeerPresence,
} from './protocol.js'
import { NETWORK_CAPABILITIES, NETWORK_PROTOCOL_VERSION } from './types.js'
import { normalizeSharedWorkspaces } from './config.js'
import type { GatewayMemberRecord, NetworkStore } from './store.js'
import { acceptWebSocket, MiniWebSocket } from './ws.js'

export interface GatewayServerOptions {
  networkId: string
  joinKey: string
  bindHost: string
  port: number
  pendingApproval: boolean
  identity: IdentityKeyPair
  store: NetworkStore
  log?: (message: string) => void
  onMembersChanged?: () => void
  now?: () => number
}

type GatewayConnectionState =
  | 'challenging'
  | 'authenticated'
  | 'pending'
  | 'authorized'
  | 'paused'
  | 'revoked'
  | 'closed'

interface GatewayConnection {
  ws: MiniWebSocket
  challenge: string
  challengeAt: number
  challengeTimer: ReturnType<typeof setTimeout>
  state: GatewayConnectionState
  nodeId?: string
  publicKeyHex?: string
  displayName?: string
  presence?: PeerPresence
}

interface StunMessage {
  type: 'stun'
  networkId: string
  nodeId: string
  publicKeyHex?: string
  nonce: string
  ts: number
  signature: string
}

function safeClose(ws: MiniWebSocket, code = 1000, reason = ''): void {
  try {
    ws.close(code, reason)
  } catch {
    ws.destroy()
  }
}

function validUpgradeRequest(request: IncomingMessage): boolean {
  const header = (value: string | string[] | undefined): string =>
    Array.isArray(value) ? value.join(', ') : (value ?? '')
  const rawHost = header(request.headers.host).trim()
  if (rawHost === '') return false
  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${rawHost}`)
  } catch {
    return false
  }
  if (
    hostUrl.username !== '' ||
    hostUrl.password !== '' ||
    hostUrl.pathname !== '/' ||
    hostUrl.search !== '' ||
    hostUrl.hash !== ''
  )
    return false
  const origin = header(request.headers.origin).trim()
  if (origin === '') return true
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
    if (
      originUrl.username !== '' ||
      originUrl.password !== '' ||
      originUrl.pathname !== '/' ||
      originUrl.search !== '' ||
      originUrl.hash !== ''
    )
      return false
    return originUrl.host.toLowerCase() === hostUrl.host.toLowerCase()
  } catch {
    return false
  }
}

function ipv6BindHostFor(bindHost: string): string | undefined {
  if (bindHost === '0.0.0.0' || bindHost === '' || bindHost === '::') return '::'
  if (bindHost === '127.0.0.1' || bindHost === 'localhost') return '::1'
  if (bindHost.includes(':')) return bindHost
  return undefined
}

/**
 * Embedded hub gateway: authenticates network members with Ed25519 + joinKey proof, tracks
 * online presence/endpoints, routes opaque encrypted binary frames between authorized
 * members, and answers UDP STUN probes on two ports. It never holds peer E2EE keys and cannot
 * decrypt peer frames.
 */
export class GatewayServer {
  private readonly options: GatewayServerOptions
  private readonly now: () => number
  private server: Server | undefined
  private udpSockets: UdpSocket[] = []
  private readonly udpPorts: number[] = []
  private readonly connections = new Map<string, GatewayConnection>()
  private readonly allConnections = new Set<GatewayConnection>()
  private readonly presenceByNode = new Map<string, PeerPresence>()
  private startError: string | null = null
  private started = false
  private closing = false

  constructor(options: GatewayServerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  get running(): boolean {
    return this.started && this.server !== undefined
  }

  get lastError(): string | null {
    return this.startError
  }

  get boundUdpPorts(): number[] {
    return [...this.udpPorts]
  }

  get boundUrl(): string {
    const host = this.options.bindHost === '0.0.0.0' ? '127.0.0.1' : this.options.bindHost
    return `http://${host}:${this.options.port}`
  }

  async start(): Promise<void> {
    if (this.started) return
    this.closing = false
    this.startError = null
    const self = this.options.identity
    const existingSelf = this.options.store.getGatewayMember(self.nodeId)
    if (existingSelf === undefined) {
      const now = this.now()
      await this.options.store.upsertGatewayMember({
        nodeId: self.nodeId,
        displayName: this.selfName(),
        publicKeyHex: self.publicKeyHex,
        state: 'authorized',
        joinedAt: now,
        updatedAt: now,
      })
    } else if (existingSelf.state !== 'authorized' || existingSelf.displayName !== this.selfName()) {
      await this.options.store.upsertGatewayMember({
        ...existingSelf,
        displayName: this.selfName(),
        state: 'authorized',
        updatedAt: this.now(),
      })
    }
    const server = createServer((_request, response) => {
      response.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ error: 'not-found' }))
    })
    server.on('upgrade', (request, socket, head) => {
      try {
        if (!validUpgradeRequest(request)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        const path = new URL(request.url ?? '/', 'http://gateway.local').pathname
        if (path !== NETWORK_GATEWAY_WS_ROUTE) {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          return
        }
        const ws = acceptWebSocket(request, socket, head, { maxMessageBytes: 512 * 1024 })
        if (ws === undefined) return
        this.acceptConnection(ws)
      } catch {
        socket.destroy()
      }
    })
    server.on('clientError', (_error, socket) => {
      try {
        socket.destroy()
      } catch {
        // ignore
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.options.bindHost, () => {
        server.off('error', reject)
        resolve()
      })
    }).catch((error) => {
      this.startError = error instanceof Error ? error.message : String(error)
      throw error
    })
    this.server = server
    this.started = true
    // STUN sockets are best-effort: the WSS relay still works if UDP ports are unavailable.
    const ipv6BindHost = ipv6BindHostFor(this.options.bindHost)
    for (const offset of [0, 1]) {
      const port = this.options.port + offset
      if (port > 65535) continue
      let bound = false
      try {
        const socket = createSocket('udp4')
        socket.on('message', (message, rinfo) => this.handleStun(message, rinfo.address, rinfo.port, socket))
        socket.on('error', (error) => {
          this.options.log?.(`dev-kit: gateway udp error on ${port}: ${error.message}`)
        })
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject)
          socket.bind(port, this.options.bindHost, () => {
            socket.off('error', reject)
            resolve()
          })
        })
        this.udpSockets.push(socket)
        bound = true
      } catch (error) {
        this.options.log?.(
          `dev-kit: gateway udp port ${port} unavailable: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (ipv6BindHost !== undefined) {
        try {
          const socket6 = createSocket({ type: 'udp6', ipv6Only: true })
          socket6.on('message', (message, rinfo) => this.handleStun(message, rinfo.address, rinfo.port, socket6))
          socket6.on('error', (error) => {
            this.options.log?.(`dev-kit: gateway udp6 error on ${port}: ${error.message}`)
          })
          await new Promise<void>((resolve, reject) => {
            socket6.once('error', reject)
            socket6.bind(port, ipv6BindHost, () => {
              socket6.off('error', reject)
              resolve()
            })
          })
          this.udpSockets.push(socket6)
          bound = true
        } catch (error) {
          this.options.log?.(
            `dev-kit: gateway udp6 port ${port} unavailable: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      if (bound && !this.udpPorts.includes(port)) this.udpPorts.push(port)
    }
  }

  private selfName(): string {
    return `gateway-${this.options.identity.nodeId.slice(0, 4)}`
  }

  private acceptConnection(ws: MiniWebSocket): void {
    const challenge = randomHex(16)
    const connection: GatewayConnection = {
      ws,
      challenge,
      challengeAt: this.now(),
      challengeTimer: setTimeout(() => {
        if (connection.state === 'challenging') safeClose(ws, 4008, 'auth-timeout')
      }, 10_000),
      state: 'challenging',
    }
    connection.challengeTimer.unref?.()
    this.allConnections.add(connection)
    ws.on('message', (data: string | Buffer) => this.onMessage(connection, data))
    ws.on('error', () => undefined)
    ws.on('close', () => this.onClose(connection))
    ws.sendText(
      JSON.stringify({
        type: 'challenge',
        networkId: this.options.networkId,
        challenge,
        ts: connection.challengeAt,
        protocolVersion: NETWORK_PROTOCOL_VERSION,
      }),
    )
  }

  private sendJson(connection: GatewayConnection, message: unknown): void {
    try {
      connection.ws.sendText(JSON.stringify(message))
    } catch {
      safeClose(connection.ws, 1011, 'send-failed')
    }
  }

  private failAuth(connection: GatewayConnection, code: string, message?: string): void {
    this.sendJson(connection, { type: 'error', code, ...(message !== undefined ? { message } : {}) })
    safeClose(connection.ws, 4003, code)
  }

  private onMessage(connection: GatewayConnection, data: string | Buffer): void {
    if (connection.state === 'closed' || this.closing) return
    if (Buffer.isBuffer(data)) {
      this.routeBinary(connection, data)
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
    if (message.type === 'auth') {
      void this.handleAuth(connection, message)
      return
    }
    if (connection.state === 'challenging') return
    if (message.type === 'presence') {
      this.handlePresence(connection, message)
      return
    }
    if (message.type === 'ping') {
      this.sendJson(connection, { type: 'pong', ts: this.now() })
    }
  }

  private async handleAuth(connection: GatewayConnection, message: Record<string, unknown>): Promise<void> {
    if (connection.state !== 'challenging') {
      this.failAuth(connection, 'already-authenticated')
      return
    }
    const now = this.now()
    if (typeof message.challenge !== 'string' || message.challenge !== connection.challenge) {
      this.failAuth(connection, 'challenge-invalid')
      return
    }
    if (typeof message.ts !== 'number' || !Number.isFinite(message.ts) || Math.abs(now - message.ts) > 5 * 60_000) {
      this.failAuth(connection, 'auth-expired')
      return
    }
    if (message.networkId !== this.options.networkId) {
      this.failAuth(connection, 'network-mismatch')
      return
    }
    const nodeId = normalizeNodeId(message.nodeId)
    const publicKeyHex = normalizePublicKeyHex(message.publicKeyHex)
    if (nodeId === undefined || publicKeyHex === undefined || !verifySelfCertifyingNodeId(nodeId, publicKeyHex)) {
      this.failAuth(connection, 'identity-invalid')
      return
    }
    if (
      typeof message.signature !== 'string' ||
      !verifyHexSignature(
        gatewayAuthMessage(this.options.networkId, nodeId, connection.challenge, message.ts),
        publicKeyHex,
        message.signature,
      )
    ) {
      this.failAuth(connection, 'signature-invalid')
      return
    }
    if (message.protocolVersion !== NETWORK_PROTOCOL_VERSION) {
      this.failAuth(connection, 'protocol-mismatch')
      return
    }
    if (
      !Array.isArray(message.capabilities) ||
      message.capabilities.some((item) => typeof item !== 'string' || item.length === 0) ||
      !NETWORK_CAPABILITIES.every((capability) => (message.capabilities as string[]).includes(capability))
    ) {
      this.failAuth(connection, 'capabilities-mismatch')
      return
    }
    const presence = parsePeerPresence({
      nodeId,
      displayName: message.displayName,
      description: message.description,
      publicKeyHex,
      protocolVersion: message.protocolVersion,
      pluginVersion: message.pluginVersion,
      capabilities: message.capabilities,
      workspaces: normalizeSharedWorkspaces(message.workspaces),
      presets: message.presets,
      endpoints: message.endpoints,
      natType: message.natType,
      updatedAt: now,
    })
    if (presence === undefined) {
      this.failAuth(connection, 'presence-invalid')
      return
    }
    const existing = this.options.store.getGatewayMember(nodeId)
    const joinKeyProof = typeof message.joinKeyProof === 'string' ? message.joinKeyProof : ''
    const hasValidJoinKeyProof =
      joinKeyProof !== '' &&
      verifyJoinKeyProof(this.options.joinKey, this.options.networkId, nodeId, connection.challenge, joinKeyProof)
    if (existing !== undefined) {
      // Membership is identified by the self-certifying node id; a different key is impossible
      // without a hash collision, but keep the explicit mismatch guard for corrupted stores.
      if (existing.publicKeyHex !== publicKeyHex) {
        this.failAuth(connection, 'identity-mismatch')
        return
      }
      if (existing.state === 'revoked') {
        this.sendJson(connection, { type: 'state', state: 'revoked' })
        this.failAuth(connection, 'revoked')
        return
      }
      // Existing members do not need the current join key to reconnect.
    } else if (!hasValidJoinKeyProof) {
      this.failAuth(connection, 'join-key-required')
      return
    }
    let member: GatewayMemberRecord
    if (existing === undefined) {
      member = {
        nodeId,
        displayName: presence.displayName,
        publicKeyHex,
        state: this.options.pendingApproval ? 'pending' : 'authorized',
        joinedAt: now,
        updatedAt: now,
      }
      await this.options.store.upsertGatewayMember(member)
    } else {
      member =
        existing.displayName === presence.displayName
          ? existing
          : { ...existing, displayName: presence.displayName, updatedAt: now }
      if (member !== existing) await this.options.store.upsertGatewayMember(member)
    }
    if (!connection.ws.open) return
    clearTimeout(connection.challengeTimer)
    connection.state = member.state
    connection.nodeId = nodeId
    connection.publicKeyHex = publicKeyHex
    connection.displayName = presence.displayName
    connection.presence = presence
    const previous = this.connections.get(nodeId)
    this.connections.set(nodeId, connection)
    if (previous !== undefined && previous !== connection) {
      previous.state = 'closed'
      safeClose(previous.ws, 4001, 'replaced')
    }
    if (member.state === 'authorized') {
      this.presenceByNode.set(nodeId, presence)
    } else {
      this.presenceByNode.delete(nodeId)
    }
    this.sendJson(connection, {
      type: 'welcome',
      networkId: this.options.networkId,
      gatewayNodeId: this.options.identity.nodeId,
      selfNodeId: nodeId,
      state: member.state,
      pendingApproval: this.options.pendingApproval,
    })
    this.broadcastMembers()
    if (member.state === 'authorized') {
      this.broadcastPresence(nodeId, presence)
      this.options.onMembersChanged?.()
    }
  }

  private handlePresence(connection: GatewayConnection, message: Record<string, unknown>): void {
    if (connection.nodeId === undefined || connection.state !== 'authorized') return
    const presence = parsePeerPresence({
      ...(message.presence as Record<string, unknown>),
      nodeId: connection.nodeId,
      publicKeyHex: connection.publicKeyHex,
      updatedAt: this.now(),
    })
    if (presence === undefined) return
    connection.presence = presence
    this.presenceByNode.set(connection.nodeId, presence)
    this.broadcastPresence(connection.nodeId, presence)
    this.broadcastMembers()
    this.options.onMembersChanged?.()
  }

  private routeBinary(connection: GatewayConnection, payload: Buffer): void {
    if (connection.state !== 'authorized' || connection.nodeId === undefined) return
    if (payload.length < WIRE_HEADER_BYTES || payload.length > MAX_WIRE_FRAME_BYTES) return
    const header = decodeWireHeaderOnly(payload)
    if (header === undefined || header.src !== connection.nodeId) return
    const target = this.connections.get(header.dst)
    if (target === undefined || target.state !== 'authorized' || target.nodeId !== header.dst) return
    try {
      target.ws.sendBinary(payload)
    } catch {
      safeClose(target.ws, 1011, 'relay-failed')
    }
  }

  private onClose(connection: GatewayConnection): void {
    clearTimeout(connection.challengeTimer)
    this.allConnections.delete(connection)
    const was = connection.state
    connection.state = 'closed'
    if (connection.nodeId !== undefined && this.connections.get(connection.nodeId) === connection) {
      this.connections.delete(connection.nodeId)
      this.presenceByNode.delete(connection.nodeId)
      if (was === 'authorized') {
        this.broadcastPresence(connection.nodeId, null)
        this.options.onMembersChanged?.()
      }
      this.broadcastMembers()
    }
  }

  members(): GatewayMemberView[] {
    return this.options.store.listGatewayMembers().map((member) => {
      const connection = this.connections.get(member.nodeId)
      return {
        nodeId: member.nodeId,
        displayName: member.displayName,
        publicKeyHex: member.publicKeyHex,
        state: member.state,
        online: connection !== undefined && connection.state !== 'closed',
        presence: member.state === 'authorized' ? (this.presenceByNode.get(member.nodeId) ?? null) : null,
      }
    })
  }

  private broadcastMembers(): void {
    const members = this.members()
    const restricted = members.map((member) => ({ ...member, presence: null }))
    for (const connection of this.connections.values()) {
      this.sendJson(connection, {
        type: 'members',
        members: connection.state === 'authorized' ? members : restricted,
      })
    }
    this.options.onMembersChanged?.()
  }

  private broadcastPresence(nodeId: string, presence: PeerPresence | null): void {
    const message = JSON.stringify({ type: 'presence', nodeId, presence })
    for (const connection of this.connections.values()) {
      if (connection.state !== 'authorized') continue
      if (connection.nodeId === nodeId && presence === null) continue
      try {
        connection.ws.sendText(message)
      } catch {
        safeClose(connection.ws, 1011, 'send-failed')
      }
    }
    this.options.onMembersChanged?.()
  }

  private async setMemberState(nodeId: string, state: GatewayMemberRecord['state']): Promise<GatewayMemberView[]> {
    if (nodeId === this.options.identity.nodeId) throw new Error('cannot-change-self')
    const member = this.options.store.getGatewayMember(nodeId)
    if (member === undefined) throw new Error('member-not-found')
    const updated: GatewayMemberRecord = { ...member, state, updatedAt: this.now() }
    await this.options.store.upsertGatewayMember(updated)
    const connection = this.connections.get(nodeId)
    if (connection !== undefined) {
      connection.state = state
      if (state === 'authorized') {
        if (connection.presence !== undefined) this.presenceByNode.set(nodeId, connection.presence)
        this.sendJson(connection, { type: 'state', state })
        this.broadcastMembers()
        if (connection.presence !== undefined) this.broadcastPresence(nodeId, connection.presence)
      } else {
        this.presenceByNode.delete(nodeId)
        this.sendJson(connection, { type: 'state', state })
        this.broadcastMembers()
        this.broadcastPresence(nodeId, null)
        if (state === 'revoked') safeClose(connection.ws, 4003, 'revoked')
      }
    } else {
      this.broadcastMembers()
    }
    return this.members()
  }

  async approveMember(nodeId: string): Promise<GatewayMemberView[]> {
    return this.setMemberState(nodeId, 'authorized')
  }

  async pauseMember(nodeId: string): Promise<GatewayMemberView[]> {
    return this.setMemberState(nodeId, 'paused')
  }

  async revokeMember(nodeId: string): Promise<GatewayMemberView[]> {
    return this.setMemberState(nodeId, 'revoked')
  }

  async removeMember(nodeId: string): Promise<GatewayMemberView[]> {
    if (nodeId === this.options.identity.nodeId) throw new Error('cannot-change-self')
    const member = this.options.store.getGatewayMember(nodeId)
    if (member === undefined) throw new Error('member-not-found')
    await this.options.store.removeGatewayMember(nodeId)
    const connection = this.connections.get(nodeId)
    if (connection !== undefined) {
      this.presenceByNode.delete(nodeId)
      connection.state = 'closed'
      safeClose(connection.ws, 4003, 'removed')
      this.connections.delete(nodeId)
      this.broadcastPresence(nodeId, null)
    }
    this.broadcastMembers()
    return this.members()
  }

  private handleStun(message: Buffer, address: string, port: number, socket: UdpSocket): void {
    let parsed: StunMessage
    try {
      parsed = JSON.parse(message.toString('utf8')) as StunMessage
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'stun') return
    if (parsed.networkId !== this.options.networkId) return
    const nodeId = normalizeNodeId(parsed.nodeId)
    const publicKeyHex = normalizePublicKeyHex(parsed.publicKeyHex)
    if (nodeId === undefined || publicKeyHex === undefined || !verifySelfCertifyingNodeId(nodeId, publicKeyHex)) return
    if (
      typeof parsed.nonce !== 'string' ||
      !/^[0-9a-f]{32,128}$/.test(parsed.nonce) ||
      typeof parsed.ts !== 'number' ||
      Math.abs(this.now() - parsed.ts) > 5 * 60_000 ||
      typeof parsed.signature !== 'string'
    )
      return
    if (
      !verifyHexSignature(
        stunMessage(this.options.networkId, nodeId, parsed.nonce, parsed.ts),
        publicKeyHex,
        parsed.signature,
      )
    ) {
      return
    }
    const member = this.options.store.getGatewayMember(nodeId)
    if (member === undefined || member.state !== 'authorized' || member.publicKeyHex !== publicKeyHex) return
    const reply = Buffer.from(
      JSON.stringify({ type: 'stun-reply', nonce: parsed.nonce, observed: { address, port } }),
      'utf8',
    )
    try {
      socket.send(reply, port, address)
    } catch {
      // Node may have vanished.
    }
  }

  async stop(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.started = false
    for (const connection of [...this.allConnections]) {
      saveCloseSilently(connection.ws)
    }
    this.allConnections.clear()
    this.connections.clear()
    this.presenceByNode.clear()
    for (const socket of this.udpSockets) {
      try {
        socket.close()
      } catch {
        // ignore
      }
    }
    this.udpSockets = []
    this.udpPorts.length = 0
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
    this.closing = false
  }
}

function saveCloseSilently(ws: MiniWebSocket): void {
  try {
    ws.destroy()
  } catch {
    // ignore
  }
}
