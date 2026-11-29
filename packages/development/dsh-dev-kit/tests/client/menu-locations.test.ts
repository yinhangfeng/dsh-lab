import { describe, expect, it, vi } from 'vitest'
import { elements, hookDriver, loadClient, snapshot, renderOpenDirectoryMenu } from './harness.ts'

describe('configured header and Session-more menu locations', () => {
  it('defaults to the composer strip and admits independent or simultaneous positions', async () => {
    const { client } = await loadClient()
    // The strip is the default seat; the header button and the Session menu are opt-in.
    expect(client.__pure.menuLocations()).toEqual({ header: false, sessionMenu: false, composer: true })
    expect(client.__pure.menuLocations({ menuInHeader: true })).toEqual({
      header: true,
      sessionMenu: false,
      composer: true,
    })
    expect(client.__pure.menuLocations({ menuInHeader: true, menuInSessionMenu: true })).toEqual({
      header: true,
      sessionMenu: true,
      composer: true,
    })
    // Each seat switches off on its own, and the module switch closes all three.
    expect(client.__pure.menuLocations({ menuInComposer: false })).toEqual({
      header: false,
      sessionMenu: false,
      composer: false,
    })
    expect(client.__pure.menuLocations({ menuInHeader: true, directoryMenu: false })).toEqual({
      header: false,
      sessionMenu: false,
      composer: false,
    })
  })
  it('publishes Session id to independent overlay before closing the parent menu without navigating', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react)
    const overlay = client.__pure.createMenuSurfaceState(),
      close = vi.fn(),
      openSession = vi.fn()
    const props = {
      summaryStore: {
        getSnapshot: () => ({ status: 'loading', summary: undefined }),
        subscribe: () => () => {},
        retain: () => ({ dispose() {} }),
      },
      surfaceState: overlay,
      sessionId: 'other-seat',
      displayTitle: 'Other task',
      t: (k: string) => k,
      useMenuOpenState: () => [true, close],
      ctx: { uiWorkspace: { openSession } },
    }
    const button = driver.render(client.SessionDirectoryMenuItem, props)
    elements(button)
      .find((e) => e.type === 'Button')!
      .props.onClick()
    expect(overlay.getSnapshot()).toMatchObject({ sessionId: 'other-seat', displayTitle: 'Other task', open: true })
    expect(close).toHaveBeenCalledWith(false)
    expect(openSession).not.toHaveBeenCalled()
    driver.dispose()
  })
  it('retains commit-fenced Agent-tab navigation and cancels a superseded cross-Session request', async () => {
    const { createTreeNavigation } = await import('../../src/client/tree-navigation.ts')
    for (const superseded of [false, true]) {
      let mounted = 'initial-seat',
        sync = () => {},
        frame = () => {}
      const openTab = vi.fn(),
        openSession = vi.fn()
      const navigation = createTreeNavigation({
        registry: () => ({ getTab: () => true, openTab }),
        mounted: {
          getSnapshot: () => mounted,
          subscribe: (listener) => {
            sync = listener
            return () => {}
          },
        },
        openSession,
        afterRender: (callback) => {
          frame = callback
          return () => {}
        },
      })
      const pending = navigation.open('seat')
      expect(openSession).toHaveBeenCalledExactlyOnceWith('seat')
      expect(openTab).not.toHaveBeenCalled()
      mounted = superseded ? 'new-user-selection' : 'seat'
      sync()
      frame()
      await pending
      if (superseded) expect(openTab).not.toHaveBeenCalled()
      else
        expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ type: 'dev-kit:agent-tree' }), {
          sessionId: 'seat',
        })
      navigation.dispose()
    }
  })
  it('keeps retained legacy menu directory actions and only reports known status', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: Date.now() } }
    const store = {
      getSnapshot: () => ({ status: 'ready', snapshot: data }),
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      refresh: vi.fn(),
    }
    const props = {
      ctx: { get: () => undefined },
      store,
      launcherState: client.__pure.createLauncherState(),
      sessionId: 'seat',
      visible: true,
      surface: 'dialog',
      onSurfaceClose: vi.fn(),
    }
    const tree = renderOpenDirectoryMenu(driver, client, props)
    expect(elements(tree).some((e) => e.type === 'Menu')).toBe(true)
    expect(elements(tree).some((e) => e.props['data-git-state'] === 'dirty')).toBe(true)
    expect(elements(tree).some((e) => e.props['data-git-state'] === 'clean')).toBe(false)
    driver.dispose()
  })
})
