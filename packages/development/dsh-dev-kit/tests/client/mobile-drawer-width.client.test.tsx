// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { WIDE_DRAWER_ATTRIBUTE, useWideDrawer } from '../../src/client/mobile-drawer-width.ts'

afterEach(() => {
  cleanup()
  document.body.removeAttribute(WIDE_DRAWER_ATTRIBUTE)
})

function Probe({ active }: { active: boolean }) {
  useWideDrawer(active)
  return null
}

describe('wide drawer attribute', () => {
  it('holds the attribute only while active, and releases it on unmount', () => {
    const view = render(<Probe active />)
    expect(document.body.hasAttribute(WIDE_DRAWER_ATTRIBUTE)).toBe(true)
    view.rerender(<Probe active={false} />)
    expect(document.body.hasAttribute(WIDE_DRAWER_ATTRIBUTE)).toBe(false)
    view.rerender(<Probe active />)
    expect(document.body.hasAttribute(WIDE_DRAWER_ATTRIBUTE)).toBe(true)
    view.unmount()
    expect(document.body.hasAttribute(WIDE_DRAWER_ATTRIBUTE)).toBe(false)
  })
})
