/**
 * 常用模型: the most used models of this Host as a column of quick picks inside
 * the composer's model menu.
 *
 * The ranking is Host state (`GET /dev-kit/api/model-usage`), so every browser
 * pointed at the same Host shows the same list. This module owns the data: the
 * response parser, the row projection and the selection each row applies.
 * The component and the slot registration live in `model-favorites.tsx`.
 */
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'

/** One ranked provider/model pair as the Host reports it. */
export interface ModelFavorite {
  provider: string
  model: string
  uses: number
  /** The reasoning effort this pair last ran with; absent when that was the provider default. */
  reasoningEffort?: string
}

export type FavoritesStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'failed' | 'invalid' | 'unavailable'

/** What the menu rows read; `stale` keeps the previous list after a failed refresh. */
export interface FavoritesSnapshot {
  status: FavoritesStatus
  /** The Host's ranking, longer than the row count so unroutable entries can be skipped. */
  entries: readonly ModelFavorite[]
  /** How many rows the Host is configured to show. */
  count: number
}

/** The menu shows at most this many rows; the Host never sends more than its own bound. */
export const FAVORITE_ROWS = 8

const idOk = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\0')

/** The parsed ranking plus the configured row count. */
export interface FavoritesPayload {
  entries: ModelFavorite[]
  count: number
}

/**
 * Parse the Host response defensively: an unknown shape is not a ranking, so the
 * rows stay hidden instead of rendering a half-valid list.
 * @param body - parsed JSON from the usage route.
 * @returns the ranking and row count, or undefined when the payload is not one.
 */
export function readFavorites(body: unknown): FavoritesPayload | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = body as { favorites?: unknown; count?: unknown }
  if (!Array.isArray(value.favorites) || value.favorites.length > FAVORITE_ROWS * 2) return undefined
  const entries: ModelFavorite[] = []
  for (const candidate of value.favorites) {
    if (typeof candidate !== 'object' || candidate === null) return undefined
    const entry = candidate as Record<string, unknown>
    if (!idOk(entry.provider) || !idOk(entry.model)) return undefined
    if (!Number.isSafeInteger(entry.uses) || (entry.uses as number) < 0) return undefined
    // Optional: an older Host, or a pair that only ran on the provider default, sends none.
    if (entry.reasoningEffort !== undefined && !idOk(entry.reasoningEffort)) return undefined
    entries.push({
      provider: entry.provider,
      model: entry.model,
      uses: entry.uses as number,
      ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
    })
  }
  const count = value.count === undefined ? FAVORITE_ROWS : value.count
  if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > FAVORITE_ROWS) return undefined
  return { entries, count: count as number }
}

/** The catalog entry for one ranked pair, when this Host can actually select it. */
export function favoriteModel(
  state: ModelDirectoryState,
  favorite: ModelFavorite,
): { name: string; defaultEffort?: string } | undefined {
  for (const group of state.groups) {
    if (group.id !== favorite.provider) continue
    const model = group.models.find((entry) => entry.id === favorite.model)
    if (model === undefined) return undefined
    return {
      name: model.name,
      ...(model.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
    }
  }
  return undefined
}

/** The catalog name for a ranked pair, or undefined when this Host cannot select it. */
export function favoriteModelName(state: ModelDirectoryState, favorite: ModelFavorite): string | undefined {
  return favoriteModel(state, favorite)?.name
}

/** Whether the favorite is the model the Session currently runs. */
export function favoriteSelected(state: ModelDirectoryState, favorite: ModelFavorite): boolean {
  return state.current?.provider === favorite.provider && state.current.model === favorite.model
}

/**
 * The rows to show, in rank order.
 *
 * A favorite this Host no longer serves is dropped instead of rendered: the picker's
 * own catalog is the authority on what can be selected, and a row that only produces
 * a rejection is worse than one fewer row. The Host sends a longer ranking than the
 * row count for exactly this reason.
 * @param state - the Session's model directory snapshot.
 * @param snapshot - the Host ranking and its configured row count.
 * @returns up to `count` selectable favorites.
 */
export function visibleFavorites(state: ModelDirectoryState, snapshot: FavoritesSnapshot): ModelFavorite[] {
  const visible: ModelFavorite[] = []
  for (const favorite of snapshot.entries) {
    if (visible.length >= snapshot.count) break
    if (favoriteModel(state, favorite) !== undefined) visible.push(favorite)
  }
  return visible
}

/**
 * The effort another model starts from when a favorite row picks it.
 *
 * The Host remembers the effort each pair last ran with, so switching back to a model
 * restores the level it was used with instead of its catalog default. The catalog stays
 * the authority: an effort the model no longer offers (or never offered) falls back to
 * the default, because submitting it would only produce a rejection.
 * @param state - the Session's model directory snapshot.
 * @param favorite - the row's ranked pair.
 * @returns the effort to submit, or undefined for the provider default.
 */
export function favoriteEffort(state: ModelDirectoryState, favorite: ModelFavorite): string | undefined {
  const remembered = favorite.reasoningEffort
  if (remembered !== undefined) {
    for (const group of state.groups) {
      if (group.id !== favorite.provider) continue
      const model = group.models.find((entry) => entry.id === favorite.model)
      if (model?.reasoning?.efforts.some((level) => level.id === remembered)) return remembered
    }
  }
  return favoriteModel(state, favorite)?.defaultEffort
}

/**
 * The selection a favorite row applies.
 *
 * Picking the model that is already in use keeps its reasoning effort — a row that
 * looks like the current model must not silently reset the effort. Any other model
 * starts from the effort it last ran with, or its own catalog default when it has none.
 * @param state - the Session's model directory snapshot.
 * @param favorite - the row's ranked pair.
 * @returns the selection to submit.
 */
export function favoriteSelection(
  state: ModelDirectoryState,
  favorite: ModelFavorite,
): { provider: string; model: string; reasoningEffort?: string } {
  const sameRoute = state.current?.provider === favorite.provider && state.current.model === favorite.model
  if (sameRoute) {
    const effort = state.current?.reasoningEffort
    return {
      provider: favorite.provider,
      model: favorite.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }
  }
  const effort = favoriteEffort(state, favorite)
  return {
    provider: favorite.provider,
    model: favorite.model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  }
}
