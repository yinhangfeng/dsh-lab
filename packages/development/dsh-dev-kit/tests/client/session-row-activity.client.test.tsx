// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRow, type SessionRowProps } from '../../src/client/organization/SessionRow.tsx'
import { ORGANIZATION_COPY } from '../../src/client/organization/locale.ts'
import css from '../../src/client/organization/session-row.module.css'

function props(): SessionRowProps {
  const noop = () => {}
  return {
    summary: {
      id: 'parent',
      title: 'Task',
      displayTitle: 'Task',
      running: false,
      blank: false,
      updatedAt: 1,
      retainedBy: {},
    } as SessionRowProps['summary'],
    // The list resolves the name; this row only draws it.
    name: 'Task',
    status: 'idle',
    marker: 'idle',
    runningSubagents: 0,
    pinned: false,
    archived: false,
    dropEdge: undefined,
    disabled: false,
    now: 1,
    t: (key, params) => {
      let text = ORGANIZATION_COPY.en[key]
      for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
      return text
    },
    getTriggerProps: (_target, handlers) => handlers,
    rememberMenu: noop,
    renderMenuTrigger: () => <button aria-label="Options" />,
    onOpen: vi.fn(),
    onKeyMove: noop,
    onAcknowledge: noop,
    onDragStart: noop,
    onDragEnd: noop,
    onDragOver: noop,
    onDragLeave: noop,
    onDrop: noop,
  }
}

afterEach(cleanup)

