// @vitest-environment jsdom
import * as React from 'react'
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
}
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteNodeView } from '../../src/client/organization/RemoteNodeView.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import { ORGANIZATION_FOLDS_KEY } from '../../src/client/organization/fold-preference.ts'
import type { OrganizationBodyProps } from '../../src/client/organization/contracts.ts'

const en = ORGANIZATION_COPY.en
const t = ((key: OrganizationLocaleKey, params?: Record<string, string | number>) => {
  let value: string = en[key]
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replace(`{${name}}`, String(replacement))
  }
  return value
}) as OrganizationBodyProps['t']

const NODE = { id: 'mac', name: 'MacBook Pro' }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function session(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    title: 'Remote session',
    category: { id: 'remote-cat', name: '网络' },
    agentPreset: 'coding',
    route: { provider: 'deepseek', model: 'deepseek-v3' },
    updatedAt: 1_700_000_000_000,
    forkable: true,
    forkSeq: 2,
    ...overrides,
  }
}

function nodeView(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 10,
    enabled: true,
    node: { id: 'mac', name: 'MacBook Pro', status: 'online', transport: 'lan', compatible: true },
    presets: {
      available: true,
      presets: [
        { id: 'coding', name: 'Coding', isDefault: true },
        { id: 'other', name: 'Other', isDefault: false },
      ],
    },
    workspaces: [
      {
        workspaceId: 'ws-win',
        sharedId: 'dsh-lab',
        title: 'dsh-lab',
        categories: [{ id: 'local-cat', name: '网络' }],
        sessions: [
          session(),
          session({
            sessionId: 's-empty',
            title: '',
            category: null,
            agentPreset: null,
            route: null,
            forkable: false,
            forkSeq: null,
            reason: 'fork-no-completed-turn',
          }),
        ],
      },
    ],
    ...overrides,
  }
}

function forkResult(overrides: Record<string, unknown> = {}) {
  return {
    targetNode: 'workstation',
    targetSessionId: 'child-1',
    cwd: '/work/win',
    atSeq: 2,
    sourceNode: 'mac',
    sourceSessionId: 's1',
    categoryApplied: true,
    categoryId: 'local-cat',
    agentPreset: 'coding',
    origin: {
      sessionId: 'child-1',
      source: { nodeId: 'mac', nodeName: 'MacBook Pro', sessionId: 's1', title: 'Remote session', atSeq: 2 },
      ancestors: [],
      sharedId: 'dsh-lab',
      sourceCwd: '/work/mac',
      targetCwd: '/work/win',
      sourceCategory: '网络',
      sourcePreset: 'coding',
      createdAt: 500,
      noticeInjected: false,
    },
    ...overrides,
  }
}

beforeEach(() => {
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
  window.localStorage.removeItem(ORGANIZATION_FOLDS_KEY)
})

function renderView(props: Partial<React.ComponentProps<typeof RemoteNodeView>> = {}) {
  const onOpenSession = vi.fn()
  const onRefreshLocal = vi.fn()
  const view = render(
    <RemoteNodeView
      node={NODE}
      query=""
      onOpenSession={onOpenSession}
      onRefreshLocal={onRefreshLocal}
      t={t}
      {...props}
    />,
  )
  return { ...view, onOpenSession, onRefreshLocal }
}

