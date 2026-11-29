/**
 * Give a forked Session its source's category.
 *
 * A fork carries no lineage the Host lets a plugin read: the child header records
 * `isSeeded` and nothing about the source, and the inherited prefix ends in a
 * `session/end-seed` marker that names no Session either. The one durable trace is
 * the child's title: the fork service renames it to the source's title with the next
 * free fork number, `Parent (1)` or `Parent（2）`, and skips numbers already listed.
 * This module turns that convention into a parent lookup.
 *
 * The lookup is deliberately conservative: the base title has to name exactly one
 * Session in the same Workspace, and a non-fork candidate wins over a fork when both
 * match. Anything ambiguous inherits nothing, because filing a Session into the wrong
 * category is worse than leaving it to the classifier.
 */

/** The lowest fork number the Host writes; the loop accepts any non-negative integer. */
const FORK_NUMBER = /^(.*?)\((\d+)\)$/u
const FORK_NUMBER_WIDE = /^(.*?)（(\d+)）$/u

/**
 * The title a fork number was appended to.
 * @param title - the forked Session's title.
 * @returns the base title, or undefined when this title carries no fork number.
 */
export function forkBaseTitle(title: string): string | undefined {
  const captured = FORK_NUMBER.exec(title)?.[1] ?? FORK_NUMBER_WIDE.exec(title)?.[1]
  if (captured === undefined) return undefined
  const base = captured.trim()
  return base === '' ? undefined : base
}

/** One candidate parent, as much of it as the lookup needs. */
export interface ForkCandidate {
  readonly id: string
  readonly title: string
  /** True when this candidate is itself a fork, so a real original outranks it. */
  readonly isSeeded: boolean
}

/**
 * The one Session the fork's title points at.
 * @param candidates - Sessions in the child's Workspace.
 * @param childId - the forked Session, which can never be its own parent.
 * @param base - the title with the fork number removed.
 * @returns the parent's id, or undefined when the answer is missing or ambiguous.
 */
export function forkParentOf(candidates: readonly ForkCandidate[], childId: string, base: string): string | undefined {
  const matching = candidates.filter((item) => item.id !== childId && item.title.trim() === base)
  if (matching.length === 0) return undefined
  const originals = matching.filter((item) => !item.isSeeded)
  const pool = originals.length > 0 ? originals : matching
  return pool.length === 1 ? pool[0]!.id : undefined
}
