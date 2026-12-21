// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NetworkSelector } from '../../src/client/network-selector.tsx'
import { createNetworkStore } from '../../src/client/network-store.ts'
import { text } from '../../src/client/locale.ts'
import type { NetworkStateResponse } from '../../src/network/types.js'

const en = text.en
const t = ((key: keyof typeof en) => en[key]) as never

function view(overrides: Partial<NetworkStateResponse> = {}): NetworkStateResponse {
  return {
    schemaVersion: 1,
    enabled: true,
    sessionId: 's1',
    mode: 'fixed',
    activeNode: 'win11',
    localNode: 'win11',
    localCwd: '/home/yinhf/work/dsh-lab',
    localWorkspaceId: 'ws-local',
    sharedId: 'dsh-lab',
    targetCwd: '/home/yinhf/work/dsh-lab',
    workspaceLinked: true,
    nodes: [
      { id: 'win11', name: 'Win11 WSL', url: null, local: true, status: 'self', workspace: '/home/yinhf/work/dsh-lab' },
      {
        id: 'mac',
        name: 'MacBook',
        url: 'http://192.168.1.3:3080',
        local: false,
        status: 'online',
        workspace: '/Users/yinhf/work/dsh-lab',
      },
      {
        id: 'linux',
        name: 'Linux Box',
        url: 'http://192.168.1.4:3080',
        local: false,
        status: 'online',
        workspace: null,
      },
    ],
    notes: [],
    calls: [],
    ...overrides,
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }))
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('NetworkSelector', () => {
  it('renders nothing while loading, then shows the remote target path and the menu', async () => {
    const state = view({ mode: 'auto', activeNode: 'mac', targetCwd: '/Users/yinhf/work/dsh-lab' })
    const calls: Array<{ url: string; init?: RequestInit | undefined }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (init?.method === 'POST') return json(state)
      return json(state)
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    const { container } = render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    expect(container.querySelector('[data-dev-kit="network-selector"]')).toBeNull()

    const trigger = await screen.findByRole('button', { name: /MacBook/ })
    expect(trigger.textContent).toContain('Auto · MacBook · /Users/yinhf/work/dsh-lab')

    fireEvent.click(trigger)
    const target = await screen.findByRole('menuitem', { name: /MacBook/ })
    expect(target.textContent).toContain('/Users/yinhf/work/dsh-lab')
    fireEvent.click(target)
    await waitFor(() =>
      expect(calls.some((call) => call.init?.method === 'POST' && String(call.init.body).includes('"mac"'))).toBe(true),
    )
    store.dispose()
  })

  it('opens the fork dialog, disables nodes without a shared workspace, and localizes failures', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ error: 'workspace-share-missing' }, 409)
      return json(view())
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Win11 WSL' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork to node/ }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('workspace files are not synced')
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect((options[1] as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }))
    // Raw Host codes never reach the user; the localized reason is shown instead.
    await screen.findByText('Fork failed: shared workspace missing')
    expect(screen.queryByText(/workspace-share-missing/)).toBeNull()
    store.dispose()
  })

  it('shows fork success with the target session and the log-only notice', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return json({
          targetNode: 'mac',
          targetSessionId: 'child-1',
          cwd: '/Users/yinhf/work/dsh-lab',
          atSeq: 2,
        })
      }
      return json(view())
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Win11 WSL' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork to node/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Fork' }))
    const status = await screen.findByRole('status')
    expect(status.textContent).toContain('child-1')
    expect(status.textContent).toContain('workspace files were not copied')
    store.dispose()
  })

  it('renders a localized error when the initial load fails and stops polling after unmount', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi.fn(async () => json({ error: 'boom' }, 500))
      const store = createNetworkStore({ fetch, pollMs: 1000 })
      const { unmount } = render(<NetworkSelector sessionId="s1" t={t} store={store} />)
      await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Node state is unavailable.'))
      expect(fetch).toHaveBeenCalledTimes(1)

      unmount()
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetch).toHaveBeenCalledTimes(1)
      store.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
