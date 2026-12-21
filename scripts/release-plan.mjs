#!/usr/bin/env node
/**
 * Plan a release from a push event.
 *
 * A merge to `main` publishes `latest` only when the publishable packages'
 * lockstep version advances over its parent. Otherwise a release-relevant
 * change on `main` requests an automatically numbered `next` prerelease; CI
 * prepares that version on a temporary release commit/tag and publishes it
 * without touching `main`.
 *
 * A pushed `v*` tag publishes the tag's version on its channel. Prerelease
 * tags point at temporary release commits whose package versions match the
 * tag, while the development branch keeps its stable package version.
 *
 * CI writes `publish`, `version`, `dist_tag` and `source` to GITHUB_OUTPUT;
 * the workflow's publish job runs the gates and npm publish only when
 * `publish=true`.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Dist-tags a merge to main may publish. Prereleases are published from tags. */
export const MAIN_DIST_TAGS = ['latest']

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u
const CHANNEL = /^[a-z][a-z0-9-]*$/u
const NUMERIC = /^\d+$/u
const BUMP_KINDS = new Set(['patch', 'minor', 'major'])

/** Parse an exact SemVer version, rejecting malformed prerelease identifiers. */
export function parseSemver(input) {
  const version = typeof input === 'string' ? input.trim() : ''
  const match = SEMVER.exec(version)
  if (match === null) throw new Error(`Invalid SemVer version: ${JSON.stringify(input)}`)
  const [, major, minor, patch, prerelease, build] = match
  const pre = prerelease === undefined ? null : prerelease.split('.')
  for (const identifier of pre ?? []) {
    if (NUMERIC.test(identifier) && identifier.length > 1 && identifier.startsWith('0'))
      throw new Error(`Invalid SemVer prerelease identifier ${JSON.stringify(identifier)} in ${version}`)
  }
  return {
    version,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: pre,
    build: build === undefined ? null : build.split('.'),
  }
}

/** Compare two exact versions by SemVer precedence. */
export function compareVersions(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (const part of ['major', 'minor', 'patch']) {
    const delta = a[part] - b[part]
    if (delta !== 0) return delta
  }
  if (a.prerelease === null && b.prerelease === null) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index]
    const y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = NUMERIC.test(x)
    const yNumeric = NUMERIC.test(y)
    if (xNumeric && yNumeric) {
      const delta = Number(x) - Number(y)
      if (delta !== 0) return delta
      continue
    }
    if (xNumeric) return -1
    if (yNumeric) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** Return the stable `major.minor.patch` core of an exact SemVer version. */
