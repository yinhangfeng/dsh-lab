/**
 * Pure value model for the node-network settings group.
 *
 * The Host remains authoritative: these helpers mirror the normalization rules
 * only so the settings page can explain an invalid draft before saving, and
 * serialize the edited rows back to the Host config path ops.
 */
import { DEFAULT_EXEC_PORT, type NetworkConfig } from '../network/types.js'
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
  networkExecPort: string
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
  networkExecPort: ['network', 'execPort'],
  networkPeers: ['network', 'peers'],
}

export const NETWORK_NUMERIC_KEYS: ReadonlySet<NetworkSettingsKey> = new Set(['networkExecPort'])

const NETWORK_KEYS: ReadonlySet<string> = new Set(Object.keys(NETWORK_SETTING_PATHS))
const NODE_ID = /^[A-Za-z0-9_.:@-]{1,64}$/
const MAX_NAME = 128

export function isNetworkSettingKey(key: string): key is NetworkSettingsKey {
  return NETWORK_KEYS.has(key)
}

export function networkSettingsValues(config: NetworkConfig | undefined): NetworkSettingsValues {
  const port = config?.execPort ?? DEFAULT_EXEC_PORT
  return {
    networkEnabled: config?.enabled === true,
    networkNodeId: config?.nodeId ?? 'local',
    networkDisplayName: config?.displayName ?? '',
    networkToken: config?.token ?? '',
    networkAdvertiseUrl: config?.advertiseUrl ?? '',
    networkHubUrl: config?.hubUrl ?? '',
    networkExecPort: String(port),
    networkPeers: (config?.peers ?? []).map((peer) => ({ url: peer.url })),
  }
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
    if (url.hostname === '') return undefined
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
  if (key === 'networkExecPort') return Number(value)
  if (key === 'networkEnabled') return value === true
  return String(value).trim()
}

export function networkSettingsErrors(
  value: NetworkSettingsValues,
  edited: ReadonlySet<string>,
): Partial<Record<NetworkSettingsKey, LocaleKey>> {
  const errors: Partial<Record<NetworkSettingsKey, LocaleKey>> = {}
  const nodeId = value.networkNodeId.trim()
  if (edited.has('networkNodeId')) {
    if (!NODE_ID.test(nodeId)) errors.networkNodeId = 'invalidNetworkNodeId'
  }
  if (edited.has('networkDisplayName') && value.networkDisplayName.trim().length > MAX_NAME)
    errors.networkDisplayName = 'invalidNetworkDisplayName'
  if (edited.has('networkToken') || (edited.has('networkEnabled') && value.networkEnabled)) {
    const token = value.networkToken.trim()
    if (token === '') errors.networkToken = 'invalidNetworkToken'
  }
  if (
    edited.has('networkAdvertiseUrl') &&
    value.networkAdvertiseUrl.trim() !== '' &&
    !validNetworkBaseUrl(value.networkAdvertiseUrl)
  )
    errors.networkAdvertiseUrl = 'invalidNetworkUrl'
  if (edited.has('networkHubUrl') && value.networkHubUrl.trim() !== '' && !validNetworkBaseUrl(value.networkHubUrl))
    errors.networkHubUrl = 'invalidNetworkUrl'
  if (edited.has('networkExecPort')) {
    const raw = value.networkExecPort
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) errors.networkExecPort = 'invalidNetworkPort'
  }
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
