import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const releasePlan = await import(new URL('../release-plan.mjs', import.meta.url).href)
const {
  MAIN_DIST_TAGS,
  compareVersions,
  distTagForVersion,
  lockstepVersion,
  planMainRelease,
  planRelease,
  readPublishablePackages,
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

  it('publishes only an advancing main version on a main-owned channel', () => {
    expect(planMainRelease({ version: '0.4.4-next.0', previousVersion: '0.4.3' })).toEqual({
      publish: true,
      reason: undefined,
      distTag: 'next',
    })
    expect(planMainRelease({ version: '0.4.4', previousVersion: '0.4.3' }).distTag).toBe('latest')
    expect(planMainRelease({ version: '0.4.4', previousVersion: '0.4.4' })).toEqual({
      publish: false,
      reason: 'unchanged',
      distTag: undefined,
    })
    expect(MAIN_DIST_TAGS).toEqual(['latest', 'next'])
    expect(() => planMainRelease({ version: '0.4.4-alpha.0', previousVersion: '0.4.3' })).toThrow('latest or next')
    expect(() => planMainRelease({ version: '0.4.3', previousVersion: '0.4.4-next.0' })).toThrow('precedes')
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
    packages[1].version = '0.4.4'
    expect(() => lockstepVersion(packages)).toThrow('disagree')
  })

  it('plans main pushes from the parent version and rejects unchanged versions', async () => {
    const root = workspace()
    const packages = await readPublishablePackages(root)
    const plan = await planRelease({
      root,
      refType: 'branch',
      refName: 'main',
      packages,
      readParent: () => '0.4.3',
    })
    expect(plan).toMatchObject({ source: 'main', publish: true, version: '0.4.4-next.0', distTag: 'next' })
    const unchanged = await planRelease({
      root,
      refType: 'branch',
      refName: 'main',
      packages,
      readParent: () => '0.4.4-next.0',
    })
    expect(unchanged).toMatchObject({ source: 'main', publish: false, reason: 'unchanged' })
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
})
