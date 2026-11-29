import { describe, expect, it, vi } from 'vitest'
import { bundleText, elements, hookDriver, loadClient, snapshot } from './harness.ts'

const zh: Record<string, string> = {
  title: '任务目录',
  workspace: '返回整个工作区',
  mainAgent: '主 Agent',
  folder: '打开文件夹',
  terminal: '新终端',
  codeServer: 'code-server',
  retry: '重新读取足迹',
  sidebarMode: '在侧栏打开',
  newTabMode: '新标签页打开',
  currentCwd: '当前 cwd',
}

describe('official controls and Chinese directory layout contract', () => {
  it('uses official Button/Tag/Icon components and never applies icon sizing to text actions', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    const store = {
      getSnapshot: () => ({ status: 'ready', snapshot: data }),
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      refresh: vi.fn(),
    }
    const launcherState = client.__pure.createLauncherState()
    launcherState.set({
      terminal: { open: vi.fn(), dispose: vi.fn() },
      codeServer: {
        open: vi.fn(),
        dispose: vi.fn(),
        modes: () => [
          { mode: 'sidebar', enabled: true },
          { mode: 'newTab', enabled: true },
        ],
      },
    })
    const props = {
      ctx: { get: () => undefined },
      store,
      launcherState,
      sessionId: 'seat',
      visible: true,
      t: (key: string) => zh[key] ?? key,
    }
    const render = () => driver.render(client.HeaderDirectoryMenu, props)
    try {
      let tree = render()
      expect(elements(tree).some((item) => item.type === 'button')).toBe(false)
      const trigger = elements(tree).find((item) => item.type === 'Button')!
      expect(trigger.props).toMatchObject({ variant: 'ghost', size: 'sm', 'aria-haspopup': 'menu' })
      trigger.props.onClick()
      tree = render()
      const buttons = elements(tree).filter((item) => item.type === 'Button')
      expect(buttons.length).toBeGreaterThan(4)
      for (const button of buttons) {
        expect(button.props.variant).toBe('ghost')
        expect(elements(button.children).some((item) => item.type === 'Button' || item.type === 'button')).toBe(false)
      }
      expect(buttons.some((item) => item.props['aria-label'] === '重新读取足迹')).toBe(false)
      expect(elements(tree).some((item) => item.type === 'a' && !item.props['aria-expanded'])).toBe(true)
      expect(bundleText).toContain('text-overflow:ellipsis')
      expect(bundleText).toContain('white-space:nowrap')
      expect(bundleText).toContain('position:absolute')
      // The merged sidebar shell carries the official scroll-fade placement, which is
      // the only grid-row user; DevKit's own row composition still places no cells.
      expect(bundleText.match(/grid-row:1/g) ?? []).toHaveLength(1)
      expect(elements(tree).filter((item) => item.type === 'Tag').length).toBeGreaterThan(0)
      // Tag does not forward native props: cwd/tooltip belong to its outer span.
      expect(
        elements(tree)
          .filter((item) => item.type === 'Tag')
          .every((item) => item.props.title === undefined && item.props['data-current-cwd'] === undefined),
      ).toBe(true)
      expect(elements(tree).some((item) => item.props['data-current-cwd'])).toBe(true)
      const icons = buttons.filter((item) => item.props['data-dev-kit'] === 'launch-action')
      // Icon-only actions carry an accessible name and an icon; the hover explanation
      // is a Tooltip bubble now, so it is no longer a native title on the button.
      expect(icons.every((item) => item.props['aria-label'] && item.props.icon)).toBe(true)
      expect(
        elements(tree).filter((item) => typeof item.props.label === 'string' && item.props.label.length > 0).length,
      ).toBeGreaterThan(0)
    } finally {
      driver.dispose()
    }
  })
})
