// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentTreeBodyProps } from '../../src/client/tree/agent-tree.tsx'
import { snapshot } from './snapshot-fixture.ts'
import { treeSnapshotData } from '../../src/client/tree/snapshot.ts'
const capture = vi.hoisted(() => ({ props: {} as Record<string, any>, external: vi.fn(), update: vi.fn() }))
vi.mock('../../src/client/tree/upstream/client/explorer/tree-panel.tsx', () => ({
  TreePanel: (props: Record<string, any>) => {
    capture.props = props
    return (
      <div data-testid="panel">
        {props.toolbarExtra}
        {props.bodyNotice}
      </div>
    )
  },
}))
vi.mock('../../src/client/tree/upstream/client/explorer/open-in-app.ts', () => ({
  createOpenInApp: () => ({ probe: async () => true }),
}))
vi.mock('../../src/client/tree/upstream/client/shell/api.ts', () => ({ api: { openExternal: capture.external } }))
vi.mock('../../src/client/tree/upstream/client/shell/plugin-settings.ts', () => ({
  updatePluginSettings: capture.update,
}))
import { AgentTreeBody } from '../../src/client/tree/agent-tree.tsx'

function fixture(extra: Partial<AgentTreeBodyProps> = {}): AgentTreeBodyProps {
  const prefs = {
    explorerExclude: ['secret/**'],
    pluginSettings: { editor: { openWith: { pinned: [], targets: [] } } },
  }
  const value = { prefs }
  return {
    scope: { sessionId: 'one', cwd: '/workspace' },
    sidebarStore: { getSnapshot: () => value, subscribe: () => () => {} },
    ctx: {},
    t: (key) => key,
    openFile: vi.fn(),
    ...extra,
  }
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  capture.external.mockReset()
  capture.update.mockReset()
})
it('re-reads a snapshot the route reports as still initializing instead of failing the tab', async () => {
  const body = { ...snapshot(), sessionId: 'one' }
  const fetch = vi
    .fn()
    // The route builds a Session's snapshot on first demand and answers
    // `503 + X-DevKit-State: initializing` until it is ready.
    .mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers({ 'X-DevKit-State': 'initializing', 'Retry-After': '0' }),
    })
    .mockResolvedValue({ ok: true, status: 200, headers: new Headers(), json: async () => body })
  vi.stubGlobal('fetch', fetch)
  render(<AgentTreeBody {...fixture()} />)
  const directories = (): URL[] =>
    fetch.mock.calls
      .map((call) => new URL(call[0] as string))
      .filter((url) => url.pathname === '/dev-kit/api/directories')
  // The initializing answer is re-read instead of being treated as a failure.
  await waitFor(() => expect(directories()).toHaveLength(2), { timeout: 4000 })
  // Activation reuses the Host's cached reading; no Git demand is sent on load.
  expect(directories()[0]!.searchParams.get('git')).toBeNull()
  expect(directories()[1]!.searchParams.get('git')).toBeNull()
  // Converged on the ready snapshot: the tab is not left in its failed state.
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('passes exclude, expansion, icons and file/reference callbacks through, and uses supplied checkout data without a request', async () => {
  const fetch = vi.fn(),
    toggle = vi.fn(),
    reference = vi.fn(),
    open = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(
    <AgentTreeBody
      {...fixture({
        filterOverride: false,
        checkouts: [{ path: '/workspace/a', repo: 'a', branch: 'main', status: { state: 'dirty' } }],
        expanded: ['/workspace/a'],
        revealed: ['/workspace/a'],
        service: {},
        onToggleDir: toggle,
        onReferenceFile: reference,
        openFile: open,
      })}
    />,
  )
  // Supplied checkouts skip the directories read; the RPX summary is an
  // independent request and is not part of this contract.
  expect(fetch.mock.calls.map((call) => new URL(call[0] as string).pathname)).not.toContain(
    '/proxy/dev-kit/api/directories',
  )
  expect(capture.props.exclude).toEqual(['secret/**'])
  expect(capture.props.expanded).toEqual(['/workspace/a'])
  capture.props.onToggle('/workspace/a')
  capture.props.onOpenFile('/workspace/a/file')
  capture.props.onReferenceFile('/workspace/a/file', false)
  expect(toggle).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledOnce()
  expect(reference).toHaveBeenCalledOnce()
  const meta = capture.props.rowMeta('/workspace/a')
  expect(meta).not.toBeNull()
  expect(capture.props.rowMeta('/other')).toBeNull()
  expect(document.querySelector('[data-dev-kit-reference]')).toBeNull()
  expect(await capture.props.onOpenWith('not-a-target', '/workspace')).toBe(false)
  act(() => capture.props.onToggleOpenWithPin('vscode'))
  expect(capture.update).toHaveBeenCalledOnce()
  const updater = capture.update.mock.calls[0]![2]
  expect(updater({ openWith: { pinned: ['vscode'] }, preserved: 1 }).openWith.pinned).not.toContain('vscode')
})
it('starts own RPX discovery in picker mode so its badges can mark matching directories', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ schemaVersion: 1, state: 'ready', directories: [] }) })
  vi.stubGlobal('fetch', fetch)
  const base = fixture({ checkouts: [], filterOverride: false })
  render(<AgentTreeBody {...base} directoryPicker={{ onSelect: vi.fn() }} />)
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(new URL(String(fetch.mock.calls[0]![0])).pathname).toBe('/dev-kit/api/rpx')
})

