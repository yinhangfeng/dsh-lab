// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SidebarRootComponentProps } from '../../src/client/sidebar-shell/contract/slots.ts'
import { SidebarFallback } from '../../src/client/sidebar-shell/SidebarFallback.tsx'

afterEach(cleanup)

/** Only the three props the minimal shell reads; the rest belong to the full shell. */
function props() {
  const renderSlot = vi.fn((name: string) => `slot:${name}`)
  return {
    startSession: vi.fn(),
    renderSlot,
    t: (key: string) => key,
  }
}
const mount = (value: ReturnType<typeof props>) =>
  render(<SidebarFallback {...(value as unknown as SidebarRootComponentProps)} />)

describe('minimal sidebar shell', () => {
  it('draws the brand, the official session list and the footer', () => {
    const value = props()
    mount(value)
    expect(value.renderSlot.mock.calls.map(([name]) => name)).toEqual([
      'sidebar.brand.mark',
      'sidebar.workspaces',
      'sidebar.footer.action',
    ])
    // The section seat is contextual: it is rendered with a hook context, never bare.
    expect(value.renderSlot).toHaveBeenCalledWith(
      'sidebar.workspaces',
      { wide: true, expandSidebar: expect.any(Function) },
      { hookContext: { useSectionScroller: expect.any(Function) } },
    )
  })
  it('starts a Session and marks itself as the fallback', () => {
    const value = props()
    mount(value)
    fireEvent.click(screen.getByRole('button', { name: 'session.new.label' }))
    expect(value.startSession).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-dev-kit-sidebar-shell="fallback"]')).not.toBeNull()
  })
})
