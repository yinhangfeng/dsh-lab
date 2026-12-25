import { describe, expect, it } from 'vitest'

const helpers = await import(new URL('../e2e-preview.mjs', import.meta.url).href)
const { buildUnderTestVersions, cases, chromePath, EXIT, onlyVersionBumps, releaseTagsForHead } = helpers

describe('preview E2E launch contract', () => {
  it('honours an explicit browser override', () => {
    expect(chromePath({ DSH_E2E_CHROME: process.execPath })).toBe(process.execPath)
  })

  it('refuses an override that does not exist instead of falling back silently', () => {
    expect(() => chromePath({ DSH_E2E_CHROME: '/nonexistent/chrome' })).toThrow('DSH_E2E_CHROME')
  })

  it('separates a pass, a failure and a partial provider run', () => {
    expect(EXIT).toEqual({ pass: 0, fail: 1, partial: 3 })
  })
})

describe('build-under-test qualification', () => {
  it('accepts the version in the working tree', () => {
    expect(buildUnderTestVersions('0.4.4-next.0')).toEqual(['0.4.4-next.0'])
  })

  it('accepts the release tag pointing at HEAD, because it only bumps the version', () => {
    expect(buildUnderTestVersions('0.4.4-next.0', ['v0.4.4-next.23'])).toContain('0.4.4-next.23')
  })

  it('ignores tags that carry no version', () => {
    expect(buildUnderTestVersions('0.4.4-next.0', ['snapshot', 'wip'])).toEqual(['0.4.4-next.0'])
  })

  it('reports no tags instead of throwing outside a git checkout', () => {
    expect(releaseTagsForHead('/nonexistent-checkout')).toEqual([])
    expect(onlyVersionBumps('/nonexistent-checkout', 'HEAD')).toBe(false)
  })
})

describe('preview E2E better-sidebar phase contract', () => {
  it('marks adapter-only cases and provides a degraded branch for the default sidebar', () => {
    const list = cases() as Array<{
      id: string
      fallback?: unknown
      requiresAdapter?: boolean
    }>
    expect(new Set(list.map((item) => item.id)).size).toBe(list.length)
    for (const id of ['D1', 'D2', 'D11']) {
      const item = list.find((entry) => entry.id === id)
      expect(item?.requiresAdapter).toBe(true)
      expect(item?.fallback).toBeUndefined()
    }
    const d16 = list.find((entry) => entry.id === 'D16')
    expect(typeof d16?.fallback).toBe('function')
    expect(list.some((item) => item.fallback !== undefined)).toBe(true)
  })
})
