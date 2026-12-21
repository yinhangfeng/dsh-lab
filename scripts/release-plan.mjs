#!/usr/bin/env node
/**
 * Plan a release from a push event.
 *
 * A merge to `main` publishes only when the publishable packages' lockstep
 * version advances over its parent, using the dist-tag the version names
 * (`0.4.4` -> `latest`, `0.4.4-next.0` -> `next`). A pushed `v*` tag remains
 * the manual path and publishes the tag's version on any valid channel.
 *
 * CI writes `publish`, `version`, `dist_tag` and `source` to GITHUB_OUTPUT;
 * the workflow's publish job runs the gates and npm publish only when
 * `publish=true`.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Dist-tags a merge to main may publish. Other channels are built from a branch and use a tag. */
export const MAIN_DIST_TAGS = ['latest', 'next']

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u
const CHANNEL = /^[a-z][a-z0-9-]*$/u
const NUMERIC = /^\d+$/u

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

/** Read the lockstep version from the merged commit's first parent. */
export function readParentVersion(root, packages) {
  const found = new Map()
  for (const entry of packages) {
    let manifest
    try {
      const raw = execFileSync('git', ['show', `HEAD^:${entry.directory}/package.json`], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      manifest = JSON.parse(raw)
    } catch (error) {
      throw new Error(
        `Cannot read the merged parent's ${entry.directory}/package.json; the version gate needs two commits of history (checkout depth 2): ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (typeof manifest?.version !== 'string')
      throw new Error(`The merged parent's ${entry.directory}/package.json has no version string`)
    found.set(entry.directory, manifest.version)
  }
  const versions = [...new Set(found.values())]
  if (versions.length !== 1)
    throw new Error(
      `The merged parent carried disagreeing versions (${[...found.entries()].map(([dir, v]) => `${dir}@${v}`).join(', ')})`,
    )
  return versions[0]
}

/** Compute the release plan for one push event. */
export async function planRelease({
  root = process.cwd(),
  refType = process.env.GITHUB_REF_TYPE,
  refName = process.env.GITHUB_REF_NAME,
  packages,
  readParent = readParentVersion,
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
    const previousVersion = readParent(root, entries)
    const plan = planMainRelease({ version, previousVersion })
    return {
      source: 'main',
      publish: plan.publish,
      version,
      distTag: plan.distTag ?? '',
      ...(plan.reason === undefined ? {} : { reason: plan.reason }),
      previousVersion,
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