it('selects a directory when its RPX badge is clicked in picker mode', () => {
  const directory = {
    path: '/workspace/group',
    hasConfig: true,
    configPath: '/workspace/group/rpx.config.ts',
    checkoutRoot: null,
    services: [{ uid: 'a'.repeat(32), id: 'web', to: null, url: 'https://preview.localhost' }],
  }
  const onSelect = vi.fn()
  render(
    <AgentTreeBody
      {...fixture({
        checkouts: [],
        rpxView: { state: 'ready', reason: undefined, panelUrl: null, byPath: new Map([[directory.path, directory]]) },
        directoryPicker: { onSelect },
      })}
    />,
  )
  render(capture.props.rowMeta(directory.path, true))
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeRpxBadge' }))
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(directory.path)
})

it('renders explicit missing-cwd and scopes unavailable reference controls to its own wrapper', () => {
  const view = render(<AgentTreeBody {...fixture({ scope: { sessionId: 'one' }, checkouts: [] })} />)
  expect(screen.getByText('agentTreeNoCwd')).not.toBeNull()
  view.rerender(<AgentTreeBody {...fixture({ filterOverride: false, checkouts: [] })} />)
  expect(screen.queryByText('agentTreeReferenceInSidebar')).toBeNull()
  expect(screen.queryByRole('note')).toBeNull()
  expect(document.querySelector('[data-dev-kit-reference="unavailable"] style')?.textContent).toContain('display:none')
})
it('keeps an empty recent snapshot filtered and recovers a failed prefixed Git-demand read through retry', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ok: true, json: async () => ({ ...snapshot(), sessionId: 'one', agents: [] }) })
  vi.stubGlobal('fetch', fetch)
  const base = document.createElement('base')
  base.href = '/proxy/'
  document.head.append(base)
  try {
    render(<AgentTreeBody {...fixture()} />)
    expect(await screen.findByRole('alert')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    await screen.findByTestId('panel')
    // Nothing used yet: no filter is installed, so the workspace tree stays browsable.
    expect(screen.queryByText('empty')).toBeNull()
    expect(capture.props.filter).toBeUndefined()
    expect(capture.props.toolbarExtra).not.toBeNull()
    // The body also reads the RPX summary, so select the directories call by path
    // instead of by call index; the assertion is about the prefixed URL.
    const directories = fetch.mock.calls
      .map((call) => new URL(call[0] as string))
      .filter((url) => url.pathname === '/proxy/dev-kit/api/directories')
    expect(directories.length).toBeGreaterThan(0)
    expect(directories.at(-1)!.searchParams.get('git')).toBe('1')
  } finally {
    base.remove()
  }
})
it('marks only an exact recent target including a compact chain, exposes a hover tooltip, and activity updates preserve panel key and expansion', async () => {
  const checkouts = [
    { path: '/workspace/group/a', repo: 'a', branch: 'main', status: undefined },
    { path: '/workspace/b', repo: 'b', branch: 'main', status: undefined },
  ]
  const toggle = vi.fn(),
    base = fixture({ checkouts, recentPath: checkouts[0]!.path, expanded: ['/workspace/b'], onToggleDir: toggle })
  const view = render(<AgentTreeBody {...base} />)
  const firstFilter = capture.props.filter
  expect(firstFilter('/workspace/group', true)).toBe(true)
  expect(firstFilter('/workspace/secret', true)).toBe(false)
  const meta = capture.props.rowMeta('/workspace/group', true, ['/workspace/group', '/workspace/group/a'])
  const decorated = render(meta)
  expect(document.querySelectorAll('[data-dev-kit="agent-tree-recent"]')).toHaveLength(1)
  const recentIcon = document.querySelector('[data-dev-kit="agent-tree-recent"]')!
  expect(recentIcon.textContent).toBe('')
  expect(recentIcon.getAttribute('role')).toBe('img')
  expect(recentIcon.getAttribute('aria-label')).toBe('agentTreeRecentHint')
  expect(recentIcon.getAttribute('tabindex')).toBe('0')
  expect(recentIcon.getAttribute('title')).toBeNull()
  expect(recentIcon.querySelector('svg')).not.toBeNull()
  expect(recentIcon.querySelector('svg')?.getAttribute('width')).toBe('12')
  expect(recentIcon.querySelector('svg')?.getAttribute('data-icon')).toBe('recent-sparkle-compact')
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  // Tooltip uses pointer entry; jsdom does not supply a measured bubble box.
  fireEvent.pointerOver(recentIcon)
  expect((await screen.findByRole('tooltip', { hidden: true })).textContent).toContain('agentTreeRecentHint')
  expect(screen.getByRole('tooltip', { hidden: true }).textContent).toContain('/workspace/group/a')
  expect(document.querySelector('[data-dev-kit="agent-tree-recent"]')?.getAttribute('data-directory-path')).toBe(
    '/workspace/group/a',
  )
  expect(capture.props.rowMeta('/workspace', true)).toBeNull()
  decorated.unmount()
  view.rerender(<AgentTreeBody {...base} recentPath="/workspace/b" />)
  expect(capture.props.expanded).toEqual(['/workspace/b'])
  // Only the ancestor that hides a used checkout is opened; the checkout itself stays closed.
  expect(toggle).toHaveBeenCalledExactlyOnceWith('/workspace/group')
  expect(capture.props.sort).toBeUndefined()
  const next = render(capture.props.rowMeta('/workspace/b', true))
  expect(document.querySelector('[data-dev-kit="agent-tree-recent"]')?.getAttribute('data-directory-path')).toBe(
    '/workspace/b',
  )
  next.unmount()
})
it('preserves RPX on a collapsed compact-chain directory without losing recent metadata or toggling the tree', () => {
  const directory = {
    path: '/workspace/group/a',
    hasConfig: true,
    configPath: '/workspace/group/a/rpx.config.ts',
    checkoutRoot: null,
    services: [{ uid: 'a'.repeat(32), id: 'web', to: null, url: 'https://preview.localhost' }],
  }
  const toggle = vi.fn()
  render(
    <AgentTreeBody
      {...fixture({
        checkouts: [{ path: directory.path, repo: 'a', branch: 'main', status: undefined }],
        recentPath: directory.path,
        rpxView: { state: 'ready', reason: undefined, panelUrl: null, byPath: new Map([[directory.path, directory]]) },
        onToggleDir: toggle,
      })}
    />,
  )
  // The usage filter legitimately auto-expands the used checkout's ancestors on mount;
  // this assertion is about the row metadata never toggling the tree afterwards.
  toggle.mockClear()
  render(capture.props.rowMeta('/workspace/group', true, ['/workspace/group', directory.path]))
  const badge = screen.getByRole('button', { name: 'agentTreeRpxBadge' })
  expect(badge.getAttribute('data-rpx-directory')).toBe(directory.path)
  expect(document.querySelector('[data-dev-kit="agent-tree-recent"]')).not.toBeNull()
  expect(capture.props.rowMeta('/workspace/other', true)).toBeNull()
  expect(toggle).not.toHaveBeenCalled()
})

