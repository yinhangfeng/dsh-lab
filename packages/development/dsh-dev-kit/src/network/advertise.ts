import { createSocket } from 'node:dgram'
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isIPv4Literal, normalizeBaseUrl } from './config.js'
import { DEFAULT_BIND_HOST, type AdvertiseSource, type NetworkConfig } from './types.js'

export interface AdvertiseInfo {
  /** Effective http(s) origin, no trailing slash. */
  url: string
  host: string
  source: AdvertiseSource
  candidates: string[]
}

export interface AdvertiseDeps {
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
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

function withUrl(
  config: NetworkConfig,
  url: string,
  host: string,
  source: AdvertiseSource,
  candidates: string[],
): AdvertiseInfo {
  return { url: normalizeBaseUrl(url) ?? url.replace(/\/+$/, ''), host, source, candidates }
}

/**
 * Synchronous part of advertise resolution: manual override, explicit bind address, or a
 * loopback placeholder until the async route probe fills in the real address.
 */
export function staticAdvertise(config: NetworkConfig, deps: AdvertiseDeps = {}): AdvertiseInfo {
  const candidates = collectAdvertiseCandidates(deps)
  const manual = config.advertiseUrl.trim() === '' ? undefined : normalizeBaseUrl(config.advertiseUrl)
  if (manual !== undefined) {
    const host = new URL(manual).hostname
    return withUrl(config, manual, host, 'manual', candidates)
  }
  const bindHost = config.bindHost.trim()
  if (bindHost !== '' && bindHost !== DEFAULT_BIND_HOST && isIPv4Literal(bindHost)) {
    return withUrl(config, `http://${bindHost}:${config.port}`, bindHost, 'bind', candidates)
  }
  return withUrl(config, `http://127.0.0.1:${config.port}`, '127.0.0.1', 'loopback', candidates)
}

/** Resolve the effective advertise origin, probing the default/hub route without sending packets. */
export async function detectAdvertise(config: NetworkConfig, deps: AdvertiseDeps = {}): Promise<AdvertiseInfo> {
  const candidates = collectAdvertiseCandidates(deps)
  const manual = config.advertiseUrl.trim() === '' ? undefined : normalizeBaseUrl(config.advertiseUrl)
  if (manual !== undefined) {
    const host = new URL(manual).hostname
    return withUrl(config, manual, host, 'manual', candidates)
  }
  const bindHost = config.bindHost.trim()
  if (bindHost !== '' && bindHost !== DEFAULT_BIND_HOST && isIPv4Literal(bindHost)) {
    return withUrl(config, `http://${bindHost}:${config.port}`, bindHost, 'bind', candidates)
  }

  const probe = deps.probeUdpSource ?? defaultProbeUdpSource
  if (config.hubUrl.trim() !== '') {
    const hub = normalizeBaseUrl(config.hubUrl)
    if (hub !== undefined) {
      const url = new URL(hub)
      const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
      const address = await probe(url.hostname, port).catch(() => undefined)
      if (address !== undefined && isUsableHost(address)) {
        return withUrl(config, `http://${address}:${config.port}`, address, 'hub-route', candidates)
      }
    }
  }

  const routeAddress = await probe('192.0.2.1', 9).catch(() => undefined)
  if (routeAddress !== undefined && isUsableHost(routeAddress)) {
    return withUrl(config, `http://${routeAddress}:${config.port}`, routeAddress, 'default-route', candidates)
  }
  if (candidates[0] !== undefined) {
    return withUrl(config, `http://${candidates[0]}:${config.port}`, candidates[0], 'interface', candidates)
  }
  return withUrl(config, `http://127.0.0.1:${config.port}`, '127.0.0.1', 'loopback', candidates)
}
