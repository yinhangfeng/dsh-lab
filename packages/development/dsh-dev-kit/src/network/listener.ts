import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { AdvertiseInfo } from './advertise.js'
import type { NetworkService } from './service.js'
import type { RelayHub } from './relay-hub.js'
import { networkDirectoryHandler, networkHealthHandler, networkRpcHandler, tokenMatches } from './routes.js'
import type { NetworkListenerDiagnostics } from './types.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_EXEC_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RELAY_CONTROL_ROUTE,
  NETWORK_RELAY_DATA_ROUTE,
  NETWORK_RELAY_FORWARD_ROUTE,
  NETWORK_RPC_ROUTE,
} from './types.js'
import { writeHttpError } from './ws.js'

export type ExecUpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void

export interface PeerListenerOptions {
  port: number
  bindHost: string
  requestTimeoutMs?: number
  headersTimeoutMs?: number
  log?: (message: string, detail?: unknown) => void
  advertise?: () => AdvertiseInfo
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Dedicated peer HTTP server bound to the configured LAN address and single port.
 * Serves /health, /directory, /rpc, and HTTP Upgrades for /exec and /relay/{control,data};
 * the DSH Web service stays bound to loopback and owns only the owner routes.
 */
export class PeerListener {
  private readonly service: NetworkService
  private readonly relayHub: RelayHub | undefined
  private readonly options: PeerListenerOptions
  private server: Server | undefined
  private readonly sockets = new Set<Duplex>()
  private execHandler: ExecUpgradeHandler | undefined
  private listening = false
  private lastError: string | null = null
  private boundPort: number | undefined
  private readonly healthHandler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  private readonly directoryHandler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  private readonly rpcHandler: (request: IncomingMessage, response: ServerResponse) => Promise<void>

  constructor(service: NetworkService, relayHub: RelayHub | undefined, options: PeerListenerOptions) {
    this.service = service
    this.relayHub = relayHub
    this.options = options
    this.healthHandler = networkHealthHandler(service)
    this.directoryHandler = networkDirectoryHandler(service)
    this.rpcHandler = networkRpcHandler(service)
  }

  setExecHandler(handler: ExecUpgradeHandler | undefined): void {
    this.execHandler = handler
  }

  get port(): number {
    return this.boundPort ?? this.options.port
  }

  get bindHost(): string {
    return this.options.bindHost
  }

  diagnostics(): NetworkListenerDiagnostics {
    const advertise = this.options.advertise?.() ?? this.service.advertiseInfo()
    return {
      listening: this.listening,
      bindHost: this.options.bindHost,
      port: this.port,
      advertiseUrl: advertise.url,
      advertiseSource: advertise.source,
      advertiseCandidates: advertise.candidates,
      lastError: this.lastError,
    }
  }

