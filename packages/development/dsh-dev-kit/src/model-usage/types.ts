/** 常用模型：Host 统计的模型使用次数，模型菜单据此列出最常用的几个。 */
export const MODEL_USAGE_ROUTE = '/dev-kit/api/model-usage'

export const MODEL_USAGE_LIMITS = Object.freeze({
  /** Tracked provider/model pairs; the least used entries are dropped past this. */
  entries: 60,
  /** Longest accepted provider or model id. */
  id: 200,
  /** Favorites the model menu may show. */
  favorites: 8,
})

/** One provider/model pair and how often this Host requested it. */
export interface ModelUsageEntry {
  provider: string
  model: string
  uses: number
  /** Epoch milliseconds of the most recent counted use. */
  lastUsedAt: number
}

/** Everything one Host remembers about model usage. */
export interface ModelUsageSnapshot {
  entries: ModelUsageEntry[]
}

/** What the model menu reads: the ranking in display order, plus how many rows to show. */
export interface ModelUsageResponse {
  /** Ranked pairs, longer than `count` so the menu can skip unroutable entries. */
  favorites: ModelUsageEntry[]
  /** Rows the menu shows; the ranking itself keeps more. */
  count: number
}

const boundedId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MODEL_USAGE_LIMITS.id && !value.includes('\0')

/** Validate one usage entry from the persisted record. */
export function validUsageEntry(candidate: unknown): candidate is ModelUsageEntry {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
  const value = candidate as Record<string, unknown>
  if (!boundedId(value.provider) || !boundedId(value.model)) return false
  if (!Number.isSafeInteger(value.uses) || (value.uses as number) < 0) return false
  if (typeof value.lastUsedAt !== 'number' || !Number.isFinite(value.lastUsedAt) || value.lastUsedAt < 0) return false
  return true
}

/** Validate the persisted snapshot before it is trusted as Host state. */
export function validUsageSnapshot(candidate: unknown): candidate is ModelUsageSnapshot {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
  const value = candidate as Record<string, unknown>
  if (!Array.isArray(value.entries) || value.entries.length > MODEL_USAGE_LIMITS.entries) return false
  return value.entries.every(validUsageEntry)
}

/** A favorite is addressed by its provider/model pair; ids stay opaque. */
export function usageKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

/**
 * Rank by use count, then by recency, then by provider/model so the list is
 * stable across equal counts instead of following insertion order.
 */
export function rankUsage(entries: readonly ModelUsageEntry[]): ModelUsageEntry[] {
  return [...entries].sort(
    (left, right) =>
      right.uses - left.uses ||
      right.lastUsedAt - left.lastUsedAt ||
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  )
}

/** The favorites the model menu shows, most used first. */
export function topModels(entries: readonly ModelUsageEntry[], count: number): ModelUsageEntry[] {
  const bounded = Math.max(1, Math.min(MODEL_USAGE_LIMITS.favorites, Math.trunc(count) || 1))
  return rankUsage(entries).slice(0, bounded)
}

/** Keep the most used entries when the tracked set would exceed its bound. */
export function capEntries(entries: readonly ModelUsageEntry[]): ModelUsageEntry[] {
  return rankUsage(entries).slice(0, MODEL_USAGE_LIMITS.entries)
}
