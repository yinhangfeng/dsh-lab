// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __components, __pure, __quick } from '../../src/client/index.ts'
import type { QuickCommand } from '../../src/quick-commands/types.ts'
import type {
  DirectoryState,
  DirectoryStore,
  DirectorySummaryState,
  DirectorySummaryStore,
} from '../../src/client/directory-types.ts'
import { snapshot, summary } from './snapshot-fixture.ts'

const en = __pure.text.en,
  t = (key: keyof typeof en) => en[key]
const Button = __components.QuickCommandButton,
  Panel = __components.QuickCommandPanel
/** Host posture: the panel hangs off the card's overlay anchor, the button sits in the card. */
const Control = (props: Omit<Parameters<typeof Panel>[0], 'panelState'>) => {
  const panelState = React.useMemo(() => __quick.createQuickPanelState(), [])
  owned.push(() => panelState.dispose())
  return (
    <div data-composer-card="">
      <div data-composer-overlay="">
        <Panel {...props} panelState={panelState} />
      </div>
      <Button t={props.t} panelState={panelState} sessionId={props.sessionId} />
    </div>
  )
}
const command = (id: string, kind: 'prompt' | 'shell', title: string): QuickCommand => ({
  id,
  kind,
  title,
  body: `literal <tag> ${title}`,
  tags: ['git'],
  uses: 0,
  createdAt: 0,
  updatedAt: 0,
})
const owned: Array<() => void> = []
afterEach(() => {
  cleanup()
  for (const close of owned.splice(0)) close()
  vi.unstubAllGlobals()
})
function fixture() {
  const base = document.createElement('base')
  base.href = new URL('/proxy/', window.location.href).href
  document.head.append(base)
  owned.push(() => base.remove())
  const commands = [command('prompt01', 'prompt', 'Explain code'), command('command1', 'shell', 'Pull changes')]
  const library = __quick.createCommandLibrary(
    () => new URL('/dev-kit/api/commands', window.location.href).href,
    async () => ({ ok: true, json: async () => ({ commands }) }),
  )
  owned.push(() => library.dispose())
  const refresh = vi.spyOn(library, 'refresh')
  const state: DirectoryState = { status: 'ready', snapshot: snapshot() }
  const directoryStore: DirectoryStore = {
    getSnapshot: () => state,
    subscribe: () => () => {},
    retain: vi.fn(() => ({ dispose() {} })),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
  const summaryState: DirectorySummaryState = { status: 'ready', summary: summary() }
  const summaryStore: DirectorySummaryStore = {
    getSnapshot: () => summaryState,
    subscribe: () => () => {},
    retain: vi.fn(() => ({ dispose() {} })),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
  const posts: Array<{ url: string; data: Record<string, unknown> }> = []
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>>(
    async (url, init) => {
      posts.push({ url, data: JSON.parse(String(init.body)) as Record<string, unknown> })
      return { ok: true, json: async () => ({ result: { status: 'success' }, sent: true }) }
    },
  )
  vi.stubGlobal('fetch', fetch)
  // jsdom supplies no layout observer; this keeps real primitives mounted without pretending to measure browser geometry.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  // Stands in for the composer's input actions: it records the body the panel
  // hands over and answers the same three outcomes the real registration can.
  const fill = {
    ready: true,
    run: vi.fn<(text: string) => 'filled' | 'busy' | 'unavailable'>(() => 'filled'),
  }
  return { library, directoryStore, summaryStore, summaryState, posts, fetch, refresh, fill }
}
const open = () => fireEvent.click(screen.getByRole('button', { name: en.quickTitle }))
async function manage() {
  open()
  fireEvent.click(await screen.findByRole('button', { name: en.quickManage }))
  return screen.getByRole('dialog')
}

describe('typed quick commands source DOM', () => {
  it('reads only lightweight committed cwd even while its command menu is open', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    expect(f.summaryStore.retain).toHaveBeenCalledWith('seat')
    expect(f.directoryStore.retain).not.toHaveBeenCalled()
    open()
    await screen.findByText('Explain code')
    expect(f.directoryStore.retain).not.toHaveBeenCalled()
  })
  it('does not borrow a stale detail cwd when the supplied summary is unavailable', async () => {
    const f = fixture()
    f.summaryState.status = 'unavailable'
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    const run = await screen.findByRole('menuitem', { name: en.quickRun })
    fireEvent.click(run)
    expect(screen.getByText(en.quickDirectory)).not.toBeNull()
    expect(screen.getByRole('button', { name: en.quickDirectoryRequired })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    expect(screen.getByRole('button', { name: en.quickDirectoryRequired })).not.toBeNull()
    expect(f.posts).toEqual([])
    expect(f.directoryStore.retain).not.toHaveBeenCalled()
  })
  it('sends a prompt only to the owning session without local shell execution', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickSend }))
    await waitFor(() => expect(f.posts).toHaveLength(1))
    expect(f.posts[0]).toMatchObject({
      url: expect.stringContaining('/commands/send'),
      data: { sessionId: 'seat', commandId: 'prompt01' },
    })
    expect(f.posts[0]!.data).not.toHaveProperty('body')
  })
  it('fills the draft with the prompt body and reaches no route', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickFill }))
    expect(f.fill.run).toHaveBeenCalledWith('literal <tag> Explain code')
    expect(f.fill.run).toHaveBeenCalledTimes(1)
    // Filling is a composer edit, so nothing is posted and no use is recorded.
    expect(f.posts).toEqual([])
    // The panel closes onto the draft it just filled.
    expect(screen.queryByText('Pull changes')).toBeNull()
  })
  it('offers fill on prompts only, and greys it out while the composer is busy', async () => {
    const f = fixture()
    f.fill.ready = false
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    const fill = await screen.findByRole('menuitem', { name: en.quickFill })
    expect((fill as HTMLButtonElement).disabled).toBe(true)
    expect(fill.getAttribute('title')).toBe(en.quickFillBusy)
    // Exactly one fill seat: the shell row keeps its single Run action.
    expect(screen.getAllByRole('menuitem', { name: en.quickFill })).toHaveLength(1)
    expect(screen.getAllByRole('menuitem', { name: en.quickRun })).toHaveLength(1)
    fireEvent.click(fill)
    expect(f.fill.run).not.toHaveBeenCalled()
  })
  it('reports a refused fill instead of dropping it silently', async () => {
    const f = fixture()
    f.fill.run.mockReturnValueOnce('busy')
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickFill }))
    expect((await screen.findByRole('status')).textContent).toBe(en.quickFillBusy)
    // The list stays open so the retry is one press away.
    expect(screen.getByText('Pull changes')).not.toBeNull()
    // A locked editor reads differently from a sending one.
    f.fill.run.mockReturnValueOnce('unavailable')
    fireEvent.click(screen.getByRole('menuitem', { name: en.quickFill }))
    expect((await screen.findByRole('status')).textContent).toBe(en.quickFillUnavailable)
  })
  it('keeps a single action when the occurrence exposes no input actions', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible fill={undefined} />)
    open()
    await screen.findByText('Explain code')
    expect(screen.queryByRole('menuitem', { name: en.quickFill })).toBeNull()
    expect(screen.getAllByRole('menuitem', { name: en.quickSend })).toHaveLength(1)
  })
  it('parks focus on the card on a phone so no field holds the keyboard open', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible phone />)
    open()
    const panel = await screen.findByRole('region', { name: en.quickTitle })
    expect(document.activeElement).toBe(panel)
    expect(document.activeElement).not.toBe(screen.getByRole('searchbox', { name: en.quickSearch }))
  })
  it('takes focus off the draft when the phone panel opens', async () => {
    const f = fixture()
    const draft = document.createElement('div')
    draft.tabIndex = 0
    draft.contentEditable = 'true'
    document.body.append(draft)
    owned.push(() => draft.remove())
    draft.focus()
    expect(document.activeElement).toBe(draft)
    render(<Control {...f} t={t} sessionId="seat" visible phone />)
    open()
    await screen.findByRole('region', { name: en.quickTitle })
    expect(document.activeElement).not.toBe(draft)
  })
  it('leaves focus where it was when no software keyboard is involved', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    const panel = await screen.findByRole('region', { name: en.quickTitle })
    expect(document.activeElement).not.toBe(panel)
  })
  it('never acts when the row body is clicked; only the action button does', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByText('Explain code'))
    fireEvent.click(screen.getByText('Pull changes'))
    expect(f.posts).toEqual([])
    expect(screen.queryByText(en.quickConfirmTitle)).toBeNull()
    // The body is not a control, so nothing claims an action role.
    expect(screen.queryByRole('menuitem', { name: /Explain code/ })).toBeNull()
  })
  it('requires explicit confirmation before deterministic shell execution and uses committed cwd', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    expect(f.posts).toEqual([])
    expect(screen.getByText(en.quickConfirmTitle)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    await waitFor(() => expect(f.posts).toHaveLength(1))
    expect(f.posts[0]).toMatchObject({
      url: expect.stringContaining('/commands/run'),
      data: { sessionId: 'seat', commandId: 'command1', directory: '/workspace/a/src' },
    })
    expect(await screen.findByRole('status')).not.toBeNull()
  })
  it('filters user titles/tags without interpreting body text as markup', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    await screen.findByText('Explain code')
    fireEvent.change(screen.getByRole('searchbox', { name: en.quickSearch }), { target: { value: 'pull' } })
    expect(screen.queryByText('Explain code')).toBeNull()
    expect(screen.getByText('Pull changes')).not.toBeNull()
    expect(document.querySelector('tag')).toBeNull()
  })
  it('creates a user-owned command, validates required fields, and sends bounded literal content', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    const dialog = await manage()
    fireEvent.click(within(dialog).getByRole('button', { name: en.quickAdd }))
    fireEvent.click(within(dialog).getByRole('button', { name: en.quickSave }))
    expect(within(dialog).getByRole('alert').textContent).toBe(en.quickRequired)
    expect(f.posts).toEqual([])
    fireEvent.change(within(dialog).getByRole('textbox', { name: en.quickTitleLabel }), {
      target: { value: ' My command ' },
    })
    fireEvent.change(within(dialog).getByRole('textbox', { name: en.quickBodyLabel }), {
      target: { value: '<script>literal</script>' },
    })
    fireEvent.change(within(dialog).getByRole('textbox', { name: en.quickTagsLabel }), {
      target: { value: 'git, local' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: en.quickSave }))
    await waitFor(() =>
      expect(f.posts[0]?.data.command).toMatchObject({
        title: 'My command',
        body: '<script>literal</script>',
        tags: ['git', 'local'],
        kind: 'prompt',
        uses: 0,
      }),
    )
    expect(f.posts[0]!.url).toContain('/commands/save')
    expect(document.querySelector('script')).toBeNull()
  })
  it('edits and deletes only explicit command IDs while keeping identity and use history', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    const dialog = await manage()
    fireEvent.click(within(dialog).getAllByRole('button', { name: en.quickEdit })[0]!)
    fireEvent.change(within(dialog).getByRole('textbox', { name: en.quickTitleLabel }), {
      target: { value: 'Updated' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: en.quickSave }))
    await waitFor(() =>
      expect(f.posts[0]?.data.command).toMatchObject({ id: 'prompt01', title: 'Updated', createdAt: 0 }),
    )
    await waitFor(() => expect(within(dialog).getAllByRole('button', { name: en.quickDelete })).toHaveLength(2))
    fireEvent.click(within(dialog).getAllByRole('button', { name: en.quickDelete })[0]!)
    await waitFor(() => expect(f.posts.at(-1)?.data).toEqual({ id: 'prompt01' }))
  })
  it('does not let a late prompt result update a different session or refresh its library', async () => {
    const f = fixture(),
      pending = Promise.withResolvers<{ ok: boolean; json(): Promise<{ sent: boolean }> }>()
    f.fetch.mockImplementationOnce(async () => pending.promise)
    const view = render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickSend }))
    const before = f.refresh.mock.calls.length
    view.rerender(<Control {...f} t={t} sessionId="other-seat" visible />)
    await act(async () => {
      pending.resolve({ ok: true, json: async () => ({ sent: true }) })
      await pending.promise
    })
    expect(f.refresh.mock.calls.length).toBe(before)
    open()
    await screen.findByText('Explain code')
    expect(screen.queryByText(en.quickSent)).toBeNull()
  })
})

