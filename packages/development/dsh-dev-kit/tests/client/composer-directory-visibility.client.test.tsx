// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../../src/client/index.ts'

const strip = vi.hoisted(() => ({ retain: vi.fn(), release: vi.fn() }))
// The registration owns visibility and must not mount the data-reading child at all
// on the hero. DirectoryStrip's real labels/fallbacks have their own DOM tests.
vi.mock('../../src/client/directory-strip.tsx', () => ({
  DirectoryStrip: ({ sessionId, layout = 'inline' }: { sessionId: string; layout?: string }) => {
    React.useEffect(() => {
      strip.retain(sessionId)
      return () => strip.release(sessionId)
    }, [sessionId])
    return <div data-dev-kit="directory-strip" data-layout={layout} data-session-id={sessionId} />
  },
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([false, true])(
  'hides both composer seats on a blank Session and restores only the correct layout (narrow=%s)',
  async (narrow) => {
    const ctx = new Context()
    const seats = new Map<string, React.ComponentType<Record<string, unknown>>>()
    const install = (name: string, value: unknown) => {
      ctx.provide(name)
      ctx.set(name, value)
    }
    install('locale', { register: () => () => {}, bind: () => (key: string) => key })
    install('configForms', { get: () => undefined })
    install('slots', {
      inject: (_name: string, acquire: () => () => void) => ctx.effect(acquire),
      register: (options: { name: string; id: string }, component: unknown) => {
        if (options.id === 'dev-kit:directory-strip')
          seats.set(options.name, component as React.ComponentType<Record<string, unknown>>)
        return () => {}
      },
    })
    vi.stubGlobal('matchMedia', () => ({
      matches: narrow,
      media: '(max-width: 767px)',
      addEventListener() {},
      removeEventListener() {},
    }))
    let session = { blank: true }
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const useSession = <T,>(select: (snapshot: typeof session) => T): T =>
      select(React.useSyncExternalStore(subscribe, () => session))
    try {
      apply(ctx)
      const Desktop = seats.get('conversation.composer.dock')!
      const Mobile = seats.get('conversation.input.dock')!
      const { container } = render(
        <>
          <Desktop sessionId="seat" useSession={useSession} />
          <Mobile sessionId="seat" useSession={useSession} />
        </>,
      )
      expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
      expect(strip.retain).not.toHaveBeenCalled()

      act(() => {
        session = { blank: false }
        listeners.forEach((notify) => notify())
      })
      expect(container.querySelectorAll('[data-dev-kit="directory-strip"]')).toHaveLength(1)
      expect(container.querySelector('[data-dev-kit="directory-strip"]')!.getAttribute('data-layout')).toBe(
        narrow ? 'row' : 'inline',
      )
      expect(strip.retain).toHaveBeenCalledExactlyOnceWith('seat')

      act(() => {
        session = { blank: true }
        listeners.forEach((notify) => notify())
      })
      expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
      expect(strip.release).toHaveBeenCalledExactlyOnceWith('seat')
    } finally {
      cleanup()
      await ctx.fiber.dispose()
    }
  },
)