export function coreVersion(version) {
  const parsed = parseSemver(version)
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`
}

/** Bump the stable core by one SemVer component. */
export function bumpCoreVersion(version, kind) {
  if (!BUMP_KINDS.has(kind)) throw new Error(`Unsupported version bump ${JSON.stringify(kind)}`)
  const parsed = parseSemver(version)
  if (kind === 'major') return `${parsed.major + 1}.0.0`
  if (kind === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

/** Derive the npm dist-tag from a version: `latest` for stable, else its prerelease channel. */
export function distTagForVersion(version) {
  const parsed = parseSemver(version)
  if (parsed.prerelease === null) return 'latest'
  const channel = parsed.prerelease[0]
  if (channel === undefined || !CHANNEL.test(channel) || channel === 'latest')
    throw new Error(
      `Prerelease ${version} must start with a lowercase channel such as beta.0 so it maps to an npm dist-tag`,
    )
  return channel
}

function validateChannel(channel) {
  if (typeof channel !== 'string' || !CHANNEL.test(channel) || channel === 'latest')
    throw new Error(`Invalid prerelease channel ${JSON.stringify(channel)}`)
}

/**
 * Compute the next prerelease version without consulting package.json.
 *
 * The base is either explicit, bumped from the highest known version line, or
 * inferred from the highest known version line. When the highest line already
 * has a stable `latest` release, the default moves to the next patch line.
 * The sequence only considers versions/tags on the same base and channel.
 */
export function planPrereleaseVersion({ channel, knownVersions = [], latestStable, base, bump } = {}) {
  validateChannel(channel)
  if (base !== undefined && bump !== undefined)
    throw new Error('Pass either an explicit base version or a bump kind, not both')

  const parsedKnown = []
  for (const candidate of knownVersions) {
    if (typeof candidate !== 'string') continue
    try {
      parsedKnown.push(parseSemver(candidate))
    } catch {
      // Ignore malformed legacy tags/metadata; only exact SemVer entries count.
    }
  }
  const cores = [...new Set(parsedKnown.map((entry) => `${entry.major}.${entry.minor}.${entry.patch}`))].sort(
    (left, right) => compareVersions(left, right),
  )
  const highestCore = cores.at(-1)

  let resolvedBase
  if (base !== undefined) {
    const parsed = parseSemver(base)
    if (parsed.prerelease !== null || parsed.build !== null)
      throw new Error(`Release base ${base} must be a stable major.minor.patch version`)
    resolvedBase = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  } else {
    if (bump !== undefined && !BUMP_KINDS.has(bump)) throw new Error(`Unsupported version bump ${JSON.stringify(bump)}`)
    if (highestCore === undefined)
      throw new Error('Cannot infer prerelease base without published versions or release tags; pass --base')
    if (bump !== undefined) resolvedBase = bumpCoreVersion(highestCore, bump)
    else {
      let stableCaughtUp = false
      if (typeof latestStable === 'string') {
        try {
          const parsedLatest = parseSemver(latestStable)
          stableCaughtUp =
            parsedLatest.prerelease === null &&
            `${parsedLatest.major}.${parsedLatest.minor}.${parsedLatest.patch}` === highestCore
        } catch {
          stableCaughtUp = false
        }
      }
      resolvedBase = stableCaughtUp ? bumpCoreVersion(highestCore, 'patch') : highestCore
    }
  }

  let highestSequence = -1
  for (const entry of parsedKnown) {
    const core = `${entry.major}.${entry.minor}.${entry.patch}`
    if (core !== resolvedBase || entry.prerelease?.length !== 2) continue
    if (entry.prerelease[0] !== channel || !NUMERIC.test(entry.prerelease[1])) continue
    highestSequence = Math.max(highestSequence, Number(entry.prerelease[1]))
  }
  const sequence = highestSequence + 1
  return { version: `${resolvedBase}-${channel}.${sequence}`, base: resolvedBase, channel, sequence }
}

/** Discover the publishable workspace packages under packages/development. */
export async function readPublishablePackages(root = process.cwd()) {
  const development = join(root, 'packages', 'development')
  const entries = await readdir(development, { withFileTypes: true })
  const packages = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = `packages/development/${entry.name}`
    const file = join(root, directory, 'package.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    if (manifest.private === true) continue
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string')
      throw new Error(`Publishable package in ${directory} needs string name and version`)
    packages.push({ directory, name: manifest.name, version: manifest.version })
  }
  if (packages.length === 0) throw new Error('No publishable packages found')
  return packages
}

/** Rewrite every publishable package manifest to one lockstep version. */
export async function writePublishableVersions(root, version) {
  const parsed = parseSemver(version)
  const packages = await readPublishablePackages(root)
  for (const entry of packages) {
    const file = join(root, entry.directory, 'package.json')
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    manifest.version = parsed.version
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  return packages.map((entry) => ({ ...entry, version: parsed.version }))
}

/** Require every publishable package to carry the same version. */
export function lockstepVersion(packages) {
  const versions = [...new Set(packages.map((entry) => entry.version))]
  if (versions.length !== 1)
    throw new Error(`Publishable packages disagree on the version: ${versions.join(', ')}; bump them together`)
  return versions[0]
}

/** Decide whether a main merge publishes and to which dist-tag. */
export function planMainRelease({ version, previousVersion, allowedDistTags = MAIN_DIST_TAGS }) {
  const delta = compareVersions(version, previousVersion)
  if (delta === 0) return { publish: false, reason: 'unchanged', distTag: undefined }
  if (delta < 0)
    throw new Error(`Refusing to publish ${version}: it precedes the version main carried (${previousVersion})`)
  const distTag = distTagForVersion(version)
  if (!allowedDistTags.includes(distTag))
    throw new Error(
      `Refusing to publish ${version} to dist-tag ${distTag}; a merge to main publishes ${allowedDistTags.join(' or ')} only`,
    )
  return { publish: true, reason: undefined, distTag }
}

/** Read the lockstep version from an earlier main commit (the push baseline by default). */
export function readParentVersion(root, packages, baseline = 'HEAD^') {
  const found = new Map()
  for (const entry of packages) {
    let manifest
    try {
      const raw = execFileSync('git', ['show', `${baseline}:${entry.directory}/package.json`], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      manifest = JSON.parse(raw)
    } catch (error) {
      throw new Error(
        `Cannot read the previous main commit's ${entry.directory}/package.json at ${baseline}; fetch enough history for the push range: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (typeof manifest?.version !== 'string')
      throw new Error(`The previous main commit's ${entry.directory}/package.json has no version string`)
    found.set(entry.directory, manifest.version)
  }
  const versions = [...new Set(found.values())]
  if (versions.length !== 1)
    throw new Error(
      `The previous main commit carried disagreeing versions (${[...found.entries()].map(([dir, v]) => `${dir}@${v}`).join(', ')})`,
    )
  return versions[0]
}

