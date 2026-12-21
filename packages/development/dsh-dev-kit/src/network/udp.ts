import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { randomHex, signHex, stunMessage, type IdentityKeyPair } from './crypto.js'
import { WIRE_HEADER_BYTES, decodeWireFrame, parseEndpoint, type UdpEndpoint } from './protocol.js'

export interface UdpTransportOptions {
  localNodeId: string
  networkId: string
  identity: IdentityKeyPair
  onFrame: (frame: Buffer, endpoint: UdpEndpoint) => void
  onMappingChanged?: () => void
  log?: (message: string) => void
}

interface PendingStun {
  nonce: string
  replies: UdpEndpoint[]
  resolve: (endpoints: UdpEndpoint[]) => void
  timer: ReturnType<typeof setTimeout>
  finish: () => void
}

function isPrivateIPv4(host: string): boolean {
  if (host.startsWith('10.') || host.startsWith('127.')) return true
  if (host.startsWith('192.168.')) return true
  if (host.startsWith('169.254.')) return true
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  return parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31
}

export function classifyUdpEndpoint(host: string, localAddresses: readonly string[]): 'lan' | 'p2p' {
  if (host === '::1' || host.startsWith('127.')) return 'lan'
  if (host.includes(':')) {
    const lower = host.toLowerCase()
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return 'lan'
    return 'p2p'
  }
  if (!isPrivateIPv4(host)) return 'p2p'
  const prefix = host.split('.').slice(0, 3).join('.')
  return localAddresses.some((local) => local.split('.').slice(0, 3).join('.') === prefix) ? 'lan' : 'p2p'
}

