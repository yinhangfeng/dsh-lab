/**
 * Repository picker decisions: ranking, checkout order and the reference text.
 *
 * Kept free of DOM and fetching so the ranking and the model-facing sentence can be
 * tested without a browser, and so both panels (button and future surfaces) agree.
 */
import type { RepositoryCheckout, RepositoryEntry } from '../repositories/types.js'
import { pathIdentity } from './directory-model.ts'
import { fallbackText, type LocaleKey, type Translate } from './locale.ts'

/** Checkout location, not owner/name, distinguishes independent clones and hosts. */
export function repositoryKey(repo: RepositoryEntry): string {
  return repo.primary ?? repo.checkouts[0]?.path ?? repo.id
}

export interface CheckoutOrdering {
  /** The Session's committed cwd, so the checkout it already works in leads. */
  currentCwd?: string | undefined
  /** Newest-first checkouts the operator referenced from this picker. */
  referencedPaths?: readonly string[] | undefined
  /** Newest-first checkouts this Session already worked in. */
  recentPaths?: readonly string[] | undefined
}

/**
 * Explicit picks outrank every derived signal, right below the Session's own cwd:
 * a reference says what the operator asked for, while the directory summary only
 * says where the Agent happened to work.
 */
const REFERENCED_BASE = 1
/** Leaves room for the whole pick list above the derived signal. */
const ACTIVITY_BASE = 10_000
/** Fallback seats below every signal, unchanged from the pre-reference ordering. */
const PRIMARY_RANK = 1_000_000
const REMAINDER_RANK = 2_000_000

/** Newest-first paths as a first-seen index; a repeated path keeps its best seat. */
function firstIndex(paths: readonly string[] | undefined): Map<string, number> {
  const index = new Map<string, number>()
  for (const [position, path] of (paths ?? []).entries()) {
    const key = pathIdentity(path) ?? path
    if (!index.has(key)) index.set(key, position)
  }
  return index
}

/** Finite ranks sort before the unbounded ones, which then fall back to identity. */
function compareRank(left: number, right: number): number {
  if (left === right) return 0
  if (!Number.isFinite(left)) return 1
  if (!Number.isFinite(right)) return -1
  return left - right
}

/** One rank per checkout, shared by the list order and the checkout order. */
function checkoutRank(ordering: CheckoutOrdering): (checkout: RepositoryCheckout) => number {
  const referenced = firstIndex(ordering.referencedPaths)
  const recent = firstIndex(ordering.recentPaths)
  return (checkout) => {
    const path = pathIdentity(checkout.path)
    if (ordering.currentCwd && path !== undefined && path === pathIdentity(ordering.currentCwd)) return 0
    const picked = path === undefined ? undefined : referenced.get(path)
    if (picked !== undefined) return REFERENCED_BASE + picked
    const used = path === undefined ? undefined : recent.get(path)
    if (used !== undefined) return ACTIVITY_BASE + used
    if (checkout.kind === 'primary') return PRIMARY_RANK
    return REMAINDER_RANK
  }
}

/** A repository takes the best rank among its checkouts; unknown identity ranks last. */
function repositoryRank(ordering: CheckoutOrdering): (repo: RepositoryEntry) => number {
  const referenced = firstIndex(ordering.referencedPaths)
  const recent = firstIndex(ordering.recentPaths)
  return (repo) => {
    const current = pathIdentity(ordering.currentCwd)
    if (current !== undefined && repo.checkouts.some((checkout) => pathIdentity(checkout.path) === current)) return 0
    let picked = Number.POSITIVE_INFINITY
    let used = Number.POSITIVE_INFINITY
    for (const checkout of repo.checkouts) {
      const path = pathIdentity(checkout.path)
      if (path === undefined) continue
      const at = referenced.get(path)
      if (at !== undefined && at < picked) picked = at
      const index = recent.get(path)
      if (index !== undefined && index < used) used = index
    }
    if (Number.isFinite(picked)) return REFERENCED_BASE + picked
    if (Number.isFinite(used)) return ACTIVITY_BASE + used
    return Number.POSITIVE_INFINITY
  }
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
 * `acme/dsh-lab` without knowing the owner. Equally good matches keep the recency
 * order, so typing does not scatter the repositories the operator just referenced.
 */
export function filterRepositories(
  repos: readonly RepositoryEntry[],
  query: string,
  ordering: CheckoutOrdering = {},
): RepositoryEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...repos]
  const rank = repositoryRank(ordering)
  const scored: { repo: RepositoryEntry; score: number; rank: number }[] = []
  for (const repo of repos) {
    const value = score(repo, needle)
    if (value !== undefined) scored.push({ repo, score: value, rank: rank(repo) })
  }
  return scored
    .sort(
      (left, right) =>
        left.score - right.score || compareRank(left.rank, right.rank) || left.repo.id.localeCompare(right.repo.id),
    )
    .map((row) => row.repo)
}

/**
 * Checkouts in the order the picker offers them: the Session's own checkout, then the
 * ones the operator referenced, then the ones it worked in, then the primary, then the
 * rest by branch name.
 */
export function orderCheckouts(
  checkouts: readonly RepositoryCheckout[],
  ordering: CheckoutOrdering = {},
): RepositoryCheckout[] {
  const rank = checkoutRank(ordering)
  // Ranks are computed once per row: the panel reorders on every keystroke.
  return [...checkouts]
    .map((checkout) => ({ checkout, rank: rank(checkout) }))
    .sort(
      (left, right) =>
        compareRank(left.rank, right.rank) || (left.checkout.branch ?? '').localeCompare(right.checkout.branch ?? ''),
    )
    .map((row) => row.checkout)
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
 * workspace root, so `acme/devkit` names the same checkout as its absolute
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
  // eslint-disable-next-line no-control-regex
  if (!path || /[\u0000-\u001f\u007f-\u009f"]/u.test(path)) throw new Error('invalid-reference-path')
  const relative = workspaceRelativePath(path, root)
  const directory = relative.endsWith('/') ? relative : `${relative}/`
  return /\s/u.test(directory) ? `@"${directory}"` : `@${directory}`
}

/**
 * The workspace-relative path of a repository's primary checkout.
 *
 * A reader recognizes `acme/devkit`; the owner alone (`yinhangfeng`) says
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
 * already in, then the ones the operator referenced, then the ones it worked in, then
 * the rest by identity.
 *
 * References are the operator's own picks, so they outrank the directory summary:
 * working in a checkout is not the same as asking for it. A repository without either
 * signal falls back to identity, which keeps the list stable for a new workspace.
 */
export function orderRepositories(
  repos: readonly RepositoryEntry[],
  ordering: CheckoutOrdering = {},
): RepositoryEntry[] {
  const rank = repositoryRank(ordering)
  return [...repos]
    .map((repo) => ({ repo, rank: rank(repo) }))
    .sort((left, right) => compareRank(left.rank, right.rank) || left.repo.id.localeCompare(right.repo.id))
    .map((row) => row.repo)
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