/** Read git diff paths for a pushed commit range, falling back safely for the first commit. */
export function readChangedPaths(root, before, exec = execFileSync) {
  const base =
    typeof before === 'string' && before.trim() !== '' && !/^0+$/u.test(before.trim()) ? before.trim() : 'HEAD^'
  try {
    const output = exec('git', ['diff', '--name-only', base, 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return String(output)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  } catch (error) {
    if (base === 'HEAD^') return ['HEAD']
    throw new Error(
      `Cannot determine changed paths between ${base} and HEAD; fetch enough history for the push range: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

/** Paths that do not affect any published package skip automatic `next` releases. */
export function isReleaseRelevantPath(path) {
  if (path.startsWith('packages/') || path.startsWith('scripts/') || path.startsWith('patches/')) return true
  if (path.startsWith('docs/') || path.startsWith('.github/') || path.startsWith('.agents/')) return false
  if (path === 'AGENTS.md' || /^[^/]+\.md$/u.test(path)) return false
  return true
}

export function hasReleaseRelevantChanges(paths) {
  return paths.some(isReleaseRelevantPath)
}

/** Fetch abbreviated npm metadata for one package. */
export async function readRegistryMetadata(name, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available')
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}`
  const response = await fetchImpl(url, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  })
  if (response.status === 404) return { versions: [], latest: null }
  if (!response.ok) throw new Error(`Cannot read npm metadata for ${name}: HTTP ${response.status}`)
  const body = await response.json()
  return {
    versions: Object.keys(body.versions ?? {}),
    latest: body['dist-tags']?.latest ?? null,
  }
}

/** Read semver versions from remote `v*` release tags. */
export function readRemoteReleaseTags(root, exec = execFileSync) {
  let output
  try {
    output = exec('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(`Cannot read remote release tags: ${error instanceof Error ? error.message : String(error)}`)
  }
  const versions = new Set()
  for (const line of String(output).split('\n')) {
    const ref = line.split(/\s+/u)[1]
    if (ref === undefined || ref.endsWith('^{}')) continue
    const name = ref.replace(/^refs\/tags\//u, '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    try {
      parseSemver(version)
      versions.add(version)
    } catch {
      // Ignore non-release tags that happen to start with v.
    }
  }
  return [...versions]
}

/**
 * Collect all versions that can collide with a new version: npm metadata
 * across every publishable package plus remote release tags.
 */
export async function readReleaseState(packages, root, { fetchImpl, exec } = {}) {
  const metadata = await Promise.all(
    packages.map((entry) => readRegistryMetadata(entry.name, fetchImpl ?? globalThis.fetch)),
  )
  const versions = new Set()
  const latestValues = []
  for (const entry of metadata) {
    for (const version of entry.versions) versions.add(version)
    if (typeof entry.latest === 'string') latestValues.push(entry.latest)
  }
  let latestStable = null
  if (latestValues.length > 0 && latestValues.length === packages.length) {
    const unique = [...new Set(latestValues)]
    if (unique.length === 1) {
      try {
        const parsed = parseSemver(unique[0])
        if (parsed.prerelease === null) latestStable = parsed.version
      } catch {
        latestStable = null
      }
    }
  }
  const tags = readRemoteReleaseTags(root, exec)
  return { versions: [...versions], tags, latestStable }
}

/** Compute the release plan for one push event. */
export async function planRelease({
  root = process.cwd(),
  refType = process.env.GITHUB_REF_TYPE,
  refName = process.env.GITHUB_REF_NAME,
  before = process.env.GITHUB_EVENT_BEFORE,
  packages,
  readParent = readParentVersion,
  changedPaths,
  readState = readReleaseState,
} = {}) {
  const entries = packages ?? (await readPublishablePackages(root))
  const version = lockstepVersion(entries)
  if (refType === 'tag') {
    if (typeof refName !== 'string' || !refName.startsWith('v'))
      throw new Error(`Unsupported release tag ${JSON.stringify(refName)}; releases use v<version> tags`)
    const tagVersion = refName.slice(1)
    if (tagVersion !== version) throw new Error(`The tag ${refName} does not match the workspace version ${version}`)
    return { source: 'tag', publish: true, version, distTag: distTagForVersion(version) }
  }
  if (refType === 'branch' && refName === 'main') {
    const baseline =
      typeof before === 'string' && before.trim() !== '' && !/^0+$/u.test(before.trim()) ? before.trim() : 'HEAD^'
    const previousVersion = readParent(root, entries, baseline)
    const plan = planMainRelease({ version, previousVersion })
    if (plan.publish) {
      return {
        source: 'main',
        publish: true,
        version,
        distTag: plan.distTag,
        ...(plan.reason === undefined ? {} : { reason: plan.reason }),
        previousVersion,
      }
    }
    const paths = changedPaths ?? readChangedPaths(root, before)
    if (!hasReleaseRelevantChanges(paths)) {
      return {
        source: 'main',
        publish: false,
        version,
        distTag: '',
        reason: 'no-release-changes',
        previousVersion,
      }
    }
    const state = await readState(entries, root)
    const prerelease = planPrereleaseVersion({
      channel: 'next',
      knownVersions: [...state.versions, ...state.tags],
      latestStable: state.latestStable,
    })
    return {
      source: 'next',
      publish: true,
      version: prerelease.version,
      distTag: 'next',
      previousVersion,
      sequence: prerelease.sequence,
    }
  }
  throw new Error(`Unsupported release ref ${JSON.stringify(`${refType}:${refName}`)}`)
}

/** CLI used by .github/workflows/release.yml's plan job. */
async function main() {
  const plan = await planRelease()
  const details = [
    `source=${plan.source}`,
    `version=${plan.version}`,
    `dist_tag=${plan.distTag}`,
    `publish=${plan.publish}`,
  ]
  if (plan.reason !== undefined) details.push(`reason=${plan.reason}`)
  console.log(`release plan: ${details.join(' ')}`)
  if (process.env.GITHUB_OUTPUT !== undefined) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `publish=${plan.publish}\nversion=${plan.version}\ndist_tag=${plan.distTag}\nsource=${plan.source}\n`,
    )
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`release plan failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
