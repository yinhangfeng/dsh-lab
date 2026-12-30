import { afterEach, expect, it, vi } from 'vitest'
import { createTreeNavigation } from '../../src/client/tree-navigation.ts'
afterEach(() => vi.useRealTimers())
it('prepares any sidebar action only after the public target and render fence, without opening an Agent tab', async () => {
  let current: string | undefined = 'A'
  const listeners = new Set<() => void>(),
    frames: Array<() => void> = []
  const openTab = vi.fn(),
    reveal = vi.fn(),
    signal = new AbortController()
  const nav = createTreeNavigation({
    registry: () => ({ getTab: () => true, openTab }),
    mounted: {
      getSnapshot: () => current,
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    openSession: (id) => {
      current = id
      for (const fn of listeners) fn()
    },
    reveal,
    afterRender: (fn) => {
      frames.push(fn)
      return () => {}
    },
  })
  const pending = nav.prepare('B', signal.signal)
  expect(reveal).not.toHaveBeenCalled()
  expect(openTab).not.toHaveBeenCalled()
  frames.shift()!()
  expect(await pending).toBe(true)
  expect(reveal).toHaveBeenCalledOnce()
  expect(openTab).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
  const aborted = nav.prepare('B', signal.signal)
  signal.abort()
  frames.shift()!()
  expect(await aborted).toBe(false)
  const disposed = nav.dock('B')
  nav.dispose()
  frames.shift()!()
  expect(await disposed).toBe(false)
  expect(openTab).not.toHaveBeenCalled()
})
it('preparation fails closed without the public mounted scope instead of revealing an unknown target', async () => {
  const reveal = vi.fn(),
    nav = createTreeNavigation({ registry: () => undefined, reveal })
  expect(nav.prepare('B', new AbortController().signal)).toBe(false)
  expect(reveal).not.toHaveBeenCalled()
  nav.dispose()
})
it('preparation timeout, user navigation and missing or throwing targets are not acceptance', async () => {
  vi.useFakeTimers()
  const f = fixture(),
    controller = new AbortController()
  const pending = f.nav.prepare('B', controller.signal)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await pending).toBe(false)
  const changed = f.nav.prepare('B', controller.signal)
  f.mount('C')
  expect(await changed).toBe(false)
  const cancelled = f.nav.dock('B')
  f.nav.cancel()
  expect(await cancelled).toBe(false)
  const nav = createTreeNavigation({
    registry: () => undefined,
    mounted: { getSnapshot: () => 'A', subscribe: () => () => {} },
  })
  expect(nav.prepare('B', controller.signal)).toBe(false)
  expect(await nav.dock('A')).toBe(false)
  nav.dispose()
  f.nav.dispose()
})
function fixture() {
  let current: string | undefined = 'A'
  const listeners = new Set<() => void>()
  const openTab = vi.fn(),
    openSession = vi.fn()
  const registry = { getTab: () => true, isTabEnabled: () => true, openTab }
  const nav = createTreeNavigation({
    registry: () => registry,
    mounted: {
      getSnapshot: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    openSession,
  })
  const mount = (id: string | undefined) => {
    current = id
    for (const listener of Array.from(listeners)) listener()
  }
  return { nav, mount, registry, listeners, openTab, openSession }
}
it('provisions only the target Session tab and waits for its committed mount without reprovisioning', async () => {
  const f = fixture()
  expect(f.nav.open('A')).toBe(true)
  f.openTab.mockClear()
  const pending = f.nav.open('B')
  expect(f.openSession).toHaveBeenCalledWith('B')
  expect(f.listeners.size).toBe(1)
  expect(f.openTab).not.toHaveBeenCalled()
  f.mount(undefined)
  expect(f.openTab).not.toHaveBeenCalled()
  f.mount('B')
  expect(await pending).toBe(true)
  expect(f.openTab).toHaveBeenCalledWith(expect.objectContaining({ type: 'dev-kit:agent-tree' }), { sessionId: 'B' })
  expect(f.listeners.size).toBe(0)
  f.nav.dispose()
})
it('cancels superseded, unrelated-user and disposed navigation without any late tab or fallback', async () => {
  const f = fixture(),
    first = f.nav.open('B'),
    next = f.nav.open('C')
  expect(await first).toBe(true)
  f.mount('D')
  expect(await next).toBe(true)
  expect(f.openTab).not.toHaveBeenCalled()
  const disposed = f.nav.open('B')
  f.nav.dispose()
  expect(await disposed).toBe(true)
  f.mount('B')
  expect(f.openTab).not.toHaveBeenCalled()
  expect(f.listeners.size).toBe(0)
})
it('handles synchronous navigation commit and returns failure on disabled, throwing or expired targets', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.openSession.mockImplementation((id) => f.mount(id))
  expect(await f.nav.open('B')).toBe(true)
  f.registry.isTabEnabled = () => false
  expect(f.nav.open('B')).toBe(false)
  f.registry.isTabEnabled = () => true
  f.openTab.mockImplementation(() => {
    throw new Error('denied')
  })
  expect(f.nav.open('B')).toBe(false)
  f.openSession.mockImplementation(() => {})
  f.openTab.mockImplementation(() => {})
  const pending = f.nav.open('C')
  f.mount(undefined)
  const calls = f.openTab.mock.calls.length
  await vi.advanceTimersByTimeAsync(5000)
  expect(await pending).toBe(true)
  expect(f.openTab).toHaveBeenCalledTimes(calls)
  expect(f.listeners.size).toBe(0)
  f.nav.dispose()
})
