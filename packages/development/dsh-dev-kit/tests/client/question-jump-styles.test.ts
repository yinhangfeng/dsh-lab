// @vitest-environment jsdom
/**
 * The seat's stacking order is a contract with the Host, not a preference.
 *
 * The chat view draws its own floating controls at 7 and 8, and the composer seat is a
 * stacking context at 9 that owns every composer popover. jsdom has no painting, so this
 * pins the declared value and the reason: raising it silently puts the button back on top
 * of the quick-commands panel, which is exactly the defect this file exists to prevent.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(resolve(here, '../../src/client/question-jump.module.css'), 'utf8')
const hostSource = readFileSync(resolve(here, '../../src/client/question-jump-host.css'), 'utf8')

/** The declaration block that follows one selector, whether or not it is alone in the list. */
function rule(selector: string): string {
  const at = source.indexOf(selector)
  expect(at).toBeGreaterThanOrEqual(0)
  const open = source.indexOf('{', at)
  return source.slice(open, source.indexOf('}', open))
}

describe('question jump seat layering', () => {
  it('stays on the chat view’s control layer, below the composer', () => {
    // The composer seat is z-index 9 and owns the composer popovers; the Host's own
    // return-to-bottom slot is 8. The seat must not rise above the composer.
    expect(rule('.seat')).toMatch(/z-index:\s*8;/)
  })

  it('draws as a circle on the Host’s floating fill', () => {
    const button = rule('.seat .button')
    expect(button).toMatch(/border-radius:\s*100px;/)
    // The theme draws superellipses by default, so a large radius alone is not a circle.
    expect(button).toMatch(/corner-shape:\s*round;/)
    expect(button).toMatch(/width:\s*34px;/)
    // The floating fill, at partial alpha so the transcript shows through the disc.
    expect(button).toMatch(/background:\s*color-mix\(in srgb, var\(--dsw-alias-button-floating-fill\)/)
  })

  it('frosts the fill so the transcript shows through, and firms up when reached for', () => {
    // Whole-element opacity would dull the glyph; the fill is what blocks content.
    const base = rule('.seat .button')
    expect(base).toMatch(
      /background:\s*color-mix\(in srgb, var\(--dsw-alias-button-floating-fill\) 72%, transparent\);/,
    )
    expect(base).toMatch(/backdrop-filter:\s*blur\(10px\);/)
    expect(rule('.seat .button:hover')).toMatch(/background:\s*var\(--dsw-alias-button-floating-fill\);/)
  })

  it('scopes every rule above the primitives Button’s own single-class rules', () => {
    // Button sets radius, height and a transparent background at one class of specificity;
    // an unscoped `.button` would lose to whichever stylesheet loaded last.
    for (const selector of ['.seat .button', '.seat .button:hover', '.seat .button:disabled']) {
      expect(source).toContain(selector)
    }
    expect(source).not.toMatch(/(^|\n)\.button\s*\{/)
  })
})

describe('the Host’s neighbouring control', () => {
  it('is frosted through its accessible name, in both supported locales', () => {
    // The chat view gives that button no data attribute and its classes are hashed, so the
    // label is the only handle; a reworded string only costs the frosting.
    expect(hostSource).toContain("button[aria-label='回到底部']")
    expect(hostSource).toContain("button[aria-label='Back to bottom']")
    expect(hostSource).toMatch(/color-mix\(in srgb, var\(--dsw-alias-button-floating-fill\) 72%, transparent\)/)
    expect(hostSource).toMatch(/backdrop-filter:\s*blur\(10px\)/)
    expect(hostSource).toMatch(/:hover,[\s\S]*background:\s*var\(--dsw-alias-button-floating-fill\);/)
  })

  it('only applies while this module actually draws its seat', () => {
    // `:has()` ties the dimming to the seat's presence, so switching the module off leaves
    // the Host's control untouched.
    expect(hostSource).toContain("body:has([data-dev-kit='question-jump'])")
    const selectors = hostSource.split('{')[0]
    expect(selectors).toContain(':has(')
  })
})