describe('shared main/child activity cell', () => {
  it('keeps the existing official loading when only the main agent runs', () => {
    render(<SessionRow {...props()} status="running" marker="running" />)
    const row = screen.getByRole('treeitem', { name: 'Task, Running' })
    expect(row.querySelectorAll('svg[data-state="ongoing"]')).toHaveLength(1)
    expect(row.querySelector('[data-child-orbit]')).toBeNull()
    expect(row.querySelector('[data-child-track]')).toBeNull()
  })

  it('keeps one child at the original twelve o’clock seat', () => {
    render(<SessionRow {...props()} marker="running" runningSubagents={1} />)
    const row = screen.getByRole('treeitem', { name: 'Task, Idle, 1 subagents running' })
    expect(row.querySelector('svg[data-state="ongoing"]')).toBeNull()
    expect(row.querySelectorAll('[data-child-orbit]')).toHaveLength(1)
    expect(row.querySelectorAll('[data-child-track]')).toHaveLength(1)
    expect(row.querySelector(`.${css.slot}`)?.textContent).toBe('')
    const orbit = row.querySelector('[data-child-orbit]')!
    expect(orbit.getAttribute('width')).toBe('14')
    expect(orbit.getAttribute('height')).toBe('14')
    expect(orbit.getAttribute('viewBox')).toBe('0 0 24 24')
    const dots = [...row.querySelectorAll('[data-child-orbit] circle')]
    expect(dots).toHaveLength(1)
    expect(dots[0]!.getAttribute('cx')).toBe('12')
    expect(dots[0]!.getAttribute('cy')).toBe('2.5')
    expect(dots[0]!.getAttribute('r')).toBe('3')
    expect(row.querySelector('[data-child-track] circle')?.getAttribute('r')).toBe('9.5')
  })

  it('orbits one dot per running child on the shared track, without text or numbers', () => {
    render(<SessionRow {...props()} marker="running" runningSubagents={3} />)
    const row = screen.getByRole('treeitem', { name: 'Task, Idle, 3 subagents running' })
    expect(row.querySelector('svg[data-state="ongoing"]')).toBeNull()
    expect(row.querySelectorAll('[data-child-orbit]')).toHaveLength(1)
    expect(row.querySelectorAll('[data-child-track]')).toHaveLength(1)
    expect(row.querySelector(`.${css.slot}`)?.textContent).toBe('')
    const dots = [...row.querySelectorAll('[data-child-orbit] circle')]
    expect(dots).toHaveLength(3)
    // Three seats on the 9.5-unit ring: 12 o'clock, then 120° apart, all the same size.
    expect(dots.map((dot) => dot.getAttribute('cx'))).toEqual(['12', '20.227', '3.773'])
    expect(dots.map((dot) => dot.getAttribute('cy'))).toEqual(['2.5', '16.75', '16.75'])
    for (const dot of dots) expect(dot.getAttribute('r')).toBe('3')
    expect(row.querySelector('[data-child-track] circle')?.getAttribute('r')).toBe('9.5')
  })

  it('puts two children at opposite ends of the same ring', () => {
    render(<SessionRow {...props()} marker="running" runningSubagents={2} />)
    const dots = [...document.querySelectorAll('[data-child-orbit] circle')]
    expect(dots.map((dot) => [dot.getAttribute('cx'), dot.getAttribute('cy')])).toEqual([
      ['12', '2.5'],
      ['12', '21.5'],
    ])
  })

  it('stops at three dots however many children run, keeping the exact count in the label', () => {
    render(<SessionRow {...props()} marker="running" runningSubagents={5} />)
    const row = screen.getByRole('treeitem', { name: 'Task, Idle, 5 subagents running' })
    expect(row.querySelectorAll('[data-child-orbit] circle')).toHaveLength(3)
    expect(row.querySelector('[data-child-orbit]')?.getAttribute('data-child-dots')).toBe('3')
    expect(row.querySelector(`.${css.slot}`)?.textContent).toBe('')
  })

  it('keeps the same orbit element when the child count changes, so rotation never restarts', () => {
    const p = props()
    const view = render(<SessionRow {...p} marker="running" runningSubagents={1} />)
    const orbit = document.querySelector('[data-child-orbit]')!
    view.rerender(<SessionRow {...p} marker="running" runningSubagents={3} />)
    expect(document.querySelector('[data-child-orbit]')).toBe(orbit)
    expect(orbit.querySelectorAll('circle')).toHaveLength(3)
  })

  it('overlays the child dots on the single main loading and reuses its circle', () => {
    render(<SessionRow {...props()} status="running" marker="running" runningSubagents={2} />)
    const row = screen.getByRole('treeitem', { name: 'Task, Running, 2 subagents running' })
    expect(row.querySelectorAll('svg[data-state="ongoing"]')).toHaveLength(1)
    expect(row.querySelectorAll('[data-child-orbit]')).toHaveLength(1)
    expect(row.querySelectorAll('[data-child-orbit] circle')).toHaveLength(2)
    expect(row.querySelector('[data-child-track]')).toBeNull()
    expect(row.querySelector(`.${css.slot}`)?.textContent).toBe('')
    expect(row.querySelectorAll(`.${css.stateGraphic}`)).toHaveLength(1)
  })

  it('keeps a waiting prompt primary while a child still runs', () => {
    render(<SessionRow {...props()} status="pending" pendingKind="approval" marker="waiting" runningSubagents={1} />)
    const row = screen.getByRole('treeitem', { name: 'Task, Waiting for approval, 1 subagents running' })
    expect(row.querySelector('[data-state="warning"]')).toBeTruthy()
    expect(row.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(row.querySelector('[data-child-orbit]')).toBeTruthy()
  })

  it('removes only the child dot when children stop, retaining the main loading and title', () => {
    const p = props()
    const view = render(<SessionRow {...p} status="running" marker="running" runningSubagents={1} />)
    const title = screen.getByText('Task')
    view.rerender(<SessionRow {...p} status="running" marker="running" runningSubagents={0} />)
    expect(screen.getByText('Task')).toBe(title)
    expect(document.querySelector('[data-child-orbit]')).toBeNull()
    expect(document.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)
    fireEvent.click(screen.getByRole('treeitem'))
    expect(p.onOpen).toHaveBeenCalledOnce()
  })

  it('suppresses all activity marks for archived rows', () => {
    render(<SessionRow {...props()} status="running" marker="running" runningSubagents={1} archived />)
    expect(document.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(document.querySelector('[data-child-orbit]')).toBeNull()
  })

  it('pins orbit phase on mount/restart with the same document clock as the official loading', () => {
    const animations = [{ startTime: null }, { startTime: 100 }]
    const getAnimations = vi.fn(() => animations)
    const previous = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'getAnimations')
    Object.defineProperty(SVGElement.prototype, 'getAnimations', { configurable: true, value: getAnimations })
    try {
      render(<SessionRow {...props()} marker="running" runningSubagents={1} />)
      expect(animations.map((a) => a.startTime)).toEqual([0, 0])
      animations[0]!.startTime = 100
      fireEvent.animationStart(document.querySelector('[data-child-orbit]')!)
      expect(animations[0]!.startTime).toBe(0)
    } finally {
      if (previous) Object.defineProperty(SVGElement.prototype, 'getAnimations', previous)
      else delete (SVGElement.prototype as unknown as { getAnimations?: unknown }).getAnimations
    }
  })
})

describe('official row parity', () => {
  it('reports an archived row instead of opening it', () => {
    const base = props()
    const open = vi.fn()
    const blocked = vi.fn()
    render(<SessionRow {...base} archived onOpen={open} onArchivedBlocked={blocked} />)
    fireEvent.click(screen.getByRole('treeitem'))
    // The native list refuses the open and says why; opening nothing would read as a bug.
    expect(blocked).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('never renames an archived row', () => {
    const base = props()
    const rename = vi.fn()
    render(<SessionRow {...base} archived onRenameRequest={rename} />)
    const title = screen.getByText('Task')
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.doubleClick(title)
    expect(rename).not.toHaveBeenCalled()
  })
})