function collectLocalIpv4(): string[] {
  const out: string[] = []
  const interfaces = osNetworkInterfaces() ?? {}
  for (const entries of Object.values(interfaces) as (NetworkInterfaceInfo[] | undefined)[]) {
    for (const entry of entries ?? []) {
      const family = entry.family as string | number
      if ((family !== 'IPv4' && family !== 4) || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      if (!out.includes(entry.address)) out.push(entry.address)
    }
  }
  return out
}

function collectLocalIpv6(): string[] {
  const out: string[] = []
  const interfaces = osNetworkInterfaces() ?? {}
  for (const entries of Object.values(interfaces) as (NetworkInterfaceInfo[] | undefined)[]) {
    for (const entry of entries ?? []) {
      const family = entry.family as string | number
      if ((family !== 'IPv6' && family !== 6) || entry.internal) continue
      const lower = entry.address.toLowerCase()
      if (lower.startsWith('fe80:')) continue
      if (!out.includes(entry.address)) out.push(entry.address)
    }
  }
  return out
}

/**
 * Per-node UDP socket used for STUN probing, hole punching and direct peer frames.
 * One IPv4 socket is always attempted; IPv6 is optional when the host supports dual stack.
 */
export class UdpTransport {
  private readonly options: UdpTransportOptions
  private socket4: Socket | undefined
  private socket6: Socket | undefined
  private port4 = 0
  private port6 = 0
  private local4: string[] = []
  private local6: string[] = []
  private public4: UdpEndpoint | null = null
  private public6: UdpEndpoint | null = null
  private natType = 'unknown'
  private pendingStun: PendingStun | undefined
  private closed = false

  constructor(options: UdpTransportOptions) {
    this.options = options
  }

  get endpoints(): { udp4: UdpEndpoint | null; udp6: UdpEndpoint | null; lan: UdpEndpoint[] } {
    const lan: UdpEndpoint[] = []
    if (this.port4 > 0) for (const host of this.local4) lan.push({ host, port: this.port4 })
    if (this.port6 > 0) for (const host of this.local6) lan.push({ host, port: this.port6 })
    return { udp4: this.public4, udp6: this.public6, lan }
  }

  get localAddresses(): string[] {
    return [...this.local4, ...this.local6]
  }

  get gatewayNatType(): string {
    return this.natType
  }

  get mappedEndpoint(): UdpEndpoint | null {
    return this.public4 ?? this.public6
  }

  get bound(): boolean {
    return this.socket4 !== undefined
  }

  async start(): Promise<void> {
    if (this.closed || this.socket4 !== undefined) return
    const socket4 = createSocket('udp4')
    socket4.on('message', (msg, rinfo) => this.onMessage(msg, rinfo))
    socket4.on('error', (error) => this.options.log?.(`dev-kit: udp socket error: ${error.message}`))
    await new Promise<void>((resolve, reject) => {
      socket4.once('error', reject)
      socket4.bind(0, '0.0.0.0', () => {
        socket4.off('error', reject)
        resolve()
      })
    }).catch((error) => {
      try {
        socket4.close()
      } catch {
        // already closed
      }
      throw error
    })
    this.socket4 = socket4
    this.port4 = socket4.address().port
    this.local4 = collectLocalIpv4()
    try {
      const socket6 = createSocket({ type: 'udp6', ipv6Only: true })
      socket6.on('message', (msg, rinfo) => this.onMessage(msg, rinfo))
      socket6.on('error', (error) => this.options.log?.(`dev-kit: udp6 socket error: ${error.message}`))
      await new Promise<void>((resolve, reject) => {
        socket6.once('error', reject)
        socket6.bind(0, '::', () => {
          socket6.off('error', reject)
          resolve()
        })
      })
      this.socket6 = socket6
      this.port6 = socket6.address().port
      this.local6 = collectLocalIpv6()
    } catch {
      this.socket6 = undefined
      this.port6 = 0
      this.local6 = []
    }
  }

  /** Probe the gateway's two UDP STUN ports and publish the observed mappings. */
  async probeStun(host: string, ports: readonly number[], timeoutMs = 1_200): Promise<UdpEndpoint | null> {
    if (this.closed || this.socket4 === undefined || ports.length === 0) return null
    if (this.pendingStun !== undefined) {
      clearTimeout(this.pendingStun.timer)
      this.pendingStun.finish()
    }
    const nonce = randomHex(16)
    const ts = Date.now()
    const signature = signHex(
      stunMessage(this.options.networkId, this.options.localNodeId, nonce, ts),
      this.options.identity,
    )
    const payload = Buffer.from(
      JSON.stringify({
        type: 'stun',
        networkId: this.options.networkId,
        nodeId: this.options.localNodeId,
        publicKeyHex: this.options.identity.publicKeyHex,
        nonce,
        ts,
        signature,
      }),
      'utf8',
    )
    const replies: UdpEndpoint[] = []
    const result = await new Promise<UdpEndpoint[]>((resolve) => {
      const finish = (): void => {
        if (this.pendingStun === pending) this.pendingStun = undefined
        resolve(replies)
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      const pending: PendingStun = { nonce, replies, resolve, timer, finish }
      this.pendingStun = pending
      for (const port of ports) {
        try {
          this.socket4?.send(payload, port, host)
        } catch {
          // try other ports
        }
      }
    })
    if (this.closed) return null
    if (result.length > 0) {
      const unique = new Map(result.map((endpoint) => [`${endpoint.host}:${endpoint.port}`, endpoint]))
      this.public4 = result[0]!
      this.natType = unique.size > 1 ? 'symmetric' : 'cone'
      this.options.onMappingChanged?.()
    }
    return this.public4
  }

  private onMessage(message: Buffer, rinfo: RemoteInfo): void {
    if (this.closed) return
    if (message.length > 0 && message[0] === 0x7b) {
      try {
        const text = JSON.parse(message.toString('utf8')) as Record<string, unknown>
        if (text.type === 'stun-reply' && this.pendingStun !== undefined && text.nonce === this.pendingStun.nonce) {
          const observed =
            typeof text.observed === 'object' && text.observed !== null && !Array.isArray(text.observed)
              ? (text.observed as Record<string, unknown>)
              : undefined
          const endpoint = parseEndpoint({ host: observed?.address, port: observed?.port })
          if (endpoint !== undefined) this.pendingStun.replies.push(endpoint)
          return
        }
      } catch {
        return
      }
    }
    const frame = decodeWireFrame(message)
    if (frame === undefined) return
    this.options.onFrame(message, { host: rinfo.address, port: rinfo.port })
  }

  send(frame: Buffer, endpoint: UdpEndpoint): boolean {
    if (this.closed) return false
    const socket = endpoint.host.includes(':') ? this.socket6 : this.socket4
    if (socket === undefined) return false
    try {
      socket.send(frame, endpoint.port, endpoint.host, () => undefined)
      return true
    } catch {
      return false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.pendingStun !== undefined) {
      clearTimeout(this.pendingStun.timer)
      this.pendingStun = undefined
    }
    try {
      this.socket4?.close()
    } catch {
      // already closed
    }
    try {
      this.socket6?.close()
    } catch {
      // already closed
    }
    this.socket4 = undefined
    this.socket6 = undefined
  }
}

export function isUdpFrameTooLarge(frame: Buffer): boolean {
  return frame.length > WIRE_HEADER_BYTES + 16 + 1000
}
