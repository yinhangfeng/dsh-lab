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
    schemaVersion: 10,
    enabled: true,
    sessionId: 's1',
    mode: 'fixed',
    activeNode: 'workstation',
    localNode: 'workstation',
    localCwd: '/work/dsh-lab',
    agentPreset: 'standard',
    localWorkspaceId: 'ws-local',
    sharedId: 'dsh-lab',
    targetCwd: '/work/dsh-lab',
    workspaceLinked: true,
    nodes: [
      {
        id: 'workstation',
        name: 'Workstation WSL',
        description: '',
        autoSwitch: true,
        url: null,
        local: true,
        status: 'self',
        transport: 'local',
        workspace: '/work/dsh-lab',
        protocolVersion: 11,
        pluginVersion: '0.4.3',
        capabilities: [
          'health',
          'directory',
          'rpc.ping',
          'tools.catalog',
          'tools.proxy',
          'tools.scoped',
          'presets',
          'tools.gateway',
          'fork.import',
          'exec.stream',
          'gateway.relay',
          'gateway.punch',
          'e2ee.peer',
          'mux.stream',
        ],
        preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
        compatible: true,
      },
      {
        id: 'mac',
        name: 'MacBook',
        description: 'macOS laptop with Xcode',
        autoSwitch: true,
        url: 'http://192.168.1.3:3080',
        local: false,
        status: 'online',
        transport: 'lan',
        workspace: '/work/dsh-lab',
        protocolVersion: 11,
        pluginVersion: '0.4.3',
        capabilities: [
          'health',
          'directory',
          'rpc.ping',
          'tools.catalog',
          'tools.proxy',
          'tools.scoped',
          'presets',
          'tools.gateway',
          'fork.import',
          'exec.stream',
          'gateway.relay',
          'gateway.punch',
          'e2ee.peer',
          'mux.stream',
        ],
        preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
        compatible: true,
      },
      {
        id: 'linux',
        name: 'Linux Box',
        description: '',
        autoSwitch: false,
        url: 'http://192.168.1.4:3080',
        local: false,
        status: 'online',
        transport: 'lan',
        workspace: null,
        protocolVersion: 11,
        pluginVersion: '0.4.3',
        capabilities: [
          'health',
          'directory',
          'rpc.ping',
          'tools.catalog',
          'tools.proxy',
          'tools.scoped',
          'presets',
          'tools.gateway',
          'fork.import',
          'exec.stream',
          'gateway.relay',
          'gateway.punch',
          'e2ee.peer',
          'mux.stream',
        ],
        preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
        compatible: true,
      },
    ],
    notes: [],
    calls: [],
    forks: [],
    origin: null,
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
    const state = view({ mode: 'auto', activeNode: 'mac', targetCwd: '/work/dsh-lab' })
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
    expect(trigger.textContent).toBe('Auto · MacBook')
    expect(trigger.getAttribute('title')).toBe('Auto · MacBook · /work/dsh-lab')
    expect(trigger.getAttribute('aria-label')).toBe('Auto · MacBook · /work/dsh-lab')
    expect(screen.queryByRole('button', { name: /Return to this machine/ })).toBeNull()

    fireEvent.click(trigger)
    const target = await screen.findByRole('menuitem', { name: /MacBook/ })
    expect(target.textContent).toContain('/work/dsh-lab')
    expect(target.textContent).toContain('macOS laptop with Xcode')
    const excluded = await screen.findByRole('menuitem', { name: /Linux Box/ })
    expect(excluded.textContent).toContain('auto off')
    expect(target.querySelector('[title="Workspace path: /work/dsh-lab"]')?.textContent).toContain('/work/dsh-lab')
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
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Workstation WSL' }))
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

  it('explains that a session without a completed turn cannot be forked yet', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ error: 'fork-no-completed-turn' }, 409)
      return json(view())
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Workstation WSL' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork to node/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Fork' }))
    await screen.findByText('Fork failed: no completed turn yet — finish one turn before forking')
    expect(screen.queryByText(/fork-no-completed-turn/)).toBeNull()
    store.dispose()
  })

  it('shows fork success with the target session and the log-only notice', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return json({
          targetNode: 'mac',
          targetSessionId: 'child-1',
          cwd: '/work/dsh-lab',
          atSeq: 2,
        })
      }
      return json(view())
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Workstation WSL' }))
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
  it('opens the diagnostics dialog with probe errors and exec-host state', async () => {
    const diagnostics = {
      schemaVersion: 10,
      generatedAt: 100,
      enabled: true,
      nodeId: 'workstation',
      displayName: 'Workstation WSL',
      description: '',
      role: 'member',
      networkId: 'a'.repeat(32),
      notes: [],
      peers: [
        {
          nodeId: 'mac',
          name: 'MacBook',
          description: '',
          autoSwitch: true,
          transport: 'lan',
          status: 'offline',
          lastAttemptAt: 100,
          lastSuccessAt: null,
          lastError: 'HTTP 503',
          consecutiveFailures: 2,
          execRegistered: false,
          protocolVersion: 11,
          pluginVersion: '0.4.3',
          capabilities: [
            'health',
            'directory',
            'rpc.ping',
            'tools.catalog',
            'tools.proxy',
            'tools.scoped',
            'presets',
            'tools.gateway',
            'fork.import',
            'exec.stream',
            'gateway.relay',
            'gateway.punch',
            'e2ee.peer',
            'mux.stream',
          ],
          compatible: true,
          rttMs: null,
          publicKeyFingerprint: 'aa:bb:cc:dd:ee:ff:00:11',
          trustState: 'pinned',
        },
        {
          nodeId: 'mac-relay',
          name: 'Mac Relay',
          description: '',
          autoSwitch: true,
          transport: 'relay',
          status: 'online',
          lastAttemptAt: 100,
          lastSuccessAt: 100,
          lastError: null,
          consecutiveFailures: 0,
          execRegistered: true,
          protocolVersion: 11,
          pluginVersion: '0.4.3',
          capabilities: [
            'health',
            'directory',
            'rpc.ping',
            'tools.catalog',
            'tools.proxy',
            'tools.scoped',
            'presets',
            'tools.gateway',
            'fork.import',
            'exec.stream',
            'gateway.relay',
            'gateway.punch',
            'e2ee.peer',
            'mux.stream',
          ],
          compatible: true,
          rttMs: 12,
          publicKeyFingerprint: '11:22:33:44:55:66:77:88',
          trustState: 'trusted',
        },
      ],
      gateway: {
        running: true,
        bindHost: '0.0.0.0',
        port: 39871,
        url: 'http://192.168.1.10:39871',
        invite: `dsh-net://192.168.1.10/${'a'.repeat(32)}#${'A'.repeat(43)}`,
        lastError: null,
        members: [
          {
            nodeId: 'mac-relay',
            displayName: 'Mac Relay',
            publicKeyHex: 'c'.repeat(64),
            state: 'authorized',
            online: true,
          },
        ],
      },
      client: {
        state: 'authorized',
        gatewayUrl: 'http://gateway.example:39871',
        lastError: null,
        lastConnectedAt: 100,
        reconnectAttempt: 0,
      },
      transport: {
        natType: 'cone',
        localEndpoints: ['192.168.1.10:39871'],
        publicEndpoint: '198.51.100.10:39871',
        gatewayUdpPorts: [39871, 39872],
      },
      execHost: {
        available: false,
        registeredIds: [],
        lastError: 'registry-unavailable',
        retryScheduled: true,
      },
    }
    const fetch = vi.fn(async (url: string) =>
      String(url).includes('/diagnostics') ? json(diagnostics) : json(view()),
    )
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Workstation WSL' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Network diagnostics/ }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('last error: HTTP 503'))
    expect(dialog.textContent).toContain('Node: Workstation WSL (workstation)')
    expect(dialog.textContent).toContain('Role: Member')
    expect(dialog.textContent).toContain('Gateway listener 0.0.0.0:39871 · running')
    expect(dialog.textContent).toContain('Invite: dsh-net://')
    expect(dialog.textContent).toContain('Mac Relay (mac-relay) · authorized · online')
    expect(dialog.textContent).toContain('connected · http://gateway.example:39871')
    expect(dialog.textContent).toContain('NAT: cone · public endpoint: 198.51.100.10:39871')
    expect(dialog.textContent).toContain('Gateway UDP ports: 39871, 39872')
    expect(dialog.textContent).toContain('MacBook (mac) · offline · LAN · pinned')
    expect(dialog.textContent).toContain('last error: HTTP 503')
    expect(dialog.textContent).toContain('Mac Relay (mac-relay) · online · relay · trusted')
    expect(dialog.textContent).toContain('RTT 12 ms')
    expect(dialog.textContent).toContain('key 11:22:33:44:55:66:77:88')
    expect(dialog.textContent).toContain('Native execution')
    expect(dialog.textContent).toContain('unavailable')
    expect(dialog.textContent).toContain('registry-unavailable')
    expect(dialog.textContent).toContain('retry scheduled')
    const capabilities = dialog.querySelector('[data-dev-kit="network-diagnostics-capabilities"]')
    expect(capabilities?.textContent).toContain('capabilities:')
    expect(capabilities?.textContent).toContain('gateway.relay')
    expect(capabilities?.textContent).toContain('mux.stream')
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    store.dispose()
  })

  it('shows the previous source fork record for the selected target', async () => {
    const state = view({
      forks: [
        {
          sourceSession: 's1',
          targetNode: 'mac',
          targetSessionId: 'child-old',
          cwd: '/work/dsh-lab',
          atSeq: 1,
          sharedId: 'dsh-lab',
          createdAt: 500,
        },
      ],
    })
    const fetch = vi.fn(async () => json(state))
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Fixed · Workstation WSL' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork to node/ }))
    fireEvent.click(screen.getAllByRole('option')[1]!)
    const hint = await screen.findByText(/Previous fork to this node/)
    expect(hint.textContent).toContain('child-old')
    store.dispose()
  })

  it('observes only the chat flow root and rebinds when the session changes', async () => {
    const observed: Array<{ target: Node; options: unknown }> = []
    const disconnect = vi.fn()
    class FakeMutationObserver {
      constructor(private readonly callback: MutationCallback) {}
      observe(target: Node, options: unknown): void {
        const stack = new Error().stack ?? ''
        if (stack.includes('network-selector.tsx')) observed.push({ target, options })
      }
      disconnect(): void {
        disconnect()
      }
      takeRecords(): MutationRecord[] {
        return []
      }
      trigger(): void {
        this.callback([] as unknown as MutationRecord[], this as unknown as MutationObserver)
      }
    }
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    const root = document.createElement('div')
    root.setAttribute('data-slot', 'conversation.chat.flow')
    document.body.appendChild(root)
    try {
      const store = createNetworkStore({ fetch: vi.fn(async () => json(view())), pollMs: 60_000 })
      const { rerender, unmount } = render(<NetworkSelector sessionId="s1" t={t} store={store} />)
      await screen.findByRole('button', { name: 'Fixed · Workstation WSL' })
      await waitFor(() => expect(observed).toHaveLength(1))
      expect(observed[0]!.target).toBe(root)
      expect(observed[0]!.target).not.toBe(document.body)
      expect(observed[0]!.options).toMatchObject({ childList: true, subtree: true })

      const before = observed.length
      rerender(<NetworkSelector sessionId="s2" t={t} store={store} />)
      await waitFor(() => expect(observed.length).toBeGreaterThan(before))
      expect(observed.at(-1)!.target).toBe(root)
      expect(disconnect).toHaveBeenCalled()
      unmount()
      store.dispose()
    } finally {
      root.remove()
    }
  })

  it('returns to the local node from the menu without taking toolbar space', async () => {
    const remote = view({ mode: 'fixed', activeNode: 'mac', targetCwd: '/work/dsh-lab' })
    const local = view({ mode: 'fixed', activeNode: 'workstation' })
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json(local)
      return json(remote)
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    const trigger = await screen.findByRole('button', { name: /Fixed · MacBook/ })
    expect(screen.queryByRole('menuitem', { name: 'Back to this machine' })).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Back to this machine' }))
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          (call) =>
            call[1]?.method === 'POST' &&
            String(call[1].body).includes('"activeNode":"workstation"') &&
            String(call[1].body).includes('"mode":"fixed"'),
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: /Fixed · Workstation WSL/ })).toBeTruthy())
    store.dispose()
  })

  it('keeps auto mode when returning to the local node from the menu', async () => {
    const remote = view({ mode: 'auto', activeNode: 'mac', targetCwd: '/work/dsh-lab' })
    const local = view({ mode: 'auto', activeNode: 'workstation' })
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json(local)
      return json(remote)
    })
    const store = createNetworkStore({ fetch, pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    fireEvent.click(await screen.findByRole('button', { name: /Auto · MacBook/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Back to this machine' }))
    await waitFor(() =>
      expect(
        fetch.mock.calls.some((call) => {
          if (call[1]?.method !== 'POST') return false
          const body = JSON.parse(String(call[1].body)) as Record<string, unknown>
          return body.mode === 'auto' && body.activeNode === 'workstation'
        }),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: /Auto · Workstation WSL/ })).toBeTruthy())
    store.dispose()
  })

  it('keeps fork-origin details in the node menu without taking toolbar space', async () => {
    const origin = {
      sessionId: 's1',
      source: { nodeId: 'mac', nodeName: 'MacBook Pro', sessionId: 'remote-root', title: 'Remote plan', atSeq: 4 },
      ancestors: [{ nodeId: 'linux', nodeName: 'Linux Box', sessionId: 'old-root', title: 'Original', atSeq: 1 }],
      sharedId: 'dsh-lab',
      sourceCwd: '/work/mac',
      targetCwd: '/work/win',
      sourceCategory: '网络',
      sourcePreset: 'coding',
      createdAt: 500,
      noticeInjected: true,
    }
    const store = createNetworkStore({ fetch: vi.fn(async () => json(view({ origin }))), pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    const trigger = await screen.findByRole('button', { name: 'Fixed · Workstation WSL' })
    expect(screen.queryByRole('button', { name: /Forked from/ })).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork origin · MacBook Pro/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Fork origin')
    expect(dialog.textContent).toContain('Remote plan')
    expect(dialog.textContent).toContain('/work/mac')
    expect(dialog.textContent).toContain('/work/win')
    expect(dialog.textContent).toContain('System note status')
    expect(dialog.textContent).toContain('sent')
    expect(dialog.textContent).not.toContain('{state}')
    expect(dialog.textContent).toContain('Linux Box')
    store.dispose()
  })

  it('renders an icon-only node selector trigger on narrow screens', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(max-width: 767px)',
      media,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }))
    const store = createNetworkStore({ fetch: vi.fn(async () => json(view())), pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    const trigger = await screen.findByRole('button', { name: 'Fixed · Workstation WSL' })
    expect(trigger.textContent).toBe('')
    expect(trigger.querySelectorAll('svg')).toHaveLength(1)
    store.dispose()
  })

  it('moves the fork-origin entry into the node menu on narrow screens', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(max-width: 767px)',
      media,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }))
    const origin = {
      sessionId: 's1',
      source: { nodeId: 'mac', nodeName: 'MacBook Pro', sessionId: 'remote-root', title: 'Remote plan', atSeq: 4 },
      ancestors: [],
      sharedId: 'dsh-lab',
      sourceCwd: '/work/mac',
      targetCwd: '/work/win',
      sourceCategory: '网络',
      sourcePreset: 'coding',
      createdAt: 500,
      noticeInjected: true,
    }
    const store = createNetworkStore({ fetch: vi.fn(async () => json(view({ origin }))), pollMs: 60_000 })
    render(<NetworkSelector sessionId="s1" t={t} store={store} />)
    const trigger = await screen.findByRole('button', { name: 'Fixed · Workstation WSL' })
    expect(screen.queryByRole('button', { name: /Forked from/ })).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Fork origin · MacBook Pro/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Fork origin')
    expect(dialog.textContent).toContain('/work/mac')
    expect(dialog.textContent).toContain('/work/win')
    store.dispose()
  })
})
