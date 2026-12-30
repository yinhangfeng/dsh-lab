#!/usr/bin/env node
/**
 * Prepare the formal release commit that must be the last commit of a PR.
 *
 * The command bumps every publishable package in lockstep (patch by default)
 * and commits the version-only change as `chore(release): v<version>`. When
 * the PR is merged, `.github/workflows/release.yml` detects the version
 * advance on `main` and publishes `latest`.
 *
 * Usage:
 *   node scripts/release-prepare.mjs [--bump patch|minor|major | --version X.Y.Z] [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bumpCoreVersion,
  compareVersions,
  lockstepVersion,
  parseSemver,
  readPublishablePackages,
  writePublishableVersions,
} from './release-plan.mjs'

export const RELEASE_COMMIT_PREFIX = 'chore(release): v'
export const RELEASE_COMMIT_SUBJECT = /^chore\(release\): v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u

const USAGE = 'Usage: node scripts/release-prepare.mjs [--bump patch|minor|major | --version X.Y.Z] [--dry-run]'
const BUMP_KINDS = new Set(['patch', 'minor', 'major'])

function fail(message) {
  throw new Error(message)
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

/** Return the released SemVer from `chore(release): vX.Y.Z`, or undefined for other subjects. */
export function parseReleaseCommitSubject(subject) {
  const match = RELEASE_COMMIT_SUBJECT.exec(subject)
  return match === null ? undefined : `${match[1]}.${match[2]}.${match[3]}`
}

/** Compute the next stable version from the current lockstep version. */
export function planStableReleaseVersion({ currentVersion, version, bump } = {}) {
  const current = parseSemver(currentVersion)
  if (current.prerelease !== null || current.build !== null)
    fail(`Current version ${currentVersion} must be a stable release before preparing a formal release`)

  let targetVersion
  if (version !== undefined) {
    if (bump !== undefined) fail('Pass either --version or --bump, not both')
    const parsed = parseSemver(version)
    if (parsed.prerelease !== null || parsed.build !== null)
      fail(`Release version ${version} must be a stable major.minor.patch version`)
    targetVersion = parsed.version
  } else {
    const kind = bump ?? 'patch'
    if (!BUMP_KINDS.has(kind)) fail(`Unsupported version bump ${JSON.stringify(kind)}`)
    targetVersion = bumpCoreVersion(currentVersion, kind)
  }
  if (compareVersions(targetVersion, currentVersion) <= 0)
    fail(`Release version ${targetVersion} must be greater than current version ${currentVersion}`)
  return { currentVersion, targetVersion }
}

function parseArgs(argv) {
  const parsed = { version: undefined, bump: undefined, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--dry-run') {
      parsed.dryRun = true
      continue
    }
    if (arg === '--version' || arg === '--bump') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail(`${arg} requires a value\n${USAGE}`)
      parsed[arg.slice(2)] = value
      index += 1
      continue
    }
    fail(`Unknown argument ${arg}\n${USAGE}`)
  }
  if (parsed.version !== undefined && parsed.bump !== undefined) fail('Pass either --version or --bump, not both')
  return parsed
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return
  }
  const repoRoot = git(['rev-parse', '--show-toplevel'])
  const dirty = git(['status', '--porcelain'], { cwd: repoRoot })
  if (dirty !== '') fail(`Working tree must be clean before preparing a release:\n${dirty}`)

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot })
  if (branch === 'main') fail('Prepare the formal release commit on a feature branch, not on main')

  const packages = await readPublishablePackages(repoRoot)
  const currentVersion = lockstepVersion(packages)
  const { targetVersion } = planStableReleaseVersion({
    currentVersion,
    version: options.version,
    bump: options.bump,
  })

  if (options.dryRun) {
    console.log(`would prepare formal release v${targetVersion} from ${currentVersion}`)
    return
  }

  const headSubject = git(['log', '-1', '--format=%s'], { cwd: repoRoot })
  if (parseReleaseCommitSubject(headSubject) !== undefined)
    fail(`HEAD is already a release commit (${headSubject}); drop or reset it before preparing another formal release`)

  const updated = await writePublishableVersions(repoRoot, targetVersion)
  const manifestPaths = updated.map((entry) => `${entry.directory}/package.json`).sort()
  git(['add', '--', ...manifestPaths], { cwd: repoRoot })
  const staged = git(['diff', '--cached', '--name-only'], { cwd: repoRoot }).split('\n').filter(Boolean).sort()
  if (JSON.stringify(staged) !== JSON.stringify(manifestPaths))
    fail(`Unexpected staged files for the release commit: ${staged.join(', ') || '(none)'}`)

  git(['commit', '--no-verify', '-m', `chore(release): v${targetVersion}`], { cwd: repoRoot })
  const commit = git(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot })
  console.log(`prepared formal release v${targetVersion} (${currentVersion} -> ${targetVersion}) in ${commit}`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`release prepare failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
