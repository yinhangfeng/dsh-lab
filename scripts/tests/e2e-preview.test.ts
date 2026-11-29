import { describe, expect, it } from 'vitest'

const helpers = await import(new URL('../e2e-preview.mjs', import.meta.url).href)
const { chromePath, EXIT } = helpers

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
