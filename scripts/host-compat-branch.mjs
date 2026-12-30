/**
 * Naming rules shared by the host-compat detector and the release PR contract.
 *
 * Keeps this module free of third-party dependencies so CI jobs that do not
 * install packages can still import it.
 */
import { parseSemver } from './release-plan.mjs'

/** Prefix every adaptation branch shares, so a leftover one can be told apart from `main`. */
export const HOST_BRANCH_PREFIX = 'chore/host-'

/** Branch a target version adapts on, so an existing one means work is already in flight. */
export function branchForTarget(version) {
  return `${HOST_BRANCH_PREFIX}${version}`
}

/**
 * Whether a branch is one of the per-version adaptation branches (`chore/host-<semver>`).
 * Other branches that happen to share the prefix are not adaptation PRs.
 * @param {string} branch - branch name.
 * @returns {boolean} true when the suffix is an exact SemVer.
 */
export function isHostCompatBranch(branch) {
  if (typeof branch !== 'string' || !branch.startsWith(HOST_BRANCH_PREFIX)) return false
  try {
    parseSemver(branch.slice(HOST_BRANCH_PREFIX.length))
    return true
  } catch {
    return false
  }
}
