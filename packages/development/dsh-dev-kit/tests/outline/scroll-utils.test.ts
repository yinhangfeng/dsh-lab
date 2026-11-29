import { describe, expect, it, vi } from 'vitest'
import { clampPanelPosition, panelHeightOf } from '../../src/client/outline/model/panel-geometry.ts'
import { ensureElementInView, scrollElementInContainer } from '../../src/client/outline/model/scroll-utils.ts'

describe('panel geometry', () => {
  it('derives the panel height from the stylesheet formula', () => {
    expect(panelHeightOf(1000)).toBe(750)
    expect(panelHeightOf(200)).toBe(120)
  })

  it('keeps the panel inside the viewport', () => {
    expect(clampPanelPosition(1440, 1000, 320, 750, 2000, 2000)).toEqual({ left: 1120, top: 250 })
    expect(clampPanelPosition(1440, 1000, 320, 750, -50, -50)).toEqual({ left: 0, top: 0 })
  })

  it('pins to the origin when the viewport is smaller than the panel', () => {
    expect(clampPanelPosition(200, 100, 320, 750, 50, 50)).toEqual({ left: 0, top: 0 })
  })
})

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

function fakeElement(bounds: DOMRect, scrollTop = 0): HTMLElement {
  return {
    getBoundingClientRect: () => bounds,
    scrollTop,
    scrollTo: vi.fn(),
  } as unknown as HTMLElement
}

describe('scroll helpers', () => {
  it('does not scroll when the target already sits inside the padded viewport', () => {
    const container = fakeElement(rect(0, 500))
    const element = fakeElement(rect(100, 200))
    expect(ensureElementInView(element, container)).toBe(false)
    expect((container as unknown as { scrollTo: ReturnType<typeof vi.fn> }).scrollTo).not.toHaveBeenCalled()
  })

  it('scrolls by the overflow when the target is above or below', () => {
    const above = fakeElement(rect(0, 500), 300)
    expect(ensureElementInView(fakeElement(rect(0, 40)), above)).toBe(true)
    expect((above as unknown as { scrollTo: ReturnType<typeof vi.fn> }).scrollTo).toHaveBeenCalledWith({
      top: 300 + (0 - 8),
      behavior: 'instant',
    })

    const below = fakeElement(rect(0, 500), 0)
    expect(ensureElementInView(fakeElement(rect(480, 520)), below)).toBe(true)
    expect((below as unknown as { scrollTo: ReturnType<typeof vi.fn> }).scrollTo).toHaveBeenCalledWith({
      top: 0 + (520 - 492),
      behavior: 'instant',
    })
  })

  it('refuses a missing container or the container itself', () => {
    const element = fakeElement(rect(0, 10))
    expect(ensureElementInView(element, null as unknown as HTMLElement)).toBe(false)
    expect(ensureElementInView(element, element)).toBe(false)
    expect(scrollElementInContainer(element, null)).toBe(false)
    expect(scrollElementInContainer(element, element)).toBe(false)
  })

  it('centres the target inside a scroll container with an offset', () => {
    const container = fakeElement(rect(0, 500), 100)
    const element = fakeElement(rect(300, 340))
    expect(scrollElementInContainer(element, container, 12)).toBe(true)
    expect((container as unknown as { scrollTo: ReturnType<typeof vi.fn> }).scrollTo).toHaveBeenCalledWith({
      top: 100 + 300 - 0 - 12,
      behavior: 'instant',
    })
  })
})
