import { createSocket } from 'node:dgram'
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isIPv4Literal, normalizeBaseUrl } from './config.js'
import { DEFAULT_BIND_HOST, type NetworkConfig } from './types.js'

export type AdvertiseSource = 'manual' | 'bind' | 'default-route' | 'interface' | 'loopback'

export interface AdvertiseInfo {
  /** Effective http(s) origin, no trailing slash. */
  url: string
  host: string
  source: AdvertiseSource
  candidates: string[]
}

export interface AdvertiseDeps {
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]> | undefined
  /** UDP connect (no packet sent) route lookup; resolves the local source IPv4 address. */
  probeUdpSource?: (host: string, port: number) => Promise<string | undefined>
}

const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vmnet)/i
const LINK_LOCAL = /^169\.254\./
const LOOPBACK = /^127\./

function isUsableHost(host: string): boolean {
  return isIPv4Literal(host) && !LINK_LOCAL.test(host)
}

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || LOOPBACK.test(host)
}

export function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_INTERFACE.test(name)
}

function defaultProbeUdpSource(host: string, port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let socket: ReturnType<typeof createSocket> | undefined
    const finish = (address?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (socket !== undefined) {
        try {
          socket.close()
        } catch {
          // Already closed after an error.
        }
      }
      resolve(address !== undefined && isUsableHost(address) ? address : undefined)
    }
    const timer = setTimeout(() => finish(), 1_000)
    timer.unref?.()
    try {
      socket = createSocket('udp4')
      socket.once('error', () => finish())
      socket.connect(port, host, () => {
        try {
          const address = socket?.address()
          finish(typeof address === 'object' && address !== null ? address.address : undefined)
        } catch {
          finish()
        }
      })
    } catch {
      finish()
    }
  })
}

export function collectAdvertiseCandidates(deps: AdvertiseDeps = {}): string[] {
  const interfaces = (deps.networkInterfaces ?? osNetworkInterfaces)() ?? {}
  const plain: string[] = []
  const virtual: string[] = []
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      const family = address.family as string | number
      if (family !== 'IPv4' && family !== 4) continue
      if (address.internal || !isUsableHost(address.address)) continue
      if (isVirtualInterfaceName(name)) virtual.push(address.address)
      else plain.push(address.address)
    }
  }
  return [...new Set([...plain, ...virtual])]
}

function withUrl(url: string, host: string, source: AdvertiseSource, candidates: string[]): AdvertiseInfo {
  return { url: normalizeBaseUrl(url) ?? url.replace(/\/+$/, ''), host, source, candidates }
}

/**
 * Synchronous gateway origin resolution: manual `gatewayUrl` override, explicit bind address,
 * or a loopback placeholder until the async route probe fills in the real address.
 */
export function staticAdvertise(config: NetworkConfig, deps: AdvertiseDeps = {}): AdvertiseInfo {
  const candidates = collectAdvertiseCandidates(deps)
  const manual = config.gatewayUrl.trim() === '' ? undefined : normalizeBaseUrl(config.gatewayUrl)
  if (manual !== undefined) {
    const host = new URL(manual).hostname
    return withUrl(manual, host, 'manual', candidates)
  }
  const bindHost = config.gatewayBindHost.trim()
  if (bindHost !== '' && bindHost !== DEFAULT_BIND_HOST && isIPv4Literal(bindHost)) {
    return withUrl(`http://${bindHost}:${config.gatewayPort}`, bindHost, 'bind', candidates)
  }
  return withUrl(`http://127.0.0.1:${config.gatewayPort}`, '127.0.0.1', 'loopback', candidates)
}

/** Resolve the effective gateway origin, probing the default route without sending packets. */
export async function detectAdvertise(config: NetworkConfig, deps: AdvertiseDeps = {}): Promise<AdvertiseInfo> {
  const candidates = collectAdvertiseCandidates(deps)
  const manual = config.gatewayUrl.trim() === '' ? undefined : normalizeBaseUrl(config.gatewayUrl)
  if (manual !== undefined) {
    const host = new URL(manual).hostname
    return withUrl(manual, host, 'manual', candidates)
  }
  const bindHost = config.gatewayBindHost.trim()
  if (bindHost !== '' && bindHost !== DEFAULT_BIND_HOST && isIPv4Literal(bindHost)) {
    return withUrl(`http://${bindHost}:${config.gatewayPort}`, bindHost, 'bind', candidates)
  }
  const probe = deps.probeUdpSource ?? defaultProbeUdpSource
  const routeAddress = await probe('192.0.2.1', 9).catch(() => undefined)
  if (routeAddress !== undefined && isUsableHost(routeAddress)) {
    return withUrl(`http://${routeAddress}:${config.gatewayPort}`, routeAddress, 'default-route', candidates)
  }
  if (candidates[0] !== undefined) {
    return withUrl(`http://${candidates[0]}:${config.gatewayPort}`, candidates[0], 'interface', candidates)
  }
  return withUrl(`http://127.0.0.1:${config.gatewayPort}`, '127.0.0.1', 'loopback', candidates)
}
