import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Static source contracts for the quick-command popup. The panel is clipped to a
// runtime max-height (useAnchoredMaxHeight), so which child gives way decides whether the
// manage footer stays reachable; a real page still has to confirm the rendering.
const styles = readFileSync(new URL('../src/client/Menu.module.css', import.meta.url), 'utf8')
const rule = (selector: string) => styles.match(new RegExp(`${selector}\\s*\\{([^}]+)\\}`))?.[1] ?? ''

describe('quick panel overflow contracts', () => {
  it('lets the command list shrink instead of clipping the manage footer', () => {
    const panel = rule('\\.quickPanel\\.quickPanel')
    expect(panel).toMatch(/display:\s*flex/)
    expect(panel).toMatch(/flex-direction:\s*column/)
    // The list is the only shrinkable child, so it scrolls before the panel's clip does.
    const list = rule('\\.quickList')
    expect(list).toMatch(/flex:\s*1 1 auto/)
    expect(list).toMatch(/min-height:\s*0/)
    expect(list).toMatch(/overflow-y:\s*auto/)
    // Chrome and footer keep their height at every list length.
    expect(rule('\\.quickSearch')).toMatch(/flex:\s*none/)
    expect(rule('\\.quickFooter')).toMatch(/flex:\s*none/)
  })
})
