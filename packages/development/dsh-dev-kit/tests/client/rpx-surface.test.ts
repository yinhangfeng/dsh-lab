import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = (path: string): string => readFileSync(new URL(`../../src/client/${path}`, import.meta.url), 'utf8')

describe('RPX entry points', () => {
  it('docks the tree tab on every layout instead of falling back to a dialog on a phone', () => {
    const index = source('index.ts')
    // The narrow layout used to keep the popup: the surface must now always try the tab,
    // and only the tab's own refusal may fall through to the dialog.
    expect(index).toContain('createMenuSurfaceState((sessionId) => treeNavigation.open(sessionId)')
    expect(index).not.toMatch(/wideLayout/)
  })

  it('offers the same RPX destination from the directory row menu', () => {
    const menu = source('header-menu.tsx')
    expect(menu).toContain("id: 'dev-kit:tree-rpx'")
    expect(menu).toMatch(/when: \(row: \{ path: string; isDir: boolean \}\) => row\.isDir && rpxHasDirectory\(/)
    expect(menu).toContain('selectRpxProject(sessionId, configPath)')
  })

  it('marks the tab with the brand wordmark, the same way the outline tab does', () => {
    // The Host draws one guide entry icon in both the card and the strip, so the tab
    // declares the wordmark and both places show it.
    const index = source('tree/index.ts')
    expect(index).toMatch(/function rpxTabIcon\(\) \{\s*return RpxGlyph\(\)\s*\}/)
    expect(index).toContain('icon: rpxTabIcon,')
  })
})
