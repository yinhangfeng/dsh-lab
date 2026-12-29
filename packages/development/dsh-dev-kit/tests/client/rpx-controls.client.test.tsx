// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ViewConfig } from '../../src/client/settings.tsx'

const captured = vi.hoisted(() => ({ modal: {} as Record<string, any>, chain: ['/workspace/app'] }))
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Modal: (props: Record<string, any>) => {
    captured.modal = props
    return !props.open ? null : (
      <div role="dialog" aria-label={props.title} className={props.className}>
        <div className={props.contentClassName}>
          <div>
            <h2>{props.title}</h2>
            <button aria-label={props.closeLabel} onClick={props.onClose} />
          </div>
          <div>{props.children}</div>
          <div>{props.footer}</div>
        </div>
      </div>
    )
  },
  Tooltip: (props: Record<string, any>) => <span data-tooltip={props.label}>{props.children}</span>,
  Button: ({ variant, size, ...props }: Record<string, any>) => <button {...props} />,
  Menu: (props: Record<string, any>) => (
    <div>
      {props.anchor}
      {props.open ? (
        <div role="menu">
          {props.items.map((item: any) => (
            <button key={item.id} role="menuitem" onClick={() => props.onSelect(item.id)}>
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  ),
  IconClockOutlineRegular: () => <svg />,
  IconRefreshOutlineRegular: () => <svg />,
  IconChevronDownOutlineRegular: (props: Record<string, any>) => <svg className={props.className} />,
  IconFolderOpenOutlineRegular: () => <svg />,
}))
vi.mock('../../src/client/tree/upstream/client/explorer/tree-panel.tsx', () => ({
  TreePanel: (props: Record<string, any>) => <div>{props.rowMeta(captured.chain[0], true, captured.chain)}</div>,
}))
vi.mock('../../src/client/tree/upstream/client/explorer/open-in-app.ts', () => ({
  createOpenInApp: () => ({ probe: async () => true }),
}))
vi.mock('../../src/client/tree/filter-pref.ts', () => ({
  useTreeFilterEnabled: () => false,
  setTreeFilterEnabled: vi.fn(),
}))
import * as controlsApi from '../../src/client/tree/rpx-controls.tsx'
import { RpxBadge, RpxPanel, rpxScopeKey, useRpxAppearance, useRpxView } from '../../src/client/tree/rpx-controls.tsx'
import { AgentTreeBody } from '../../src/client/tree/agent-tree.tsx'
import type { AgentTreeView } from '../../src/client/tree/index.ts'
import type { ClientSnapshot } from '../../src/client/directory-types.ts'
import { snapshot as fixture } from './snapshot-fixture.ts'
import { indexRpxSummary, type RpxDirectoryView, type RpxView } from '../../src/client/tree/rpx-summary.ts'
import { requestRpxShortcut, selectRpxProject } from '../../src/client/tree/rpx-target.ts'

const UID = 'a'.repeat(32)
const directory: RpxDirectoryView = {
  path: '/workspace/app',
  configPath: '/workspace/app/rpx.config.ts',
  checkoutRoot: '/workspace/app',
  hasConfig: true,
  services: [{ uid: UID, id: 'web', to: null, url: 'https://preview.localhost', kind: 'managed' }],
}
const t = (key: any) => key
const panelUrl = 'https://management.example:8443/console?unused=1#overview'
const frame = () => screen.getByTitle('agentTreeRpxFrameTitle') as HTMLIFrameElement
const summary = (directories: RpxDirectoryView[] = [directory]) => ({
  schemaVersion: 1,
  state: 'ready',
  panelUrl,
  directories,
})
const dialogProps = { directory, state: 'ready' as const, panelUrl, t, onClose: vi.fn() }
function directorySnapshot(sessionId: string): ClientSnapshot {
  const value = fixture('one') as unknown as ClientSnapshot
  value.sessionId = sessionId
  value.agents[0]!.sessionId = sessionId
  return value
}
/**
 * The panel reads its own summary and the shared picker reads directories; one
 * stub answers both routes so a case can choose the RPX directories it sees.
 */
function serveSummary(directories: RpxDirectoryView[] = [directory], overrides: Record<string, unknown> = {}) {
  const fetch = vi.fn((input: RequestInfo | URL): Promise<unknown> => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/dev-kit/api/directories'))
      return Promise.resolve(
        new Response(JSON.stringify(directorySnapshot(url.searchParams.get('sessionId') ?? 'one'))),
      )
    return Promise.resolve({ ok: true, json: async () => ({ ...summary(directories), ...overrides }) })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
let pickerProps: React.ComponentProps<typeof AgentTreeView> | undefined
/** A contract fake for the picker's tree; the real tree stack has its own DOM suite. */
function PickerTree(props: React.ComponentProps<typeof AgentTreeView>) {
  pickerProps = props
  return (
    <div>
      {props.data.status === 'ready' ? (
        <>
          <button onClick={() => props.directoryPicker?.onSelect('/workspace/app')}>pick app</button>
          <button onClick={() => props.directoryPicker?.onSelect('/workspace/other')}>pick other</button>
          <button onClick={() => props.directoryPicker?.onSelect('/workspace/plain')}>pick plain</button>
          <button onClick={() => props.directoryPicker?.onSelect('/workspace/registry-only')}>
            pick registry-only
          </button>
          <button onClick={() => props.directoryPicker?.onSelect('/workspace/empty')}>pick empty</button>
        </>
      ) : (
        <div role="status">tree {props.data.status}</div>
      )}
      <span data-testid="picked-path">{props.directoryPicker?.selectedPath}</span>
    </div>
  )
}
async function renderPanel(props: Record<string, unknown> = {}) {
  const view = render(<RpxPanel sessionId="one" t={t} TreeView={PickerTree} {...props} />)
  await waitFor(() => expect(screen.queryByTitle('agentTreeRpxFrameTitle')).not.toBeNull())
  return view
}
const switchTrigger = (path = '/workspace/app') => screen.getByRole('button', { name: `agentTreeRpxSwitch: ${path}` })
async function openSwitcher(path = '/workspace/app') {
  fireEvent.click(switchTrigger(path))
  await waitFor(() => expect(pickerProps?.data.status).toBe('ready'))
}
const prefs = { explorerExclude: [], pluginSettings: {} }
const sidebarStore = { getSnapshot: () => ({ prefs }), subscribe: () => () => {} }
const treeProps = {
  scope: { sessionId: 'one', cwd: '/workspace' },
  ctx: {},
  t,
  sidebarStore,
  openFile: vi.fn(),
  directoryData: { sessionId: 'one', status: 'ready' as const, workspaceRoot: '/workspace', checkouts: [] },
}

function configForm(value: ViewConfig): ConfigForm<ViewConfig> {
  const snapshot: ConfigFormSnapshot<ViewConfig> = {
    status: 'ready',
    value,
    writable: true,
    base: {},
    user: {},
    revision: 1,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: vi.fn(async () => true),
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
  }
}

function publicAppearance() {
  let themeSnapshot = { preference: 'light', active: { colorScheme: 'light' as 'light' | 'dark' } }
  let localeSnapshot = { active: 'en' }
  const themeListeners = new Set<() => void>()
  const localeListeners = new Set<() => void>()
  return {
    ctx: {
      // Cordis scopes expose services through get(); the tab scope in better-sidebar
      // throws on direct property access for a service it did not inject.
      get: (name: string) => (name === 'theme' ? { getTheme: () => themeSnapshot } : undefined),
      locale: {
        getSnapshot: () => localeSnapshot,
        subscribe: (listener: () => void) => {
          localeListeners.add(listener)
          return () => {
            localeListeners.delete(listener)
          }
        },
      },
      on: (name: string, listener: () => void) => {
        expect(name).toBe('theme/change')
        themeListeners.add(listener)
        return () => {
          themeListeners.delete(listener)
        }
      },
    },
    setTheme: (preference: string, colorScheme: 'light' | 'dark') => {
      themeSnapshot = { preference, active: { colorScheme } }
      themeListeners.forEach((listener) => listener())
    },
    setLocale: (active: string) => {
      localeSnapshot = { active }
      localeListeners.forEach((listener) => listener())
    },
    themeListeners,
    localeListeners,
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  captured.chain = ['/workspace/app']
})

it('preserves the immutable outlined glyph and compact button, with registration-only Tooltip details', () => {
  const onOpen = vi.fn(),
    parent = vi.fn()
  render(
    <details>
      <summary onClick={parent}>
        <RpxBadge directory={directory} t={t} onOpen={onOpen} />
      </summary>
    </details>,
  )
  const badge = screen.getByRole('button', { name: 'agentTreeRpxBadge' })
  expect(badge.textContent).toBe('')
  expect(badge.hasAttribute('title')).toBe(false)
  expect(badge.hasAttribute('data-rpx-running')).toBe(false)
  const wordmark = badge.querySelector('[data-rpx-glyph="wordmark"]')!
  expect(wordmark.getAttribute('viewBox')).toBe('0 3 44 14')
  expect(wordmark.getAttribute('width')).toBe('22')
  expect(wordmark.getAttribute('height')).toBe('7')
  expect(wordmark.querySelectorAll('path')).toHaveLength(3)
  expect(wordmark.querySelector('text')).toBeNull()
  expect(document.querySelector('[data-tooltip]')?.getAttribute('data-tooltip')).toBe(
    '/workspace/app\n1 agentTreeRpxServicesUnit',
  )
  fireEvent.keyDown(badge, { key: 'ArrowDown' })
  fireEvent.click(badge)
  expect(onOpen).toHaveBeenCalledOnce()
  expect(parent).not.toHaveBeenCalled()
  expect(document.querySelector('details')?.open).toBe(false)
})

it('renders a real iframe with correct path encoding, actual management origin and safe browser attributes', async () => {
  const path = '/工作 空间/app &/分支#片段'
  const special = { ...directory, path, configPath: `${path}/rpx.config.ts`, hasConfig: false }
  serveSummary([special])
  await renderPanel()
  const url = new URL(frame().src)
  expect(url.origin).toBe('https://management.example:8443')
  expect(url.pathname).toBe('/config')
  expect(url.searchParams.get('path')).toBe(special.configPath)
  expect(url.searchParams.get('embed')).toBe('1')
  expect(url.searchParams.get('theme')).toBe('system')
  expect(url.searchParams.get('lang')).toBe('en')
  expect(url.searchParams.has('unused')).toBe(false)
  expect(url.hash).toBe('')
  expect(frame().src).toContain('%E5%B7%A5%E4%BD%9C+')
  expect(frame().src).toContain('%26')
  expect(frame().src).toContain('%23')
  expect(frame().getAttribute('sandbox')).toBe(
    'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
  )
  expect(frame().getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  expect(document.querySelector('ul')).toBeNull()
  expect(document.querySelector('[data-rpx-action]')).toBeNull()
  // The shared trigger shows the whole path, never a shortened basename or a second list.
  const trigger = screen.getByRole('button', { name: `agentTreeRpxSwitch: ${path}` })
  expect(trigger.querySelector('span')?.textContent).toBe(path)
})

it('keeps the subdued console link and the new-window link in the panel header, without a dialog', async () => {
  serveSummary()
  await renderPanel()
  const consoleLink = screen.getByRole('link', { name: 'agentTreeRpxPanel' })
  expect(consoleLink.getAttribute('href')).toBe(panelUrl)
  expect(consoleLink.getAttribute('rel')).toBe('noopener noreferrer')
  const windowLink = screen.getByRole('link', { name: 'agentTreeRpxOpenWindow' })
  expect(windowLink.getAttribute('href')).toBe(frame().src)
  expect(windowLink.getAttribute('target')).toBe('_blank')
  // No modal chrome: the panel is content in a sidebar tab.
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByLabelText('close')).toBeNull()
})

it('keeps refresh, new-window and console on one right-aligned action row', async () => {
  serveSummary()
  await renderPanel()
  const row = document.querySelector('[data-dev-kit="directory-switcher"]') as HTMLElement
  const toolbar = row.querySelector('[role="toolbar"]') as HTMLElement
  // The row holds exactly two children: the shared directory trigger and these actions.
  expect(toolbar.children).toHaveLength(2)
  const actions = toolbar.children[1] as HTMLElement
  expect([...actions.querySelectorAll('button,a')].map((node) => node.textContent)).toEqual([
    'agentTreeRpxRefresh',
    'agentTreeRpxOpenWindow',
    'agentTreeRpxPanel',
  ])
})

it('re-reads the summary and remounts the page on refresh', async () => {
  const fetch = serveSummary()
  await renderPanel()
  const first = frame()
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeRpxRefresh' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(document.querySelector('iframe')).not.toBe(first))
  expect(first.isConnected).toBe(false)
})

it('only treats onLoad as presentation, never as TLS/HTTP success', async () => {
  const fetch = serveSummary()
  await renderPanel()
  expect(screen.getByRole('status').textContent).toBe('agentTreeRpxFrameLoading')
  fireEvent.error(frame())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('link', { name: 'agentTreeRpxOpenWindow' })).not.toBeNull()
  fireEvent.load(frame())
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.getByRole('link', { name: 'agentTreeRpxOpenWindow' })).not.toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('shows the current project path on the shared switcher, even for a single project', async () => {
  serveSummary()
  await renderPanel()
  const trigger = switchTrigger()
  expect(trigger.textContent).toBe('/workspace/app')
  await openSwitcher()
  expect(screen.getByRole('dialog', { name: 'agentTreeRpxSwitch' })).toBeDefined()
  // The picker reads the Session's workspace tree, not a second RPX-specific list.
  expect(pickerProps?.scope).toEqual({ sessionId: 'one', cwd: '/workspace' })
})

it('switches between every project of the session and destroys the previous frame', async () => {
  const second = { ...directory, path: '/workspace/other', configPath: '/workspace/other/rpx.config.ts' }
  serveSummary([directory, second])
  const view = await renderPanel({ sessionId: 'project-switcher' })
  const first = frame()
  expect(new URL(first.src).searchParams.get('path')).toBe(directory.configPath)
  await openSwitcher()
  fireEvent.click(screen.getByRole('button', { name: 'pick other' }))
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeRpxSwitch' }))
  await waitFor(() => expect(new URL(frame().src).searchParams.get('path')).toBe(second.configPath))
  expect(first.isConnected).toBe(false)
  view.unmount()
  expect(document.querySelector('iframe')).toBeNull()
})

it('refuses a directory without rpx.config.ts instead of loading another project', async () => {
  serveSummary()
  await renderPanel()
  const before = frame().src
  await openSwitcher()
  fireEvent.click(screen.getByRole('button', { name: 'pick plain' }))
  expect(screen.getByRole('alert').textContent).toBe('agentTreeRpxNotConfigured')
  expect(screen.getByTestId('picked-path').textContent).toBe('')
  expect((screen.getByRole('button', { name: 'agentTreeRpxSwitch' }) as HTMLButtonElement).disabled).toBe(true)
  expect(frame().src).toBe(before)
})

it('passes the DevKit RPX settings to the shared picker and honors rpx.enabled', async () => {
  serveSummary()
  const value = {
    workspaceOnly: false,
    gitStatus: false,
    agentMarkers: false,
    rpx: { enabled: true, stateDirectory: '/state' },
  }
  const config = configForm({
    workspaceOnly: false,
    gitStatus: false,
    agentMarkers: false,
    rpx: { enabled: true, stateDirectory: '/state' },
  })
  await renderPanel({ config })
  await openSwitcher()
  expect(pickerProps?.rpxOptions).toEqual({ enabled: true, stateDirectory: '/state' })
})

it('disables the panel when the DevKit config form turns RPX off', async () => {
  serveSummary()
  const config = configForm({ rpx: { enabled: false } })
  render(<RpxPanel sessionId="one" t={t} TreeView={PickerTree} config={config} />)
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('agentTreeRpxDisabled'))
})

it('accepts a registry-only directory the Host reports with a config candidate', async () => {
  const registryOnly = {
    ...directory,
    path: '/workspace/registry-only',
    configPath: '/workspace/registry-only/rpx.config.ts',
    hasConfig: false,
    services: [{ uid: 'b'.repeat(32), id: 'legacy', to: null, url: null, kind: 'static' as const }],
  }
  serveSummary([directory, registryOnly])
  await renderPanel()
  await openSwitcher()
  fireEvent.click(screen.getByRole('button', { name: 'pick registry-only' }))
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeRpxSwitch' }))
  await waitFor(() => expect(new URL(frame().src).searchParams.get('path')).toBe(registryOnly.configPath))
})

it('refuses a directory with neither an RPX config nor a registered service', async () => {
  const empty = {
    ...directory,
    path: '/workspace/empty',
    configPath: '/workspace/empty/rpx.config.ts',
    hasConfig: false,
    services: [],
  }
  serveSummary([directory, empty])
  await renderPanel()
  await openSwitcher()
  fireEvent.click(screen.getByRole('button', { name: 'pick empty' }))
  expect(screen.getByRole('alert').textContent).toBe('agentTreeRpxNotConfigured')
  expect(screen.getByTestId('picked-path').textContent).toBe('')
  expect((screen.getByRole('button', { name: 'agentTreeRpxSwitch' }) as HTMLButtonElement).disabled).toBe(true)
})

it('revalidates the summary to open a newly configured target in an already visible panel', async () => {
  const sessionId = 'mounted-shortcut'
  const newProject = { ...directory, path: '/workspace/new', configPath: '/workspace/new/rpx.config.ts' }
  const fetch = serveSummary()
  await renderPanel({ sessionId })
  const previous = frame()
  const fresh = Promise.withResolvers<{ ok: boolean; json: () => Promise<unknown> }>()
  fetch.mockReturnValueOnce(fresh.promise)
  act(() => requestRpxShortcut(sessionId, newProject.configPath))
  expect(previous.isConnected).toBe(false)
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  await act(async () => fresh.resolve({ ok: true, json: async () => summary([directory, newProject]) }))
  expect(new URL(frame().src).searchParams.get('path')).toBe(newProject.configPath)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('does not substitute another project when the shortcut target disappears before panel load', async () => {
  const sessionId = 'missing-shortcut-target'
  requestRpxShortcut(sessionId, '/workspace/missing/rpx.config.ts')
  serveSummary()
  render(<RpxPanel sessionId={sessionId} t={t} TreeView={PickerTree} />)
  // The requested project is gone, so the trigger keeps its neutral label instead of
  // naming a directory the page never loaded.
  const trigger = await screen.findByRole('button', { name: 'agentTreeRpxSwitch' })
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  expect(screen.getByRole('status').textContent).toBe('agentTreeRpxConfigPathUnavailable')
  fireEvent.click(trigger)
  await waitFor(() => expect(pickerProps?.data.status).toBe('ready'))
  fireEvent.click(screen.getByRole('button', { name: 'pick app' }))
  const dialog = screen.getByRole('dialog', { name: 'agentTreeRpxSwitch' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'agentTreeRpxSwitch' }))
  await waitFor(() => expect(new URL(frame().src).searchParams.get('path')).toBe(directory.configPath))
})

it('falls back on ordinary opens, including after a strict shortcut visit has ended', async () => {
  const sessionId = 'ordinary-fallback'
  const missing = '/workspace/missing/rpx.config.ts'
  selectRpxProject(sessionId, missing)
  serveSummary()
  const view = await renderPanel({ sessionId })
  expect(new URL(frame().src).searchParams.get('path')).toBe(directory.configPath)
  act(() => requestRpxShortcut(sessionId, missing))
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('agentTreeRpxConfigPathUnavailable'))
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  view.unmount()
  await renderPanel({ sessionId })
  expect(new URL(frame().src).searchParams.get('path')).toBe(directory.configPath)
})

it('destroys the frame when RPX is disabled, the management URL is unsafe or no config path is verified', async () => {
  serveSummary([directory], { panelUrl: 'https://user:password@host' })
  const view = render(<RpxPanel sessionId="one" t={t} />)
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('agentTreeRpxPanelUnavailable'))
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  view.unmount()

  serveSummary([{ ...directory, configPath: null }])
  const second = render(<RpxPanel sessionId="one" t={t} />)
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('agentTreeRpxConfigPathUnavailable'))
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  second.unmount()

  serveSummary()
  const third = render(<RpxPanel sessionId="one" t={t} options={{ enabled: false }} />)
  expect(screen.queryByTitle('agentTreeRpxFrameTitle')).toBeNull()
  expect(screen.getByRole('status').textContent).toBe('agentTreeRpxDisabled')
  third.unmount()
})

it('gets theme and locale from their public services and remounts the frame on switches', async () => {
  const source = publicAppearance()
  serveSummary()
  const view = render(<RpxPanel sessionId="one" ctx={source.ctx} t={t} />)
  await waitFor(() => expect(screen.queryByTitle('agentTreeRpxFrameTitle')).not.toBeNull())
  expect(new URL(frame().src).searchParams.get('theme')).toBe('light')
  const old = frame()
  act(() => source.setTheme('dark', 'dark'))
  await waitFor(() => expect(new URL(frame().src).searchParams.get('theme')).toBe('dark'))
  expect(old.isConnected).toBe(false)
  view.unmount()
  expect(source.themeListeners.size).toBe(0)
  expect(source.localeListeners.size).toBe(0)
})

it('uses only the owned container computed color-scheme when the public theme service is absent', async () => {
  serveSummary()
  function Host() {
    const appearance = useRpxAppearance(undefined)
    return (
      <div data-testid="local-theme" style={{ colorScheme: 'dark' }}>
        <RpxPanel sessionId="one" t={t} ctx={undefined} />
        <span data-testid="theme">{appearance.theme}</span>
      </div>
    )
  }
  const view = render(<Host />)
  await waitFor(() => expect(screen.queryByTitle('agentTreeRpxFrameTitle')).not.toBeNull())
  expect(new URL(frame().src).searchParams.get('theme')).toBe('system')
  view.unmount()
})

it('does not fetch while hidden and aborts pending summary reads on hide and unmount', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => summary() })
  vi.stubGlobal('fetch', fetch)
  const hook = renderHook(({ visible }) => useRpxView('one', visible), { initialProps: { visible: false } })
  expect(fetch).not.toHaveBeenCalled()
  hook.rerender({ visible: true })
  await waitFor(() => expect(hook.result.current.byPath.has(directory.path)).toBe(true))
  const firstSignal = fetch.mock.calls[0]![1].signal as AbortSignal
  hook.rerender({ visible: false })
  expect(firstSignal.aborted).toBe(true)
  expect(hook.result.current.byPath.size).toBe(0)
  hook.rerender({ visible: true })
  expect(hook.result.current.byPath.size).toBe(0)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  hook.unmount()
  expect((fetch.mock.calls[1]![1].signal as AbortSignal).aborted).toBe(true)
})