describe('command result notice', () => {
  it('does not carry a sent notice into the next open', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickSend }))
    await waitFor(() => expect(f.posts).toHaveLength(1))
    open()
    await screen.findByText('Explain code')
    expect(screen.queryByText(en.quickSent)).toBeNull()
  })
})
describe('floating quick command panel', () => {
  it('renders on the composer overlay anchor with the shared menu material', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    const panel = await screen.findByRole('region', { name: en.quickTitle })
    // The overlay anchor is the input card's own top edge: left/right 0 there
    // keeps the panel exactly as wide as the input box.
    expect(panel.parentElement?.hasAttribute('data-composer-overlay')).toBe(true)
    expect(panel.getAttribute('data-menu-material')).toBe('translucent')
  })
  it('dismisses on a press outside the panel and outside the composer card', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    await screen.findByRole('region', { name: en.quickTitle })
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('region', { name: en.quickTitle })).toBeNull()
  })
  it('keeps the panel open for a press on its own trigger so that click can close it', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    await screen.findByRole('region', { name: en.quickTitle })
    const toggle = screen.getByRole('button', { name: en.quickTitle })
    fireEvent.pointerDown(toggle)
    expect(screen.getByRole('region', { name: en.quickTitle })).not.toBeNull()
    fireEvent.click(toggle)
    expect(screen.queryByRole('region', { name: en.quickTitle })).toBeNull()
  })
  it('dismisses on a press on the composer card outside the panel', async () => {
    const f = fixture()
    const view = render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    await screen.findByRole('region', { name: en.quickTitle })
    fireEvent.pointerDown(view.container.querySelector('[data-composer-card]')!)
    expect(screen.queryByRole('region', { name: en.quickTitle })).toBeNull()
  })
  it('closes on Escape even when the focus stayed on the composer button', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    await screen.findByRole('region', { name: en.quickTitle })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: en.quickTitle })).toBeNull()
  })
})

