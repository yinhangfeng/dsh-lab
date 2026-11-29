// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryStore, DirectoryState } from '../../src/client/directory-types.ts'
import type { DirectoryLockStore, LockState } from '../../src/client/directory-lock.ts'
import { DirectoryStrip, __pure } from '../../src/client/index.ts'
import { snapshot } from './snapshot-fixture.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
afterEach(() => {
  cleanup()
})

function readyStore(data = snapshot()): DirectoryStore {
  const value: DirectoryState = { status: 'ready', snapshot: data as never }
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
}

function pinStore(lock: LockState): DirectoryLockStore & { written: Array<string | null> } {
  const written: Array<string | null> = []
  return {
    written,
    getSnapshot: () => lock,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    set: async (_sessionId, path) => {
      written.push(path)
      return true
    },
    dispose() {},
  }
}

function surface() {
  const opened: Array<{ sessionId: string }> = []
  return {
    opened,
    state: {
      subscribe: () => () => {},
      getSnapshot: () => ({ open: false, sessionId: undefined, displayTitle: '' }),
      open: (sessionId: string) => {
        opened.push({ sessionId })
      },
      close: () => {},
      dispose: () => {},
    },
  }
}

describe('ambient directory strip', () => {
  it('names the leading checkout and opens the shared view when clicked', () => {
    const data = snapshot()
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1 } } as never
    const menu = surface()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: menu.state as never,
        t,
        sessionId: 'seat',
      }),
    )
    const button = screen.getByRole('button')
    // repo and branch are separate text nodes; the accessible name covers both.
    expect(button.getAttribute('aria-label')).toContain('project')
    expect(button.getAttribute('aria-label')).toContain('a')
    // The path moved into the Tooltip bubble; the anchor keeps the accessible name.
    expect(button.getAttribute('aria-label')).toBe(`${en.stripAria}: project @ a`)
    fireEvent.click(button)
    expect(menu.opened).toEqual([{ sessionId: 'seat' }])
  })

  it('renders nothing until the pin has answered, so the leading row cannot jump', () => {
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(),
        lockStore: pinStore({ status: 'loading', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('leads with the workspace before any checkout is used, without inventing a repository', () => {
    const data = snapshot()
    data.agents = []
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).not.toBeNull()
    // The workspace root is not a checkout here, so the label is the folder name.
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: workspace`)
  })

  it('renders nothing when the snapshot has neither a checkout nor a workspace root', () => {
    const data = snapshot()
    data.agents = []
    data.workspaceRoot = null
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('renders nothing while the snapshot is not ready', () => {
    const store = readyStore()
    // useSyncExternalStore needs a cached snapshot: a fresh object per read loops forever.
    const NOT_READY: DirectoryState = { status: 'loading', snapshot: undefined }
    const loading: DirectoryStore = { ...store, getSnapshot: () => NOT_READY }
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: loading,
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('leads with the pinned checkout even when the shell sits elsewhere', () => {
    const data = snapshot()
    const menu = surface()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: { path: '/workspace/b', at: 5 } }),
        surfaceState: menu.state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: project @ b`)
  })

  it('keeps rendering the rule order when the pin could not be read', () => {
    const data = snapshot()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'failed', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: project @ a`)
  })
})
