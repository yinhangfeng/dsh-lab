/**
 * Pure value model for the node-network settings group.
 *
 * The Host remains authoritative: these helpers mirror the normalization rules
 * only so the settings page can explain an invalid draft before saving, and
 * serialize the edited rows back to the Host config path ops.
 */
import { DEFAULT_BIND_HOST, DEFAULT_NETWORK_PORT, type NetworkConfig, type NetworkRole } from '../network/types.js'
import type { LocaleKey } from './locale.ts'

export interface NetworkSettingsValues {
  networkEnabled: boolean
  networkDisplayName: string
  networkDescription: string
  networkRole: NetworkRole
  networkGatewayUrl: string
  networkNetworkId: string
  networkJoinKey: string
  networkGatewayBindHost: string
  networkGatewayPort: string
  networkPendingApproval: boolean
}

export type NetworkSettingsKey = keyof Omit<NetworkSettingsValues, 'networkRole'> | 'networkRole'

export const NETWORK_SETTING_PATHS: Record<NetworkSettingsKey, string[]> = {
  networkEnabled: ['network', 'enabled'],
  networkDisplayName: ['network', 'displayName'],
  networkDescription: ['network', 'description'],
  networkRole: ['network', 'role'],
  networkGatewayUrl: ['network', 'gatewayUrl'],
  networkNetworkId: ['network', 'networkId'],
  networkJoinKey: ['network', 'joinKey'],
  networkGatewayBindHost: ['network', 'gatewayBindHost'],
  networkGatewayPort: ['network', 'gatewayPort'],
  networkPendingApproval: ['network', 'pendingApproval'],
}

export const NETWORK_NUMERIC_KEYS: ReadonlySet<NetworkSettingsKey> = new Set(['networkGatewayPort'])
export const NETWORK_BOOLEAN_KEYS: ReadonlySet<NetworkSettingsKey> = new Set([
  'networkEnabled',
  'networkPendingApproval',
])

const NETWORK_KEYS: ReadonlySet<string> = new Set(Object.keys(NETWORK_SETTING_PATHS))
export const NETWORK_ID_PATTERN = /^[0-9a-f]{32}$/
export const JOIN_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const MAX_NAME = 128
const MAX_DESCRIPTION = 200

export function isNetworkSettingKey(key: string): key is NetworkSettingsKey {
  return NETWORK_KEYS.has(key)
}

export function networkSettingsValues(config: NetworkConfig | undefined): NetworkSettingsValues {
  return {
    networkEnabled: config?.enabled === true,
    networkDisplayName: config?.displayName ?? '',
    networkDescription: config?.description ?? '',
    networkRole: config?.role ?? 'member',
    networkGatewayUrl: config?.gatewayUrl ?? '',
    networkNetworkId: config?.networkId ?? '',
    networkJoinKey: config?.joinKey ?? '',
    networkGatewayBindHost: config?.gatewayBindHost ?? DEFAULT_BIND_HOST,
    networkGatewayPort: String(config?.gatewayPort ?? DEFAULT_NETWORK_PORT),
    networkPendingApproval: config?.pendingApproval === true,
  }
}

export function validNetworkId(value: string): boolean {
  return NETWORK_ID_PATTERN.test(value.trim())
}

export function validJoinKey(value: string): boolean {
  return JOIN_KEY_PATTERN.test(value.trim())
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

/** Accept only a bare http(s) origin, matching the Host's gateway URL normalization. */
export function validNetworkBaseUrl(value: string): boolean {
  return canonicalNetworkUrl(value) !== undefined
}

/** Normalized origin used for validation; undefined when invalid. */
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

/** Serialize one edited network leaf for the Host path op. */
export function networkSettingValue(key: NetworkSettingsKey, value: unknown): boolean | number | string {
  if (key === 'networkEnabled') return value === true
  if (key === 'networkPendingApproval') return value === true
  if (key === 'networkRole') return value === 'gateway' ? 'gateway' : 'member'
  if (key === 'networkGatewayPort') return Number(String(value).trim())
  if (key === 'networkDescription') return String(value).trim().slice(0, MAX_DESCRIPTION)
  if (key === 'networkGatewayUrl') return canonicalNetworkUrl(String(value)) ?? String(value).trim()
  return String(value).trim()
}

export function networkSettingsErrors(
  value: NetworkSettingsValues,
  edited: ReadonlySet<string>,
): Partial<Record<NetworkSettingsKey, LocaleKey>> {
  const errors: Partial<Record<NetworkSettingsKey, LocaleKey>> = {}
  if (edited.has('networkDisplayName') && value.networkDisplayName.trim().length > MAX_NAME)
    errors.networkDisplayName = 'invalidNetworkDisplayName'
  if (edited.has('networkDescription') && value.networkDescription.trim().length > MAX_DESCRIPTION)
    errors.networkDescription = 'invalidNetworkDescription'
  const gatewayUrl = value.networkGatewayUrl.trim()
  const networkId = value.networkNetworkId.trim()
  const joinKey = value.networkJoinKey.trim()
  if (edited.has('networkGatewayUrl')) {
    if (gatewayUrl !== '' && !validNetworkBaseUrl(gatewayUrl)) {
      errors.networkGatewayUrl = 'invalidNetworkGatewayUrl'
    } else if (gatewayUrl === '' && (value.networkRole === 'member' || value.networkEnabled)) {
      errors.networkGatewayUrl = 'invalidNetworkGatewayUrlMissing'
    }
  }
  if (edited.has('networkNetworkId')) {
    if (networkId === '' && value.networkEnabled) errors.networkNetworkId = 'invalidNetworkIdMissing'
    else if (networkId !== '' && !validNetworkId(networkId)) errors.networkNetworkId = 'invalidNetworkIdFormat'
  }
  if (edited.has('networkJoinKey')) {
    if (joinKey === '' && value.networkEnabled) errors.networkJoinKey = 'invalidJoinKeyMissing'
    else if (joinKey !== '' && !validJoinKey(joinKey)) errors.networkJoinKey = 'invalidJoinKeyFormat'
  }
  if (edited.has('networkGatewayBindHost') && !validNetworkBindHost(value.networkGatewayBindHost))
    errors.networkGatewayBindHost = 'invalidNetworkBindHost'
  if (edited.has('networkGatewayPort') && !validNetworkPort(value.networkGatewayPort))
    errors.networkGatewayPort = 'invalidNetworkPort'
  return errors
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const base64 = btoa(binary)
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Generate a 32-byte random base64url join key accepted by the Host validation. */
export function generateJoinKey(): string {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

/** Generate a random 16-byte lowercase hex network id. */
export function generateNetworkId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
