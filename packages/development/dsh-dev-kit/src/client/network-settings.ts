/**
 * Pure value model for the node-network settings group.
 *
 * The Host remains authoritative: these helpers mirror the normalization rules
 * only so the settings page can explain an invalid draft before saving, and
 * serialize the edited rows back to the Host config path ops.
 */
import { DEFAULT_BIND_HOST, DEFAULT_NETWORK_PORT, type NetworkConfig } from '../network/types.js'
import type { LocaleKey } from './locale.ts'

export interface NetworkPeerDraft {
  url: string
}

export interface NetworkSettingsValues {
  networkEnabled: boolean
  networkNodeId: string
  networkDisplayName: string
  networkToken: string
  networkAdvertiseUrl: string
  networkHubUrl: string
  networkBindHost: string
  networkPort: string
  networkPeers: readonly NetworkPeerDraft[]
}

export type NetworkSettingsKey = keyof NetworkSettingsValues

export const NETWORK_SETTING_PATHS: Record<NetworkSettingsKey, string[]> = {
  networkEnabled: ['network', 'enabled'],
  networkNodeId: ['network', 'nodeId'],
  networkDisplayName: ['network', 'displayName'],
  networkToken: ['network', 'token'],
  networkAdvertiseUrl: ['network', 'advertiseUrl'],
  networkHubUrl: ['network', 'hubUrl'],
  networkBindHost: ['network', 'bindHost'],
  networkPort: ['network', 'port'],
  networkPeers: ['network', 'peers'],
}

export const NETWORK_NUMERIC_KEYS: ReadonlySet<NetworkSettingsKey> = new Set(['networkPort'])

const NETWORK_KEYS: ReadonlySet<string> = new Set(Object.keys(NETWORK_SETTING_PATHS))
export const NETWORK_NODE_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,64}$/
export const NETWORK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const MAX_NAME = 128

export function isNetworkSettingKey(key: string): key is NetworkSettingsKey {
  return NETWORK_KEYS.has(key)
}

export function networkSettingsValues(config: NetworkConfig | undefined): NetworkSettingsValues {
  return {
    networkEnabled: config?.enabled === true,
    networkNodeId: config?.nodeId ?? '',
    networkDisplayName: config?.displayName ?? '',
    networkToken: config?.token ?? '',
    networkAdvertiseUrl: config?.advertiseUrl ?? '',
    networkHubUrl: config?.hubUrl ?? '',
    networkBindHost: config?.bindHost ?? DEFAULT_BIND_HOST,
    networkPort: String(config?.port ?? DEFAULT_NETWORK_PORT),
    networkPeers: (config?.peers ?? []).map((peer) => ({ url: peer.url })),
  }
}

export function validNetworkNodeId(value: string): boolean {
  return NETWORK_NODE_ID_PATTERN.test(value.trim())
}

export function validNetworkToken(value: string): boolean {
  return NETWORK_TOKEN_PATTERN.test(value.trim())
}

export function validNetworkBindHost(value: string): boolean {
  const host = value.trim()
  if (host === '0.0.0.0') return true
  const match = IPV4_PATTERN.exec(host)
  if (match === null) return false
  return match.slice(1).every((part) => {
    if (part.length > 1 && part.startsWith('0')) return false
    const number = Number(part)
    return number >= 0 && number <= 255
  })
}

export function validNetworkPort(value: string): boolean {
  const raw = value.trim()
  return /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535 && Number.isInteger(Number(raw))
}

/** Accept only a bare http(s) origin, matching the Host's normalizeBaseUrl. */
export function validNetworkBaseUrl(value: string): boolean {
  return canonicalNetworkUrl(value) !== undefined
}

