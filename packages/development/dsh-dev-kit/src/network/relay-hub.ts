import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { createServer, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { NODE_ID_PATTERN, normalizeBaseUrl, normalizeSharedWorkspaces } from './config.js'
import { currentHandshake, parseHandshake } from './handshake.js'
import { acceptWebSocket, MiniWebSocket, writeHttpError } from './ws.js'
import type {
  NetworkHandshake,
  NetworkRelayHello,
  NetworkRelayHeartbeat,
  NetworkRelayWelcome,
  NetworkSharedWorkspace,
} from './types.js'

export interface RelayHubOptions {
  pluginVersion: string
  selfNodeId: () => string
  selfDisplayName: () => string
  log?: (message: string, detail?: unknown) => void
  helloTimeoutMs?: number
  ttlMs?: number
  pendingTimeoutMs?: number
  maxPending?: number
  maxTunnels?: number
  maxControlConnections?: number
  now?: () => number
  onChange?: () => void
}

interface PendingEntry {
  socket: Duplex
  timer: NodeJS.Timeout
  /** Bytes already read from an upgrading caller before the target data channel pairs. */
  head?: Buffer
}

interface Tunnel {
  id: string
  localSocket: Duplex
  remoteSocket: Duplex
}

interface Member {
  nodeId: string
  displayName: string
  advertiseUrl: string
  port: number
  workspaces: NetworkSharedWorkspace[]
  handshake: NetworkHandshake
  lastSeen: number
  controlSocket: MiniWebSocket
  relayServer: Server
  relayPort: number
  pending: Map<string, PendingEntry>
  tunnels: Set<Tunnel>
  ttlTimer: NodeJS.Timeout | undefined
}

export interface RelayMemberInfo {
  nodeId: string
  displayName: string
  advertiseUrl: string
  port: number
  relayOrigin: string
  relayPort: number
  lastSeen: number
  workspaces: NetworkSharedWorkspace[]
  handshake: NetworkHandshake
}

export interface RelayHubMemberDiagnostics {
  nodeId: string
  displayName: string
  advertiseUrl: string
  lastSeen: number
  relayPort: number
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function parseJsonMessage(data: string | Buffer): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(data)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * Hub side of the relay: accepts WebSocket control registrations from member nodes, keeps one
 * loopback TCP entry port per member, asks the member to dial back for each pending local
 * connection, and splices the pair once the data upgrade arrives.
 */
export class RelayHub {
  private readonly options: RelayHubOptions
  private readonly members = new Map<string, Member>()
  private readonly controls = new Set<MiniWebSocket>()
  private generation = 0

  constructor(options: RelayHubOptions) {
    this.options = options
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private notifyChange(): void {
    try {
      this.options.onChange?.()
    } catch {
      // Observer failures must not break relay bookkeeping.
    }
  }

  private get helloTimeoutMs(): number {
    return this.options.helloTimeoutMs ?? 10_000
  }

  private get ttlMs(): number {
    return this.options.ttlMs ?? 15_000
  }

  private get pendingTimeoutMs(): number {
    return this.options.pendingTimeoutMs ?? 10_000
  }

  private get maxPending(): number {
    return this.options.maxPending ?? 64
  }

  private get maxTunnels(): number {
    return this.options.maxTunnels ?? 256
  }

  private get maxControlConnections(): number {
    return this.options.maxControlConnections ?? 256
  }

  membersInfo(): RelayMemberInfo[] {
    return [...this.members.values()].map((member) => ({
      nodeId: member.nodeId,
      displayName: member.displayName,
      advertiseUrl: member.advertiseUrl,
      port: member.port,
      relayOrigin: `http://127.0.0.1:${member.relayPort}`,
      relayPort: member.relayPort,
      lastSeen: member.lastSeen,
      workspaces: member.workspaces,
      handshake: member.handshake,
    }))
  }

  memberDiagnostics(): RelayHubMemberDiagnostics[] {
    return [...this.members.values()].map((member) => ({
      nodeId: member.nodeId,
      displayName: member.displayName,
      advertiseUrl: member.advertiseUrl,
      lastSeen: member.lastSeen,
      relayPort: member.relayPort,
    }))
  }

  /** Handle a control-plane WebSocket upgrade. Listener has already verified the shared token. */
  handleControlUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const headerNodeId = headerValue(request.headers['x-dev-kit-node-id']).trim()
    if (headerNodeId === '' || !NODE_ID_PATTERN.test(headerNodeId)) {
      writeHttpError(socket, 400, 'invalid-node-id-header')
      return
    }
    if (this.controls.size >= this.maxControlConnections) {
      writeHttpError(socket, 409, 'too-many-control-connections')
      return
    }
    const ws = acceptWebSocket(request, socket, head)
    if (ws === undefined) return
    this.controls.add(ws)
    const gen = this.generation
    let phase: 'await-hello' | 'connecting' | 'ready' = 'await-hello'
    let member: Member | undefined
    const helloTimeout = setTimeout(() => {
      this.options.log?.('relay-member-hello-timeout', { nodeId: headerNodeId })
      ws.close(1008, 'hello-timeout')
    }, this.helloTimeoutMs)
    helloTimeout.unref?.()
    const clearHello = (): void => clearTimeout(helloTimeout)

    const failProtocol = (reason: string): void => {
      this.options.log?.('relay-member-protocol-error', { nodeId: headerNodeId, reason })
      ws.close(1008, reason)
    }

    ws.on('error', (error) => {
      this.options.log?.('relay-control-socket-error', { nodeId: headerNodeId, error: String(error) })
    })

    ws.on('message', (data: string | Buffer) => {
      const message = parseJsonMessage(data)
      if (message === undefined) {
        failProtocol('invalid-json')
        return
      }
      if (phase === 'await-hello') {
        if (message.type !== 'hello') {
          failProtocol('expected-hello')
          return
        }
        phase = 'connecting'
        void this.registerMember(ws, message, headerNodeId, gen, helloTimeout)
          .then((registered) => {
            if (registered === undefined) return
            if (phase !== 'connecting' || ws !== registered.controlSocket || !ws.open) {
              void this.destroyMember(registered, 1008, 'cancelled')
              return
            }
            member = registered
            phase = 'ready'
          })
          .catch((error: unknown) => {
            this.options.log?.('relay-member-register-failed', { nodeId: headerNodeId, error: String(error) })
            ws.sendText(JSON.stringify({ type: 'error', code: 'incompatible-or-invalid-hello' }))
            ws.close(1008, 'invalid-hello')
          })
        return
      }
      if (phase !== 'ready' || member === undefined) {
        failProtocol('not-ready')
        return
      }
      if (message.type === 'heartbeat') {
        if (!this.applyHeartbeat(member, message)) {
          failProtocol('invalid-heartbeat')
        }
        return
      }
      if (message.type === 'hello') {
        failProtocol('duplicate-hello')
        return
      }
      // Unknown extension message types are ignored and logged by contract.
      this.options.log?.('relay-control-unknown-message', { nodeId: member.nodeId, type: String(message.type) })
    })

    ws.on('close', () => {
      clearHello()
      this.controls.delete(ws)
      if (member !== undefined && member.controlSocket === ws) {
        void this.destroyMember(member, undefined)
        member = undefined
      }
    })
  }

  private async registerMember(
    ws: MiniWebSocket,
    message: Record<string, unknown>,
    headerNodeId: string,
    gen: number,
    helloTimeout: NodeJS.Timeout,
  ): Promise<Member | undefined> {
    const hello = message as unknown as NetworkRelayHello
    if (hello.nodeId !== headerNodeId) throw new Error('header-node-id-mismatch')
    if (typeof hello.nodeId !== 'string' || !NODE_ID_PATTERN.test(hello.nodeId)) throw new Error('invalid-node-id')
    if (hello.nodeId === this.options.selfNodeId()) throw new Error('self-node-id')
    const displayName = typeof hello.displayName === 'string' ? hello.displayName.trim().slice(0, 128) : ''
    if (displayName === '') throw new Error('invalid-display-name')
    const advertiseUrl = normalizeBaseUrl(hello.advertiseUrl)
    if (advertiseUrl === undefined) throw new Error('invalid-advertise-url')
    if (typeof hello.port !== 'number' || !Number.isSafeInteger(hello.port) || hello.port < 1 || hello.port > 65535) {
      throw new Error('invalid-port')
    }
    if (!Array.isArray(hello.workspaces)) throw new Error('invalid-workspaces')
    const workspaces = normalizeSharedWorkspaces(hello.workspaces)
    if (workspaces.length !== hello.workspaces.length) throw new Error('invalid-workspaces')
    const parsedHandshake = parseHandshake(hello)
    if (!parsedHandshake.ok) throw new Error(parsedHandshake.reason)

    const existing = this.members.get(hello.nodeId)
    if (existing !== undefined) {
      await this.destroyMember(existing, 1000)
      if (this.members.get(hello.nodeId) !== undefined) throw new Error('duplicate-node-id')
    }
    if (!ws.open || gen !== this.generation) {
      ws.close(1008, 'cancelled')
      return undefined
    }
    clearTimeout(helloTimeout)

    const relayServer = createServer()
    const pending = new Map<string, PendingEntry>()
    const tunnels = new Set<Tunnel>()
    let registered: Member | undefined

    relayServer.on('connection', (socket: Socket) => {
      socket.on('error', (error) => {
        this.options.log?.('relay-local-socket-error', { nodeId: hello.nodeId, error: String(error) })
      })
      // Buffer local request bytes until the member dials /relay/data and we can pipe().
      socket.pause()
      if (registered === undefined || this.members.get(hello.nodeId) !== registered) {
        socket.destroy()
        return
      }
      if (registered.pending.size >= this.maxPending || registered.tunnels.size >= this.maxTunnels) {
        this.options.log?.('relay-local-socket-limit', { nodeId: hello.nodeId })
        socket.destroy()
        return
      }
      const id = randomUUID()
      const timer = setTimeout(() => {
        const entry = registered?.pending.get(id)
        if (entry === undefined) return
        registered?.pending.delete(id)
        entry.socket.destroy()
        this.options.log?.('relay-pending-timeout', { nodeId: hello.nodeId, id })
      }, this.pendingTimeoutMs)
      timer.unref?.()
      pending.set(id, { socket, timer })
      const openMessage = { type: 'open', id }
      if (!registered.controlSocket.sendText(JSON.stringify(openMessage))) {
        pending.delete(id)
        clearTimeout(timer)
        socket.destroy()
      }
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        relayServer.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        relayServer.off('error', onError)
        resolve()
      }
      relayServer.once('error', onError)
      relayServer.once('listening', onListening)
      relayServer.listen(0, '127.0.0.1')
    }).catch((error: unknown) => {
      relayServer.close()
      throw error
    })
    const address = relayServer.address()
    if (address === null || typeof address === 'string') {
      relayServer.close()
      throw new Error('relay-listen-failed')
    }
    if (!ws.open || gen !== this.generation || this.members.get(hello.nodeId) !== undefined) {
      relayServer.close()
      ws.close(1008, 'cancelled')
      return undefined
    }

    const handshake = currentHandshake(this.options.pluginVersion)
    const member: Member = {
      nodeId: hello.nodeId,
      displayName,
      advertiseUrl,
      port: hello.port,
      workspaces,
      handshake: parsedHandshake.handshake,
      lastSeen: this.now(),
      controlSocket: ws,
      relayServer,
      relayPort: address.port,
      pending,
      tunnels,
      ttlTimer: undefined,
    }
    registered = member
    this.members.set(hello.nodeId, member)
    this.resetTtl(member)
    const welcome: NetworkRelayWelcome = {
      type: 'welcome',
      hubNodeId: this.options.selfNodeId(),
      hubDisplayName: this.options.selfDisplayName(),
      ...handshake,
    }
    if (!ws.sendText(JSON.stringify(welcome))) {
      await this.destroyMember(member, undefined)
      return undefined
    }
    this.options.log?.('relay-member-registered', {
      nodeId: member.nodeId,
      relayPort: member.relayPort,
    })
    this.notifyChange()
    return member
  }

  private applyHeartbeat(member: Member, message: Record<string, unknown>): boolean {
    const heartbeat = message as unknown as NetworkRelayHeartbeat
    if (typeof heartbeat.at !== 'number' || !Number.isFinite(heartbeat.at)) return false
    const advertiseUrl = normalizeBaseUrl(heartbeat.advertiseUrl)
    if (advertiseUrl === undefined || !Array.isArray(heartbeat.workspaces)) return false
    const workspaces = normalizeSharedWorkspaces(heartbeat.workspaces)
    if (workspaces.length !== heartbeat.workspaces.length) return false
    member.advertiseUrl = advertiseUrl
    member.workspaces = workspaces
    member.lastSeen = this.now()
    this.resetTtl(member)
    return true
  }

  private resetTtl(member: Member): void {
    if (member.ttlTimer !== undefined) clearTimeout(member.ttlTimer)
    member.ttlTimer = setTimeout(() => {
      if (this.members.get(member.nodeId) !== member) return
      this.options.log?.('relay-member-ttl-expired', { nodeId: member.nodeId })
      void this.destroyMember(member, 1008, 'heartbeat-timeout')
    }, this.ttlMs)
    member.ttlTimer.unref?.()
  }

  /**
   * Handle `/relay/forward?target=<nodeId>`: a member or peer asks the Hub to splice its
   * upgraded stream with a fresh tunnel to another member. The target member still dials
   * `/relay/data?id=...` outbound, so both sides can live behind NAT.
   */
  handleForwardUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const upgrade = headerValue(request.headers.upgrade).trim().toLowerCase()
    if (upgrade !== 'dev-kit-relay/1') {
      writeHttpError(socket, 400, 'invalid-relay-upgrade')
      return
    }
    const targets = url.searchParams.getAll('target')
    const targetNodeId = targets.length === 1 ? targets[0] : undefined
    if (
      targetNodeId === undefined ||
      targetNodeId === '' ||
      !NODE_ID_PATTERN.test(targetNodeId) ||
      targetNodeId === this.options.selfNodeId()
    ) {
      writeHttpError(socket, 400, 'invalid-relay-target')
      return
    }
    const member = this.members.get(targetNodeId)
    if (member === undefined) {
      writeHttpError(socket, 404, 'unknown-relay-member')
      return
    }
    if (member.pending.size >= this.maxPending || member.tunnels.size >= this.maxTunnels) {
      writeHttpError(socket, 409, 'too-many-relay-tunnels')
      return
    }
    socket.pause()
    const id = randomUUID()
    const timer = setTimeout(() => {
      const entry = member.pending.get(id)
      if (entry === undefined) return
      member.pending.delete(id)
      entry.socket.destroy()
      this.options.log?.('relay-pending-timeout', { nodeId: member.nodeId, id })
    }, this.pendingTimeoutMs)
    timer.unref?.()
    const entry: PendingEntry = { socket, timer, ...(head.length > 0 ? { head } : {}) }
    member.pending.set(id, entry)
    socket.once('close', () => {
      const pending = member.pending.get(id)
      if (pending === undefined) return
      clearTimeout(pending.timer)
      member.pending.delete(id)
    })
    try {
      socket.write(
        ['HTTP/1.1 101 Switching Protocols', 'Upgrade: dev-kit-relay/1', 'Connection: Upgrade', '', ''].join('\r\n'),
      )
    } catch (error) {
      clearTimeout(timer)
      member.pending.delete(id)
      socket.destroy()
      this.options.log?.('relay-forward-upgrade-failed', { nodeId: member.nodeId, error: String(error) })
      return
    }
    if (!member.controlSocket.sendText(JSON.stringify({ type: 'open', id }))) {
      member.pending.delete(id)
      clearTimeout(timer)
      socket.destroy()
      this.options.log?.('relay-forward-open-failed', { nodeId: member.nodeId, id })
    }
  }

  /** Handle `/relay/data?id=...` after the listener has authenticated the shared token. */
  handleDataUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const upgrade = headerValue(request.headers.upgrade).trim().toLowerCase()
    if (upgrade !== 'dev-kit-relay/1') {
      writeHttpError(socket, 400, 'invalid-relay-upgrade')
      return
    }
    const headerNodeId = headerValue(request.headers['x-dev-kit-node-id']).trim()
    const member = this.members.get(headerNodeId)
    if (member === undefined) {
      writeHttpError(socket, 404, 'unknown-relay-member')
      return
    }
    const ids = url.searchParams.getAll('id')
    if (ids.length !== 1 || ids[0] === '') {
      writeHttpError(socket, 400, 'invalid-relay-id')
      return
    }
    const id = ids[0]!
    const entry = member.pending.get(id)
    if (entry === undefined) {
      writeHttpError(socket, 404, 'unknown-relay-request')
      return
    }
    // pending id is single-use: consume and clear timeout before checking capacity.
    member.pending.delete(id)
    clearTimeout(entry.timer)
    if (member.tunnels.size >= this.maxTunnels) {
      entry.socket.destroy()
      writeHttpError(socket, 409, 'too-many-relay-tunnels')
      return
    }
    const localSocket = entry.socket
    if (localSocket.destroyed) {
      socket.destroy()
      return
    }
    const tunnel: Tunnel = { id, localSocket, remoteSocket: socket }
    member.tunnels.add(tunnel)
    const cleanup = (): void => {
      if (!member.tunnels.has(tunnel)) return
      member.tunnels.delete(tunnel)
      localSocket.destroy()
      socket.destroy()
    }
    localSocket.on('error', cleanup)
    socket.on('error', cleanup)
    localSocket.on('close', cleanup)
    socket.on('close', cleanup)
    try {
      socket.write(
        ['HTTP/1.1 101 Switching Protocols', 'Upgrade: dev-kit-relay/1', 'Connection: Upgrade', '', ''].join('\r\n'),
      )
      // Bytes sent by the local caller before pairing belong to the tunnel payload.
      if (head.length > 0) localSocket.write(head)
      if (entry.head !== undefined && entry.head.length > 0 && socket.writable) socket.write(entry.head)
      localSocket.pipe(socket)
      // pipe() does not resume a socket that was explicitly pause()d for pending buffering.
      localSocket.resume()
      socket.pipe(localSocket)
    } catch (error) {
      this.options.log?.('relay-data-pair-failed', { nodeId: member.nodeId, error: String(error) })
      cleanup()
    }
  }

  private async destroyMember(member: Member, closeCode?: number, reason = ''): Promise<void> {
    let removed = false
    if (this.members.get(member.nodeId) === member) {
      this.members.delete(member.nodeId)
      removed = true
    }
    if (member.ttlTimer !== undefined) {
      clearTimeout(member.ttlTimer)
      member.ttlTimer = undefined
    }
    if (closeCode !== undefined) member.controlSocket.close(closeCode, reason)
    for (const entry of member.pending.values()) {
      clearTimeout(entry.timer)
      entry.socket.destroy()
    }
    member.pending.clear()
    for (const tunnel of member.tunnels) {
      member.tunnels.delete(tunnel)
      tunnel.localSocket.destroy()
      tunnel.remoteSocket.destroy()
    }
    member.tunnels.clear()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        member.relayServer.close()
        resolve()
      }, 500)
      timer.unref?.()
      try {
        member.relayServer.close(() => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
    if (removed) this.notifyChange()
  }

  /** Drop all members and in-flight control handshakes (token rotation / listener restart). */
  async closeAll(code = 1008, reason = 'hub-closing'): Promise<void> {
    this.generation += 1
    const currentMembers = [...this.members.values()]
    for (const member of currentMembers) {
      await this.destroyMember(member, code, reason)
    }
    for (const ws of this.controls) ws.close(code, reason)
    this.controls.clear()
    this.members.clear()
  }
}
