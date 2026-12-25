// @vitest-environment jsdom
/**
 * The message-row action only reports intent: it renders in the host's action
 * row with the message it belongs to, and clicking it hands that id back. The
 * text lookup and the dialog belong to the entry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { HandoffMessageAction } from '../../src/client/handoff/HandoffMessageAction.tsx'
import type { LocaleKey } from '../../src/client/locale.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const t = (key: LocaleKey): string => (key === 'handoffMessageAction' ? '转交' : key)

describe('handoff message action', () => {
  it('renders one icon button in the message row', () => {
    render(<HandoffMessageAction t={t} messageId="m1" open={vi.fn()} />)
    const button = screen.getByRole('button', { name: '转交' })
    expect(button.getAttribute('data-dev-kit')).toBe('handoff-message-action')
    // The label belongs to the tooltip and the accessible name, not the row.
    expect(button.textContent).toBe('')
    expect(button.querySelector('svg')).not.toBeNull()
  })

  it('reports the message it sits under', () => {
    const open = vi.fn()
    render(<HandoffMessageAction t={t} messageId="m1" open={open} />)
    fireEvent.click(screen.getByRole('button', { name: '转交' }))
    expect(open).toHaveBeenCalledWith('m1')
  })
})
