// @vitest-environment jsdom
/**
 * The body attribute that holds the Host's turn rail open.
 *
 * The stylesheet it gates is checked statically: this file owns the attribute's lifetime,
 * and the rule it keys on is a Host contract recorded in `turn-rail.css`.
 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { TURN_RAIL_ATTRIBUTE, useWideTurnRail } from '../../src/client/turn-rail.ts'

afterEach(() => {
  cleanup()
  document.body.removeAttribute(TURN_RAIL_ATTRIBUTE)
})

function Probe({ active }: { active: boolean }) {
  useWideTurnRail(active)
  return null
}

describe('wide turn rail attribute', () => {
  it('holds the attribute only while active, and releases it on unmount', () => {
    const view = render(<Probe active />)
    expect(document.body.hasAttribute(TURN_RAIL_ATTRIBUTE)).toBe(true)
    // Switching the module off, or dropping into the phone layout, must leave the frame
    // exactly as the Host ships it.
    view.rerender(<Probe active={false} />)
    expect(document.body.hasAttribute(TURN_RAIL_ATTRIBUTE)).toBe(false)
    view.rerender(<Probe active />)
    expect(document.body.hasAttribute(TURN_RAIL_ATTRIBUTE)).toBe(true)
    view.unmount()
    expect(document.body.hasAttribute(TURN_RAIL_ATTRIBUTE)).toBe(false)
  })
})
