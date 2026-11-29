import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Static source contracts for the vendored shell's view strip. These assertions do not
// certify computed browser layout; the preview matrix in docs/sidebar-shell-sync.md does.
const frameStyles = readFileSync(
  new URL('../src/client/sidebar-shell/BrowserViewsFrame.module.css', import.meta.url),
  'utf8',
)
const rootStyles = readFileSync(new URL('../src/client/sidebar-shell/SidebarRoot.module.css', import.meta.url), 'utf8')
const frameSource = readFileSync(new URL('../src/client/sidebar-shell/BrowserViewsFrame.tsx', import.meta.url), 'utf8')
const rule = (stylesheet: string, selector: string) =>
  stylesheet.match(new RegExp(`${selector}\\s*\\{([^}]+)\\}`))?.[1] ?? ''

describe('view strip geometry contracts', () => {
  it('starts the strip flush with its seat and publishes exactly its own height', () => {
    const tabs = rule(frameStyles, '\\.tabs')
    // No top padding: the shell already leaves a gap above the seat, and the strip is the
    // first control of the view it selects.
    expect(tabs).toMatch(/padding:\s*0 4px 6px/)
    expect(tabs).toMatch(/height:\s*38px/)
    // Every body sizes against the published strip height, so it must match the rule above
    // or the classified view scrolls a few pixels short of the seat.
    expect(frameStyles).toMatch(/\.frame:has\(> \.tabs\)\s*\{\s*--dev-kit-view-strip:\s*38px/)
    expect(frameStyles).toMatch(/\.frame\s*\{\s*--dev-kit-view-strip:\s*0px/)
    // A 32px tab plus the 6px bottom inset is the whole strip.
    expect(rule(frameStyles, '\\.tab')).toMatch(/min-height:\s*32px/)
  })

  it('tightens the panel gap only while an extension view renders the strip', () => {
    // Upstream's 8px gap stays the default so a shell without an extension view remains
    // indistinguishable from the official one.
    expect(rule(rootStyles, '\\.panelList')).toMatch(/margin-bottom:\s*8px/)
    expect(rule(rootStyles, '\\.scrollArea:has\\(\\[data-view-strip\\]\\) > \\.panelList')).toMatch(
      /margin-bottom:\s*4px/,
    )
    // The strip marks itself so the shell can scope its gap to the stripped layout only.
    expect(frameSource).toMatch(/data-view-strip=""/)
  })
})