/** Normalized origin used for duplicate detection; undefined when invalid. */
export function canonicalNetworkUrl(value: string): string | undefined {
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    if (url.pathname !== '/' && url.pathname !== '') return undefined
    if (url.hostname === '' || url.hostname.includes(':') || url.hostname.startsWith('[')) return undefined
    if (url.hostname === '0.0.0.0') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/**
 * Row validity mirrors the Host: a bare http(s) origin, unique within the list, and
 * not the node's own advertise URL (the Host drops a peer pointing at this node).
 */
export function networkPeerRowValid(
  peer: NetworkPeerDraft,
  peers: readonly NetworkPeerDraft[],
  index: number,
  advertiseUrl = '',
): boolean {
  const origin = canonicalNetworkUrl(peer.url)
  if (origin === undefined) return false
  const own = canonicalNetworkUrl(advertiseUrl)
  if (own !== undefined && origin === own) return false
  return peers.findIndex((candidate) => canonicalNetworkUrl(candidate.url) === origin) === index
}

/** Serialize one edited network leaf for the Host path op. */
export function networkSettingValue(
  key: NetworkSettingsKey,
  value: unknown,
): boolean | number | string | Array<Record<string, string>> {
  if (key === 'networkPeers') {
    return (value as readonly NetworkPeerDraft[]).map((peer) => ({
      url: canonicalNetworkUrl(peer.url) ?? peer.url.trim(),
    }))
  }
  if (key === 'networkPort') return Number(String(value).trim())
  if (key === 'networkEnabled') return value === true
  return String(value).trim()
}

export function networkSettingsErrors(
  value: NetworkSettingsValues,
  edited: ReadonlySet<string>,
): Partial<Record<NetworkSettingsKey, LocaleKey>> {
  const errors: Partial<Record<NetworkSettingsKey, LocaleKey>> = {}
  const nodeId = value.networkNodeId.trim()
  if (edited.has('networkNodeId') && nodeId !== '' && !validNetworkNodeId(nodeId)) {
    errors.networkNodeId = 'invalidNetworkNodeId'
  }
  if (edited.has('networkDisplayName') && value.networkDisplayName.trim().length > MAX_NAME)
    errors.networkDisplayName = 'invalidNetworkDisplayName'
  const token = value.networkToken.trim()
  const hubUrl = value.networkHubUrl.trim()
  if (edited.has('networkToken') || (edited.has('networkEnabled') && value.networkEnabled)) {
    if (token !== '' && !validNetworkToken(token)) errors.networkToken = 'invalidNetworkTokenFormat'
    else if (token === '' && hubUrl !== '') errors.networkToken = 'invalidNetworkTokenMissing'
  }
  if (
    edited.has('networkAdvertiseUrl') &&
    value.networkAdvertiseUrl.trim() !== '' &&
    !validNetworkBaseUrl(value.networkAdvertiseUrl)
  )
    errors.networkAdvertiseUrl = 'invalidNetworkAdvertiseUrl'
  if (edited.has('networkHubUrl') && hubUrl !== '' && !validNetworkBaseUrl(hubUrl))
    errors.networkHubUrl = 'invalidNetworkHubUrl'
  if (edited.has('networkBindHost') && !validNetworkBindHost(value.networkBindHost))
    errors.networkBindHost = 'invalidNetworkBindHost'
  if (edited.has('networkPort') && !validNetworkPort(value.networkPort)) errors.networkPort = 'invalidNetworkPort'
  if (edited.has('networkPeers')) {
    if (
      !value.networkPeers.every((peer, index, peers) =>
        networkPeerRowValid(peer, peers, index, value.networkAdvertiseUrl),
      )
    )
      errors.networkPeers = 'invalidNetworkPeers'
  }
  return errors
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const base64 = btoa(binary)
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Generate a 32-byte random base64url token accepted by the Host validation. */
export function generateNetworkToken(): string {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

/** Generate `sanitize(hostname)-<4 hex>` for create/join actions when nodeId is empty. */
export function generateNetworkNodeId(hostnameValue?: string): string {
  const hostname =
    hostnameValue ??
    (typeof globalThis.location === 'object' && globalThis.location !== null ? globalThis.location.hostname : 'dsh')
  const sanitized = (hostname || 'dsh').replace(/[^A-Za-z0-9_.:@-]/g, '-').replace(/^-+/, '') || 'dsh'
  const random = new Uint8Array(2)
  globalThis.crypto.getRandomValues(random)
  const hex = [...random].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const suffix = `-${hex}`
  return `${sanitized.slice(0, 64 - suffix.length)}${suffix}`
}