describe('run directory selection', () => {
  const recentRows = [
    { path: '/workspace/b', lastTime: 2, repo: 'project', branch: 'main' },
    { path: '/workspace/a', lastTime: 1, repo: 'project', branch: 'main' },
  ]
  it('defaults to the newest checkout when the tracked cwd is only the workspace root', async () => {
    const f = fixture()
    f.summaryState.summary = summary('one', 'seat', recentRows, '/workspace')
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    expect(screen.getByRole('button', { name: 'b' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    await waitFor(() => expect(f.posts.some((post) => post.url.includes('/commands/run'))).toBe(true))
    expect(f.posts.find((post) => post.url.includes('/commands/run'))?.data).toMatchObject({
      directory: '/workspace/b',
    })
  })
  it('keeps the Agent cwd when it actually moved into a checkout', async () => {
    const f = fixture()
    f.summaryState.summary = summary('one', 'seat', recentRows)
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    expect(screen.getByRole('button', { name: 'a/src' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    await waitFor(() => expect(f.posts.some((post) => post.url.includes('/commands/run'))).toBe(true))
    expect(f.posts.find((post) => post.url.includes('/commands/run'))?.data).toMatchObject({
      directory: '/workspace/a/src',
    })
  })
  it('gives the recent checkouts and the directory levels their own labelled sections', async () => {
    const f = fixture()
    f.summaryState.summary = summary('one', 'seat', recentRows, '/workspace')
    const list = vi.fn(async (path?: string) => ({
      path: path ?? '/workspace',
      crumbs: [{ name: 'workspace', path: '/workspace' }],
      entries: [{ name: 'c', path: '/workspace/c', hidden: false }],
    }))
    render(<Control {...f} t={t} sessionId="seat" visible listDirectories={list} />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    fireEvent.click(screen.getByRole('button', { name: 'b' }))
    const dialog = await screen.findByRole('dialog')
    const labels = [...dialog.querySelectorAll('[class*="quickSectionLabel"]')].map((node) => node.textContent)
    expect(labels).toEqual([en.quickRecent, en.quickBrowseLabel])
    // Two sibling sections are what carries the boundary rule between them.
    const sections = [...dialog.querySelectorAll('[class*="quickSection"]:not([class*="quickSectionLabel"])')]
    expect(sections).toHaveLength(2)
    expect(sections[0]!.nextElementSibling).toBe(sections[1])
  })
  it('runs where the user picks from the recent list', async () => {
    const f = fixture()
    f.summaryState.summary = summary('one', 'seat', recentRows, '/workspace')
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    fireEvent.click(screen.getByRole('button', { name: 'b' }))
    await screen.findByRole('dialog')
    fireEvent.click(await screen.findByRole('button', { name: 'a' }))
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    await waitFor(() => expect(f.posts.some((post) => post.url.includes('/commands/run'))).toBe(true))
    expect(f.posts.find((post) => post.url.includes('/commands/run'))?.data).toMatchObject({
      directory: '/workspace/a',
    })
  })
  it('says so when there is neither a recent checkout nor a browse backend', async () => {
    const f = fixture()
    render(<Control {...f} t={t} sessionId="seat" visible />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    fireEvent.click(screen.getByRole('button', { name: 'a/src' }))
    await screen.findByRole('dialog')
    expect(screen.getByText(en.quickNoDirectory)).not.toBeNull()
  })
  it('browses to a directory the Host lists and runs there', async () => {
    const f = fixture()
    const list = vi.fn(async (path?: string) => ({
      path: path ?? '/workspace',
      crumbs: [{ name: 'workspace', path: '/workspace' }],
      entries: [{ name: 'c', path: '/workspace/c', hidden: false }],
    }))
    render(<Control {...f} t={t} sessionId="seat" visible listDirectories={list} />)
    open()
    fireEvent.click(await screen.findByRole('menuitem', { name: en.quickRun }))
    fireEvent.click(screen.getByRole('button', { name: 'a/src' }))
    await screen.findByRole('dialog')
    fireEvent.click(await screen.findByRole('button', { name: 'c' }))
    fireEvent.click(await screen.findByRole('button', { name: en.quickBrowsePick }))
    fireEvent.click(screen.getByRole('button', { name: en.quickConfirm }))
    await waitFor(() => expect(f.posts.some((post) => post.url.includes('/commands/run'))).toBe(true))
    expect(f.posts.find((post) => post.url.includes('/commands/run'))?.data).toMatchObject({
      directory: '/workspace/c',
    })
  })
})
