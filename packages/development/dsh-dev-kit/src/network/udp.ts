import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { randomHex, signHex, stunMessage, type IdentityKeyPair } from './crypto.js'
import { MAX_UDP_FRAME_BYTES, WIRE_HEADER_BYTES, decodeWireFrame, parseEndpoint, type UdpEndpoint } from './protocol.js'

export interface UdpTransportOptions {
  localNodeId: string
  networkId: string
  identity: IdentityKeyPair
  onFrame: (frame: Buffer, endpoint: UdpEndpoint) => void
  onMappingChanged?: () => void
  log?: (message: string) => void
}

interface StunReply {
  family: 4 | 6
  endpoint: UdpEndpoint
}

interface PendingStun {
  nonce: string
  targetPorts: Set<number>
  addresses4: Set<string>
  addresses6: Set<string>
  replies: StunReply[]
  resolve: (replies: StunReply[]) => void
  timer: ReturnType<typeof setTimeout>
  finish: () => void
}

interface ResolvedTarget {
  family: 4 | 6
  address: string
}

const DISALLOWED_OBSERVED_ADDRESSES = new BlockList()
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('224.0.0.0', 4, 'ipv4')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('240.0.0.0', 4, 'ipv4')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('::', 128, 'ipv6')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('::1', 128, 'ipv6')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('fe80::', 10, 'ipv6')
DISALLOWED_OBSERVED_ADDRESSES.addSubnet('ff00::', 8, 'ipv6')

const LOOPBACK_ADDRESSES = new BlockList()
LOOPBACK_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK_ADDRESSES.addSubnet('::1', 128, 'ipv6')

/** Validate a STUN-observed address: legal unicast IP literal, excluding unusable local ranges.
 * CGNAT (100.64.0.0/10) and private/ULA ranges remain usable for direct overlay/LAN paths. */
export function isUsableObservedAddress(host: string): boolean {
  const family = isIP(host)
  if (family === 4) return !DISALLOWED_OBSERVED_ADDRESSES.check(host, 'ipv4')
  if (family === 6) return !DISALLOWED_OBSERVED_ADDRESSES.check(host, 'ipv6')
  return false
}

function ipv4Parts(host: string): number[] | undefined {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return parts
}

function mappedIPv4(host: string): string | undefined {
  const lower = host.toLowerCase()
  if (!lower.startsWith('::ffff:')) return undefined
  const rest = lower.slice('::ffff:'.length)
  if (isIP(rest) === 4) return rest
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest)
  if (match === null) return undefined
  const high = Number.parseInt(match[1]!, 16)
  const low = Number.parseInt(match[2]!, 16)
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
}

function isPrivateIPv4(host: string): boolean {
  const parts = ipv4Parts(host)
  if (parts === undefined) return false
  const [first, second] = parts
  if (first === 10 || first === 127) return true
  if (first === 169 && second === 254) return true
  if (first === 192 && second === 168) return true
  if (first === 172 && second! >= 16 && second! <= 31) return true
  if (first === 100 && second! >= 64 && second! <= 127) return true
  if (first === 198 && (second === 18 || second === 19)) return true
  return false
}

export function classifyUdpEndpoint(host: string, localAddresses: readonly string[]): 'lan' | 'p2p' {
  const mapped = host.includes(':') ? mappedIPv4(host) : undefined
  const actual = mapped ?? host
  if (actual.includes(':')) {
    const family = isIP(actual)
    if (family === 6 && LOOPBACK_ADDRESSES.check(actual, 'ipv6')) return 'lan'
    const lower = actual.toLowerCase()
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return 'lan'
    return 'p2p'
  }
  if (firstIpv4(actual) === 127) return 'lan'
  if (!isPrivateIPv4(actual)) return 'p2p'
  const prefix = actual.split('.').slice(0, 3).join('.')
  return localAddresses.some((local) => {
    const localV4 = local.includes(':') ? (mappedIPv4(local) ?? local) : local
    return localV4.split('.').slice(0, 3).join('.') === prefix
  })
    ? 'lan'
    : 'p2p'
}

