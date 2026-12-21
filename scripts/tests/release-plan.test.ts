import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const releasePlan = await import(new URL('../release-plan.mjs', import.meta.url).href)
const {
  MAIN_DIST_TAGS,
  compareVersions,
  distTagForVersion,
  hasReleaseRelevantChanges,
  lockstepVersion,
  planMainRelease,
  planPrereleaseVersion,
  planRelease,
  readPublishablePackages,
  readRegistryMetadata,
  readRemoteReleaseTags,
  writePublishableVersions,
} = releasePlan

const scratch: string[] = []
afterEach(() => {
  for (const root of scratch.splice(0)) {
    const absolute = resolve(root)
    if (dirname(absolute) !== realpathSync(tmpdir()) || !absolute.split('/').at(-1)?.startsWith('release-plan-test-'))
      throw new Error('unsafe fixture cleanup')
    rmSync(absolute, { recursive: true, force: true })
  }
})

function workspace(version = '0.4.4-next.0') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'release-plan-test-'))
  scratch.push(root)
  for (const name of ['dsh-dev-kit', 'dsh-preset-manager']) {
    mkdirSync(join(root, 'packages', 'development', name), { recursive: true })
    writeFileSync(
      join(root, 'packages', 'development', name, 'package.json'),
      JSON.stringify({ name: `@vuact/${name}`, version }),
    )
  }
  mkdirSync(join(root, 'packages', 'development', 'private-tool'), { recursive: true })
  writeFileSync(
    join(root, 'packages', 'development', 'private-tool', 'package.json'),
    JSON.stringify({ name: '@vuact/private-tool', version: '9.9.9', private: true }),
  )
  return root
}

describe('version planning', () => {
  it('compares stable and prerelease versions by SemVer precedence', () => {
    expect(compareVersions('0.4.4-next.0', '0.4.3')).toBeGreaterThan(0)
    expect(compareVersions('0.4.4', '0.4.4-next.0')).toBeGreaterThan(0)
    expect(compareVersions('0.4.4-next.2', '0.4.4-next.10')).toBeLessThan(0)
    expect(compareVersions('0.4.4-next.0', '0.4.4-next.0')).toBe(0)
    expect(() => compareVersions('0.4', '0.4.3')).toThrow('Invalid SemVer')
  })

  it('derives the dist-tag from the version channel', () => {
    expect(distTagForVersion('0.4.4')).toBe('latest')
    expect(distTagForVersion('0.4.4-next.0')).toBe('next')
    expect(distTagForVersion('0.4.4-beta.2')).toBe('beta')
    expect(() => distTagForVersion('0.4.4-Next.0')).toThrow('lowercase channel')
    expect(() => distTagForVersion('0.4.4-latest.0')).toThrow('lowercase channel')
  })

  it('allows main pushes to publish only advancing stable versions', () => {
    expect(planMainRelease({ version: '0.4.4', previousVersion: '0.4.3' })).toEqual({
      publish: true,
      reason: undefined,
      distTag: 'latest',
    })
    expect(planMainRelease({ version: '0.4.4', previousVersion: '0.4.4' })).toEqual({
      publish: false,
      reason: 'unchanged',
      distTag: undefined,
    })
    expect(MAIN_DIST_TAGS).toEqual(['latest'])
    expect(() => planMainRelease({ version: '0.4.4-next.0', previousVersion: '0.4.3' })).toThrow('latest only')
    expect(() => planMainRelease({ version: '0.4.3', previousVersion: '0.4.4' })).toThrow('precedes')
  })

  it('computes prerelease versions from published versions and tags, not package.json', () => {
    expect(
      planPrereleaseVersion({
        channel: 'alpha',
        knownVersions: ['0.3.0-alpha.0', '0.4.4-alpha.0'],
        latestStable: '0.3.0-alpha.0',
      }),
    ).toEqual({ version: '0.4.4-alpha.1', base: '0.4.4', channel: 'alpha', sequence: 1 })
    expect(
      planPrereleaseVersion({
        channel: 'next',
        knownVersions: ['0.4.4', '0.4.4-alpha.3', '0.4.6-next.4'],
      }),
    ).toEqual({ version: '0.4.6-next.5', base: '0.4.6', channel: 'next', sequence: 5 })
    expect(
      planPrereleaseVersion({ channel: 'next', knownVersions: ['0.4.4', '0.4.4-alpha.3'], latestStable: '0.4.4' }),
    ).toEqual({ version: '0.4.5-next.0', base: '0.4.5', channel: 'next', sequence: 0 })
  })

  it('supports explicit base and bump choices and validates inputs', () => {
    expect(
      planPrereleaseVersion({
        channel: 'alpha',
        knownVersions: ['0.4.4-alpha.0'],
        base: '0.5.0',
      }),
    ).toMatchObject({ version: '0.5.0-alpha.0', base: '0.5.0' })
    expect(
      planPrereleaseVersion({
        channel: 'beta',
        knownVersions: ['0.4.4-alpha.0'],
        bump: 'minor',
      }),
    ).toMatchObject({ version: '0.5.0-beta.0', base: '0.5.0' })
    expect(() => planPrereleaseVersion({ channel: 'alpha', knownVersions: ['0.4.4'], base: '0.4.4-alpha.0' })).toThrow(
      'stable major.minor.patch',
    )
    expect(() => planPrereleaseVersion({ channel: 'alpha', knownVersions: [] })).toThrow('pass --base')
    expect(() =>
      planPrereleaseVersion({ channel: 'alpha', knownVersions: ['0.4.4'], base: '0.5.0', bump: 'minor' }),
    ).toThrow('not both')
  })

  it('classifies release-relevant paths', () => {
    expect(hasReleaseRelevantChanges(['packages/development/dsh-dev-kit/README.md'])).toBe(true)
    expect(hasReleaseRelevantChanges(['docs/release.md', '.github/workflows/release.yml', 'README.md'])).toBe(false)
    expect(hasReleaseRelevantChanges(['docs/release.md', 'package.json'])).toBe(true)
  })
})