it('reads only once with no poll or legacy state/config/action APIs, and re-reads only on explicit retry', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => summary() })
  vi.stubGlobal('fetch', fetch)
  const hook = renderHook(({ attempt }) => useRpxView('one', true, undefined, attempt), {
    initialProps: { attempt: 0 },
  })
  await act(async () => {})
  act(() => vi.advanceTimersByTime(20000))
  expect(fetch).toHaveBeenCalledOnce()
  expect(new URL(fetch.mock.calls[0]![0]).pathname).toBe('/dev-kit/api/rpx')
  hook.rerender({ attempt: 1 })
  expect(hook.result.current.byPath.size).toBe(0)
  await act(async () => {})
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const removed of ['useRpxRuntime', 'useRpxConfig', 'rpxRows']) expect(controlsApi).not.toHaveProperty(removed)
})

it('never paints late prior-Session/options results and resets on disable/re-enable', async () => {
  let finish!: (response: unknown) => void
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    .mockResolvedValue({ ok: true, json: async () => summary([]) })
  vi.stubGlobal('fetch', fetch)
  const hook = renderHook(
    ({ sessionId, stateDirectory, enabled }) => useRpxView(sessionId, true, { stateDirectory, enabled }),
    { initialProps: { sessionId: 'one', stateDirectory: '/state/one', enabled: true } },
  )
  const signal = fetch.mock.calls[0]![1].signal as AbortSignal
  hook.rerender({ sessionId: 'two', stateDirectory: '/state/two', enabled: true })
  expect(signal.aborted).toBe(true)
  await act(async () => finish({ ok: true, json: async () => summary() }))
  expect(hook.result.current.byPath.size).toBe(0)
  expect(hook.result.current.scopeKey).toBe(rpxScopeKey('two', { stateDirectory: '/state/two' }))
  const nextSignal = fetch.mock.calls[1]![1].signal as AbortSignal
  hook.rerender({ sessionId: 'two', stateDirectory: '/state/two', enabled: false })
  expect(nextSignal.aborted).toBe(true)
  expect(hook.result.current.state).toBe('disabled')
  hook.rerender({ sessionId: 'two', stateDirectory: '/state/two', enabled: true })
  expect(hook.result.current.byPath.size).toBe(0)
  await act(async () => {})
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(fetch.mock.calls.every(([url]) => new URL(url).pathname === '/dev-kit/api/rpx')).toBe(true)
})

