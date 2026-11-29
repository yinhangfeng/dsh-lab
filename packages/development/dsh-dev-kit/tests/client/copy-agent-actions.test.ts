import { describe, expect, it, vi } from 'vitest'
import { contents, elements, hookDriver, loadClient, snapshot, renderOpenDirectoryMenu } from './harness.ts'
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
async function fixture(config: Record<string, unknown> = {}) {
  const driver = hookDriver(),
    { client, window } = await loadClient(driver.react),
    data = snapshot()
  const openSession = vi.fn(),
    better = { features: ['targetedOpen', 'tabMeta'], getTab: () => ({}), openTab: vi.fn() }
  const store = {
    getSnapshot: () => ({ status: 'ready', snapshot: data }),
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh() {},
  }
  const props = {
    ctx: {
      get: (name: string) => (name === 'uiWorkspace' ? { openSession } : name === 'betterSidebar' ? better : undefined),
    },
    store,
    launcherState: client.__pure.createLauncherState(),
    sessionId: 'seat',
    surface: 'dialog',
    onSurfaceClose: vi.fn(),
    form: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        status: 'ready' as const,
        value: config,
        writable: true,
        base: undefined,
        user: undefined,
        revision: 0,
      }),
    },
  }
  const render = () => renderOpenDirectoryMenu(driver, client, props)
  return { driver, client, window, data, openSession, better, props, render }
}
describe('current-directory copy and Agent conversation actions', () => {
  it('shows seat cwd in header rather than newer child checkout, keeps root summary quiet', async () => {
    const f = await fixture()
    f.props.surface = 'menu'
    f.data.agents[1]!.directories[0]!.lastTime = 9999
    let tree = f.render()
    expect(contents(elements(tree).find((e) => e.props['data-dev-kit'] === 'header-summary'))).toBe('a')
    expect(elements(tree).find((e) => e.props['data-dev-kit'] === 'header-summary')?.props.title).toContain(
      '/workspace/a/src',
    )
    f.data.agents[0]!.currentCwd = '/workspace'
    tree = f.render()
    expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'header-summary')).toBe(false)
    f.driver.dispose()
  })
  it('copies on the path itself: click takes the absolute path, right-click the relative one, with no dialog', async () => {
    const f = await fixture(),
      tree = f.render()
    for (const button of elements(tree).filter((e) => e.type === 'Button'))
      expect(elements(button.children).some((e) => e.type === 'Button')).toBe(false)
    const path = elements(tree).find((e) => e.props['data-directory-path'] && contents(e) === 'a')!
    expect(path.type).toBe('Button')

    path.props.onClick()
    await flush()
    expect(f.window.navigator.clipboard.writeText).toHaveBeenLastCalledWith('/workspace/a')
    // One click, no intermediate surface to answer. The menu itself is a Modal on this
    // surface, so the assertion is about a copy dialog specifically.
    const afterClick = f.render()
    expect(elements(afterClick).some((e) => e.type === 'Modal' && e.props.title === 'Copy path')).toBe(false)
    expect(elements(afterClick).some((e) => e.type === 'Button' && contents(e) === 'Copy absolute path')).toBe(false)
    expect(contents(afterClick)).toContain('Path copied')

    const preventDefault = vi.fn()
    path.props.onContextMenu({ preventDefault })
    expect(preventDefault).toHaveBeenCalled()
    await flush()
    expect(f.window.navigator.clipboard.writeText).toHaveBeenLastCalledWith('a')
    expect(f.openSession).not.toHaveBeenCalled()
    expect(f.better.openTab).not.toHaveBeenCalled()
    expect(f.data.agents[0]!.currentCwd).toBe('/workspace/a/src')
    f.driver.dispose()
  })
  it('reports a denied clipboard and suppresses late completion after a Session switch', async () => {
    const f = await fixture()
    let resolve: () => void = () => {}
    f.window.navigator.clipboard.writeText.mockRejectedValueOnce(new Error('denied'))
    const path = () => elements(f.render()).find((e) => e.props['data-directory-path'])!
    path().props.onClick()
    await flush()
    expect(contents(f.render())).toContain('Could not copy')

    f.window.navigator.clipboard.writeText.mockImplementation(
      () =>
        new Promise<void>((done) => {
          resolve = done
        }),
    )
    path().props.onClick()
    // The seat changes while the write is still in flight: its result belongs to the
    // row that asked, not to whatever is on screen now.
    f.props.sessionId = 'other'
    f.render()
    resolve()
    await flush()
    expect(contents(f.render())).not.toContain('Path copied')
    f.driver.dispose()
  })
  it('handles an unavailable clipboard without a fallback write', async () => {
    const f = await fixture()
    delete (f.window.navigator as any).clipboard
    elements(f.render())
      .find((e) => e.props['data-directory-path'])!
      .props.onClick()
    await flush()
    expect(contents(f.render())).toContain('Could not copy')
    expect(f.openSession).not.toHaveBeenCalled()
    expect(f.better.openTab).not.toHaveBeenCalled()
    f.driver.dispose()
  })
  it('refuses the relative copy for a directory on another volume instead of passing off the absolute path', async () => {
    // Another volume is outside the workspace, which the default filter drops; this
    // test is about the copy refusal, so it asks for the unfiltered list.
    const f = await fixture({ workspaceOnly: false })
    f.data.workspaceRoot = 'C:/work'
    f.data.agents[0]!.directories[0]!.path = 'D:/repo'
    const preventDefault = vi.fn()
    elements(f.render())
      .find((e) => e.props['data-dev-kit'] === 'launch-main' && e.props['aria-label'].includes('D:/repo'))!
      .props.onContextMenu({ preventDefault })
    expect(preventDefault).toHaveBeenCalled()
    await flush()
    // No write happens, and the row says why.
    expect(f.window.navigator.clipboard.writeText).not.toHaveBeenCalled()
    expect(contents(f.render())).toContain('No workspace-relative path')
    f.driver.dispose()
  })
  it('opens only durable Agent conversations; external and unavailable Agents cannot navigate', async () => {
    const f = await fixture()
    f.data.agents[1]!.coverage = { ...f.data.agents[1]!.coverage, status: 'start-only' }
    let tree = f.render(),
      child = elements(tree).find((e) => e.props['data-agent-id'] === 'child')!
    expect(elements(child).find((e) => e.props['data-dev-kit'] === 'agent-action')!.props.disabled).toBe(true)
    elements(child)
      .find((e) => e.props['data-dev-kit'] === 'agent-action')!
      .props.onClick()
    expect(f.openSession).not.toHaveBeenCalled()
    f.data.agents[1]!.coverage = { ...f.data.agents[1]!.coverage, status: 'complete' }
    tree = f.render()
    child = elements(tree).find((e) => e.props['data-agent-id'] === 'child')!
    elements(child)
      .find((e) => e.props['data-dev-kit'] === 'agent-action')!
      .props.onClick()
    expect(f.openSession).toHaveBeenCalledExactlyOnceWith('child')
    expect(
      elements(f.driver.render(f.client.HeaderDirectoryMenu, { ...f.props, surface: 'menu' })).find(
        (e) => e.type === 'Menu',
      )?.props.open,
    ).toBe(false)
    expect(f.better.openTab).not.toHaveBeenCalled()
    f.driver.dispose()
  })
  it('keeps navigation throw explicit, without opening a folder or closing the view', async () => {
    const f = await fixture()
    f.openSession.mockImplementation(() => {
      throw new Error('private failure')
    })
    const child = elements(f.render()).find((e) => e.props['data-agent-id'] === 'child')!
    elements(child)
      .find((e) => e.props['data-dev-kit'] === 'agent-action')!
      .props.onClick()
    expect(contents(f.render())).toContain('The selected session did not become ready')
    expect(f.props.onSurfaceClose).not.toHaveBeenCalled()
    expect(f.better.openTab).not.toHaveBeenCalled()
    f.driver.dispose()
  })
})
