import { describe, expect, it, vi } from 'vitest'
import { bundleText, contents, elements, hookDriver, loadClient, snapshot } from './harness.ts'
import { summary } from './snapshot-fixture.ts'
const menuOf = (node: unknown) => elements(node).find((item) => item.type === 'Menu')!
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

async function fixture(better?: any) {
  const driver = hookDriver(),
    { client } = await loadClient(driver.react)
  let data = snapshot(),
    value = { status: 'ready', snapshot: data }
  const retainDispose = vi.fn(),
    store = {
      getSnapshot: () => value,
      subscribe: vi.fn(() => vi.fn()),
      retain: vi.fn(() => ({ dispose: retainDispose })),
      refresh: vi.fn(),
    }
  const state = client.__pure.createLauncherState()
  const terminal = {
    open: vi.fn(
      async (_sessionId: string, _root: string, _report: (reason: string) => void, _signal: AbortSignal) => 'fresh-id',
    ),
    dispose: vi.fn(),
  }
  const codeServer = {
    open: vi.fn(() => ({ ok: true })),
    link: vi.fn((_seat: string, root: string) => ({
      ok: true,
      url: `https://host.test:8080/?folder=${encodeURIComponent(root)}`,
    })),
    dispose: vi.fn(),
  }
  state.set({ terminal, codeServer })
  const props = {
    ctx: { get: () => better },
    store,
    launcherState: state,
    t: (key: string) => key,
    sessionId: 'seat',
    visible: true,
  }
  const render = () => driver.render(client.HeaderDirectoryMenu, props)
  const open = () => {
    elements(render())
      .find((item) => item.type === 'Button')!
      .props.onClick()
    return render()
  }
  return {
    client,
    driver,
    data,
    state,
    terminal,
    codeServer,
    props,
    store,
    retainDispose,
    render,
    open,
    status(status: string) {
      value = { status, snapshot: data }
    },
    update(next: typeof data) {
      data = next
      value = { status: 'ready', snapshot: data }
    },
  }
}
const originalSidebar = () => ({
  features: ['targetedOpen', 'tabMeta'],
  getTab: (id: string) => (id === 'editor' ? {} : undefined),
  openTab: vi.fn(),
})

