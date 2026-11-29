/**
 * Repository picker decisions: ranking, checkout order and the reference text.
 *
 * Kept free of DOM and fetching so the ranking and the model-facing sentence can be
 * tested without a browser, and so both panels (button and future surfaces) agree.
 */
import type { RepositoryCheckout, RepositoryEntry } from '../repositories/types.js'
import { fallbackText, type LocaleKey, type Translate } from './locale.ts'

/** Checkout location, not owner/name, distinguishes independent clones and hosts. */
export function repositoryKey(repo: RepositoryEntry): string {
  return repo.primary ?? repo.checkouts[0]?.path ?? repo.id
}

export interface CheckoutOrdering {
  /** The Session's committed cwd, so the checkout it already works in leads. */
  currentCwd?: string | undefined
  /** Newest-first checkouts this Session already used. */
  recentPaths?: readonly string[] | undefined
}

function subsequence(haystack: string, needle: string): boolean {
  let at = 0
  for (const char of needle) {
    at = haystack.indexOf(char, at)
    if (at < 0) return false
    at += 1
  }
  return true
}

/** Lower score is a better match; undefined means the query does not name this repository. */
function score(repo: RepositoryEntry, query: string): number | undefined {
  const name = repo.name.toLowerCase()
  const full = repo.id.toLowerCase()
  if (name === query || full === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query) || full.includes(query)) return 2
  if (subsequence(name, query) || subsequence(full, query)) return 3
  return undefined
}

/**
 * Repositories matching one query, best first.
 *
 * An empty query keeps the index order (identity order), which is the stable list the
 * user sees before typing; a query ranks by name before owner/name so `dsh` reaches
 * `yinhangfeng/dsh-lab` without knowing the owner.
 */
export function filterRepositories(repos: readonly RepositoryEntry[], query: string): RepositoryEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...repos]
  const scored: { repo: RepositoryEntry; score: number }[] = []
  for (const repo of repos) {
    const rank = score(repo, needle)
    if (rank !== undefined) scored.push({ repo, score: rank })
  }
  return scored
    .sort((left, right) => left.score - right.score || left.repo.id.localeCompare(right.repo.id))
    .map((row) => row.repo)
}

/**
 * Checkouts in the order the picker offers them: the Session's own checkout, then the
 * ones it used most recently, then the primary, then the rest by branch name.
 */
export function orderCheckouts(
  checkouts: readonly RepositoryCheckout[],
  ordering: CheckoutOrdering = {},
): RepositoryCheckout[] {
  const recent = new Map<string, number>()
  for (const [index, path] of (ordering.recentPaths ?? []).entries()) {
    if (!recent.has(path)) recent.set(path, index)
  }
  const rank = (checkout: RepositoryCheckout): number => {
    if (ordering.currentCwd && checkout.path === ordering.currentCwd) return 0
    const index = recent.get(checkout.path)
    if (index !== undefined) return 1 + index
    if (checkout.kind === 'primary') return 1_000_000
    return 2_000_000
  }
  return [...checkouts].sort(
    (left, right) => rank(left) - rank(right) || (left.branch ?? '').localeCompare(right.branch ?? ''),
  )
}

export interface NewWorktreeIntent {
  /** Optional requested branch; omission adds no confirmation requirement. */
  branch?: string | undefined
  /** Optional start point, independent of whether a branch was supplied. */
  start?: string | undefined
}

/** Substitute once, so user data containing braces or dollar signs stays literal. */
function referenceText(t: Translate, key: LocaleKey, values: Record<string, string>): string {
  return t(key).replace(/\{(\w+)\}/g, (token, name: string) => values[name] ?? token)
}

/**
 * Visible, editable creation intent with an exact repository locator. No creation,
 * guessed destination, existence assertion, cwd change or confirmation policy.
 */
export function newWorktreeReferenceText(
  repo: RepositoryEntry,
  intent: NewWorktreeIntent = {},
  root?: string | undefined,
  t: Translate = fallbackText,
): string {
  // A known linked checkout still locates its repository if the primary is outside
  // the scan. Never use owner/name as a pretend filesystem path.
  const locator = repo.primary ?? repo.checkouts[0]?.path
  if (!locator) throw new Error('repository-location-unavailable')
  const sentence = referenceText(t, 'repoReferenceNew', { path: repositoryDirectoryMention(locator, root) })
  const details: string[] = []
  const branch = intent.branch?.trim()
  const start = intent.start?.trim()
  if (branch) details.push(referenceText(t, 'repoReferenceNewBranch', { branch }))
  if (start) details.push(referenceText(t, 'repoReferenceNewStart', { start }))
  return details.length
    ? referenceText(t, 'repoReferenceNewParameters', {
        intent: sentence,
        details: details.join(t('repoReferenceSeparator')),
      })
    : sentence
}

