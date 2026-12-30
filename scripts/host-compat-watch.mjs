#!/usr/bin/env node
/**
 * Decide whether published DSH releases still fit this repository.
 *
 * Read-only: it reads the workspace manifests and one registry packument, then
 * reports per package whether the release window is admitted. It never
 * installs, builds, commits or publishes.
 *
 * Packages declare compatibility as semver ranges in `engines.dsh` and their DSH
 * peers. The supported set is the committed `host-compat.json` list plus the current
 * auto-channel target: it only grows, so qualifying a new Host can never drop an
 * older one. Recent releases are reported for context but do not gate anything.
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { satisfies, valid, validRange, rcompare, compare, lte } = require('semver')

/** Default registry for the published `@deepseek-ai/dsh` releases. */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
/**
 * Channels whose releases the automation adapts to without being asked.
 *
 * Only `next`. The Client half of every bundle is built against one module-table shape, and
 * `latest` still points at a release whose Client packages publish no `/client` subpath — a
 * bundle built for `next` cannot load there at all. Adapting to `latest` automatically would
 * therefore produce builds that install and then render nothing. `latest` still appears in the
 * report as context (see RECENT_LIMIT); moving the baseline onto it stays a manual decision.
 */
export const AUTO_CHANNELS = ['next']
/** Channels that only produce a report; an alpha experiment never moves the baseline. */
export const REPORT_CHANNELS = ['alpha']
/** How many recent `latest`-line releases the report lists as context. */
export const RECENT_LIMIT = 3
/** Committed record of the DSH versions this repository claims to support. */
export const SUPPORTED_FILE = 'host-compat.json'
/** Process exit codes; a scheduler branches on these instead of parsing text. */
export const EXIT = { none: 0, adapt: 10, report: 11, pending: 12, error: 2 }
const FETCH_TIMEOUT_MS = 30_000

/** Prefix every adaptation branch shares, so a leftover one can be told apart from `main`. */
export const HOST_BRANCH_PREFIX = 'chore/host-'

/** Branch a target version adapts on, so an existing one means work is already in flight. */
export function branchForTarget(version) {
  return `${HOST_BRANCH_PREFIX}${version}`
}

/**
 * Which of the given branches are already contained in `origin/main`.
 *
 * A branch that has been merged is finished work whose branch was never deleted, not
 * work in flight; treating it as in flight would park the detector on a version that
 * needs adapting.
 * @param {string} root - repository root.
 * @param {string[]} branches - branch names to test.
 * @returns {string[]} The branches already merged.
 */
export function readMergedBranches(root, branches) {
  const merged = []
  for (const branch of branches) {
    // Only adaptation branches matter; probing every ref would run git per branch.
    if (!branch.startsWith(HOST_BRANCH_PREFIX)) continue
    // A branch that only exists as a remote-tracking ref is reachable as `origin/<name>`.
    for (const ref of [branch, `origin/${branch}`]) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', ref, 'origin/main'], {
          cwd: root,
          stdio: 'ignore',
        })
        merged.push(branch)
        break
      } catch {
        // Not merged, or not resolvable under this name; try the next form.
      }
    }
  }
  return merged
}

/**
 * List local and origin branch names. A repository without Git history yields none, which
 * keeps the decision free of an in-flight verdict rather than guessing one.
 * @param {string} root - repository root.
 * @returns {string[]} Short branch names.
 */
