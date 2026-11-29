// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __pure } from '../../src/client/index.ts'

afterEach(cleanup)
function measure(node: HTMLElement, width: () => number): void {
  vi.spyOn(node, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width(), 20))
}

describe('typed Agent tag fitting with real DOM nodes', () => {
  it('hides complete overflow tags and remeasures every candidate as space grows', () => {
    const view = render(
      <div data-testid="root">
        <div data-agent-markers data-testid="group" style={{ columnGap: 4 }}>
          <span>A</span>
          <span>B</span>
          <span>C</span>
        </div>
      </div>,
    )
    const root = view.getByTestId('root'),
      group = view.getByTestId('group')
    const items = Array.from(group.children) as HTMLElement[]
    let budget = 170
    measure(root, () => budget)
    measure(group, () => budget)
    for (const [index, width] of [80, 90, 70].entries()) measure(items[index]!, () => width)
    __pure.fitAgentMarkers(root)
    expect(items.map((item) => item.hidden)).toEqual([false, true, true])
    expect(group.style.width).toBe('80px')
    expect(items[1]!.getAttribute('aria-hidden')).toBe('true')
    budget = 248
    __pure.fitAgentMarkers(root)
    expect(items.map((item) => item.hidden)).toEqual([false, false, false])
    expect(group.style.width).toBe('248px')
  })
  it('uses the remaining parent width after stable sibling widths rather than a percentage cap', () => {
    const view = render(
      <div data-testid="root">
        <div data-testid="parent" style={{ columnGap: 4 }}>
          <span data-testid="sibling">path</span>
          <div data-agent-markers data-testid="group" style={{ columnGap: 4 }}>
            <span>A</span>
            <span>B</span>
            <span>C</span>
          </div>
        </div>
      </div>,
    )
    const root = view.getByTestId('root'),
      parent = view.getByTestId('parent'),
      group = view.getByTestId('group')
    measure(parent, () => 294)
    measure(view.getByTestId('sibling'), () => 40)
    const items = Array.from(group.children) as HTMLElement[]
    for (const [index, width] of [80, 90, 70].entries()) measure(items[index]!, () => width)
    __pure.fitAgentMarkers(root)
    expect(items.map((item) => item.hidden)).toEqual([false, false, false])
    expect(group.style.width).toBe('248px')
  })
})
