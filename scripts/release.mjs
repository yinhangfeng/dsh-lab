#!/usr/bin/env node
/**
 * Publish a prerelease from a temporary release branch and tag.
 *
 * The working branch is never modified. A temporary worktree is created from
 * the selected source commit, lockstep package versions are rewritten there,
 * and a release commit + `v<version>` tag are pushed. The temporary branch is
 * removed immediately after the tag is accepted; the tag keeps the release
 * commit reachable and triggers the release workflow.
 *
 * Usage:
 *   node scripts/release.mjs <alpha|beta|rc|next> [--base X.Y.Z | --bump patch|minor|major]
 *                            [--from <git-ref>] [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  planPrereleaseVersion,
  readPublishablePackages,
  readReleaseState,
  writePublishableVersions,
} from './release-plan.mjs'

const USAGE =
  'Usage: node scripts/release.mjs <alpha|beta|rc|next> [--base X.Y.Z | --bump patch|minor|major] [--from <git-ref>] [--dry-run]'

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

function parseArgs(argv) {
  const parsed = { channel: undefined, base: undefined, bump: undefined, from: 'HEAD', dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--dry-run') {
      parsed.dryRun = true
      continue
    }
    if (arg === '--base' || arg === '--bump' || arg === '--from') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail(`${arg} requires a value\n${USAGE}`)
      parsed[arg.slice(2)] = value
      index += 1
      continue
    }
    if (arg.startsWith('--')) fail(`Unknown option ${arg}\n${USAGE}`)
    if (parsed.channel !== undefined) fail(`Unexpected argument ${arg}\n${USAGE}`)
    parsed.channel = arg
  }
  if (parsed.channel === undefined) fail(`Missing release channel\n${USAGE}`)
  if (parsed.base !== undefined && parsed.bump !== undefined) fail('Pass either --base or --bump, not both')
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
  if (dirty !== '') fail(`Working tree must be clean before releasing:\n${dirty}`)

  const sourceSha = git(['rev-parse', '--verify', `${options.from}^{commit}`], { cwd: repoRoot })
  const packages = await readPublishablePackages(repoRoot)
  const state = await readReleaseState(packages, repoRoot)
  const localTags = git(['tag', '--list', 'v*'], { cwd: repoRoot })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('v'))
    .map((line) => line.slice(1))
  const plan = planPrereleaseVersion({
    channel: options.channel,
    knownVersions: [...state.versions, ...state.tags, ...localTags],
    latestStable: state.latestStable,
    base: options.base,
    bump: options.bump,
  })
  const tag = `v${plan.version}`
  const branch = `release/${plan.channel}-${plan.version}`

  console.log(
    `Release plan: ${packages.map((entry) => entry.name).join(', ')} @ ${plan.version} (${plan.channel}) from ${sourceSha}`,
  )
  if (options.dryRun) return

  const tempParent = mkdtempSync(join(tmpdir(), 'dsh-lab-release-'))
  const tempWorktree = join(tempParent, 'worktree')
  let createdTag = false
  let pushed = false
  const runGit = (args, cwd = tempWorktree) => git(args, { cwd })
  try {
    runGit(['worktree', 'add', '-b', branch, tempWorktree, sourceSha], repoRoot)
    await writePublishableVersions(tempWorktree, plan.version)
    runGit(['add', '--', 'packages/development'])
    runGit(['commit', '--no-verify', '-m', `chore(release): ${tag}`])
    runGit(['tag', tag])
    createdTag = true
    runGit([
      'push',
      '--atomic',
      'origin',
      `refs/heads/${branch}:refs/heads/${branch}`,
      `refs/tags/${tag}:refs/tags/${tag}`,
    ])
    pushed = true
    try {
      runGit(['push', 'origin', '--delete', `refs/heads/${branch}`], repoRoot)
    } catch (error) {
      console.warn(
        `Warning: tag ${tag} was pushed, but temporary branch ${branch} could not be removed remotely: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  } finally {
    try {
      runGit(['worktree', 'remove', '--force', tempWorktree], repoRoot)
    } catch {
      // The worktree may not have been created; cleanup below still runs.
    }
    try {
      runGit(['branch', '-D', branch], repoRoot)
    } catch {
      // The branch may not have been created.
    }
    if (!pushed && createdTag) {
      try {
        runGit(['tag', '-d', tag], repoRoot)
      } catch {
        // Best-effort cleanup of a tag that was never pushed.
      }
    }
    rmSync(tempParent, { recursive: true, force: true })
    try {
      runGit(['worktree', 'prune'], repoRoot)
    } catch {
      // Prune is housekeeping only.
    }
  }

  console.log(`Pushed ${tag} from temporary release branch ${branch}; tag triggers the release workflow.`)
}

main().catch((error) => {
  console.error(`release failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
