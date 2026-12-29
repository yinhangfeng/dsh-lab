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
import { RemoteSessionsSection } from '../../src/client/organization/RemoteSessionsSection.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import type { OrganizationBodyProps } from '../../src/client/organization/contracts.ts'

const en = ORGANIZATION_COPY.en
const t = ((key: OrganizationLocaleKey, params?: Record<string, string | number>) => {
  let value: string = en[key]
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replace(`{${name}}`, String(replacement))
  }
  return value
}) as OrganizationBodyProps['t']

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function remoteList(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 10,
    enabled: true,
    workspaceId: 'ws-win',
    sharedId: 'dsh-lab',
    nodes: [
      {
        id: 'mac',
        name: 'MacBook Pro',
        status: 'online',
        transport: 'lan',
        compatible: true,
        sessions: [
          {
            sessionId: 's1',
            title: 'Remote session',
            category: { id: 'remote-cat', name: '网络' },
            agentPreset: 'coding',
            route: { provider: 'deepseek', model: 'deepseek-v3' },
            updatedAt: 1_700_000_000_000,
            forkable: true,
            forkSeq: 2,
          },
          {
            sessionId: 's-empty',
            title: '',
            category: null,
            agentPreset: null,
            route: null,
            updatedAt: 1_700_000_000_000,
            forkable: false,
            forkSeq: null,
            reason: 'fork-no-completed-turn',
          },
        ],
      },
    ],
    categories: [{ id: 'local-cat', name: '网络' }],
    presets: {
      available: true,
      presets: [
        { id: 'coding', name: 'Coding', isDefault: true },
        { id: 'other', name: 'Other', isDefault: false },
      ],
    },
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
})

describe('RemoteSessionsSection', () => {
  it('stays collapsed until expanded, lists node sessions, and pulls a fork with matched category and source preset', async () => {
    const calls: Array<{ url: string; init?: RequestInit | undefined }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (String(url).includes('/fork-pull')) return json(forkResult())
      return json(remoteList())
    })
    vi.stubGlobal('fetch', fetch)
    const onOpenSession = vi.fn()
    const onRefreshLocal = vi.fn()
    render(
      <RemoteSessionsSection
        workspaceId="ws win"
        workspaceName="dsh-lab"
        onOpenSession={onOpenSession}
        onRefreshLocal={onRefreshLocal}
        t={t}
      />,
    )

    const toggle = screen.getByRole('button', { name: "Other nodes' sessions" })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(fetch).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    await screen.findByText('Remote session')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(calls[0]!.url)).toContain('remote-sessions?workspaceId=ws%20win')

    expect(screen.getByText('MacBook Pro')).toBeTruthy()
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
      workspaceId: 'ws win',
      sourceNode: 'mac',
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 'local-cat' },
      preset: { mode: 'source' },
    })
    expect(onRefreshLocal).toHaveBeenCalledWith('ws win')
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
        remoteList({
          nodes: [
            {
              id: 'mac',
              name: 'MacBook Pro',
              status: 'online',
              transport: 'lan',
              compatible: true,
              sessions: [
                {
                  sessionId: 's1',
                  title: 'Remote session',
                  category: { id: 'remote-cat', name: 'Remote category' },
                  agentPreset: 'missing-preset',
                  route: null,
                  updatedAt: 1_700_000_000_000,
                  forkable: true,
                  forkSeq: 2,
                },
              ],
            },
          ],
        }),
      )
    })
    vi.stubGlobal('fetch', fetch)
    const onOpenSession = vi.fn()
    render(
      <RemoteSessionsSection
        workspaceId="ws-win"
        workspaceName="dsh-lab"
        onOpenSession={onOpenSession}
        onRefreshLocal={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: "Other nodes' sessions" }))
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
    let submit = within(dialog).getByRole('button', { name: 'Fork to this node' }) as HTMLButtonElement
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
      vi.fn(async () => json(remoteList({ presets: { available: false, presets: [], error: 'unavailable' } }))),
    )
    render(
      <RemoteSessionsSection
        workspaceId="ws-win"
        workspaceName="dsh-lab"
        onOpenSession={vi.fn()}
        onRefreshLocal={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: "Other nodes' sessions" }))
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
      return json(remoteList())
    })
    vi.stubGlobal('fetch', fetch)
    render(
      <RemoteSessionsSection
        workspaceId="ws-win"
        workspaceName="dsh-lab"
        onOpenSession={vi.fn()}
        onRefreshLocal={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: "Other nodes' sessions" }))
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

  it('shows failed loads with a retry and renders the truthful empty states', async () => {
    let attempts = 0
    const fetch = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) return json({ error: 'unavailable' }, 503)
      return json(remoteList({ sharedId: null }))
    })
    vi.stubGlobal('fetch', fetch)
    render(
      <RemoteSessionsSection
        workspaceId="ws-win"
        workspaceName="dsh-lab"
        onOpenSession={vi.fn()}
        onRefreshLocal={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: "Other nodes' sessions" }))
    await screen.findByText('unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText(/This workspace is not shared/)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
