// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OPEN_STATE_SAMPLE_MS, SideCardClose, __pure, useSampledOpenState } from '../../src/client/index.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('SideCardClose', () => {
  it('draws nothing while the card is closed', () => {
    const { container } = render(<SideCardClose t={t} expanded={false} onClose={() => {}} />)
    expect(container.innerHTML).toBe('')
    expect(document.querySelector('[data-dev-kit="side-card-close"]')).toBeNull()
  })

  it('portals the control to the document body while the card is open', () => {
    const close = vi.fn()
    render(<SideCardClose t={t} expanded onClose={close} />)
    // It must escape the plugin's own container: the card paints above every slot.
    expect(document.querySelector('[data-dev-kit="side-card-close"]')).not.toBeNull()
    const button = screen.getByRole('button', { name: en.sideCardCloseAria })
    expect(button.textContent).toBe('')
    expect(button.querySelector('svg')).not.toBeNull()
    fireEvent.click(button)
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('sampled open state', () => {
  /** A component wrapper so the hook can be exercised the way the registration uses it. */
  function Probe({ read, active }: { read: () => boolean; active: boolean }) {
    const expanded = useSampledOpenState(read, active)
    return <span data-testid="state">{String(expanded)}</span>
  }

  it('follows the getter without an observable, and stops when ineligible', () => {
    vi.useFakeTimers()
    let open = false
    const read = () => open
    const view = render(<Probe read={read} active />)
    expect(view.getByTestId('state').textContent).toBe('false')
    open = true
    act(() => {
      vi.advanceTimersByTime(OPEN_STATE_SAMPLE_MS)
    })
    expect(view.getByTestId('state').textContent).toBe('true')
    // Turning eligibility off reports closed and clears the timer.
    view.rerender(<Probe read={read} active={false} />)
    expect(view.getByTestId('state').textContent).toBe('false')
    open = false
    act(() => {
      vi.advanceTimersByTime(OPEN_STATE_SAMPLE_MS * 4)
    })
    expect(view.getByTestId('state').textContent).toBe('false')
  })
})