it('drops the frame and reloads the summary when the panel is hidden or the Session changes', async () => {
  const fetch = serveSummary()
  const view = await renderPanel()
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  view.rerender(<RpxPanel sessionId="one" t={t} visible={false} />)
  expect(document.querySelector('iframe')).toBeNull()
  view.rerender(<RpxPanel sessionId="one" t={t} />)
  await waitFor(() => expect(document.querySelector('iframe')).not.toBeNull())
  const before = fetch.mock.calls.length
  view.rerender(<RpxPanel sessionId="two" t={t} />)
  await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(before))
  await waitFor(() => expect(document.querySelector('iframe')).not.toBeNull())
  view.unmount()
  expect(document.querySelector('iframe')).toBeNull()
})

it('retries a temporarily unavailable summary so a cold Host still shows badges', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
    .mockResolvedValue({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        state: 'ready',
        panelUrl: 'https://rpx.local:7777',
        directories: [
          {
            path: '/workspace/app',
            hasConfig: true,
            configPath: '/workspace/app/rpx.config.ts',
            services: [{ uid: 'a'.repeat(32), id: 'web', to: null, url: null }],
          },
        ],
      }),
    })
  vi.stubGlobal('fetch', fetch)
  const view = renderHook(() => useRpxView('session', true))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  expect(view.result.current.state).toBe('unavailable')
  // The retry is scheduled, not immediate: a cold Host is retried instead of showing
  // "read failed" until the user refreshes by hand.
  await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(1), { timeout: 4000 })
  await waitFor(() => expect(view.result.current.state).toBe('ready'), { timeout: 4000 })
  expect(view.result.current.byPath.get('/workspace/app')?.services).toHaveLength(1)
})
