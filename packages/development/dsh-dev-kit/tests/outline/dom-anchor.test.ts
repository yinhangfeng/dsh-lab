// @vitest-environment jsdom
/**
 * Reading-position tracking. jsdom has no layout, so every metric the rule reads
 * is stubbed here: the container's scroll geometry and each row's top edge.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeActiveItemId, scrollToTurn } from '../../src/client/outline/dom-anchor.ts'
import type { OutlineNode } from '../../src/client/outline/model/types.ts'

afterEach(() => {
  document.body.innerHTML = ''
})

function question(id: string, text: string, userIndex: number): OutlineNode {
  return { id, text, level: 0, isUserQuery: true, userIndex, children: [], index: userIndex, collapsed: false }
}

interface Fixture {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Each row's top edge, in document order. */
  tops: number[]
}

function rect(top: number): DOMRect {
  return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

/** A chat root whose flow rows live inside a scrollable container. */
function chat(fixture: Fixture): HTMLElement {
  document.body.innerHTML = ''
  const root = document.createElement('div')
  root.dataset.slot = 'conversation.chat.flow'
  const container = document.createElement('div')
  container.style.overflowY = 'auto'
  root.append(container)
  for (const top of fixture.tops) {
    const row = document.createElement('div')
    row.dataset.chatFlowKind = 'user'
    row.textContent = `问题${fixture.tops.indexOf(top)}`
    row.getBoundingClientRect = () => rect(top)
    container.append(row)
  }
  container.getBoundingClientRect = () => rect(0)
  Object.defineProperty(container, 'scrollTop', { value: fixture.scrollTop, configurable: true })
  Object.defineProperty(container, 'scrollHeight', { value: fixture.scrollHeight, configurable: true })
  Object.defineProperty(container, 'clientHeight', { value: fixture.clientHeight, configurable: true })
  document.body.append(root)
  return root
}

describe('computeActiveItemId', () => {
  const items = [question('q1', '问题0', 0), question('q2', '问题1', 1)]

  it('marks the last item once the conversation is scrolled to the bottom', () => {
    // The last row's top edge is far below the 80px threshold, which is exactly
    // the case the top-edge rule alone gets wrong.
    const root = chat({ scrollTop: 1000, scrollHeight: 2000, clientHeight: 1000, tops: [-500, 600] })
    expect(computeActiveItemId(root, items)).toBe('q2')
  })

  it('keeps using the top edge while there is more to scroll', () => {
    const root = chat({ scrollTop: 100, scrollHeight: 2000, clientHeight: 1000, tops: [-500, 600] })
    expect(computeActiveItemId(root, items)).toBe('q1')
  })

  it('does not treat a barely-scrollable conversation as being at the bottom', () => {
    // 10px of overflow is inside the bottom slack, so the shortcut must not fire
    // and the reading position still comes from the top edge.
    const root = chat({ scrollTop: 10, scrollHeight: 510, clientHeight: 500, tops: [-10, 200] })
    expect(computeActiveItemId(root, items)).toBe('q1')
  })

  it('collects the DOM once per pass instead of once per item', () => {
    // The reading position runs on every scroll frame. Re-querying for each item made a
    // long conversation's frame cost grow with its length (60 items = 60 queries), so the
    // pass must collect the rows once and index into them.
    const many = Array.from({ length: 60 }, (_, i) => question(`q${i}`, `问题${i}`, i))
    const root = chat({
      scrollTop: 3000,
      scrollHeight: 5000,
      clientHeight: 1000,
      // Every row sits above the threshold: the loop cannot exit early.
      tops: many.map((_, i) => -4000 + i * 60),
    })
    const original = root.querySelectorAll.bind(root)
    let queries = 0
    ;(root as unknown as { querySelectorAll: typeof original }).querySelectorAll = ((selector: string) => {
      queries++
      return original(selector)
    }) as typeof original
    expect(computeActiveItemId(root, many)).toBe('q59')
    // One collection for user rows; headings are never needed when every item is a row.
    expect(queries).toBe(1)
  })

  it('reports nothing when there is no scrollable container', () => {
    document.body.innerHTML = ''
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    root.innerHTML = '<div data-chat-flow-kind="user">问题0</div>'
    document.body.append(root)
    expect(computeActiveItemId(root, items)).toBeNull()
  })
})

describe('按轮次定位', () => {
  it('优先落到该轮的用户气泡，没有就退回该轮的第一行', () => {
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    root.innerHTML = [
      '<div data-chat-turn="0" data-chat-flow-kind="assistant">上一轮回答</div>',
      '<div data-chat-turn="1" data-chat-flow-kind="assistant">本轮过程</div>',
      '<div data-chat-turn="1" data-chat-flow-kind="user">本轮提问</div>',
    ].join('')
    // jsdom 没有布局，也没有 scrollIntoView：这里只需要它不抛错。
    const scrolled: Element[] = []
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this)
    }
    document.body.append(root)
    expect(scrollToTurn(root, 1)).toBe(true)
    expect(scrolled).toHaveLength(1)
    expect(root.querySelector('[data-chat-turn="1"][data-chat-flow-kind="user"]')?.className).toContain(
      'dsho-anchor-flash',
    )
    expect(root.querySelector('[data-chat-turn="0"]')?.className).not.toContain('dsho-anchor-flash')
  })
  it('有滚动容器时滚容器而不是整页', () => {
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    const container = document.createElement('div')
    container.style.overflowY = 'auto'
    Object.defineProperty(container, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(container, 'clientHeight', { value: 500, configurable: true })
    container.scrollTo = vi.fn()
    const row = document.createElement('div')
    row.dataset.chatTurn = '4'
    row.dataset.chatFlowKind = 'user'
    row.getBoundingClientRect = () => rect(120)
    container.append(row)
    root.append(container)
    document.body.append(root)
    expect(scrollToTurn(root, 4)).toBe(true)
    expect(container.scrollTo).toHaveBeenCalled()
  })
  it('那一轮还没渲染出来时返回 false，不滚动到别处', () => {
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    root.innerHTML = '<div data-chat-turn="0">只有第 0 轮</div>'
    document.body.append(root)
    expect(scrollToTurn(root, 7)).toBe(false)
  })
})