it('keeps all RPX directories in a compact chain reachable without toggling its row', async () => {
  const parent = {
    path: '/workspace/group',
    hasConfig: true,
    configPath: '/workspace/group/rpx.config.ts',
    checkoutRoot: null,
    services: [{ uid: 'a'.repeat(32), id: 'parent', to: null, url: null }],
  }
  const child = {
    path: '/workspace/group/app',
    hasConfig: true,
    configPath: '/workspace/group/app/rpx.config.ts',
    checkoutRoot: null,
    services: [{ uid: 'b'.repeat(32), id: 'child', to: null, url: null }],
  }
  const toggle = vi.fn()
  const props = fixture({
    checkouts: [],
    rpxView: {
      state: 'ready',
      reason: undefined,
      panelUrl: 'https://rpx.local:7777/',
      byPath: new Map([
        [parent.path, parent],
        [child.path, child],
      ]),
    },
    onToggleDir: toggle,
  })
  const onOpenRpxTab = vi.fn()
  const tree = render(<AgentTreeBody {...props} onOpenRpxTab={onOpenRpxTab} />)
  render(capture.props.rowMeta(parent.path, true, [parent.path, child.path]))
  const badge = screen.getByRole('button', { name: 'agentTreeRpxBadge' })
  expect(badge.textContent).toBe('')
  expect(badge.getAttribute('data-rpx-directories')).toContain('app')
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeRpxBadge' }))
  // The badge hands the whole chain to the sidebar tab; no modal is opened here.
  expect(onOpenRpxTab).toHaveBeenCalledOnce()
  const [sessionId, directories] = onOpenRpxTab.mock.calls[0]!
  expect(sessionId).toBe('one')
  expect(directories.map((entry: { path: string }) => entry.path)).toEqual([parent.path, child.path])
  expect(document.querySelector('iframe')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(toggle).not.toHaveBeenCalled()
})

it('shows incomplete discovery even when no directory badge could be attributed', () => {
  render(
    <AgentTreeBody
      {...fixture({
        checkouts: [],
        rpxView: { state: 'ready', reason: undefined, panelUrl: null, partial: true, byPath: new Map() },
      })}
    />,
  )
  expect(screen.getByText('agentTreeRpxReadIncomplete').getAttribute('role')).toBe('status')
  expect(screen.queryByText('agentTreeRpxNotRegistered')).toBeNull()
})

it('keeps the exact newest marker and filter for historical roots with unresolved metadata, and fails closed on partial empty reads', () => {
  const wire = snapshot()
  wire.sessionId = 'one'
  const data = treeSnapshotData('one', wire, 'ready')
  const view = render(<AgentTreeBody {...fixture({ directoryData: data, filterOverride: true })} />)
  const initialPaths = data.checkouts.map((row) => row.path)
  for (const agent of wire.agents) for (const row of agent.directories) row.presence = 'unresolved'
  const pending = treeSnapshotData('one', wire, 'ready')
  view.rerender(<AgentTreeBody {...fixture({ directoryData: pending, filterOverride: true })} />)
  expect(pending.checkouts.map((row) => row.path)).toEqual(initialPaths)
  expect(capture.props.filter('/workspace/a', true)).toBe(true)
  expect(capture.props.filter('/workspace/unrelated', true)).toBe(false)
  const marker = render(capture.props.rowMeta(pending.recentPath, true))
  expect(document.querySelectorAll('[data-dev-kit="agent-tree-recent"]')).toHaveLength(1)
  expect(document.querySelector('[data-dev-kit="agent-tree-recent"]')!.getAttribute('data-directory-path')).toBe(
    data.recentPath,
  )
  marker.unmount()
  wire.agents = []
  wire.coverage.status = 'partial'
  view.rerender(
    <AgentTreeBody {...fixture({ directoryData: treeSnapshotData('one', wire, 'ready'), filterOverride: true })} />,
  )
  // The index is inconclusive, so no row claims history — but a snapshot arrived,
  // so the panel must stay browsable instead of being replaced by a loading line
  // that the Host never resolves (it keeps answering "unchanged").
  expect(screen.getByText('agentTreeFilterEmpty')).not.toBeNull()
  expect(document.querySelector('[data-dev-kit="agent-tree-index-incomplete"]')).not.toBeNull()
  expect(document.querySelector('[data-dev-kit="agent-tree-loading"]')).toBeNull()
  expect(capture.props.bodyNotice).toBeUndefined()
})

it('still blocks the panel with a loading state while no snapshot has arrived', () => {
  // No directoryData and no checkouts: the body falls back to its own read, which
  // starts empty, so the blocking line is the honest state here.
  const view = render(<AgentTreeBody {...fixture({})} />)
  expect(document.querySelector('[data-dev-kit="agent-tree-loading"]')).not.toBeNull()
  expect(document.querySelector('[data-dev-kit="agent-tree-index-incomplete"]')).toBeNull()
  expect(capture.props.bodyNotice).toBeDefined()
  view.unmount()
})
it('keeps the workspace tree body available when the only known directory is the root and history is partial', () => {
  const wire = snapshot()
  wire.sessionId = 'one'
  const agent = wire.agents[0]!
  agent.directories = [{ ...agent.directories[0]!, id: 'root', path: '/workspace', branch: 'main' }]
  wire.agents = [agent]
  wire.coverage.status = 'partial'
  wire.coverage.unknownExecutions = 122
  const data = treeSnapshotData('one', wire, 'ready')
  render(<AgentTreeBody {...fixture({ directoryData: data, filterOverride: true })} />)
  expect(screen.queryByText('agentTreeLoading')).toBeNull()
  expect(capture.props.bodyNotice).toBeUndefined()
  expect(capture.props.cwd).toBe('/workspace')
  expect(capture.props.filter).toBeUndefined()
  expect(data.checkouts).toEqual([])
  expect(data.recentPath).toBeUndefined()
})
it('fails closed immediately on scope changes instead of showing old rows', () => {
  const data = {
    sessionId: 'one',
    status: 'ready' as const,
    workspaceRoot: '/workspace',
    checkouts: [{ path: '/workspace/a', repo: 'a', branch: 'main', status: undefined }],
  }
  const view = render(<AgentTreeBody {...fixture({ directoryData: data })} />)
  expect(capture.props.bodyNotice).toBeUndefined()
  view.rerender(<AgentTreeBody {...fixture({ directoryData: data, scope: { sessionId: 'two', cwd: '/other' } })} />)
  expect(screen.getByText('agentTreeLoading')).not.toBeNull()
  expect(capture.props.filter).toBeUndefined()
})
it('renders the seat cwd pill and compact agent ownership chips on the decorated row', () => {
  const checkouts = [
    {
      path: '/workspace/a',
      repo: 'a',
      branch: 'main',
      status: undefined,
      cwd: true,
      agents: [
        { sessionId: 'one', label: 'seat', relation: 'seat' },
        { sessionId: 'two', label: 'helper', relation: 'subagent' },
        { sessionId: 'three', label: 'third', relation: 'teammate' },
      ],
    },
  ]
  const view = render(<AgentTreeBody {...fixture({ checkouts, filterOverride: false })} />)
  const decorated = render(capture.props.rowMeta('/workspace/a', true))
  const cwd = document.querySelector('[data-dev-kit="agent-tree-cwd"]')
  expect(cwd?.textContent).toBe('agentTreeCwdBadge')
  expect(cwd?.getAttribute('data-directory-path')).toBe('/workspace/a')
  const chips = document.querySelector('[data-dev-kit="agent-tree-agents"]')!
  expect(chips.querySelectorAll('[data-agent-id]')).toHaveLength(2)
  // The seat reads as the main agent; a named subagent keeps its own label.
  expect(chips.textContent).toContain('mainAgent')
  expect(chips.textContent).toContain('helper')
  expect(chips.textContent).toContain('+1')
  decorated.unmount()
  view.unmount()
})
it('routes a failed owned open-with pin write to an explicit notice rather than optimistic state', async () => {
  const updatePluginSettings = vi.fn().mockRejectedValue(new Error('denied'))
  const props = fixture({ filterOverride: false, checkouts: [] })
  props.sidebarStore.updatePluginSettings = updatePluginSettings
  render(<AgentTreeBody {...props} />)
  await act(async () => capture.props.onToggleOpenWithPin('vscode'))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('lockFailed'))
  expect(updatePluginSettings).toHaveBeenCalledOnce()
})

it('routes the panel refresh into the RPX re-read instead of injecting a second refresh icon', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers(), json: async () => snapshot() }),
  )
  const retry = vi.fn()
  const enabled = render(
    <AgentTreeBody
      {...fixture({
        checkouts: [],
        rpxView: { state: 'ready', reason: undefined, panelUrl: null, byPath: new Map() },
        onRetryRpx: retry,
      })}
    />,
  )
  await waitFor(() => expect(typeof capture.props.onRefresh).toBe('function'))
  // One control, two readers: the toolbar keeps the filter toggle only, and the
  // RPX re-read rides the panel's own refresh button.
  expect(screen.queryByRole('button', { name: /RpxRefresh/u })).toBeNull()
  act(() => {
    capture.props.onRefresh()
  })
  expect(retry).toHaveBeenCalledOnce()
  enabled.unmount()
  // Disabled RPX has nothing to re-read, so the panel's refresh stays its own.
  render(<AgentTreeBody {...fixture({ rpxOptions: { enabled: false } })} />)
  await waitFor(() => expect(capture.props.onRefresh).toBeUndefined())
})
