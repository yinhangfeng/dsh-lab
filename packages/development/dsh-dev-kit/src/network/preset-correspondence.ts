import { createHash } from 'node:crypto'
import { sanitizeDisplayText } from './display-text.js'
import { validToolScope } from './tool-catalog.js'
import type { NetworkPresetAd, NetworkPresetMatchStatus, NetworkPresetMatchView } from './types.js'

export const NETWORK_PRESET_MAX = 64
export const PRESET_NAME_MAX = 200
export const PRESET_BROKEN_MAX = 200
export const PRESET_ID_DISPLAY_MAX = 256

interface PresetCompositionRowShape {
  readonly entryId?: string | null
  readonly moduleName?: unknown
  readonly enabled?: unknown
  readonly condition?: unknown
  readonly fiberState?: unknown
}

interface PresetCompositionShape {
  readonly id?: unknown
  readonly name?: unknown
  readonly isDefault?: unknown
  readonly broken?: unknown
  readonly rows?: readonly PresetCompositionRowShape[]
}

export interface LocalPresetRegistryFace {
  compositionInventory?: () => Promise<readonly PresetCompositionShape[]>
  remoteExportList?: () => Promise<{ presets?: readonly PresetCompositionShape[] }>
  presetForSession?: (session: unknown) => string | null
  resolve?: (id?: string) => Promise<{ id?: string }>
  mount?: (ctx: unknown, id?: string) => Promise<{ id?: string }>
}

function validPresetId(value: unknown): value is string {
  return validToolScope(value) && value.trim() === value
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/** Parse and sanitize preset advertisements from a peer; malformed rows are dropped individually. */
export function parseNetworkPresetAds(value: unknown): NetworkPresetAd[] {
  if (!Array.isArray(value)) return []
  const ads: NetworkPresetAd[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (ads.length >= NETWORK_PRESET_MAX) break
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (!validPresetId(row.id) || seen.has(row.id)) continue
    seen.add(row.id)
    const ad: NetworkPresetAd = {
      id: row.id,
      isDefault: row.isDefault === true,
    }
    if (typeof row.name === 'string' && row.name.trim() !== '') {
      const name = sanitizeDisplayText(row.name, PRESET_NAME_MAX)
      if (name !== '') ad.name = name
    }
    if (typeof row.broken === 'string' && row.broken.trim() !== '') {
      const broken = sanitizeDisplayText(row.broken, PRESET_BROKEN_MAX)
      if (broken !== '') ad.broken = broken
    }
    if (validDigest(row.definitionDigest)) ad.definitionDigest = row.definitionDigest
    ads.push(ad)
  }
  return ads
}

/** Deterministic digest of a preset's module composition, enablement, conditions and order. */
export function presetDefinitionDigest(id: string, rows: readonly PresetCompositionRowShape[]): string {
  const input = JSON.stringify({
    id,
    rows: rows.map((row) => ({
      moduleName: typeof row.moduleName === 'string' ? row.moduleName : null,
      enabled: row.enabled === undefined ? null : row.enabled,
      condition: row.condition === undefined ? null : row.condition,
      fiberState: row.fiberState === undefined ? null : row.fiberState,
    })),
  })
  return createHash('sha256').update(input).digest('hex')
}

/** Read lightweight preset advertisements from the local DSH registry without transferring definitions. */
export async function readLocalPresetAds(registry: LocalPresetRegistryFace | undefined): Promise<NetworkPresetAd[]> {
  if (registry === undefined) return []
  try {
    if (typeof registry.compositionInventory === 'function') {
      const inventory = await registry.compositionInventory()
      const ads: NetworkPresetAd[] = []
      const seen = new Set<string>()
      for (const preset of inventory) {
        if (ads.length >= NETWORK_PRESET_MAX) break
        if (typeof preset.id !== 'string' || !validPresetId(preset.id) || seen.has(preset.id)) continue
        seen.add(preset.id)
        const ad: NetworkPresetAd = { id: preset.id, isDefault: preset.isDefault === true }
        if (typeof preset.name === 'string' && preset.name.trim() !== '') {
          const name = sanitizeDisplayText(preset.name, PRESET_NAME_MAX)
          if (name !== '') ad.name = name
        }
        if (typeof preset.broken === 'string' && preset.broken.trim() !== '') {
          const broken = sanitizeDisplayText(preset.broken, PRESET_BROKEN_MAX)
          if (broken !== '') ad.broken = broken
        } else if (Array.isArray(preset.rows)) {
          ad.definitionDigest = presetDefinitionDigest(preset.id, preset.rows)
        }
        ads.push(ad)
      }
      return ads
    }
    if (typeof registry.remoteExportList === 'function') {
      const roster = await registry.remoteExportList()
      return parseNetworkPresetAds(roster?.presets ?? [])
    }
  } catch {
    // A registry that cannot report its roster contributes no presets.
  }
  return []
}

/** Match the caller Session's local preset against the target node's advertised presets. */
export function matchPreset(
  local: { id: string; definitionDigest?: string } | null,
  remoteAds: readonly NetworkPresetAd[],
): NetworkPresetMatchView {
  if (local === null) return { status: 'none', localPresetId: null }
  const remote = remoteAds.find((ad) => ad.id === local.id)
  const localDigest = local.definitionDigest
  const base: NetworkPresetMatchView = {
    status: 'missing',
    localPresetId: local.id,
    ...(localDigest === undefined ? {} : { localDigest }),
  }
  if (remote === undefined) return base
  base.remotePresetId = remote.id
  if (remote.definitionDigest !== undefined) base.remoteDigest = remote.definitionDigest
  if (remote.broken !== undefined) return { ...base, status: 'broken' }
  if (localDigest !== undefined && remote.definitionDigest !== undefined && localDigest !== remote.definitionDigest) {
    return { ...base, status: 'drifted', warning: 'preset-drift' }
  }
  return { ...base, status: 'matched' }
}

export function presetStatusAllowsScopedTools(status: NetworkPresetMatchStatus): boolean {
  return status === 'matched' || status === 'drifted'
}
