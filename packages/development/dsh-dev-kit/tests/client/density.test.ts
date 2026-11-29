import { describe, expect, it, vi } from 'vitest'
import { contents, elements, hookDriver, loadClient, snapshot } from './harness.ts'

async function fixture(multi = false) {
  const driver = hookDriver(),
    { client } = await loadClient(driver.react),
    data = snapshot()
  if (!multi) data.agents = [data.agents[0]!]
  data.agents[0]!.directories[0]!.repo = 'a'
  const store = {
    getSnapshot: () => ({ status: 'ready', snapshot: data }),
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh: vi.fn(),
  }
  const launcherState = client.__pure.createLauncherState()
  const props = {
    ctx: { get: () => ({ features: ['targetedOpen', 'tabMeta'], getTab: () => ({}), openTab: vi.fn() }) },
    store,
    launcherState,
    sessionId: 'seat',
    visible: true,
  }
  const render = () => driver.render(client.HeaderDirectoryMenu, props)
  elements(render())
    .find((e) => e.type === 'Button')!
    .props.onClick()
  return { driver, client, data, render }
}

describe('recent-directory information density', () => {
  it('always keeps a second path line, distinct cwd state and both direct actions without refresh clutter', async () => {
    const f = await fixture()
    try {
      const tree = f.render(),
        row = elements(tree).find(
          (e) =>
            e.props['data-dev-kit'] === 'launch-row' && elements(e).some((item) => item.props['data-directory-path']),
        )!
      expect(elements(row).find((e) => e.props['data-directory-path'])?.children).toEqual(['a'])
      expect(contents(row)).not.toContain('Main Agent')
      expect(contents(row)).toContain('cwd')
      const toolbar = elements(tree).find(
        (e) => e.props['data-dev-kit'] === 'launch-row' && e.props.className?.includes('workspace'),
      )!
      expect(
        elements(toolbar).filter(
          (e) => e.props['data-dev-kit'] === 'launch-action' || e.props['data-dev-kit'] === 'launch-main',
        ),
      ).toHaveLength(2)
      expect(elements(toolbar).filter((e) => e.type === 'a')).toHaveLength(1)
      expect(elements(tree).some((e) => e.props['aria-label'] === 'Refresh activity')).toBe(false)
      expect(elements(tree).filter((e) => e.props['aria-label']?.startsWith('Terminal:'))).toHaveLength(3)
      expect(elements(tree).filter((e) => e.props['aria-label']?.startsWith('code-server:'))).toHaveLength(3)
      expect(elements(tree).some((e) => e.props['data-dev-kit'] === 'launch-footer')).toBe(false)
    } finally {
      f.driver.dispose()
    }
  })
  it('keeps distinguishing worktree and nested paths, and preserves multi-Agent identity', async () => {
    const f = await fixture(true)
    try {
      f.data.agents[0]!.directories[0]!.path = '/workspace/nested/a'
      f.data.agents[0]!.currentCwd = '/workspace/nested/a/src'
      const tree = f.render(),
        row = elements(tree).find((e) => e.props['data-dev-kit'] === 'launch-row' && contents(e).includes('nested/a'))!
      expect(elements(row).find((e) => e.props['data-directory-path'])?.children).toEqual(['nested/a'])
      expect(contents(row)).toContain('Main Agent')
      expect(elements(tree).some((e) => e.props['data-current-cwd'])).toBe(true)
    } finally {
      f.driver.dispose()
    }
  })
})
