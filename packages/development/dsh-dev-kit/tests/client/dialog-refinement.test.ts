import { describe, expect, it, vi } from 'vitest'
import { bundleText, contents, elements, hookDriver, loadClient, snapshot, renderOpenDirectoryMenu } from './harness.ts'
import { summary } from './snapshot-fixture.ts'

const storeFor = (data: any) => ({
  getSnapshot: () => ({ status: 'ready', snapshot: data }),
  subscribe: () => () => {},
  retain: vi.fn(() => ({ dispose: vi.fn() })),
  refresh: vi.fn(),
})
describe('directory dialog and compact dirty-only metadata', () => {
  it('uses short Modal title without a visible Session label and hides root dot and clean/unknown badges', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    data.gitStatus = {
      '/workspace': { state: 'dirty', checkedAt: 1 },
      '/workspace/a': { state: 'clean', checkedAt: 1 },
      '/workspace/b': { state: 'unknown', checkedAt: 1 },
    }
    const props = {
      ctx: { get: () => undefined },
      store: storeFor(data),
      launcherState: client.__pure.createLauncherState(),
      sessionId: 'seat',
      surface: 'dialog',
      displayTitle: 'Long Session title that must never wrap the dialog heading',
    }
    const tree = driver.render(client.HeaderDirectoryMenu, props),
      modal = elements(tree).find((e) => e.type === 'Modal')!
    expect(modal.props.title).toBe('Task directories')
    expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'dialog-session')).toBe(false)
    expect(contents(tree)).not.toContain(props.displayTitle)
    expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'launch-main')).toBe(false)
    expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'directory-dialog-auxiliary')).toBe(false)
    expect(elements(tree).filter((e) => e.props['data-git-state'])).toHaveLength(0)
    expect(contents(tree)).not.toContain('Clean')
    expect(contents(tree)).not.toContain('Git status unknown')
    driver.dispose()
  })
  it('reserves launcher width only on the title line, leaving the path line full-width', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react)
    const tree = renderOpenDirectoryMenu(driver, client, {
      ctx: { get: () => undefined },
      store: storeFor(snapshot()),
      launcherState: client.__pure.createLauncherState(),
      sessionId: 'seat',
      surface: 'dialog',
    })
    const heading = elements(tree).find((e) => e.props['data-dev-kit'] === 'directory-heading')!
    expect(heading).toBeDefined()
    expect(bundleText).toContain('position:absolute')
    expect(bundleText).toContain('padding-right:64px')
    driver.dispose()
  })
  it('places cwd and dirty directly after the natural-width path, not in a trailing status column', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1 } }
    const tree = renderOpenDirectoryMenu(driver, client, {
      ctx: { get: () => undefined },
      store: storeFor(data),
      launcherState: client.__pure.createLauncherState(),
      sessionId: 'seat',
      surface: 'dialog',
    })
    const path = elements(tree).find((e) => e.props['data-directory-path'])!
    expect(path.props.style.flex).toBe('0 1 auto')
    const details = elements(tree).find((e) => e.children.includes(path))!
    expect(elements(details).findIndex((e) => e.props['data-current-cwd'])).toBeGreaterThan(
      elements(details).indexOf(path),
    )
    expect(elements(details).findIndex((e) => e.props['data-git-state'])).toBeGreaterThan(
      elements(details).findIndex((e) => e.props['data-current-cwd']),
    )
    driver.dispose()
  })
  it('keeps unresolved/ambiguous/absent cwd status unknown without showing a dirty icon', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1 } }
    data.agents[0]!.directories.push({ ...data.agents[0]!.directories[0]!, id: 'new-epoch' })
    expect(p.currentDirectorySummary(data)).toMatchObject({ dirty: false, state: 'unknown' })
    data.agents[0]!.coverage.status = 'start-only'
    expect(p.currentDirectorySummary(data)).toBeUndefined()
  })
  it('keeps root menu entry on one line without the redundant Workspace summary, including loading/failure', async () => {
    for (const status of ['ready', 'loading', 'failed']) {
      const driver = hookDriver(),
        { client } = await loadClient(driver.react),
        data = snapshot()
      data.agents[0]!.currentCwd = data.workspaceRoot!
      data.gitStatus = { '/workspace': { state: 'dirty', checkedAt: 1 } }
      const summaryStore = {
        ...storeFor(data),
        getSnapshot: () => ({ status, summary: { ...summary(), currentCwd: data.workspaceRoot } }),
      }
      const tree = driver.render(client.SessionDirectoryMenuItem, {
        summaryStore,
        surfaceState: client.__pure.createMenuSurfaceState(),
        sessionId: 'seat',
        useMenuOpenState: () => [true, vi.fn()],
        t: (key: string) => client.__pure.text.en[key] ?? key,
      })
      expect(contents(tree).trim()).toBe('Task directories')
      expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'session-menu-path')).toBe(false)
      // The lightweight More entry does not request or claim a current Git state.
      expect(elements(tree).some((e) => e.props['data-git-state'] === 'dirty')).toBe(false)
      driver.dispose()
    }
  })
  it('summarizes committed seat cwd (not most recent child activity) inside the Session menu item', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    data.agents[1]!.directories[0]!.lastTime = 9999
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1 } }
    const summaryStore = { ...storeFor(data), getSnapshot: () => ({ status: 'ready', summary: summary() }) },
      surfaceState = client.__pure.createMenuSurfaceState(),
      close = vi.fn()
    const tree = driver.render(client.SessionDirectoryMenuItem, {
      summaryStore,
      surfaceState,
      sessionId: 'seat',
      useMenuOpenState: () => [true, close],
      t: (key: string) => client.__pure.text.en[key] ?? key,
    })
    expect(contents(tree)).toContain('a/src')
    expect(elements(tree).some((e) => e.props['data-git-state'] === 'dirty')).toBe(false)
    expect(summaryStore.retain).toHaveBeenCalledWith('seat')
    elements(tree)
      .find((e) => e.type === 'Button')!
      .props.onClick()
    expect(surfaceState.getSnapshot().sessionId).toBe('seat')
    driver.dispose()
  })
})
