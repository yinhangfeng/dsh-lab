// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NARROW_VIEWPORT_QUERY, isNarrowViewport, useNarrowLayout } from '../../src/client/viewport.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** A matchMedia stand-in that reports one query and lets a test flip it. */
function stubMedia(initial: boolean) {
  const listeners = new Set<() => void>()
  let matches = initial
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === NARROW_VIEWPORT_QUERY ? matches : false
    },
    media: query,
    onchange: null,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
  return {
    flip(next: boolean) {
      matches = next
      for (const listener of listeners) listener()
    },
    listeners,
  }
}

function Probe() {
  return <span data-testid="narrow">{String(useNarrowLayout())}</span>
}

describe('narrow viewport', () => {
  it('reports the frame’s drawer breakpoint', () => {
    expect(NARROW_VIEWPORT_QUERY).toBe('(max-width: 767px)')
  })

  it('is false without matchMedia, so a headless Host keeps the wide layout', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(isNarrowViewport()).toBe(false)
    const view = render(<Probe />)
    expect(view.getByTestId('narrow').textContent).toBe('false')
  })

  it('follows the media query, and re-renders when it changes', () => {
    const media = stubMedia(true)
    expect(isNarrowViewport()).toBe(true)
    const view = render(<Probe />)
    expect(view.getByTestId('narrow').textContent).toBe('true')
    act(() => {
      media.flip(false)
    })
    expect(view.getByTestId('narrow').textContent).toBe('false')
  })
})
