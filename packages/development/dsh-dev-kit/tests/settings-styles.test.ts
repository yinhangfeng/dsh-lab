import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Static source contracts belong to the default Node suite, not Client tests.
// These assertions do not certify computed browser layout or the sticky behaviour itself.
const settingsStyles = readFileSync(resolve(import.meta.dirname, '../src/client/Menu.module.css'), 'utf8')
/** The docked save row: the official frame's footer, reached by structure only. */
const dockedRow = settingsStyles.match(/\.settings > div:last-child > div:last-child \{([^}]+)\}/)?.[1] ?? ''
const pageRule = settingsStyles.match(/\.settings \{([^}]+)\}/)?.[1] ?? ''

describe('DevKit settings page stylesheet contracts', () => {
  it('keeps one inset variable for the page and for the docked row that bleeds back out to it', () => {
    expect(pageRule).toMatch(/--devkit-settings-pad:\s*20px/)
    expect(pageRule).toMatch(/padding:\s*var\(--devkit-settings-pad\)/)
    // The phone breakpoint retunes the inset instead of overriding padding separately.
    expect(settingsStyles).toMatch(
      /@media \(max-width: 767px\) \{\s*\.settings \{\s*--devkit-settings-pad: 16px;\s*\}\s*\}/,
    )
    expect(dockedRow).toMatch(/margin:\s*0 calc\(-1 \* var\(--devkit-settings-pad\)\)/)
    expect(dockedRow).toMatch(/padding:\s*12px var\(--devkit-settings-pad\) 36px/)
  })

  it('docks the official save row to the settings scroll column with theme tokens only', () => {
    expect(dockedRow).toMatch(/position:\s*sticky/)
    // The shell's options column keeps a 24px bottom inset; the row spans it.
    expect(dockedRow).toMatch(/bottom:\s*-24px/)
    expect(dockedRow).toMatch(/background:\s*var\(--dsw-alias-bg-layer-2\)/)
    expect(dockedRow).toMatch(/border-top:\s*1px solid var\(--dsw-alias-border-l2\)/)
    expect(dockedRow).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('keeps keyboard focus above the docked row instead of under it', () => {
    expect(settingsStyles).toMatch(/\.settings input,\s*\.settings select \{\s*scroll-margin-bottom: 96px;/)
  })
})
