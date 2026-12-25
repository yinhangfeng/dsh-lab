import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Static source contracts belong to the default Node suite, not Client tests.
// These assertions do not certify computed browser layout or the sticky behaviour itself.
const settingsStyles = readFileSync(resolve(import.meta.dirname, '../src/client/Menu.module.css'), 'utf8')
/** The sticky toolbar that owns the title, the pending marker, the save and the index. */
const frameRule = settingsStyles.match(/\.settingsFrame \{([^}]+)\}/)?.[1] ?? ''
const pageRule = settingsStyles.match(/\.settings \{([^}]+)\}/)?.[1] ?? ''
const groupRule = settingsStyles.match(/\.settingsGroup \{([^}]+)\}/)?.[1] ?? ''

describe('DevKit settings page stylesheet contracts', () => {
  it('keeps one inset variable for the page and for the toolbar that bleeds back out to it', () => {
    expect(pageRule).toMatch(/--devkit-settings-pad:\s*20px/)
    expect(pageRule).toMatch(/padding:\s*var\(--devkit-settings-pad\)/)
    // The phone breakpoint retunes the inset instead of overriding padding separately.
    expect(settingsStyles).toMatch(
      /@media \(max-width: 767px\) \{\s*\.settings \{\s*--devkit-settings-pad: 16px;\s*\}\s*\}/,
    )
    expect(frameRule).toMatch(
      /margin:\s*calc\(-1 \* var\(--devkit-settings-pad\)\) calc\(-1 \* var\(--devkit-settings-pad\)\) 0/,
    )
    expect(frameRule).toMatch(/padding:\s*14px var\(--devkit-settings-pad\) 12px/)
  })

  it('pins the only save control to the top of the settings scroll column', () => {
    expect(frameRule).toMatch(/position:\s*sticky/)
    // Flush under the plugin page's collapsed bar, whose reserve also carries 8px of breathing room.
    expect(frameRule).toMatch(/top:\s*max\(0px, calc\(var\(--plugin-header-scroll-padding, 0px\) - 8px\)\)/)
    expect(frameRule).toMatch(/background:\s*var\(--dsw-alias-bg-layer-2\)/)
    expect(frameRule).toMatch(/border-bottom:\s*1px solid var\(--dsw-alias-border-l2\)/)
    // Above the scrolling groups.
    expect(frameRule).toMatch(/z-index:\s*3/)
    expect(frameRule).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('clears the sticky toolbar for keyboard focus and index jumps', () => {
    expect(groupRule).toMatch(
      /scroll-margin-top:\s*calc\(var\(--plugin-header-scroll-padding, 0px\) \+ var\(--devkit-settings-sticky, 0px\) \+ 20px\)/,
    )
    expect(settingsStyles).toMatch(
      /\.settingsGroup input,\s*\.settingsGroup select,\s*\.settingsGroup button \{\s*scroll-margin-top:\s*calc\(var\(--plugin-header-scroll-padding, 0px\) \+ var\(--devkit-settings-sticky, 0px\) \+ 20px\);/,
    )
  })
})