describe('RemoteNodeView', () => {
  it('loads a read-only peer view, groups sessions by category, and forks into the matching local workspace', async () => {
    const calls: Array<{ url: string; init?: RequestInit | undefined }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (String(url).includes('/fork-pull')) return json(forkResult())
      return json(nodeView())
    })
    vi.stubGlobal('fetch', fetch)
    const { onOpenSession, onRefreshLocal } = renderView()

    await screen.findByText('Remote session')
    expect(String(calls[0]!.url)).toContain('remote-node?nodeId=mac')
    expect(screen.queryByText(/Read-only/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
    expect(screen.getByText('dsh-lab')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Workspace options for/ })).toBeNull()
    expect(screen.getByLabelText('2 sessions').textContent).toBe('2')
    expect(screen.getByText('网络')).toBeTruthy()
    expect(screen.getByText('Uncategorized')).toBeTruthy()
    expect(screen.getByText('Untitled session')).toBeTruthy()
    expect(screen.getByText(/No completed turn yet/)).toBeTruthy()
    const forkButtons = screen.getAllByRole('button', { name: 'Fork to this node' })
    expect((forkButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((forkButtons[1] as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(forkButtons[0]!)
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Remote session')
    expect(dialog.textContent).toContain('deepseek / deepseek-v3')
    expect((screen.getByRole('radio', { name: 'Use an existing category' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: /Use the source preset/ }) as HTMLInputElement).checked).toBe(true)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fork to this node' }))
    await screen.findByText('Forked to this node')
    const pullCall = calls.find((call) => String(call.url).includes('/fork-pull'))
    expect(pullCall?.init?.method).toBe('POST')
    expect(JSON.parse(String(pullCall?.init?.body))).toEqual({
      workspaceId: 'ws-win',
      sourceNode: 'mac',
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 'local-cat' },
      preset: { mode: 'source' },
    })
    expect(onRefreshLocal).toHaveBeenCalledWith('ws-win')
    expect(onOpenSession).toHaveBeenCalledWith('child-1')
    expect(screen.getByRole('dialog').textContent).toContain('Created local session child-1')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open session' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('requires an explicit replacement preset and defaults an unmatched category to uncategorized', async () => {
    const calls: Array<{ url: string; init?: RequestInit | undefined }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (String(url).includes('/fork-pull')) return json(forkResult({ alreadyExisted: true }))
      return json(
        nodeView({
          workspaces: [
            {
              workspaceId: 'ws-win',
              sharedId: 'dsh-lab',
              title: 'dsh-lab',
              categories: [],
              sessions: [
                session({
                  category: { id: 'remote-cat', name: 'Remote category' },
                  agentPreset: 'missing-preset',
                  route: null,
                }),
              ],
            },
          ],
        }),
      )
    })
    vi.stubGlobal('fetch', fetch)
    const { onOpenSession } = renderView()
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'Fork to this node' })).find(
        (button) => !(button as HTMLButtonElement).disabled,
      )!,
    )
    const dialog = await screen.findByRole('dialog')

    expect(screen.getByText(/This preset is unavailable on this node/)).toBeTruthy()
    expect(screen.getByText(/No matching local category/)).toBeTruthy()
    expect((screen.getByRole('radio', { name: 'Leave uncategorized' }) as HTMLInputElement).checked).toBe(true)
    const sourcePreset = screen.getByRole('radio', { name: /Use the source preset/ }) as HTMLInputElement
    expect(sourcePreset.disabled).toBe(true)
    const submit = within(dialog).getByRole('button', { name: 'Fork to this node' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.click(screen.getByRole('radio', { name: /Create a matching category/ }))
    fireEvent.click(screen.getByRole('radio', { name: "Use this node's default preset" }))
    await waitFor(() => expect(submit.disabled).toBe(false))
    fireEvent.click(submit)
    await screen.findByText('Forked to this node')
    const pullCall = calls.find((call) => String(call.url).includes('/fork-pull'))
    expect(JSON.parse(String(pullCall?.init?.body))).toMatchObject({
      category: { mode: 'create', name: 'Remote category' },
      preset: { mode: 'host-default' },
    })
    expect(screen.getByRole('dialog').textContent).toContain('already existed')
    expect(onOpenSession).toHaveBeenCalledWith('child-1')
  })

  it('offers only explicit host default when the local preset roster is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView({ presets: { available: false, presets: [], error: 'unavailable' } }))),
    )
    renderView()
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'Fork to this node' })).find(
        (button) => !(button as HTMLButtonElement).disabled,
      )!,
    )
    const dialog = await screen.findByRole('dialog')
    expect(screen.getByText(/local preset list is unavailable/)).toBeTruthy()
    expect((screen.getByRole('radio', { name: /Use the source preset/ }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('radio', { name: 'Choose another preset' }) as HTMLInputElement).disabled).toBe(true)
    expect((within(dialog).getByRole('button', { name: 'Fork to this node' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('radio', { name: "Use this node's default preset" }))
    await waitFor(() =>
      expect((within(dialog).getByRole('button', { name: 'Fork to this node' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
  })

  it('localizes category and preset failures from the pull endpoint without closing the dialog', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/fork-pull')) return json({ error: 'category-unavailable' }, 409)
      return json(nodeView())
    })
    vi.stubGlobal('fetch', fetch)
    renderView()
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'Fork to this node' })).find(
        (button) => !(button as HTMLButtonElement).disabled,
      )!,
    )
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fork to this node' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('category is no longer available')
    expect(screen.queryByText(/category-unavailable/)).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('shows failed loads with a retry, node offline and per-workspace error states truthfully', async () => {
    let attempts = 0
    const fetch = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) return json({ error: 'unavailable' }, 503)
      return json(
        nodeView({
          node: { id: 'mac', name: 'MacBook Pro', status: 'offline', transport: 'none', compatible: true },
          workspaces: [],
        }),
      )
    })
    vi.stubGlobal('fetch', fetch)
    renderView()
    await screen.findByText('Could not read sessions: unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Offline')
    expect(fetch).toHaveBeenCalledTimes(2)

    cleanup()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(
          nodeView({
            workspaces: [
              {
                workspaceId: 'ws-win',
                sharedId: 'dsh-lab',
                title: 'dsh-lab',
                categories: [],
                sessions: [],
                error: 'peer-incompatible',
              },
            ],
          }),
        ),
      ),
    )
    renderView()
    await screen.findByText('Unavailable')
  })

  it('filters fetched remote sessions by title without asking for local content search', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView())),
    )
    const { rerender, onOpenSession, onRefreshLocal } = renderView()
    await screen.findByText('Remote session')
    rerender(
      <RemoteNodeView node={NODE} query="remote" onOpenSession={onOpenSession} onRefreshLocal={onRefreshLocal} t={t} />,
    )
    expect(screen.getByText('Remote session')).toBeTruthy()
    expect(screen.queryByText('Untitled session')).toBeNull()
    rerender(
      <RemoteNodeView
        node={NODE}
        query="missing"
        onOpenSession={onOpenSession}
        onRefreshLocal={onRefreshLocal}
        t={t}
      />,
    )
    expect(screen.getByText('No sessions match this search.')).toBeTruthy()
  })

  it('folds and unfolds remote workspaces and category groups', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView())),
    )
    renderView()
    await screen.findByText('Remote session')

    const workspaceToggle = screen.getByRole('button', { name: 'Collapse workspace dsh-lab' })
    expect(workspaceToggle.getAttribute('aria-expanded')).toBe('true')
    const groupToggle = screen.getByRole('button', { name: 'Collapse 网络' })
    fireEvent.click(groupToggle)
    expect(screen.queryByText('Remote session')).toBeNull()
    expect(screen.getByText('Untitled session')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Expand 网络' }).getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(workspaceToggle)
    expect(screen.queryByText('Untitled session')).toBeNull()
    expect(screen.queryByText('网络')).toBeNull()
    expect(screen.getByRole('button', { name: 'Expand workspace dsh-lab' }).getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Expand workspace dsh-lab' }))
    expect(screen.getByText('网络')).toBeTruthy()
    expect(screen.queryByText('Remote session')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand 网络' }))
    expect(screen.getByText('Remote session')).toBeTruthy()
  })

  it('shares the persisted organization fold preference with the local list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView())),
    )
    const first = renderView()
    await screen.findByText('Remote session')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse 网络' }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse workspace dsh-lab' }))
    const stored = JSON.parse(window.localStorage.getItem(ORGANIZATION_FOLDS_KEY) ?? '{}') as {
      workspaces?: Record<string, boolean>
      categories?: Record<string, boolean>
    }
    expect(stored.workspaces).toMatchObject({ 'remote:mac:workspace:ws-win': false })
    expect(stored.categories).toMatchObject({ 'remote:mac:category:ws-win:id:remote-cat': true })
    first.unmount()

    renderView()
    await screen.findByText('dsh-lab')
    expect(screen.getByRole('button', { name: 'Expand workspace dsh-lab' }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Expand workspace dsh-lab' }))
    expect(screen.getByRole('button', { name: 'Expand 网络' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Remote session')).toBeNull()
  })

  it('renders truthful empty states for disabled network and an unshared node', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView({ enabled: false, workspaces: [] }))),
    )
    renderView()
    await screen.findByText('Node network is disabled.')
    cleanup()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(nodeView({ workspaces: [] }))),
    )
    renderView()
    await screen.findByText('MacBook Pro shares no workspace with this node.')
  })
})
