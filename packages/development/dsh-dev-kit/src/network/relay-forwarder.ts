import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer, type Server, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { NETWORK_RELAY_FORWARD_ROUTE } from './types.js'

export interface RelayForwarderLike {
  /** Return a loopback HTTP origin that tunnels each TCP connection to `targetNodeId` through `hubUrl`. */
  ensure(targetNodeId: string, hubUrl: string, token: string): Promise<string>
  /** Release proxies for targets no longer present in the latest directory. */
  prune(activeTargets: ReadonlySet<string>): Promise<void>
  close(): Promise<void>
}

interface RelayForwarderOptions {
  handshakeTimeoutMs?: number
  log?: (message: string, detail?: unknown) => void
}

interface ProxyEntry {
  targetNodeId: string
  server: Server
  port: number
  sockets: Set<Duplex>
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

/**
 * Member-side loopback proxy for leaf-to-leaf relay. Each accepted local TCP connection opens
 * an authenticated `/relay/forward?target=<nodeId>` upgrade to the Hub, which splices it to the
 * target member's outbound `/relay/data` tunnel. Existing fetch/RPC/exec code can therefore use
 * the returned loopback origin unchanged.
 */
export class RelayForwarder implements RelayForwarderLike {
  private readonly handshakeTimeoutMs: number
  private readonly log: (message: string, detail?: unknown) => void
  private readonly proxies = new Map<string, Promise<ProxyEntry>>()
  private configKey = ''

  constructor(options: RelayForwarderOptions = {}) {
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
    this.log = options.log ?? (() => undefined)
  }

  async ensure(targetNodeId: string, hubUrl: string, token: string): Promise<string> {
    const nextConfigKey = `${hubUrl}\u0000${token}`
    if (nextConfigKey !== this.configKey) {
      this.configKey = nextConfigKey
      await this.closeProxies()
    }
    const existing = this.proxies.get(targetNodeId)
    if (existing !== undefined) {
      const entry = await existing
      return `http://127.0.0.1:${entry.port}`
    }
    const pending = this.createProxy(targetNodeId, hubUrl, token)
    this.proxies.set(targetNodeId, pending)
    try {
      const entry = await pending
      return `http://127.0.0.1:${entry.port}`
    } catch (error) {
      if (this.proxies.get(targetNodeId) === pending) this.proxies.delete(targetNodeId)
      throw error
    }
  }

  async prune(activeTargets: ReadonlySet<string>): Promise<void> {
    const removed: Promise<void>[] = []
    for (const [targetNodeId, pending] of [...this.proxies.entries()]) {
      if (activeTargets.has(targetNodeId)) continue
      this.proxies.delete(targetNodeId)
      removed.push(
        pending.then(
          (entry) => this.closeEntry(entry),
          () => undefined,
        ),
      )
    }
    await Promise.all(removed)
  }

  async close(): Promise<void> {
    this.configKey = ''
    await this.closeProxies()
  }

  private async closeProxies(): Promise<void> {
    const entries = [...this.proxies.values()]
    this.proxies.clear()
    await Promise.all(
      entries.map((pending) =>
        pending.then(
          (entry) => this.closeEntry(entry),
          () => undefined,
        ),
      ),
    )
  }

  private async closeEntry(entry: ProxyEntry): Promise<void> {
    for (const socket of [...entry.sockets]) socket.destroy()
    entry.sockets.clear()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 500)
      timer.unref?.()
      try {
        entry.server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private async createProxy(targetNodeId: string, hubUrl: string, token: string): Promise<ProxyEntry> {
    const entry: ProxyEntry = {
      targetNodeId,
      server: createServer(),
      port: 0,
      sockets: new Set(),
    }
    entry.server.on('connection', (socket: Socket) => {
      socket.on('error', (error) => {
        this.log('relay-forward-local-socket-error', { targetNodeId, error: String(error) })
      })
      entry.sockets.add(socket)
      socket.on('close', () => entry.sockets.delete(socket))
      this.forwardConnection(socket, entry, targetNodeId, hubUrl, token)
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        entry.server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        entry.server.off('error', onError)
        resolve()
      }
      entry.server.once('error', onError)
      entry.server.once('listening', onListening)
      entry.server.listen(0, '127.0.0.1')
    })
    const address = entry.server.address()
    if (address === null || typeof address === 'string') {
      entry.server.close()
      throw new Error('relay-forward-listen-failed')
    }
    entry.port = address.port
    return entry
  }

  private forwardConnection(
    local: Socket,
    entry: ProxyEntry,
    targetNodeId: string,
    hubUrl: string,
    token: string,
  ): void {
    local.pause()
    let parsed: URL
    try {
      parsed = new URL(hubUrl)
    } catch {
      local.destroy()
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      local.destroy()
      return
    }
    const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')
    const path = `${basePath}${NETWORK_RELAY_FORWARD_ROUTE}?target=${encodeURIComponent(targetNodeId)}`
    const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    let upstream: Duplex | undefined
    let upgraded = false
    let closed = false
    const timer = setTimeout(() => {
      this.log('relay-forward-tunnel-timeout', { targetNodeId })
      cleanup()
    }, this.handshakeTimeoutMs)
    timer.unref?.()
    const req = transport({
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port !== '' ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80,
      method: 'GET',
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        Connection: 'Upgrade',
        Upgrade: 'dev-kit-relay/1',
      },
      agent: false,
    })
    const cleanup = (): void => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      local.destroy()
      if (upgraded) upstream?.destroy()
      else req.destroy()
    }
    local.on('error', cleanup)
    local.on('close', cleanup)
    req.on('error', cleanup)
    req.on('response', (response: IncomingMessage) => {
      response.resume()
      cleanup()
    })
    req.on('upgrade', (response: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (closed) {
        socket.destroy()
        return
      }
      const upgrade = headerValue(response.headers.upgrade).trim().toLowerCase()
      if (response.statusCode !== 101 || upgrade !== 'dev-kit-relay/1') {
        socket.destroy()
        cleanup()
        return
      }
      clearTimeout(timer)
      upgraded = true
      upstream = socket
      entry.sockets.add(socket)
      socket.on('close', () => entry.sockets.delete(socket))
      socket.on('error', cleanup)
      socket.on('close', cleanup)
      if (head.length > 0) local.write(head)
      local.pipe(socket)
      socket.pipe(local)
      local.resume()
    })
    req.end()
  }
}
