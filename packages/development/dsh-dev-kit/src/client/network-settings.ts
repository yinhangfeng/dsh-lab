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
  id: string
  name: string
  url: string
}

export interface NetworkMappingDraft {
  node: string
  local: string
  remote: string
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
  networkMappings: readonly NetworkMappingDraft[]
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
  networkMappings: ['network', 'mappings'],
}

export const NETWORK_NUMERIC_KEYS: ReadonlySet<NetworkSettingsKey> = new Set(['networkExecPort'])

const NETWORK_KEYS: ReadonlySet<string> = new Set(Object.keys(NETWORK_SETTING_PATHS))
const NODE_ID = /^[A-Za-z0-9_.:@-]{1,64}$/
const MAX_PATH = 4096
const MAX_NAME = 128
const MAX_TOKEN = 512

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
    networkPeers: (config?.peers ?? []).map((peer) => ({ id: peer.id, name: peer.name, url: peer.url })),
    networkMappings: (config?.mappings ?? []).map((mapping) => ({
      node: mapping.node,
      local: mapping.local,
      remote: mapping.remote,
    })),
  }
}

/** Accept only a bare http(s) origin, matching the Host's normalizeBaseUrl. */
export function validNetworkBaseUrl(value: string): boolean {
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
    if (url.pathname !== '/' && url.pathname !== '') return false
    return url.hostname !== ''
  } catch {
    return false
  }
}

/** Absolute POSIX/Windows path grammar mirrored from the Host normalizer. */
export function validNetworkWorkspacePath(value: string): boolean {
  const raw = value.trim()
  if (raw === '' || raw.length > MAX_PATH || raw.includes('\0')) return false
  return raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')
}

export function networkPeerRowValid(
  peer: NetworkPeerDraft,
  nodeId: string,
  peers: readonly NetworkPeerDraft[],
  index: number,
): boolean {
  const id = peer.id.trim()
  if (!NODE_ID.test(id) || id === nodeId.trim()) return false
  if (peer.name.trim().length > MAX_NAME) return false
  if (!validNetworkBaseUrl(peer.url)) return false
  return peers.findIndex((candidate) => candidate.id.trim() === id) === index
}

export function networkMappingRowValid(mapping: NetworkMappingDraft): boolean {
  return (
    NODE_ID.test(mapping.node.trim()) &&
    validNetworkWorkspacePath(mapping.local) &&
    validNetworkWorkspacePath(mapping.remote)
  )
}

/** Serialize one edited network leaf for the Host path op. */
export function networkSettingValue(
  key: NetworkSettingsKey,
  value: unknown,
): boolean | number | string | Array<Record<string, string>> {
  if (key === 'networkPeers') {
    return (value as readonly NetworkPeerDraft[]).map((peer) => ({
      id: peer.id.trim(),
      name: peer.name.trim(),
      url: peer.url.trim(),
    }))
  }
  if (key === 'networkMappings') {
    return (value as readonly NetworkMappingDraft[]).map((mapping) => ({
      node: mapping.node.trim(),
      local: mapping.local.trim(),
      remote: mapping.remote.trim(),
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
    if (!NODE_ID.test(nodeId) || value.networkPeers.some((peer) => peer.id.trim() === nodeId))
      errors.networkNodeId = 'invalidNetworkNodeId'
  }
  if (edited.has('networkDisplayName') && value.networkDisplayName.trim().length > MAX_NAME)
    errors.networkDisplayName = 'invalidNetworkDisplayName'
  if (edited.has('networkToken') || (edited.has('networkEnabled') && value.networkEnabled)) {
    const token = value.networkToken.trim()
    if (token === '' || token.length > MAX_TOKEN) errors.networkToken = 'invalidNetworkToken'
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
    if (!value.networkPeers.every((peer, index, peers) => networkPeerRowValid(peer, nodeId, peers, index)))
      errors.networkPeers = 'invalidNetworkPeers'
  }
  if (edited.has('networkMappings')) {
    if (!value.networkMappings.every(networkMappingRowValid)) errors.networkMappings = 'invalidNetworkMappings'
  }
  return errors
}