export function readBranches(root) {
  try {
    const out = execFileSync(
      'git',
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    return out
      .split('\n')
      .map((line) => line.trim().replace(/^origin\//u, ''))
      .filter(Boolean)
  } catch {
    return []
  }
}

/** Whether a dependency name belongs to the DSH runtime surface. */
export function isDshDependency(name) {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

/** DSH treats an empty range as unmet and admits prereleases inside the range. */
export function admittedBy(version, range) {
  return (
    typeof range === 'string' &&
    range.trim() !== '' &&
    validRange(range) !== null &&
    satisfies(version, range, { includePrerelease: true })
  )
}

/**
 * Read the manifests that define the current baseline.
 * @param {string} root - repository root.
 * @returns {Promise<{workspace: {versions: string[], baseline: string | undefined}, packages: object[]}>}
 */
export async function readBaseline(root) {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const versions = new Set()
  for (const [name, version] of Object.entries(manifest.devDependencies ?? {})) {
    if (isDshDependency(name) && valid(version)) versions.add(version)
  }
  const packages = []
  for (const domain of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!domain.isDirectory()) continue
    for (const item of await readdir(join(root, 'packages', domain.name), { withFileTypes: true })) {
      if (!item.isDirectory()) continue
      const directory = `packages/${domain.name}/${item.name}`
      let pkg
      try {
        pkg = JSON.parse(await readFile(join(root, directory, 'package.json'), 'utf8'))
      } catch {
        continue
      }
      if (pkg.private === true || typeof pkg.name !== 'string') continue
      const peers = Object.fromEntries(
        Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => isDshDependency(name)),
      )
      packages.push({ name: pkg.name, version: pkg.version, directory, enginesDsh: pkg.engines?.dsh, peers })
    }
  }
  packages.sort((left, right) => left.name.localeCompare(right.name))
  return { workspace: { versions: [...versions].sort(compare), baseline: highest(versions) }, packages }
}

/**
 * Read the committed supported-version list. A missing file is not an error: the
 * first adaptation creates it, and until then only the compile baseline counts.
 * @param {string} root - repository root.
 * @returns {Promise<string[]>} Valid versions, oldest first.
 */
export async function readSupported(root) {
  let body
  try {
    body = JSON.parse(await readFile(join(root, SUPPORTED_FILE), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw new Error(`${SUPPORTED_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const list = Array.isArray(body?.supported) ? body.supported : []
  return [...new Set(list.filter((version) => typeof version === 'string' && valid(version)))].sort(compare)
}

/** Highest valid version of a collection, or undefined when empty. */
function highest(versions) {
  return [...versions].filter((version) => valid(version)).sort(rcompare)[0]
}

/**
 * Evaluate one package against one release, mirroring DSH's own rule: an own
 * `engines.dsh` range decides alone, otherwise every DSH peer must match.
 * @param {object} pkg - baseline package row.
 * @param {string} version - candidate DSH release.
 * @returns {{admitted: boolean, unmet: {requirement: string, range: string}[]}}
 */
export function evaluate(pkg, version) {
  if (pkg.enginesDsh !== undefined) {
    if (!admittedBy(version, pkg.enginesDsh)) {
      return { admitted: false, unmet: [{ requirement: 'engines.dsh', range: String(pkg.enginesDsh) }] }
    }
    return { admitted: true, unmet: [] }
  }
  const unmet = []
  for (const [requirement, range] of Object.entries(pkg.peers)) {
    if (!admittedBy(version, range)) unmet.push({ requirement, range })
  }
  return { admitted: unmet.length === 0, unmet }
}

/**
 * The most recently published releases at or below the `latest` tag, oldest
 * first. Versions above `latest` are experiments on another channel and never
 * enter the support window.
 * @param {{tags: Record<string, string>, times: Record<string, string>, versions: string[]}} packument
 * @param {number} size
 */
export function latestWindow(packument, size = RECENT_LIMIT) {
  const latest = packument.tags?.latest
  if (!valid(latest)) return []
  return packument.versions
    .filter((version) => valid(version) && lte(version, latest) && packument.times?.[version])
    .sort((left, right) => (packument.times[left] < packument.times[right] ? 1 : -1))
    .slice(0, size)
    .sort(compare)
}

/**
 * Turn registry facts into a decision. Pure so the policy is testable without a registry.
 * @param {object} input
 * @param {{workspace: {versions: string[], baseline?: string}, packages: object[]}} input.baseline
 * @param {Record<string, string>} input.tags - dist-tag to version.
 * @param {string[]} [input.supported] - versions already qualified, oldest first.
 * @param {string[]} [input.recent] - recent releases shown as context only.
 * @param {string[]} [input.autoChannels]
 * @param {string[]} [input.reportChannels]
 */
export function analyze({
  baseline,
  tags,
  supported = [],
  recent = [],
  autoChannels = AUTO_CHANNELS,
  reportChannels = REPORT_CHANNELS,
  branches = [],
  mergedBranches = [],
}) {
  const channels = {}
  for (const [tag, version] of Object.entries(tags ?? {})) {
    if (typeof version === 'string' && valid(version)) channels[tag] = version
  }
  const targets = [...new Set(autoChannels.map((tag) => channels[tag]).filter(Boolean))].sort(rcompare)
  // Only grows: every version we already qualified stays required, plus the target.
  const required = [...new Set([...targets, ...supported.filter((version) => valid(version))])].sort(rcompare)
  const rows = baseline.packages.map((pkg) => ({
    name: pkg.name,
    version: pkg.version,
    directory: pkg.directory,
    enginesDsh: pkg.enginesDsh ?? null,
    peers: pkg.peers,
    admitted: Object.fromEntries(required.map((version) => [version, evaluate(pkg, version).admitted])),
  }))
  const reasons = []
  for (const version of required) {
    const blocking = baseline.packages.filter((pkg) => !evaluate(pkg, version).admitted).map((pkg) => pkg.name)
    if (blocking.length) reasons.push({ kind: 'range', version, packages: blocking })
  }
  // Each auto channel is mirrored independently: when `next` is ahead of `latest`,
  // both still need their own release, so the newest version cannot stand in for both.
  const triggers = [...new Set(targets)]
    .sort(rcompare)
    .map((version) => ({ version, channels: autoChannels.filter((tag) => channels[tag] === version) }))
  const newestTarget = targets[0]
  if (newestTarget !== undefined && baseline.workspace.baseline !== newestTarget) {
    reasons.push({ kind: 'baseline', version: newestTarget, current: baseline.workspace.baseline ?? null })
  }
  const reports = []
  for (const tag of reportChannels) {
    const version = channels[tag]
    if (version === undefined) continue
    const blocking = baseline.packages.filter((pkg) => !evaluate(pkg, version).admitted).map((pkg) => pkg.name)
    // A report is only worth raising for a release *newer* than the baseline. Anything at or
    // behind it is already answered by the baseline: an older alpha is not news, and a bundle
    // that does not admit an older release is describing the decision that was already made.
    const current = baseline.workspace.baseline
    const ahead = current === undefined || !valid(current) || compare(version, current) > 0
    if (ahead && (blocking.length || current !== version)) {
      reports.push({ channel: tag, version, packages: blocking })
    }
  }
  // A target whose adaptation branch already exists is in flight: the merge request is open or
  // an earlier run stopped mid-way. Either way this run must not cut a second branch, and the
  // scheduler should report rather than adapt.
  const blockingVersions = new Set(reasons.map((reason) => reason.version))
  // A merged branch is finished work whose ref was left behind, so it is not in flight:
  // counting it would park a target that genuinely still needs adapting.
  const openHostBranches = [...new Set(branches.filter((name) => name.startsWith(HOST_BRANCH_PREFIX)))].filter(
    (name) => !mergedBranches.includes(name),
  )
  const inFlight = targets
    .filter((version) => blockingVersions.has(version) && openHostBranches.includes(branchForTarget(version)))
    .map((version) => ({ version, branch: branchForTarget(version) }))
  const action = reasons.length ? (inFlight.length ? 'pending' : 'adapt') : reports.length ? 'report' : 'none'
  return {
    action,
    channels,
    autoChannels,
    reportChannels,
    triggers,
    targets,
    supported,
    recent,
    required,
    baseline: baseline.workspace,
    inFlight,
    openHostBranches,
    mergedBranches: mergedBranches.filter((name) => name.startsWith(HOST_BRANCH_PREFIX)),
    packages: rows,
    reasons,
    reports,
  }
}

/**
 * Fetch the full packument so publish times are available for the window.
 * The abbreviated install format drops `time`, so it cannot answer this.
 */
export async function fetchPackument(registry = DEFAULT_REGISTRY, fetchImpl = fetch) {
  const base = registry.replace(/\/+$/, '')
  const url = `${base}/@deepseek-ai%2Fdsh`
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`registry responded ${response.status} for ${url}`)
  const body = await response.json()
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new Error(`registry document is not an object: ${url}`)
  return { tags: body['dist-tags'] ?? {}, times: body.time ?? {}, versions: Object.keys(body.versions ?? {}) }
}

/** Compact human summary; one line per decision and per blocking package. */
export function formatReport(report, { registry = DEFAULT_REGISTRY } = {}) {
  const lines = []
  const channels = Object.entries(report.channels)
    .map(([tag, version]) => `${tag}=${version}`)
    .join(' ')
  lines.push(`registry: ${registry}`)
  lines.push(`channels: ${channels || '(none)'}`)
  lines.push(`supported: ${report.supported.join(', ') || '(none recorded)'}`)
  if (report.recent.length) lines.push(`recent:    ${report.recent.join(', ')}`)
  for (const trigger of report.triggers) {
    const channels = trigger.channels.join('+')
    lines.push(`trigger:  ${trigger.version} via ${channels} → publish ${channels}`)
  }
  lines.push(
    `baseline: ${report.baseline.baseline ?? '(unknown)'} (workspace devDependencies: ${report.baseline.versions.join(', ') || 'none'})`,
  )
  for (const pkg of report.packages) {
    const admitted = Object.entries(pkg.admitted)
      .map(([version, ok]) => `${version}:${ok ? 'yes' : 'NO'}`)
      .join(' ')
    lines.push(`package: ${pkg.name}@${pkg.version} engines.dsh=${pkg.enginesDsh ?? '(peers)'} ${admitted}`)
  }
  if (report.reasons.length === 0) lines.push('decision: no adaptation needed')
  for (const reason of report.reasons) {
    if (reason.kind === 'range')
      lines.push(`decision: adapt ${reason.version} — excluded by ${reason.packages.join(', ')}`)
    else lines.push(`decision: adapt ${reason.version} — compile baseline is ${reason.current ?? '(unknown)'}`)
  }
  for (const item of report.inFlight ?? []) {
    lines.push(
      `decision: pending ${item.version} — ${item.branch} already exists; report it, do not cut another branch`,
    )
  }
  const inFlightBranches = new Set((report.inFlight ?? []).map((item) => item.branch))
  for (const branch of report.openHostBranches ?? []) {
    if (inFlightBranches.has(branch)) continue
    lines.push(`note: ${branch} is unmerged and unrelated to the target; adapt serially after it lands`)
  }
  for (const branch of report.mergedBranches ?? []) {
    lines.push(`note: ${branch} is already merged and can be deleted`)
  }
  for (const item of report.reports) {
    lines.push(`report-only: ${item.channel}=${item.version} (baseline ${report.baseline.baseline ?? '(unknown)'})`)
  }
  return lines.join('\n')
}

/** Read a repeated or comma-separated flag value. */
function listFlag(args, name, fallback) {
  const values = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue
    const value = args[index + 1]
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} requires a value`)
    values.push(
      ...value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    )
  }
  return values.length ? values : fallback
}

/** Read one flag value. */
function flag(args, name) {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} requires a value`)
  return value
}

export async function main(argv = process.argv.slice(2)) {
  const registry = flag(argv, '--registry') ?? DEFAULT_REGISTRY
  const root = flag(argv, '--root') ?? fileURLToPath(new URL('..', import.meta.url))
  const autoChannels = listFlag(argv, '--auto', AUTO_CHANNELS)
  const reportChannels = listFlag(argv, '--report', REPORT_CHANNELS)
  const recentLimit = Number(flag(argv, '--recent') ?? RECENT_LIMIT)
  if (!Number.isInteger(recentLimit) || recentLimit < 0) throw new Error('--recent must be a non-negative integer')
  const baseline = await readBaseline(root)
  const supported = listFlag(argv, '--supported', await readSupported(root))
  // Fixture flags keep offline runs deterministic; a normal run reads the registry.
  let tags, recent
  const injected = flag(argv, '--packument')
  if (injected !== undefined) {
    let body
    try {
      body = JSON.parse(injected)
    } catch {
      throw new Error('--packument must be a JSON registry document')
    }
    const packument = {
      tags: body['dist-tags'] ?? {},
      times: body.time ?? {},
      versions: Object.keys(body.versions ?? {}),
    }
    tags = packument.tags
    recent = latestWindow(packument, recentLimit)
  } else {
    const tagsOnly = flag(argv, '--tags')
    if (tagsOnly !== undefined) {
      try {
        tags = JSON.parse(tagsOnly)
      } catch {
        throw new Error('--tags must be a JSON object of dist-tag to version')
      }
      recent = []
    } else {
      const packument = await fetchPackument(registry)
      tags = packument.tags
      recent = latestWindow(packument, recentLimit)
    }
  }
  const branches = listFlag(argv, '--branches', readBranches(root))
  const report = analyze({
    baseline,
    tags,
    supported,
    recent,
    autoChannels,
    reportChannels,
    branches,
    mergedBranches: listFlag(argv, '--merged-branches', readMergedBranches(root, branches)),
  })
  if (argv.includes('--json')) console.log(JSON.stringify({ ...report, registry }, null, 2))
  else console.log(formatReport(report, { registry }))
  process.exitCode = EXIT[report.action]
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`host-compat-watch: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = EXIT.error
  }
}
