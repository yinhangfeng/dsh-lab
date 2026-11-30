/**
 * Local fuzzy ranker for the model picker's search box.
 *
 * The Host used to export `rankByName` from `@deepseek-ai/dsh-client-ui-primitives`;
 * newer Hosts dropped it from the public surface. This is our own implementation of the
 * same contract, not a copy of Host source: the query must be a case-insensitive ordered
 * subsequence of the candidate's search text or its display label, prefix hits come
 * first, then the tightest alignment, then source order. An empty query keeps every
 * candidate in source order.
 */
export interface RankableByName {
  readonly name: string
  readonly label?: string
}

interface Scored<T> {
  readonly item: T
  readonly index: number
  readonly prefix: boolean
  readonly gaps: number
}

/** Gap count of the tightest ordered-subsequence alignment, or undefined when absent. */
function tightestAlignment(haystack: string, needle: string): number | undefined {
  if (needle.length === 0) return 0
  let gaps = 0
  let cursor = 0
  let previousMatch = -1
  for (const character of needle) {
    const found = haystack.indexOf(character, cursor)
    if (found === -1) return undefined
    if (previousMatch !== -1) gaps += found - previousMatch - 1
    previousMatch = found
    cursor = found + 1
  }
  return gaps
}

/**
 * Rank named items by a menu query.
 * @param items - candidates in source order.
 * @param rawQuery - text typed in the search box; matched case-insensitively.
 * @returns matching items: prefix hits first, then tightest alignment, then source order.
 */
export function rankByName<T extends RankableByName>(items: readonly T[], rawQuery: string): readonly T[] {
  const query = rawQuery.trim().toLowerCase()
  if (query === '') return items
  const scored: Scored<T>[] = []
  for (const [index, item] of items.entries()) {
    const keys = [item.name.toLowerCase(), ...(item.label === undefined ? [] : [item.label.toLowerCase()])]
    let best: number | undefined
    for (const key of keys) {
      const gaps = tightestAlignment(key, query)
      if (gaps === undefined) continue
      if (best === undefined || gaps < best) best = gaps
    }
    if (best === undefined) continue
    scored.push({ item, index, prefix: keys.some((key) => key.startsWith(query)), gaps: best })
  }
  scored.sort((left, right) => {
    if (left.prefix !== right.prefix) return left.prefix ? -1 : 1
    if (left.gaps !== right.gaps) return left.gaps - right.gaps
    return left.index - right.index
  })
  return scored.map(({ item }) => item)
}
