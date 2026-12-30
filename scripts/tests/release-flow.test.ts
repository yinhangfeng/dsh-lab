import { describe, expect, it } from 'vitest'

const prepare = await import(new URL('../release-prepare.mjs', import.meta.url).href)
const prCheck = await import(new URL('../release-pr-check.mjs', import.meta.url).href)
const { parseReleaseCommitSubject, planStableReleaseVersion } = prepare
const { SKIP_RELEASE_LABEL, verifyReleasePr } = prCheck

const manifestPaths = [
  'packages/development/dsh-dev-kit/package.json',
  'packages/development/dsh-preset-manager/package.json',
]

function verify(overrides: Record<string, unknown> = {}) {
  return verifyReleasePr({
    headRef: 'chore/host-0.4.0-rc.2',
    lastSubject: 'chore(release): v0.4.8',
    lastFiles: manifestPaths,
    changedPaths: ['packages/development/dsh-dev-kit/src/index.ts'],
    headVersion: '0.4.8',
    baseVersion: '0.4.7',
    manifestPaths,
    labels: [],
    ...overrides,
  })
}

describe('release:prepare helpers', () => {
  it('computes stable versions with patch as the default bump', () => {
    expect(planStableReleaseVersion({ currentVersion: '0.4.7' })).toEqual({
      currentVersion: '0.4.7',
      targetVersion: '0.4.8',
    })
    expect(planStableReleaseVersion({ currentVersion: '0.4.7', bump: 'minor' }).targetVersion).toBe('0.5.0')
    expect(planStableReleaseVersion({ currentVersion: '0.4.7', bump: 'major' }).targetVersion).toBe('1.0.0')
    expect(planStableReleaseVersion({ currentVersion: '0.4.7', version: '0.5.2' }).targetVersion).toBe('0.5.2')
  })

  it('rejects invalid formal release targets', () => {
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.7', bump: 'huge' })).toThrow('Unsupported')
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.7', version: '0.4.7' })).toThrow('greater')
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.7', version: '0.4.6' })).toThrow('greater')
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.7', version: '0.4.8-next.0' })).toThrow('stable')
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.8-next.0' })).toThrow('stable')
    expect(() => planStableReleaseVersion({ currentVersion: '0.4.7', version: '0.5.0', bump: 'minor' })).toThrow(
      'not both',
    )
  })

  it('parses only stable release commit subjects', () => {
    expect(parseReleaseCommitSubject('chore(release): v0.4.8')).toBe('0.4.8')
    expect(parseReleaseCommitSubject('chore(release): v0.4.8-next.0')).toBeUndefined()
    expect(parseReleaseCommitSubject('chore(release): v0.4.8 extra')).toBeUndefined()
    expect(parseReleaseCommitSubject('docs: release notes')).toBeUndefined()
  })
})

describe('release PR contract', () => {
  it('accepts a valid final release commit that only bumps manifests', () => {
    expect(verify()).toMatchObject({ ok: true, mode: 'release' })
  })

  it('exempts PRs without release-relevant changes', () => {
    expect(
      verify({
        lastSubject: 'docs: update release guide',
        lastFiles: ['docs/release.md'],
        changedPaths: ['docs/release.md'],
        headVersion: '0.4.7',
      }),
    ).toMatchObject({ ok: true, mode: 'exempt' })
  })

  it('requires a final release commit for release-relevant PRs', () => {
    expect(
      verify({
        lastSubject: 'fix: tweak package code',
        lastFiles: ['packages/development/dsh-dev-kit/src/index.ts'],
        headVersion: '0.4.7',
      }),
    ).toMatchObject({ ok: false, mode: 'release' })
  })

  it('rejects release commits that touch non-manifest files or report the wrong version', () => {
    expect(
      verify({
        lastFiles: [...manifestPaths, 'packages/development/dsh-dev-kit/src/index.ts'],
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('only change publishable package manifests') })
    expect(verify({ lastSubject: 'chore(release): v0.4.9' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('v0.4.9'),
    })
  })

  it('rejects a release commit that does not advance the base version', () => {
    expect(
      verify({
        lastSubject: 'chore(release): v0.4.7',
        headVersion: '0.4.7',
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('does not advance') })
  })

  it('supports cancelling a formal release before merge via skip-release label', () => {
    expect(
      verify({
        lastSubject: 'fix: tweak package code',
        lastFiles: ['packages/development/dsh-dev-kit/src/index.ts'],
        headVersion: '0.4.7',
        labels: [SKIP_RELEASE_LABEL],
      }),
    ).toMatchObject({ ok: true, mode: 'skip-release' })
    expect(verify({ labels: [SKIP_RELEASE_LABEL] })).toMatchObject({
      ok: false,
      message: expect.stringContaining(SKIP_RELEASE_LABEL),
    })
  })

  it('does not require a release commit from ordinary PRs', () => {
    expect(
      verify({
        headRef: 'fix/dev-kit-something',
        lastSubject: 'fix: tweak package code',
        lastFiles: ['packages/development/dsh-dev-kit/src/index.ts'],
        headVersion: '0.4.7',
      }),
    ).toMatchObject({ ok: true, mode: 'ordinary' })
  })

  it('only treats chore/host-<semver> branches as host-compat adaptation PRs', () => {
    expect(
      verify({
        headRef: 'chore/host-compat-ranges',
        lastSubject: 'fix: tweak package code',
        lastFiles: ['packages/development/dsh-dev-kit/src/index.ts'],
        headVersion: '0.4.7',
      }),
    ).toMatchObject({ ok: true, mode: 'ordinary' })
  })

  it('rejects version bumps and release commits on ordinary PRs', () => {
    expect(verify({ headRef: 'fix/dev-kit-something' })).toMatchObject({
      ok: false,
      mode: 'ordinary',
      message: expect.stringContaining('chore/host-'),
    })
    expect(
      verify({
        headRef: 'fix/dev-kit-something',
        lastSubject: 'fix: tweak package code',
        lastFiles: ['packages/development/dsh-dev-kit/src/index.ts'],
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('Keep publishable package versions at 0.4.7'),
    })
  })

  it('fails when the head branch is missing', () => {
    expect(verify({ headRef: undefined })).toMatchObject({
      ok: false,
      message: expect.stringContaining('RELEASE_PR_HEAD_REF'),
    })
  })
})
