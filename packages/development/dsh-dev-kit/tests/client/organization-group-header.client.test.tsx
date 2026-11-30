// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupHeader, type GroupHeaderProps } from '../../src/client/organization/GroupHeader.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'

if (!('ResizeObserver' in globalThis)) {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
}
function props(language: 'en' | 'zh' = 'en'): GroupHeaderProps {
  return {
    name: 'Long category name',
    description: 'Category description',
    expanded: true,
    contentId: 'category-content',
    groupKey: 'stable-id',
    counts: { running: 0, attention: 0, total: 0 },
    enabled: true,
    disabled: false,
    canMoveEarlier: false,
    canMoveLater: true,
    draggable: false,
    t: (key, params) =>
      Object.entries(params ?? {}).reduce(
        (text, [name, value]) => text.replace(`{${name}}`, String(value)),
        ORGANIZATION_COPY[language][key as OrganizationLocaleKey],
      ),
    onToggle: vi.fn(),
    onCreate: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onReorder: vi.fn(),
    onDragOver: vi.fn(),
    onDrop: vi.fn(),
  } as GroupHeaderProps
}
afterEach(cleanup)
describe('native-density category header', () => {
  it.each(['en', 'zh'] as const)('keeps attention/running/total in fixed order including zeros (%s)', (language) => {
    const p = props(language),
      view = render(<GroupHeader {...p} />)
    // The counters are three state spans, so they are found by their described label.
    expect(screen.getByLabelText(p.t('groupCounts', { attention: 0, running: 0, total: 0 })).textContent).toBe('0/0/0')
    view.rerender(<GroupHeader {...p} counts={{ running: 12, attention: 3, total: 123 }} />)
    const counts = screen.getByLabelText(p.t('groupCounts', { attention: 3, running: 12, total: 123 }))
    expect(counts.textContent).toBe('3/12/123')
  })
  it('uses SVG icons, a controlled disclosure and independent create/menu actions', () => {
    const p = props(),
      view = render(<GroupHeader {...p} />)
    const toggle = screen.getByRole('button', { name: 'Collapse Long category name' })
    expect(toggle.getAttribute('aria-controls')).toBe('category-content')
    expect(toggle.querySelector('[data-expanded] svg')).toBeTruthy()
    // Categories are not directories: only the permanent expand arrow is drawn.
    expect(toggle.querySelectorAll('svg')).toHaveLength(1)
    fireEvent.click(toggle)
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'New session in Long category name' }))
    expect(p.onCreate).toHaveBeenCalledTimes(1)
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Category actions for Long category name' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    expect((screen.getByRole('menuitem', { name: 'Move category earlier' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move category later' }))
    expect(p.onReorder).toHaveBeenCalledWith(1)
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    view.rerender(<GroupHeader {...p} expanded={false} name="Renamed category" />)
    expect(document.querySelector('[data-group-key="stable-id"]')).toBeTruthy()
    // Sticky chrome must never become a FLIP transform target.
    expect(document.querySelector('header [data-row-key]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Expand Renamed category' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByLabelText(p.t('groupCounts', { attention: 0, running: 0, total: 0 })).textContent).toBe('0/0/0')
    expect(document.querySelector('button button')).toBeNull()
  })
  it('keeps the description out of the row and offers it from the owned menu', () => {
    const p = props(),
      onShowInfo = vi.fn(),
      view = render(<GroupHeader {...p} onShowInfo={onShowInfo} />)
    // No permanent info control: the row keeps only disclosure, counts, menu and create.
    expect(screen.queryByRole('button', { name: /description/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Category actions for Long category name' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show description' }))
    expect(onShowInfo).toHaveBeenCalledTimes(1)
    view.rerender(<GroupHeader {...p} description="" onShowInfo={onShowInfo} />)
    fireEvent.click(screen.getByRole('button', { name: 'Category actions for Long category name' }))
    expect(screen.queryByRole('menuitem', { name: 'Show description' })).toBeNull()
  })
  it('keeps destructive actions in the owned menu and closes it when the view deactivates', () => {
    const p = props(),
      view = render(<GroupHeader {...p} />)
    const openMenu = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Category actions for Long category name' }))
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit category' }))
    expect(p.onEdit).toHaveBeenCalledTimes(1)
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete category' }))
    expect(p.onDelete).toHaveBeenCalledTimes(1)
    openMenu()
    view.rerender(<GroupHeader {...p} enabled={false} disabled />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(
      (screen.getByRole('button', { name: 'New session in Long category name' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})