function firstIpv4(host: string): number | undefined {
  return ipv4Parts(host)?.[0]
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
    socket4.on('message', (msg, rinfo) => this.onMessage(msg, rinfo, 4))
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
      socket6.on('message', (msg, rinfo) => this.onMessage(msg, rinfo, 6))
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

  private async resolveTargets(host: string): Promise<ResolvedTarget[]> {
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
    const literal = isIP(bare)
    if (literal === 4) return [{ family: 4, address: bare }]
    if (literal === 6) return [{ family: 6, address: bare }]
    try {
      const rows = await lookup(bare, { all: true, verbatim: true })
      return rows.flatMap((row) =>
        row.family === 4 || row.family === 6 ? [{ family: row.family as 4 | 6, address: row.address }] : [],
      )
    } catch {
      return []
    }
  }

  /** Probe the gateway's two UDP STUN ports and publish the observed mappings. */
  async probeStun(host: string, ports: readonly number[], timeoutMs = 1_200): Promise<UdpEndpoint | null> {
    if (this.closed || this.socket4 === undefined || ports.length === 0) return null
    const targetPorts = new Set(ports.filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535))
    if (targetPorts.size === 0) return null
    const resolved = await this.resolveTargets(host)
    if (this.closed) return null
    const targets = resolved.filter(
      (target) =>
        (target.family === 4 && this.socket4 !== undefined) || (target.family === 6 && this.socket6 !== undefined),
    )
    if (targets.length === 0) return null
    const addresses4 = new Set(
      targets.filter((target) => target.family === 4).map((target) => target.address.toLowerCase()),
    )
    const addresses6 = new Set(
      targets.filter((target) => target.family === 6).map((target) => target.address.toLowerCase()),
    )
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
    const replies: StunReply[] = []
    const result = await new Promise<StunReply[]>((resolve) => {
      const finish = (): void => {
        if (this.pendingStun === pending) this.pendingStun = undefined
        resolve(replies)
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      const pending: PendingStun = {
        nonce,
        targetPorts,
        addresses4,
        addresses6,
        replies,
        resolve,
        timer,
        finish,
      }
      this.pendingStun = pending
      for (const target of targets) {
        const socket = target.family === 4 ? this.socket4 : this.socket6
        if (socket === undefined) continue
        for (const port of targetPorts) {
          try {
            socket.send(payload, port, target.address)
          } catch {
            // try other targets/ports
          }
        }
      }
    })
    if (this.closed) return null
    if (result.length > 0) {
      const replies4 = result.filter((reply) => reply.family === 4).map((reply) => reply.endpoint)
      const replies6 = result.filter((reply) => reply.family === 6).map((reply) => reply.endpoint)
      const unique4 = new Set(replies4.map((endpoint) => `${endpoint.host}:${endpoint.port}`))
      const unique6 = new Set(replies6.map((endpoint) => `${endpoint.host}:${endpoint.port}`))
      if (replies4.length > 0) this.public4 = replies4[0]!
      if (replies6.length > 0) this.public6 = replies6[0]!
      if (unique4.size > 1 || unique6.size > 1) this.natType = 'symmetric'
      else if (unique4.size > 0 || unique6.size > 0) this.natType = 'cone'
      this.options.onMappingChanged?.()
    }
    return this.public4 ?? this.public6
  }

  private onMessage(message: Buffer, rinfo: RemoteInfo, family: 4 | 6): void {
    if (this.closed) return
    if (message.length > 0 && message[0] === 0x7b) {
      let text: Record<string, unknown>
      try {
        const parsed = JSON.parse(message.toString('utf8')) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        text = parsed as Record<string, unknown>
      } catch {
        return
      }
      if (text.type === 'stun-reply') {
        const pending = this.pendingStun
        if (pending === undefined || text.nonce !== pending.nonce) return
        const allowedAddresses = family === 4 ? pending.addresses4 : pending.addresses6
        if (!pending.targetPorts.has(rinfo.port) || !allowedAddresses.has(rinfo.address.toLowerCase())) return
        const observed =
          typeof text.observed === 'object' && text.observed !== null && !Array.isArray(text.observed)
            ? (text.observed as Record<string, unknown>)
            : undefined
        const endpoint = parseEndpoint({ host: observed?.address, port: observed?.port })
        if (endpoint !== undefined && isUsableObservedAddress(endpoint.host)) {
          pending.replies.push({ family, endpoint })
        }
        return
      }
    }
    if (isUdpFrameTooLarge(message)) return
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
      this.pendingStun.finish()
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
  return frame.length > MAX_UDP_FRAME_BYTES
}