/**
 * One path as the workspace sees it.
 *
 * The reference grammar every Session carries says relative mentions resolve from the
 * workspace root, so `yinhangfeng/devkit` names the same checkout as its absolute
 * spelling without spending the common prefix. A path outside the root keeps its
 * absolute form, because no relative spelling of it exists.
 */
export function workspaceRelativePath(path: string, root: string | undefined): string {
  if (!root) return path
  // Backslashes are legal filename characters on POSIX, not separator aliases.
  const normalize = (value: string): string =>
    /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\') ? value.replaceAll('\\', '/') : value
  const base = normalize(root).replace(/\/+$/, '')
  const normalized = normalize(path)
  if (normalized.replace(/\/+$/, '') === base) return '.'
  return normalized.startsWith(`${base}/`) ? normalized.slice(base.length + 1) : normalized
}

/**
 * Format a completed directory mention, not an active completion token. The trailing
 * slash marks a directory and quotes close around paths containing spaces. Callers
 * separate the mention from any annotation with whitespace. Unsupported grammar fails
 * explicitly instead of producing a reference to a different path.
 */
export function repositoryDirectoryMention(path: string, root?: string | undefined): string {
  if (!path || /[\u0000-\u001f\u007f-\u009f"]/u.test(path)) throw new Error('invalid-reference-path')
  const relative = workspaceRelativePath(path, root)
  const directory = relative.endsWith('/') ? relative : `${relative}/`
  return /\s/u.test(directory) ? `@"${directory}"` : `@${directory}`
}

/**
 * The workspace-relative path of a repository's primary checkout.
 *
 * A reader recognizes `yinhangfeng/devkit`; the owner alone (`yinhangfeng`) says
 * nothing about where the checkout sits. A repository whose primary lives outside the
 * scanned root falls back to its identity, because no relative path exists.
 */
export function relativeRepositoryPath(repo: RepositoryEntry, root: string | undefined): string {
  if (!repo.primary) return repo.id
  // Without a root there is no relative spelling, so the absolute path says more than
  // the identity does.
  if (!root) return repo.primary
  const path = workspaceRelativePath(repo.primary, root)
  return path === repo.primary ? repo.id : path
}

/**
 * Repositories in the order a picker should offer them: the one this Session is
 * already in, then the ones it used most recently, then the rest by identity.
 *
 * Recency comes from the same directory summary the checkout order uses, so a
 * frequently used repository rises without any extra Host work.
 */
export function orderRepositories(
  repos: readonly RepositoryEntry[],
  ordering: CheckoutOrdering = {},
): RepositoryEntry[] {
  const recent = new Map<string, number>()
  for (const [index, path] of (ordering.recentPaths ?? []).entries()) {
    if (!recent.has(path)) recent.set(path, index)
  }
  const rank = (repo: RepositoryEntry): number => {
    if (ordering.currentCwd && repo.checkouts.some((checkout) => checkout.path === ordering.currentCwd)) return 0
    let best = Number.POSITIVE_INFINITY
    for (const checkout of repo.checkouts) {
      const index = recent.get(checkout.path)
      if (index !== undefined && index < best) best = index
    }
    return best === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : 1 + best
  }
  return [...repos].sort((left, right) => {
    const difference = rank(left) - rank(right)
    if (difference !== 0 && Number.isFinite(difference)) return difference
    if (Number.isFinite(rank(left)) !== Number.isFinite(rank(right))) return Number.isFinite(rank(left)) ? -1 : 1
    return left.id.localeCompare(right.id)
  })
}

/**
 * Preserve token boundaries beside prose and existing chips. The editor's selection
 * uses detection coordinates, not the draft's clipboard coordinates, so do not index
 * draft text with that span. Conservative spaces also let the user continue typing.
 */
export function referenceInsertionText(text: string, start: number): string {
  return `${start > 0 ? ' ' : ''}${text} `
}

function checkoutKindText(checkout: RepositoryCheckout, t: Translate): string {
  const key = {
    primary: 'repoReferencePrimary',
    worktree: 'repoReferenceWorktree',
    submodule: 'repoReferenceSubmodule',
  } as const
  return t(key[checkout.kind])
}

/** A known branch, otherwise the checkout kind; absence is not proof of detached HEAD. */
export function checkoutLabel(checkout: RepositoryCheckout, t: Translate = fallbackText): string {
  return checkout.branch || checkoutKindText(checkout, t)
}

/**
 * Plain editable reference: the selected directory, its kind and a known branch.
 * The same text is displayed and sent; there is no hidden rewrite or work instruction.
 */
export function repositoryReferenceText(
  checkout: RepositoryCheckout,
  root?: string | undefined,
  t: Translate = fallbackText,
): string {
  const details = [checkoutKindText(checkout, t)]
  if (checkout.branch) details.push(referenceText(t, 'repoReferenceBranch', { branch: checkout.branch }))
  return referenceText(t, 'repoReferenceExisting', {
    path: repositoryDirectoryMention(checkout.path, root),
    details: details.join(t('repoReferenceSeparator')),
  })
}
