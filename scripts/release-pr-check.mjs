#!/usr/bin/env node
/**
 * Enforce the PR release contract.
 *
 * Only host-compat adaptation PRs (head branch `chore/host-*`, opened by the
 * scheduled DSH compatibility task) carry a formal release: such a PR must end
 * with a single `chore(release): vX.Y.Z` commit that only rewrites publishable
 * package manifests and advances their lockstep version, or use the
 * `skip-release` label with unchanged versions. Merging it publishes `latest`.
 *
 * Ordinary PRs do not release: they must leave publishable package versions
 * unchanged and must not contain a release commit.
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareVersions,
  hasReleaseRelevantChanges,
  lockstepVersion,
  readParentVersion,
  readPublishablePackages,
} from './release-plan.mjs'
import { parseReleaseCommitSubject } from './release-prepare.mjs'
import { HOST_BRANCH_PREFIX, isHostCompatBranch } from './host-compat-branch.mjs'

export const SKIP_RELEASE_LABEL = 'skip-release'

const USAGE =
  'RELEASE_PR_BASE_SHA=<sha> RELEASE_PR_HEAD_SHA=<sha> RELEASE_PR_HEAD_REF=<branch> RELEASE_PR_LABELS=<comma-separated> node scripts/release-pr-check.mjs'

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

/** Check the contract from already-collected PR facts. */
export function verifyReleasePr({
  headRef,
  lastSubject,
  lastFiles,
  changedPaths,
  headVersion,
  baseVersion,
  manifestPaths,
  labels = [],
} = {}) {
  if (typeof headRef !== 'string' || headRef.trim() === '')
    return {
      ok: false,
      mode: 'error',
      message: 'Missing PR head branch name (RELEASE_PR_HEAD_REF); cannot tell a host-compat PR from an ordinary PR',
    }
  const head = headRef.trim()
  const labelSet = new Set(labels.map((label) => label.trim()).filter(Boolean))
  const skipped = labelSet.has(SKIP_RELEASE_LABEL)
  const lastVersion = parseReleaseCommitSubject(lastSubject)
  const bumped = compareVersions(headVersion, baseVersion) > 0

  if (!isHostCompatBranch(head)) {
    if (headVersion !== baseVersion || lastVersion !== undefined)
      return {
        ok: false,
        mode: 'ordinary',
        message:
          `Ordinary PR ${head} must not prepare a formal release: only host-compat adaptation PRs ` +
          `(${HOST_BRANCH_PREFIX}*) carry \`chore(release): vX.Y.Z\`. Keep publishable package versions at ` +
          `${baseVersion} (got ${headVersion}) and drop any release commit`,
      }
    return {
      ok: true,
      mode: 'ordinary',
      message: `ordinary PR ${head}: no formal release; publishable package versions stay at ${headVersion}`,
    }
  }

  if (skipped) {
    if (headVersion !== baseVersion)
      return {
        ok: false,
        mode: 'skip-release',
        message: `Label ${SKIP_RELEASE_LABEL} is set but package version changed (${baseVersion} -> ${headVersion}); drop the release commit so versions stay unchanged before merging`,
      }
    return {
      ok: true,
      mode: 'skip-release',
      message: `formal release cancelled by label ${SKIP_RELEASE_LABEL}; package versions stay at ${headVersion}`,
    }
  }

  if (bumped) {
    if (lastVersion === undefined)
      return {
        ok: false,
        mode: 'release',
        message:
          'PR advances the release version, so its last commit must be `chore(release): vX.Y.Z` (use pnpm release:prepare, or add label skip-release to cancel)',
      }
    const expected = [...manifestPaths].sort()
    const actual = [...lastFiles].sort()
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return {
        ok: false,
        mode: 'release',
        message: `Last commit must only change publishable package manifests (${expected.join(', ')}), got: ${actual.join(', ') || '(none)'}`,
      }
    if (lastVersion !== headVersion)
      return {
        ok: false,
        mode: 'release',
        message: `Last commit releases v${lastVersion} but publishable packages are at ${headVersion}`,
      }
    return {
      ok: true,
      mode: 'release',
      message: `formal release v${headVersion} will be published as latest when merged (base ${baseVersion})`,
    }
  }

  if (lastVersion !== undefined)
    return {
      ok: false,
      mode: 'release',
      message: `Last commit releases v${lastVersion} but head version ${headVersion} does not advance base ${baseVersion}; rebase on main and recreate the release commit`,
    }

  if (hasReleaseRelevantChanges(changedPaths))
    return {
      ok: false,
      mode: 'release',
      message:
        'PR changes release-relevant files but does not end with `chore(release): vX.Y.Z`; run pnpm release:prepare, or add label skip-release to cancel the formal release',
    }

  return { ok: true, mode: 'exempt', message: 'no release-relevant changes; release commit not required' }
}

async function main() {
  const baseSha = process.env.RELEASE_PR_BASE_SHA?.trim()
  const headSha = process.env.RELEASE_PR_HEAD_SHA?.trim()
  const headRef = process.env.RELEASE_PR_HEAD_REF?.trim()
  if (!baseSha || !headSha || !headRef) throw new Error(`Missing PR base/head SHA or head branch\n${USAGE}`)

  const repoRoot = git(['rev-parse', '--show-toplevel'])
  const changedPaths = git(['diff', '--name-only', `${baseSha}...${headSha}`], { cwd: repoRoot })
    .split('\n')
    .filter(Boolean)
  const lastSubject = git(['log', '-1', '--format=%s', headSha], { cwd: repoRoot })
  const lastFiles = git(['diff-tree', '--no-commit-id', '--name-only', '-r', headSha], { cwd: repoRoot })
    .split('\n')
    .filter(Boolean)
  const packages = await readPublishablePackages(repoRoot)
  const headVersion = lockstepVersion(packages)
  const baseVersion = readParentVersion(repoRoot, packages, baseSha)
  const manifestPaths = packages.map((entry) => `${entry.directory}/package.json`)
  const labels = (process.env.RELEASE_PR_LABELS ?? '').split(',').map((label) => label.trim())

  const result = verifyReleasePr({
    headRef,
    lastSubject,
    lastFiles,
    changedPaths,
    headVersion,
    baseVersion,
    manifestPaths,
    labels,
  })
  console.log(`release PR check [${result.mode}]: ${result.message}`)
  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`release PR check failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
