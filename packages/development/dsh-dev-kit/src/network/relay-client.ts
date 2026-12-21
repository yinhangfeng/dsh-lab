import { request as httpRequest, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { NODE_ID_PATTERN, normalizeBaseUrl } from './config.js'
import { currentHandshake, parseHandshake } from './handshake.js'
import { connectWebSocket, MiniWebSocket } from './ws.js'
import {
  NETWORK_RELAY_CONTROL_ROUTE,
  NETWORK_RELAY_DATA_ROUTE,
  type NetworkRelayHeartbeat,
  type NetworkRelayHello,
  type NetworkSharedWorkspace,
} from './types.js'

export interface RelayClientDiagnostics {
  connected: boolean
  hubUrl: string | null
  lastError: string | null
  lastConnectedAt: number | null
  reconnectAttempt: number
}

export interface RelayClientOptions {
  pluginVersion: string
  enabled: () => boolean
  hubUrl: () => string
  token: () => string
  nodeId: () => string
  displayName: () => string
  advertiseUrl: () => string
  port: () => number
  bindHost: () => string
  workspaces: () => NetworkSharedWorkspace[]
  localTarget?: () => { host: string; port: number }
  log?: (message: string, detail?: unknown) => void
  heartbeatIntervalMs?: number
  pingIntervalMs?: number
  pongTimeoutMs?: number
  keepaliveIntervalMs?: number
  welcomeTimeoutMs?: number
  dataTimeoutMs?: number
  backoffMs?: number[]
  random?: () => number
  now?: () => number
}

type Phase = 'idle' | 'await-welcome' | 'ready'

function controlUrlFor(hubUrl: string): string {
  const normalized = normalizeBaseUrl(hubUrl)
  if (normalized === undefined) throw new Error('invalid-hub-url')
  const url = new URL(normalized)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = NETWORK_RELAY_CONTROL_ROUTE
  url.search = ''
  url.hash = ''
  return url.toString()
}

function dataUrlFor(hubUrl: string, id: string): string {
  const normalized = normalizeBaseUrl(hubUrl)
  if (normalized === undefined) throw new Error('invalid-hub-url')
  const url = new URL(normalized)
  url.pathname = NETWORK_RELAY_DATA_ROUTE
  url.search = ''
  url.hash = ''
  url.searchParams.set('id', id)
  return url.toString()
}

function parseJsonObject(data: string | Buffer): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const value: unknown = JSON.parse(data)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Node side of the relay: keeps one control WebSocket to its Hub, validates the Hub's
 * symmetric welcome handshake, sends heartbeats, and dials /relay/data back to the Hub
 * whenever the Hub opens a pending local connection.
 */
export class RelayClient {
  private readonly options: RelayClientOptions
  private started = false
  private ws: MiniWebSocket | undefined
  private phase: Phase = 'idle'
  private generation = 0
  private configKey = ''
  private lastHeartbeatSignature = ''
  private lastError: string | null = null
  private lastConnectedAt: number | null = null
  private reconnectAttempt = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private welcomeTimer: NodeJS.Timeout | undefined
  private heartbeatTimer: NodeJS.Timeout | undefined
  private keepaliveTimer: NodeJS.Timeout | undefined
  private lastPingAt = 0
  private lastPongAt = 0
  private readonly activeData = new Set<() => void>()

  constructor(options: RelayClientOptions) {
    this.options = options
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private get heartbeatIntervalMs(): number {
    return this.options.heartbeatIntervalMs ?? 5_000
  }

  private get pingIntervalMs(): number {
    return this.options.pingIntervalMs ?? 10_000
  }

  private get pongTimeoutMs(): number {
    return this.options.pongTimeoutMs ?? 15_000
  }

  private get keepaliveIntervalMs(): number {
    return this.options.keepaliveIntervalMs ?? 5_000
  }

  private get welcomeTimeoutMs(): number {
    return this.options.welcomeTimeoutMs ?? 10_000
  }

  private get dataTimeoutMs(): number {
    return this.options.dataTimeoutMs ?? 10_000
  }

  private get backoffMs(): number[] {
    return this.options.backoffMs ?? [1_000, 2_000, 5_000, 10_000, 30_000]
  }

  private signature(): string {
    let workspaces: NetworkSharedWorkspace[] = []
    try {
      workspaces = this.options.workspaces()
    } catch {
      workspaces = []
    }
    return JSON.stringify({ advertiseUrl: this.options.advertiseUrl(), workspaces })
  }

  private currentConfigKey(): string {
    if (!this.options.enabled()) return ''
    const hubUrl = normalizeBaseUrl(this.options.hubUrl()) ?? ''
    const token = this.options.token()
    if (hubUrl === '' || token === '') return ''
    return JSON.stringify({
      hubUrl,
      token,
      nodeId: this.options.nodeId(),
      displayName: this.options.displayName(),
      port: this.options.port(),
    })
  }

  diagnostics(): RelayClientDiagnostics {
    const hubUrl = normalizeBaseUrl(this.options.hubUrl()) ?? null
    return {
      connected: this.phase === 'ready' && this.ws?.open === true,
      hubUrl,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      reconnectAttempt: this.reconnectAttempt,
    }
  }

  /** Begin maintaining the control connection using the current config. */
  start(): void {
    if (this.started) return
    this.started = true
    this.configKey = this.currentConfigKey()
    this.reconnectAttempt = 0
    this.lastError = null
    if (this.configKey === '') return
    this.beginConnection()
  }

  /** Stop and release all timers, sockets and data tunnels. */
  stop(): void {
    this.started = false
    this.teardownConnection()
    this.clearReconnect()
    this.reconnectAttempt = 0
    this.lastError = null
    this.configKey = ''
  }

  /** Called on config/workspaces/advertise changes: reconnect if transport identity changed, else heartbeat. */
  update(): void {
    const nextKey = this.currentConfigKey()
    if (nextKey !== this.configKey) {
      this.configKey = nextKey
      this.reconnectAttempt = 0
      this.clearReconnect()
      this.teardownConnection()
      if (this.started && nextKey !== '') this.beginConnection()
      return
    }
    if (!this.started || nextKey === '') return
    if (this.phase === 'ready' && this.ws?.open === true) {
      const signature = this.signature()
      if (signature !== this.lastHeartbeatSignature) this.sendHeartbeat()
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private clearConnectionTimers(): void {
    if (this.welcomeTimer !== undefined) clearTimeout(this.welcomeTimer)
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.keepaliveTimer !== undefined) clearInterval(this.keepaliveTimer)
    this.welcomeTimer = undefined
    this.heartbeatTimer = undefined
    this.keepaliveTimer = undefined
  }

  private teardownConnection(): void {
    this.generation += 1
    this.clearConnectionTimers()
    this.phase = 'idle'
    const ws = this.ws
    this.ws = undefined
    if (ws !== undefined) {
      ws.removeAllListeners()
      ws.on('error', () => {})
      ws.close(1000, 'client-stop')
    }
    for (const cleanup of [...this.activeData]) cleanup()
    this.activeData.clear()
  }

  private beginConnection(): void {
    const gen = this.generation
    if (!this.started || this.configKey === '') return
    let url: string
    try {
      url = controlUrlFor(this.options.hubUrl())
    } catch (error) {
      this.lastError = errorText(error)
      this.scheduleReconnect()
      return
    }
    const headers = {
      Authorization: `Bearer ${this.options.token()}`,
      'X-Dev-Kit-Node-Id': this.options.nodeId(),
    }
    void connectWebSocket(url, { headers, timeoutMs: 10_000 })
      .then((ws) => {
        if (!this.started || gen !== this.generation || this.ws !== undefined || this.configKey === '') {
          ws.destroy()
          return
        }
        this.attachConnection(ws, gen)
      })
      .catch((error: unknown) => {
        if (!this.started || gen !== this.generation) return
        this.lastError = errorText(error)
        this.options.log?.('relay-client-connect-failed', { error: this.lastError })
        this.scheduleReconnect()
      })
  }

  private attachConnection(ws: MiniWebSocket, gen: number): void {
    this.ws = ws
    this.phase = 'await-welcome'
    this.welcomeTimer = setTimeout(() => {
      if (this.ws !== ws || this.phase !== 'await-welcome') return
      this.lastError = 'welcome-timeout'
      ws.close(1008, 'welcome-timeout')
    }, this.welcomeTimeoutMs)
    this.welcomeTimer.unref?.()

    ws.on('error', (error) => {
      this.options.log?.('relay-client-socket-error', { error: String(error) })
    })
    ws.on('pong', () => {
      if (this.ws === ws) this.lastPongAt = this.now()
    })
    ws.on('message', (data: string | Buffer) => {
      if (this.ws !== ws || gen !== this.generation) return
      this.handleControlMessage(ws, data)
    })
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.ws = undefined
      this.phase = 'idle'
      this.clearConnectionTimers()
      for (const cleanup of [...this.activeData]) cleanup()
      this.activeData.clear()
      if (this.started && gen === this.generation && this.configKey !== '') this.scheduleReconnect()
    })

    // hello must be the first frame immediately after the WS handshake.
    try {
      const hello: NetworkRelayHello = {
        type: 'hello',
        nodeId: this.options.nodeId(),
        displayName: this.options.displayName(),
        advertiseUrl: this.options.advertiseUrl(),
        port: this.options.port(),
        workspaces: this.options.workspaces(),
        ...currentHandshake(this.options.pluginVersion),
      }
      if (!ws.sendText(JSON.stringify(hello))) {
        this.lastError = 'hello-send-failed'
        ws.destroy()
      }
    } catch (error) {
      this.lastError = `hello-send-failed:${errorText(error)}`
      ws.destroy()
    }
  }

  private handleControlMessage(ws: MiniWebSocket, data: string | Buffer): void {
    if (typeof data !== 'string') {
      this.failConnection(ws, 'relay-invalid-binary-message')
      return
    }
    const message = parseJsonObject(data)
    if (message === undefined) {
      this.failConnection(ws, 'relay-invalid-json')
      return
    }
    if (this.phase === 'await-welcome') {
      if (message.type === 'error') {
        const code = typeof message.code === 'string' ? message.code : 'unknown'
        this.lastError = `hub-error:${code}`
        ws.close(1008, 'hub-error')
        return
      }
      if (message.type !== 'welcome') {
        this.failConnection(ws, 'expected-welcome')
        return
      }
      const hubNodeId = message.hubNodeId
      const hubDisplayName = message.hubDisplayName
      if (typeof hubNodeId !== 'string' || !NODE_ID_PATTERN.test(hubNodeId)) {
        this.failConnection(ws, 'hub-incompatible:invalid-hub-node-id')
        return
      }
      if (typeof hubDisplayName !== 'string' || hubDisplayName.trim() === '') {
        this.failConnection(ws, 'hub-incompatible:invalid-hub-display-name')
        return
      }
      const parsed = parseHandshake(message)
      if (!parsed.ok) {
        this.failConnection(ws, `hub-incompatible:${parsed.reason}`)
        return
      }
      if (this.welcomeTimer !== undefined) clearTimeout(this.welcomeTimer)
      this.welcomeTimer = undefined
      this.phase = 'ready'
      this.lastError = null
      this.reconnectAttempt = 0
      this.lastConnectedAt = this.now()
      this.lastPongAt = this.now()
      this.lastPingAt = this.now()
      this.lastHeartbeatSignature = ''
      this.startTimers(ws, this.generation)
      return
    }
    if (message.type === 'open') {
      const id = message.id
      if (typeof id !== 'string' || id === '' || id.length > 128) {
        this.failConnection(ws, 'invalid-open-id')
        return
      }
      void this.openDataTunnel(id, ws, this.generation)
      return
    }
    if (message.type === 'error') {
      const code = typeof message.code === 'string' ? message.code : 'unknown'
      this.options.log?.('relay-client-hub-error', { code })
      return
    }
    if (message.type === 'welcome') {
      this.failConnection(ws, 'duplicate-welcome')
      return
    }
    this.options.log?.('relay-client-unknown-message', { type: String(message.type) })
  }

  private failConnection(ws: MiniWebSocket, error: string): void {
    this.lastError = error
    this.options.log?.('relay-client-protocol-error', { error })
    ws.close(1008, 'protocol-error')
  }

  private startTimers(ws: MiniWebSocket, gen: number): void {
    this.clearConnectionTimers()
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || this.phase !== 'ready' || gen !== this.generation) return
      this.sendHeartbeat()
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
    this.keepaliveTimer = setInterval(() => {
      if (this.ws !== ws || this.phase !== 'ready' || gen !== this.generation) return
      const now = this.now()
      if (now - this.lastPongAt >= this.pongTimeoutMs) {
        this.lastError = 'pong-timeout'
        ws.close(1008, 'pong-timeout')
        return
      }
      if (now - this.lastPingAt >= this.pingIntervalMs) {
        this.lastPingAt = now
        if (!ws.ping()) ws.close(1008, 'ping-failed')
      }
    }, this.keepaliveIntervalMs)
    this.keepaliveTimer.unref?.()
  }

  private sendHeartbeat(): void {
    const ws = this.ws
    if (ws === undefined || this.phase !== 'ready' || !ws.open) return
    try {
      const message: NetworkRelayHeartbeat = {
        type: 'heartbeat',
        advertiseUrl: this.options.advertiseUrl(),
        workspaces: this.options.workspaces(),
        at: this.now(),
      }
      this.lastHeartbeatSignature = this.signature()
      if (!ws.sendText(JSON.stringify(message))) {
        ws.close(1008, 'heartbeat-send-failed')
      }
    } catch (error) {
      this.options.log?.('relay-client-heartbeat-failed', { error: String(error) })
      ws.close(1008, 'heartbeat-send-failed')
    }
  }

  private scheduleReconnect(): void {
    if (!this.started || this.configKey === '' || this.reconnectTimer !== undefined) return
    const delays = this.backoffMs
    const base = delays[Math.min(this.reconnectAttempt, delays.length - 1)] ?? 1_000
    const random = this.options.random?.() ?? Math.random()
    const factor = 0.8 + Math.min(1, Math.max(0, random)) * 0.4
    const delay = Math.max(0, Math.round(base * factor))
    this.reconnectAttempt += 1
    const gen = this.generation
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (!this.started || gen !== this.generation || this.configKey === '' || this.ws !== undefined) return
      this.beginConnection()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private localTarget(): { host: string; port: number } {
    if (this.options.localTarget !== undefined) return this.options.localTarget()
    const bindHost = this.options.bindHost()
    return {
      host: bindHost !== '' && bindHost !== '0.0.0.0' ? bindHost : '127.0.0.1',
      port: this.options.port(),
    }
  }

  private async openDataTunnel(id: string, controlWs: MiniWebSocket, gen: number): Promise<void> {
    if (this.ws !== controlWs || this.phase !== 'ready' || gen !== this.generation) return
    let url: string
    try {
      url = dataUrlFor(this.options.hubUrl(), id)
    } catch (error) {
      this.options.log?.('relay-data-invalid-url', { error: errorText(error) })
      return
    }
    const parsed = new URL(url)
    const secure = parsed.protocol === 'https:'
    const headers = {
      Authorization: `Bearer ${this.options.token()}`,
      'X-Dev-Kit-Node-Id': this.options.nodeId(),
      Connection: 'Upgrade',
      Upgrade: 'dev-kit-relay/1',
    }
    let cleaned = false
    let request: ClientRequest | undefined
    let remote: Duplex | undefined
    let local: Socket | undefined
    let timer: NodeJS.Timeout | undefined
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      if (timer !== undefined) clearTimeout(timer)
      this.activeData.delete(cleanup)
      if (request !== undefined && !request.destroyed) request.destroy()
      if (remote !== undefined && !remote.destroyed) remote.destroy()
      if (local !== undefined && !local.destroyed) local.destroy()
    }
    const register = (): void => {
      if (gen !== this.generation || this.ws !== controlWs) {
        cleanup()
        return
      }
      this.activeData.add(cleanup)
    }
    timer = setTimeout(() => {
      this.options.log?.('relay-data-upgrade-timeout', { id })
      cleanup()
    }, this.dataTimeoutMs)
    timer.unref?.()

    const req = (secure ? httpsRequest : httpRequest)({
      hostname: parsed.hostname,
      port: parsed.port !== '' ? Number(parsed.port) : secure ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
    })
    request = req
    register()
    req.once('upgrade', (response, socket, head) => {
      remote = socket
      const upgrade = Array.isArray(response.headers.upgrade)
        ? response.headers.upgrade.join(', ')
        : (response.headers.upgrade ?? '')
      if (response.statusCode !== 101 || upgrade.trim().toLowerCase() !== 'dev-kit-relay/1') {
        this.options.log?.('relay-data-upgrade-rejected', { id, status: response.statusCode ?? 0 })
        cleanup()
        return
      }
      if (timer !== undefined) clearTimeout(timer)
      if (gen !== this.generation || this.ws !== controlWs || this.phase !== 'ready') {
        cleanup()
        return
      }
      if (!this.activeData.has(cleanup)) this.activeData.add(cleanup)
      socket.on('error', (error) => {
        this.options.log?.('relay-data-remote-error', { id, error: String(error) })
        cleanup()
      })
      socket.on('close', cleanup)

      const target = this.localTarget()
      const localSocket = netConnect({ host: target.host, port: target.port })
      local = localSocket
      let connected = false
      const connectTimer = setTimeout(() => {
        if (!connected) {
          this.options.log?.('relay-data-local-connect-timeout', { id, host: target.host, port: target.port })
          cleanup()
        }
      }, this.dataTimeoutMs)
      connectTimer.unref?.()
      const clearConnectTimer = (): void => {
        clearTimeout(connectTimer)
        if (timer !== undefined) clearTimeout(timer)
      }
      localSocket.on('error', (error) => {
        this.options.log?.('relay-data-local-error', { id, error: String(error) })
        clearConnectTimer()
        cleanup()
      })
      localSocket.on('close', () => {
        clearConnectTimer()
        cleanup()
      })
      localSocket.once('connect', () => {
        connected = true
        clearConnectTimer()
        if (gen !== this.generation || this.ws !== controlWs || this.phase !== 'ready') {
          cleanup()
          return
        }
        try {
          if (head.length > 0) localSocket.write(head)
          localSocket.pipe(socket)
          socket.pipe(localSocket)
        } catch (error) {
          this.options.log?.('relay-data-pipe-failed', { id, error: String(error) })
          cleanup()
        }
      })
    })
    req.once('response', (response) => {
      this.options.log?.('relay-data-upgrade-rejected', { id, status: response.statusCode ?? 0 })
      response.resume()
      cleanup()
    })
    req.once('error', (error) => {
      if (!cleaned) this.options.log?.('relay-data-request-error', { id, error: String(error) })
      cleanup()
    })
    req.end()
  }
}