describe('header-only row launchers', () => {
  it('renders one header icon and interactive siblings, not nested buttons/providers or three-tab controls', async () => {
    const f = await fixture(),
      closed = f.render()
    expect(elements(closed).filter((item) => item.type === 'Button')).toHaveLength(1)
    const tree = f.open(),
      menu = menuOf(tree)
    expect(menu.props.portal).toBe(true)
    expect(menu.props.autoFocus).toBe(true)
    const buttons = elements(tree).filter((item) => item.type === 'Button')
    expect(
      buttons
        .filter((item) => item.props['aria-label']?.startsWith('terminal:'))
        .every((item) => item.props['data-dev-kit'] === 'launch-action'),
    ).toBe(true)
    // Icon-only: no visible text label, but an accessible name for each action.
    expect(
      buttons.some((item) => item.props['aria-label']?.startsWith('terminal:') && contents(item).trim() === ''),
    ).toBe(true)
    expect(
      elements(tree).some((item) => item.type === 'a' && item.props['aria-label']?.startsWith('codeServer:')),
    ).toBe(true)
    for (const button of buttons) expect(elements(button.children).some((item) => item.type === 'Button')).toBe(false)
    expect(contents(tree)).not.toContain('diagnostics')
    expect(contents(tree)).not.toContain('!')
    f.driver.dispose()
  })
  it('uses original public folder window with absolute path and never changes cwd or refresh selection', async () => {
    const better = originalSidebar(),
      f = await fixture(better)
    const tree = f.open(),
      row = elements(tree).find(
        (item) => item.props['data-dev-kit'] === 'launch-main' && item.props.title === '/workspace/a',
      )!
    row.props.onClick()
    expect(better.openTab).toHaveBeenCalledWith(
      { type: 'editor', path: '/workspace/a', id: 'editor:/workspace/a', meta: { dir: true } },
      { sessionId: 'seat' },
    )
    expect(f.data.agents[0]!.currentCwd).toBe('/workspace/a/src')
    const next = snapshot('two')
    next.agents[1]!.history[0]!.lastTime = 900
    f.update(next)
    f.render()
    expect(better.openTab).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })
  it('reports disabled original editor as unavailable without a false successful open', async () => {
    const better = { ...originalSidebar(), isTabEnabled: vi.fn(() => false) }
    const f = await fixture(better),
      tree = f.open()
    expect(f.client.__pure.folderCapability(better)).toBe(false)
    const folder = elements(tree).find((item) => item.props['data-dev-kit'] === 'launch-main')!
    expect(folder.props.title).toBe('folderMissing')
    folder.props.onClick()
    expect(better.openTab).not.toHaveBeenCalled()
    expect(contents(f.render())).toContain('folderMissing')
    expect(menuOf(f.render()).props.open).toBe(true)
    f.driver.dispose()
  })
  it('without better-sidebar keeps terminal/code-server usable and folder failure explicit', async () => {
    const f = await fixture(),
      tree = f.open()
    const folder = elements(tree).find((item) => item.props['data-dev-kit'] === 'launch-main')!
    expect(folder.props.disabled).toBe(false)
    expect(folder.props.title).toBe('folderMissing')
    folder.props.onClick()
    expect(contents(f.render())).toContain('folderMissing')
    elements(tree)
      .find((item) => item.props['aria-label']?.startsWith('terminal:'))!
      .props.onClick()
    await flush()
    f.render()
    expect(f.terminal.open).toHaveBeenCalledWith('seat', '/workspace', expect.any(Function), expect.any(AbortSignal))
    expect(f.terminal.open).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })
  it('uses a real code-server anchor: primary click embeds, modified/middle clicks remain native', async () => {
    const f = await fixture(),
      tree = f.open()
    const link = elements(tree).find(
      (item) => item.type === 'a' && item.props['aria-label']?.startsWith('codeServer:'),
    )!
    expect(link.props.href).toBe('https://host.test:8080/?folder=%2Fworkspace')
    expect(link.props).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' })
    for (const event of [
      { button: 1 },
      { button: 0, ctrlKey: true },
      { button: 0, metaKey: true },
      { button: 0, shiftKey: true },
      { button: 0, altKey: true },
    ]) {
      const preventDefault = vi.fn()
      link.props.onClick({ ...event, preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
    }
    expect(f.codeServer.open).not.toHaveBeenCalled()
    const preventDefault = vi.fn()
    link.props.onClick({ button: 0, preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(f.codeServer.open).toHaveBeenCalledWith('seat', '/workspace', 'sidebar')
    expect(elements(f.render()).some((item) => item.props['data-dev-kit'] === 'launch-modes')).toBe(false)
    f.driver.dispose()
  })
  it('does not expose unsafe/unavailable URLs or hide sidebar failure behind an external launch', async () => {
    const f = await fixture()
    f.codeServer.link.mockReturnValue({ ok: false, reason: 'invalid-config' } as any)
    let tree = f.open()
    expect(
      elements(tree)
        .filter((item) => item.type === 'a')
        .every((item) => !item.props.href && item.props['aria-disabled']),
    ).toBe(true)
    f.codeServer.link.mockImplementation((_seat, root) => ({
      ok: true,
      url: `https://host.test:8080/?folder=${encodeURIComponent(root)}`,
    }))
    f.codeServer.open.mockReturnValue({ ok: false, reason: 'sidebar-unavailable' } as any)
    tree = f.render()
    elements(tree)
      .find((item) => item.type === 'a')!
      .props.onClick({ button: 0, preventDefault: vi.fn() })
    expect(contents(f.render())).toContain('sidebarMissing')
    expect(f.codeServer.open).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })
  it('shows retry only for reading failure, not during ordinary polling', async () => {
    const f = await fixture()
    expect(elements(f.open()).some((item) => item.props['data-dev-kit'] === 'retry')).toBe(false)
    f.status('failed')
    const retry = elements(f.render()).find((item) => item.props['data-dev-kit'] === 'retry')!
    retry.props.onClick()
    expect(f.store.refresh).toHaveBeenCalledWith('seat')
    f.status('ready')
    expect(elements(f.render()).some((item) => item.props['data-dev-kit'] === 'retry')).toBe(false)
    f.driver.dispose()
  })
  it('does not abort new-terminal initialization when the menu closes, but cancels on seat/unmount', async () => {
    const f = await fixture(),
      tree = f.open()
    elements(tree)
      .find((item) => item.props['aria-label']?.startsWith('terminal:'))!
      .props.onClick()
    await flush()
    f.render()
    const signal = f.terminal.open.mock.calls[0]![3] as AbortSignal
    expect(signal.aborted).toBe(false)
    f.props.sessionId = 'other'
    f.render()
    expect(signal.aborted).toBe(true)
    f.driver.dispose()
  })
  it('opens by keyboard, closes by primitive outside/Escape callback, resets on hide and bounds mobile row width', async () => {
    const f = await fixture()
    const preventDefault = vi.fn()
    elements(f.render())
      .find((item) => item.type === 'Button')!
      .props.onKeyDown({ key: 'ArrowDown', preventDefault })
    expect(menuOf(f.render()).props.open).toBe(true)
    expect(f.store.retain).toHaveBeenCalledExactlyOnceWith('seat')
    expect(f.retainDispose).not.toHaveBeenCalled()
    menuOf(f.render()).props.onClose()
    expect(menuOf(f.render()).props.open).toBe(false)
    expect(f.retainDispose).toHaveBeenCalledTimes(1)
    f.open()
    expect(f.store.retain).toHaveBeenCalledTimes(2)
    f.props.visible = false
    expect(menuOf(f.render()).props.open).toBe(false)
    expect(f.retainDispose).toHaveBeenCalledTimes(2)
    expect(bundleText).toContain('calc(100vw - 24px)')
    expect(bundleText).toContain(':focus-visible')
    f.driver.dispose()
  })
  it('shows preload failures inside the menu without a second status-only header control', async () => {
    const f = await fixture()
    f.state.set({
      terminal: undefined,
      terminalError: 'terminal-unavailable',
      codeServer: undefined,
      codeServerError: 'code-server-unavailable',
    })
    const tree = f.open()
    expect(contents(tree)).toContain('terminalLoading')
    expect(contents(tree)).toContain('codeLoading')
    expect(elements(tree).find((item) => item.props['aria-label']?.startsWith('terminal:'))!.props.disabled).toBe(true)
    f.driver.dispose()
  })
  it('parks nine closed headers in the bounded summary cache without retaining any details', async () => {
    const { client } = await loadClient()
    const fetch = vi.fn(async (url: string) => {
      const id = new URL(url).searchParams.get('sessionId')!
      return { status: 200, ok: true, text: async () => JSON.stringify(summary(id, id)) }
    })
    const summaryStore = client.__pure.createSummaryStore({
      routeUrl: () => 'https://host/proxy/dev-kit/api/directory-summary',
      fetch,
    })
    const detailFetch = vi.fn()
    const store = client.__pure.createDirectoryStore({
      routeUrl: () => 'https://host/proxy/dev-kit/api/directories',
      fetch: detailFetch,
    })
    const surfaces = []
    for (let i = 0; i < 9; i++) {
      const driver = hookDriver(),
        loaded = await loadClient(driver.react)
      const props = {
        ctx: { get: () => undefined },
        store,
        summaryStore,
        launcherState: loaded.client.__pure.createLauncherState(),
        sessionId: `park-${i}`,
        visible: true,
      }
      const render = () => driver.render(loaded.client.HeaderDirectoryMenu, props)
      render()
      await flush()
      render()
      props.visible = false
      render()
      surfaces.push({ props, render, driver })
    }
    expect(summaryStore.size()).toBe(8)
    expect(summaryStore.getSnapshot('park-0').summary).toBeUndefined()
    expect(store.size()).toBe(0)
    expect(detailFetch).not.toHaveBeenCalled()
    surfaces[0]!.props.visible = true
    surfaces[0]!.render()
    await flush()
    surfaces[0]!.render()
    expect(summaryStore.getSnapshot('park-0').status).toBe('ready')
    expect(summaryStore.getSnapshot('park-0').summary.sessionId).toBe('park-0')
    expect(fetch).toHaveBeenCalledTimes(10)
    expect(fetch.mock.calls.every(([url]) => new URL(url).searchParams.get('git') === null)).toBe(true)
    expect(store.size()).toBe(0)
    expect(detailFetch).not.toHaveBeenCalled()
    surfaces.forEach((item) => item.driver.dispose())
    summaryStore.dispose()
    store.dispose()
  })
  it('disables removed rows and keeps workspace fixed outside MRU', async () => {
    const f = await fixture()
    f.data.agents[0]!.directories[0]!.presence = 'removed'
    const tree = f.open(),
      row = elements(tree).find(
        (item) => item.props['data-dev-kit'] === 'launch-main' && item.props['aria-label'].includes('project (a)'),
      )!
    expect(row.props.disabled).toBe(true)
    const mains = elements(tree).filter((item) => item.props['data-dev-kit'] === 'launch-main')
    expect(mains).toHaveLength(3)
    expect(mains[0]?.props['aria-label']).toContain('workspace')
    expect(f.client.aggregateRecentDirectories(f.data)).toHaveLength(2)
    f.driver.dispose()
  })
})

describe('header apply registration', () => {
  it('registers the header, existing Session menu, owned overlay and settings without row wrappers', async () => {
    const { client, window } = await loadClient()
    const disposers: Array<() => void> = [],
      registrations: any[] = [],
      scopes: any[] = []
    const ctx = {
      effect(factory: () => any) {
        const value = factory()
        if (typeof value === 'function') disposers.push(value)
      },
      locale: { register: () => vi.fn(), bind: () => (key: string) => key },
      configForms: { get: () => undefined },
      slots: {
        inject: (_seat: string, callback: () => void) => callback(),
        register: (descriptor: any, component: any) => registrations.push({ descriptor, component }),
      },
      inject: (deps: string[], _callback: any) => scopes.push(deps),
      get: () => undefined,
    }
    client.apply(ctx)
    expect(registrations.map((item) => item.descriptor.name)).toEqual([
      'conversation.session.header.utilities',
      'conversation.input.left',
      'sidebar.workspaces.session.menu.item',
      'shell.overlay',
      'conversation.composer.dock',
      'conversation.input.dock',
      'shell.overlay',
      'shell.overlay',
      'shell.overlay',
      'conversation.input.left',
      'conversation.input.left',
      'conversation.input.left',
      'sidebar.workspaces.session.menu.item',
      'shell.overlay',
      'conversation.input.overlay',
      'conversation.input.overlay',
      'settings.section',
    ])
    expect(registrations[0].descriptor.id).toBe('dev-kit:recent-directories')
    expect(registrations[1].descriptor.id).toBe('dev-kit:network-selector')
    // The strip registers for both composer rows; each instance renders in one viewport band.
    expect(registrations[4].descriptor.id).toBe('dev-kit:directory-strip')
    expect(registrations[5].descriptor.id).toBe('dev-kit:directory-strip')
    // One seat holds every phone affordance: the swipes, the widened drawer and the
    // card's way out.
    expect(registrations[6].descriptor).toMatchObject({ id: 'dev-kit:phone', order: 90 })
    // Conversation navigation owns its own overlay seat: it is not a panel affordance.
    expect(registrations[7].descriptor).toMatchObject({ id: 'dev-kit:question-jump', order: 91 })
    // The turn rail holds a body attribute and draws nothing, but it is still a frame-wide
    // concern rather than a conversation one, so it takes an overlay seat of its own.
    expect(registrations[8].descriptor).toMatchObject({ id: 'dev-kit:turn-rail', order: 92 })
    expect(registrations[9].descriptor.id).toBe('dev-kit:quick-commands')
    // The repository picker shares the tool row and the overlay anchor with quick
    // commands, so both surfaces read as one composer toolbar.
    expect(registrations[10].descriptor).toMatchObject({ id: 'dev-kit:repository-picker', order: 20 })
    // Handoff takes the composer row's tail, the Session menu, and one frame-wide
    // seat for its dialog, so all three surfaces ship from the same module.
    expect(registrations[11].descriptor).toMatchObject({ id: 'dev-kit:handoff', order: 40 })
    expect(registrations[12].descriptor).toMatchObject({ id: 'dev-kit:handoff', order: 505 })
    expect(registrations[13].descriptor).toMatchObject({ id: 'dev-kit:handoff', order: 96 })
    expect(registrations[14].descriptor).toMatchObject({ id: 'dev-kit:repository-picker', order: 20 })
    expect(registrations[15].descriptor.id).toBe('dev-kit:quick-commands')
    expect(scopes).toEqual([
      ['sidebarRight', 'webTerminals', 'remote.terminal'],
      ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      ['slots', 'locale', 'sidebarRightTabs'],
      ['slots', 'locale', 'sidebarRightTabs'],
      // The Agent file tree waits on better-sidebar's tab registry.
      ['locale', 'betterSidebar'],
      // Its row actions need the launchers and better-sidebar's action registry.
      ['locale', 'betterSidebar'],
      // 常用模型 fills a slot the model picker owns, so it waits for that service.
      ['slots', 'modelDirectories'],
    ])
    // Constructing the root catalog is not a lease: an unrendered/default-off Settings seat spends no HTTP request.
    expect(window.fetch).not.toHaveBeenCalled()
    const catalog = registrations
      .find((item) => item.descriptor.name === 'settings.section')
      .descriptor.inject().catalog
    expect(catalog.getSnapshot()).toEqual({ status: 'idle', choices: [] })
    await catalog.refresh()
    expect(window.fetch).not.toHaveBeenCalled()
    disposers.reverse().forEach((dispose) => dispose())
    expect(window.fetch).not.toHaveBeenCalled()
  })
})