describe('workspace discovery and plans', () => {
  it('reads only non-private packages and requires lockstep versions', async () => {
    const root = workspace()
    const packages = await readPublishablePackages(root)
    expect(packages.map((entry: { name: string }) => entry.name)).toEqual([
      '@vuact/dsh-dev-kit',
      '@vuact/dsh-preset-manager',
    ])
    expect(lockstepVersion(packages)).toBe('0.4.4-next.0')
    await writePublishableVersions(root, '0.5.0-alpha.0')
    for (const directory of ['packages/development/dsh-dev-kit', 'packages/development/dsh-preset-manager']) {
      expect(JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8')).version).toBe('0.5.0-alpha.0')
    }
    expect(JSON.parse(readFileSync(join(root, 'packages/development/private-tool/package.json'), 'utf8')).version).toBe(
      '9.9.9',
    )
    packages[1].version = '0.4.4'
    expect(() => lockstepVersion(packages)).toThrow('disagree')
  })

  it('publishes latest only when a main push advances the stable version', async () => {
    const root = workspace('0.4.4')
    const packages = await readPublishablePackages(root)
    let baseline: string | undefined
    const plan = await planRelease({
      root,
      refType: 'branch',
      refName: 'main',
      before: 'abc123',
      packages,
      readParent: (_root: string, _packages: unknown, ref: string) => {
        baseline = ref
        return '0.4.3'
      },
    })
    expect(baseline).toBe('abc123')
    expect(plan).toMatchObject({ source: 'main', publish: true, version: '0.4.4', distTag: 'latest' })
  })

  it('plans an automatic next release for release-relevant main pushes', async () => {
    const root = workspace('0.4.4')
    const packages = await readPublishablePackages(root)
    const plan = await planRelease({
      root,
      refType: 'branch',
      refName: 'main',
      packages,
      readParent: () => '0.4.4',
      changedPaths: ['packages/development/dsh-dev-kit/src/index.ts'],
      readState: async () => ({
        versions: ['0.4.4-alpha.2'],
        tags: ['0.4.4-alpha.2'],
        latestStable: '0.4.3',
      }),
    })
    expect(plan).toMatchObject({
      source: 'next',
      publish: true,
      version: '0.4.4-next.0',
      distTag: 'next',
      previousVersion: '0.4.4',
    })
  })

  it('skips next for docs-only main pushes', async () => {
    const root = workspace('0.4.4')
    const packages = await readPublishablePackages(root)
    const plan = await planRelease({
      root,
      refType: 'branch',
      refName: 'main',
      packages,
      readParent: () => '0.4.4',
      changedPaths: ['docs/release.md'],
      readState: async () => {
        throw new Error('docs-only pushes must not query release state')
      },
    })
    expect(plan).toMatchObject({
      source: 'main',
      publish: false,
      version: '0.4.4',
      reason: 'no-release-changes',
    })
  })

  it('plans a pushed tag only when it matches the workspace version', async () => {
    const root = workspace()
    const packages = await readPublishablePackages(root)
    const plan = await planRelease({ root, refType: 'tag', refName: 'v0.4.4-next.0', packages })
    expect(plan).toEqual({ source: 'tag', publish: true, version: '0.4.4-next.0', distTag: 'next' })
    await expect(planRelease({ root, refType: 'tag', refName: 'v0.4.4', packages })).rejects.toThrow('does not match')
    await expect(planRelease({ root, refType: 'branch', refName: 'feature', packages })).rejects.toThrow(
      'Unsupported release ref',
    )
  })

  it('reads registry metadata and remote release tags defensively', async () => {
    const seen: string[] = []
    const metadata = await readRegistryMetadata('@vuact/dsh-dev-kit', async (url: string) => {
      seen.push(url)
      return new Response(
        JSON.stringify({ versions: { '0.4.4-alpha.0': {}, '0.4.4': {} }, 'dist-tags': { latest: '0.4.4' } }),
        { status: 200 },
      )
    })
    expect(seen).toEqual(['https://registry.npmjs.org/@vuact%2Fdsh-dev-kit'])
    expect(metadata).toEqual({ versions: ['0.4.4-alpha.0', '0.4.4'], latest: '0.4.4' })
    const missing = await readRegistryMetadata('@vuact/missing', async () => new Response('', { status: 404 }))
    expect(missing).toEqual({ versions: [], latest: null })
    const tags = readRemoteReleaseTags('/tmp', (() => {
      return 'abc\trefs/tags/v0.4.4-alpha.0\nabc\trefs/tags/v0.4.4-alpha.0^{}\nabc\trefs/tags/v0.4.4\nabc\trefs/tags/vnot-a-version\n'
    }) as never)
    expect(tags).toEqual(['0.4.4-alpha.0', '0.4.4'])
  })
})
