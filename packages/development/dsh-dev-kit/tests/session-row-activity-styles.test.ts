import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const styles = readFileSync(resolve(import.meta.dirname, '../src/client/organization/session-row.module.css'), 'utf8')

describe('shared activity cell stylesheet', () => {
  it('reserves one fixed cell and overlays the child dot instead of expanding', () => {
    expect(styles).toMatch(/\.slot\s*\{[^}]*width:\s*16px/s)
    expect(styles).toMatch(/\.stateGraphic\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px/s)
    expect(styles).toMatch(/\.orbitTrack,\s*\.childOrbit\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0/s)
  })

  it('honours reduced motion without a second animation loop in JavaScript', () => {
    expect(styles).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.childOrbit\s*\{\s*animation:\s*none/s,
    )
  })

  it('rotates child dots every 1.2 seconds, 25% faster than the native main loading', () => {
    expect(styles).toMatch(/\.childOrbit\s*\{[^}]*animation:\s*child-orbit 1\.2s linear infinite/s)
  })

  it('keeps a pinned row resting like the native list: time and marker, actions on hover', () => {
    // The action strip is hover/keyboard only; a pinned row must not paint it permanently, or
    // the timestamp ends up wedged against the buttons.
    expect(styles).not.toMatch(/\.sessionRow:has\(\.pinnedAction\) \.rowActions\s*\{/)
    // The resting marker is the pinned row's only permanent affordance on a mouse device, so the
    // rule that hides it may only live in the touch block, where the unpin toggle stays visible.
    const touchBlock = styles.indexOf('@media (hover: none)')
    expect(touchBlock).toBeGreaterThan(-1)
    expect(styles.indexOf('.sessionRow:has(.pinnedAction) .pinIndicator')).toBeGreaterThan(touchBlock)
  })

  it('matches the native touch strip: keeps row actions and unpin, hides archive and unpinned pin', () => {
    const touchStart = styles.indexOf('@media (hover: none)')
    const touch = styles.slice(touchStart, styles.indexOf('/* Insert marker', touchStart))
    expect(touch).toMatch(/\.sessionRow \.rowActions\s*\{[^}]*display:\s*inline-flex/s)
    expect(touch).toMatch(
      /\.sessionRow \.archiveAction,\s*\.sessionRow \.pinAction:not\(\.pinnedAction\)\s*\{[^}]*display:\s*none/s,
    )
    expect(touch).toMatch(/\.sessionRow \.pinnedAction\s*\{[^}]*order:\s*-1/s)
    expect(touch).toMatch(/\.sessionRow \.timestamp\s*\{[^}]*display:\s*none/s)
    expect(touch).not.toMatch(/\.sessionRow \.time\s*\{[^}]*display:\s*none/)
  })
  it('draws a quiet placeholder for a title the Host has not delivered yet', () => {
    // A pending title must not look like a name: a bar, never text.
    expect(styles).toMatch(/\.titleSkeleton\s*\{[^}]*height:\s*10px/s)
    expect(styles).toMatch(/\.titleSkeleton\s*\{[^}]*animation:\s*titleSkeletonPulse/s)
    expect(styles).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.titleSkeleton\s*\{\s*animation:\s*none/s,
    )
    // The marquee is meaningless on a bar, so the pending cell stops clipping mid-glyph.
    expect(styles).toMatch(/\.title\[data-title-pending\]\s*\{[^}]*text-overflow:\s*clip/s)
  })
})