  async start(): Promise<void> {
    if (this.server !== undefined) return
    const server = createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        this.options.log?.('peer-listener-request-failed', { error: errorText(error) })
        if (!response.headersSent) {
          response.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          })
          response.end(JSON.stringify({ error: 'unavailable' }))
        } else {
          response.destroy()
        }
      })
    })
    server.headersTimeout = this.options.headersTimeoutMs ?? 15_000
    server.requestTimeout = this.options.requestTimeoutMs ?? 30_000
    server.keepAliveTimeout = 5_000
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', (error) => {
        this.options.log?.('peer-listener-socket-error', { error: String(error) })
      })
    })
    server.on('clientError', (error, socket) => {
      this.options.log?.('peer-listener-client-error', { error: String(error) })
      if (!socket.destroyed && socket.writable) {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        } catch {
          socket.destroy()
        }
      } else {
        socket.destroy()
      }
    })
    server.on('upgrade', (request, socket, head) => {
      this.handleUpgrade(request, socket as Duplex, head)
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen({ port: this.options.port, host: this.options.bindHost })
    }).catch((error: unknown) => {
      this.lastError = errorText(error)
      try {
        server.close()
      } catch {
        // Server never started listening.
      }
      throw error
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      this.lastError = 'listener-address-unavailable'
      server.close()
      throw new Error(this.lastError)
    }
    this.server = server
    this.boundPort = address.port
    this.listening = true
    this.lastError = null
    server.on('error', (error) => {
      this.lastError = errorText(error)
      this.options.log?.('peer-listener-server-error', { error: String(error) })
    })
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL
    try {
      url = new URL(request.url ?? '', 'http://listener.invalid')
    } catch {
      writeJson(response, 400, { error: 'invalid-request' })
      return
    }
    if (!tokenMatches(request.headers.authorization, this.service.config.token)) {
      writeJson(response, 401, { error: 'unauthorized' })
      return
    }
    switch (url.pathname) {
      case NETWORK_HEALTH_ROUTE:
        await this.healthHandler(request, response)
        return
      case NETWORK_DIRECTORY_ROUTE:
        await this.directoryHandler(request, response)
        return
      case NETWORK_RPC_ROUTE:
        await this.rpcHandler(request, response)
        return
      case NETWORK_EXEC_ROUTE:
      case NETWORK_RELAY_CONTROL_ROUTE:
      case NETWORK_RELAY_DATA_ROUTE:
      case NETWORK_RELAY_FORWARD_ROUTE:
        writeJson(response, 426, { error: 'upgrade-required' })
        return
      default:
        writeJson(response, 404, { error: 'not-found' })
    }
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const raw = socket as unknown as { setTimeout(ms: number): unknown; setNoDelay?(enabled: boolean): unknown }
      raw.setTimeout(0)
      raw.setNoDelay?.(true)
    } catch {
      // Detached socket may already be closing.
    }
    let url: URL
    try {
      url = new URL(request.url ?? '', 'http://listener.invalid')
    } catch {
      writeHttpError(socket, 400, 'invalid-request')
      return
    }
    if (!tokenMatches(request.headers.authorization, this.service.config.token)) {
      writeHttpError(socket, 401, 'unauthorized')
      return
    }
    const upgradeHeader = Array.isArray(request.headers.upgrade)
      ? request.headers.upgrade.join(', ')
      : (request.headers.upgrade ?? '')
    switch (url.pathname) {
      case NETWORK_EXEC_ROUTE: {
        if (upgradeHeader.trim().toLowerCase() !== 'dev-kit-exec/1') {
          writeHttpError(socket, 426, 'upgrade-required')
          return
        }
        if (this.execHandler === undefined) {
          writeHttpError(socket, 503, 'exec-unavailable')
          return
        }
        this.execHandler(request, socket, head)
        return
      }
      case NETWORK_RELAY_CONTROL_ROUTE: {
        if (this.relayHub === undefined) {
          writeHttpError(socket, 503, 'relay-unavailable')
          return
        }
        this.relayHub.handleControlUpgrade(request, socket, head)
        return
      }
      case NETWORK_RELAY_DATA_ROUTE: {
        if (this.relayHub === undefined) {
          writeHttpError(socket, 503, 'relay-unavailable')
          return
        }
        this.relayHub.handleDataUpgrade(request, socket, head, url)
        return
      }
      case NETWORK_RELAY_FORWARD_ROUTE: {
        if (this.relayHub === undefined) {
          writeHttpError(socket, 503, 'relay-unavailable')
          return
        }
        if (upgradeHeader.trim().toLowerCase() !== 'dev-kit-relay/1') {
          writeHttpError(socket, 426, 'upgrade-required')
          return
        }
        this.relayHub.handleForwardUpgrade(request, socket, head, url)
        return
      }
      default:
        writeHttpError(socket, 404, 'not-found')
    }
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.listening = false
    this.boundPort = undefined
    this.execHandler = undefined
    for (const socket of [...this.sockets]) socket.destroy()
    this.sockets.clear()
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 1_000)
      timer.unref?.()
      try {
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}
