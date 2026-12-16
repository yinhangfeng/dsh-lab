// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchEngagement, watchedSessionOf } from '../../src/client/organization/engagement.ts'

/** jsdom keeps `visibilityState` read-only, so each case installs its own value. */
function visibleAs(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}
function element(tag: string, attributes: Record<string, string> = {}): HTMLElement {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  document.body.append(node)
  return node
}
function press(node: EventTarget): void {
  node.dispatchEvent(new Event('pointerdown', { bubbles: true }))
}
const watches: { dispose(): void }[] = []
function watch(session: string | null = 'session-a') {
  const onEngage = vi.fn(),
    onDisengage = vi.fn()
  const subscription = watchEngagement({
    document,
    window,
    currentSession: () => session ?? undefined,
    onEngage,
    onDisengage,
  })
  watches.push(subscription)
  return { onEngage, onDisengage, subscription }
}
afterEach(() => {
  for (const subscription of watches.splice(0)) subscription.dispose()
  visibleAs('visible')
  document.body.replaceChildren()
})

describe('reading evidence', () => {
  it('counts input inside the conversation the page is showing, and only that one', () => {
    const { onEngage } = watch()
    const shown = element('div', { 'data-conversation-session': 'session-a' })
    const other = element('div', { 'data-conversation-session': 'session-b' })
    // The press lands on a child, so containment has to walk up to the conversation.
    press(shown.appendChild(document.createElement('span')))
    expect(onEngage).toHaveBeenCalledExactlyOnceWith('session-a')
    // A second conversation-shaped surface in the same page is a different Session.
    press(other.appendChild(document.createElement('span')))
    expect(onEngage).toHaveBeenCalledTimes(1)
  })

  it('falls back to "not one of the known elsewhere regions" when the Host names no conversation', () => {
    const { onEngage } = watch()
    press(element('div'))
    expect(onEngage).toHaveBeenCalledTimes(1)
    for (const attributes of [
      { 'data-dev-kit-sidebar-shell': 'full' },
      { 'data-dev-kit': 'question-jump' },
      { 'data-shell-overlay': '' },
      { 'data-shell-bottom': '' },
      { 'data-sidebar-mask': '' },
    ]) {
      const region = element('div', attributes)
      press(region.appendChild(document.createElement('button')))
    }
    expect(onEngage).toHaveBeenCalledTimes(1)
  })

  it('never counts input a hidden page could not have shown anyone', () => {
    const { onEngage } = watch()
    visibleAs('hidden')
    press(element('div', { 'data-conversation-session': 'session-a' }))
    expect(onEngage).not.toHaveBeenCalled()
  })

  it('never counts input when no Session is on screen', () => {
    const { onEngage } = watch(null)
    press(element('div', { 'data-conversation-session': 'session-a' }))
    expect(onEngage).not.toHaveBeenCalled()
  })

  it('drops the claim when the page hides or the window loses focus, and never re-claims on return', () => {
    const { onEngage, onDisengage } = watch()
    press(element('div'))
    expect(onEngage).toHaveBeenCalledTimes(1)
    visibleAs('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(onDisengage).toHaveBeenCalledTimes(1)
    // Coming back to the tab is not reading: the reminder has to survive until the reader
    // actually does something, which is the whole point of the change.
    visibleAs('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(onDisengage).toHaveBeenCalledTimes(1)
    expect(onEngage).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('blur'))
    expect(onDisengage).toHaveBeenCalledTimes(2)
  })

  it('stops watching once released', () => {
    const { onEngage, subscription } = watch()
    subscription.dispose()
    press(element('div'))
    expect(onEngage).not.toHaveBeenCalled()
  })
})

describe('the Session a list is showing', () => {
  const row = (id: string, mainView: number) => ({ summary: { id, retainedBy: mainView > 0 ? { mainView } : {} } })
  it('reads the one row the main view holds, wherever it sits in the list', () => {
    expect(watchedSessionOf([row('a', 0), row('b', 1), row('c', 1)])).toBe('b')
    expect(watchedSessionOf([row('a', 0)])).toBeUndefined()
    expect(watchedSessionOf([])).toBeUndefined()
  })
})
