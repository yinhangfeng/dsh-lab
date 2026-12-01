// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkspaceHeader,
  type WorkspaceHeaderLabels,
  type WorkspaceHeaderProps,
} from '../../src/client/organization/WorkspaceHeader.tsx'

// Actual public rc.5 Menu/Tooltip/Icons are mounted in jsdom. Only geometry is fake;
// this does not certify browser fitting, sticky layout, theme colors or the sprite.
if (!('ResizeObserver' in globalThis)) {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
}

const COPY: Record<'en' | 'zh', WorkspaceHeaderLabels> = {
  en: {
    expand: 'Expand Long workspace name',
    collapse: 'Collapse Long workspace name',
    newSession: 'New session in Long workspace name',
    newCategory: 'New category in Long workspace name',
    organize: 'Organize uncategorized',
    menu: 'Workspace actions for Long workspace name',
    classificationOn: 'Enable classification',
    classificationOff: 'Disable classification',
    editDefaults: 'Edit workspace',
    countsDescription: 'To handle 0 / Running 0 / Total 0',
  },
  zh: {
    expand: '展开长工作区名称',
    collapse: '折叠长工作区名称',
    newSession: '在长工作区名称中新建会话',
    newCategory: '在长工作区名称中新建分类',
    organize: '整理未分类',
    menu: '长工作区名称的工作区操作',
    classificationOn: '开启分类',
    classificationOff: '关闭分类',
    editDefaults: '编辑工作区',
    countsDescription: '运行中 0 / 待处理 0 / 总数 0',
  },
}

function props(language: 'en' | 'zh' = 'en'): WorkspaceHeaderProps {
  return {
    name: 'Long workspace name',
    path: '/workspace/private-path-not-an-owner',
    workspaceKey: 'native-workspace-id',
    contentId: 'workspace-content',
    expanded: true,
    classificationEnabled: true,
    counts: { running: 0, attention: 0, total: 0 },
    active: true,
    canConfigure: true,
    onToggle: vi.fn(),
    onClassificationChange: vi.fn(),
    onCreateSession: vi.fn(),
    onCreateCategory: vi.fn(),
    labels: COPY[language],
  }
}
function openMenu(p: WorkspaceHeaderProps) {
  const trigger = screen.getByRole('button', { name: p.labels.menu })
  trigger.focus()
  fireEvent.click(trigger)
  return trigger
}
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('pure native-density Workspace header', () => {
  it.each(['en', 'zh'] as const)(
    'keeps zero and nonzero counters in attention/running/total order (%s)',
    (language) => {
      const p = props(language)
      const view = render(<WorkspaceHeader {...p} />)
      // The counters are three state spans now, so they are found by their described label.
      expect(screen.getByLabelText(p.labels.countsDescription).textContent).toBe('0/0/0')
      const countsDescription =
        language === 'en' ? 'To handle 3 / Running 12 / Total 123' : '待处理 3 / 运行中 12 / 总数 123'
      view.rerender(
        <WorkspaceHeader
          {...p}
          expanded={false}
          counts={{ running: 12, attention: 3, total: 123 }}
          labels={{ ...p.labels, countsDescription }}
        />,
      )
      expect(screen.getByLabelText(countsDescription).textContent).toBe('3/12/123')
      const disclosure = screen.getByRole('button', { name: p.labels.expand })
      expect(disclosure.getAttribute('aria-description')).toBe(countsDescription)
      expect(disclosure.getAttribute('aria-expanded')).toBe('false')
      expect(disclosure.hasAttribute('aria-controls')).toBe(false)
    },
  )

  it('marks the folder of the Workspace that holds the current Session', () => {
    const p = props(),
      view = render(<WorkspaceHeader {...p} />)
    const folder = () => document.querySelector('[data-leading-icon="folder"]')
    expect(folder()?.hasAttribute('data-current')).toBe(false)
    view.rerender(<WorkspaceHeader {...p} current />)
    expect(folder()?.getAttribute('data-current')).toBe('')
    // Collapsing keeps the mark: the official row marks a collapsed holder too.
    view.rerender(<WorkspaceHeader {...p} current expanded={false} />)
    expect(folder()?.getAttribute('data-current')).toBe('')
    // The synthetic ungrouped bucket has no folder to mark.
    view.rerender(<WorkspaceHeader {...p} current configurable={false} />)
    expect(folder()).toBeNull()
  })
  it('shares one leading slot between native folder and disclosure arrow, without a FLIP row key', () => {
    const p = props()
    const view = render(<WorkspaceHeader {...p} />)
    let disclosure = screen.getByRole('button', { name: p.labels.collapse })
    expect(disclosure.getAttribute('aria-controls')).toBe(p.contentId)
    expect(disclosure.querySelector('[data-expanded] [data-icon="dsw-icon-triangle-right-fill-regular"]')).toBeTruthy()
    expect(disclosure.querySelector('[data-icon="dsw-icon-folder-open-regular"]')).toBeTruthy()
    expect(disclosure.querySelectorAll('svg')).toHaveLength(2)
    const slot = disclosure.querySelector('[data-folder]')!
    expect(disclosure.querySelectorAll('[data-folder]')).toHaveLength(1)
    expect(slot.querySelector('[data-leading-icon="folder"]')).toBeTruthy()
    expect(slot.querySelector('[data-leading-icon="arrow"]')).toBeTruthy()
    expect(slot.children).toHaveLength(2)
    fireEvent.click(disclosure, { detail: 0 }) // The native button receives keyboard-origin clicks too.
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    view.rerender(<WorkspaceHeader {...p} expanded={false} name="Renamed workspace" path="/renamed/path" />)
    disclosure = screen.getByRole('button', { name: p.labels.expand })
    expect(disclosure.querySelector('[data-expanded]')).toBeNull()
    expect(disclosure.querySelector('[data-icon="dsw-icon-folder-close-regular"]')).toBeTruthy()
    expect(document.querySelector('header')?.getAttribute('data-workspace-key')).toBe(p.workspaceKey)
    expect(document.querySelector('header [data-row-key], header[data-row-key]')).toBeNull()
    expect(screen.getByText('Renamed workspace').getAttribute('title')).toBe('Renamed workspace')
    expect(disclosure.getAttribute('aria-label')).not.toContain('/renamed/path')
    expect(screen.queryByText('/renamed/path')).toBeNull()
    expect(document.querySelector('button button')).toBeNull()
  })

  it('keeps native creation in the row and moves category creation into the owned menu', () => {
    const p = props()
    const batch = vi.fn()
    const view = render(<WorkspaceHeader {...p} extraActions={<button onClick={batch}>Batch</button>} />)
    const session = screen.getByRole('button', { name: p.labels.newSession })
    expect(session.querySelector('[data-icon="dsw-icon-new-chat-outline-regular"]')).toBeTruthy()
    expect(screen.queryByRole('button', { name: p.labels.newCategory })).toBeNull()
    fireEvent.click(session)
    openMenu(p)
    fireEvent.click(screen.getByRole('menuitem', { name: p.labels.newCategory }))
    fireEvent.click(screen.getByRole('button', { name: 'Batch' }))
    expect(p.onCreateSession).toHaveBeenCalledTimes(1)
    expect(p.onCreateCategory).toHaveBeenCalledTimes(1)
    expect(batch).toHaveBeenCalledTimes(1)
    expect(p.onToggle).not.toHaveBeenCalled()
    const buttons = view.container.querySelectorAll('button')
    // Native trailing order: the shared menu trigger leads the strip and creation closes it.
    expect(buttons[buttons.length - 1]?.getAttribute('aria-label')).toBe(p.labels.newSession)
    expect(buttons[buttons.length - 2]?.textContent).toBe('Batch')
    expect(buttons[buttons.length - 3]?.getAttribute('aria-label')).toBe(p.labels.menu)
    expect(document.querySelector('button button')).toBeNull()
  })

  it.each([true, false])(
    'emits only the inverse policy and waits for external props (enabled=%s)',
    (classificationEnabled) => {
      const p = { ...props(), classificationEnabled }
      const view = render(<WorkspaceHeader {...p} />)
      const actionLabel = classificationEnabled ? p.labels.classificationOff : p.labels.classificationOn
      openMenu(p)
      fireEvent.click(screen.getByRole('menuitem', { name: actionLabel }))
      expect(p.onClassificationChange).toHaveBeenCalledExactlyOnceWith(!classificationEnabled)
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.queryByRole('button', { name: p.labels.newCategory })).toBeNull()
      openMenu(p)
      expect(Boolean(screen.queryByRole('menuitem', { name: p.labels.newCategory }))).toBe(classificationEnabled)
      expect(screen.getByRole('menuitem', { name: actionLabel })).toBeTruthy()
      view.rerender(<WorkspaceHeader {...p} classificationEnabled={!classificationEnabled} />)
      expect(
        screen.getByRole('menuitem', {
          name: classificationEnabled ? p.labels.classificationOn : p.labels.classificationOff,
        }),
      ).toBeTruthy()
      expect(Boolean(screen.queryByRole('menuitem', { name: p.labels.newCategory }))).toBe(!classificationEnabled)
    },
  )

  it('offers organize only in the owned menu, never as a second header control', () => {
    const p = props()
    const open = vi.fn()
    render(<WorkspaceHeader {...p} organize={{ count: 7, open }} />)
    // The row keeps native creation and the menu; the count lives on the menu item.
    expect(screen.getByRole('button', { name: p.labels.newSession })).toBeTruthy()
    expect(screen.queryByRole('button', { name: p.labels.organize })).toBeNull()
    openMenu(p)
    fireEvent.click(screen.getByRole('menuitem', { name: `${p.labels.organize} (7)` }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('disables policy/category mutation when not ready, pending or read-only, but not browsing or native creation', () => {
    const p = { ...props(), canConfigure: false }
    render(<WorkspaceHeader {...p} />)
    const trigger = openMenu(p) as HTMLButtonElement
    const category = screen.getByRole('menuitem', { name: p.labels.newCategory }) as HTMLButtonElement
    expect(category.disabled).toBe(true)
    fireEvent.click(category)
    expect(p.onCreateCategory).not.toHaveBeenCalled()
    expect(trigger.disabled).toBe(false)
    const item = screen.getByRole('menuitem', { name: p.labels.classificationOff }) as HTMLButtonElement
    expect(item.disabled).toBe(true)
    fireEvent.click(item)
    expect(p.onClassificationChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: p.labels.collapse }))
    fireEvent.click(screen.getByRole('button', { name: p.labels.newSession }))
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    expect(p.onCreateSession).toHaveBeenCalledTimes(1)
  })

  it('applies a canConfigure change to an already-open menu before a selection', () => {
    const p = props()
    const view = render(<WorkspaceHeader {...p} />)
    openMenu(p)
    view.rerender(<WorkspaceHeader {...p} canConfigure={false} />)
    fireEvent.click(screen.getByRole('menuitem', { name: p.labels.classificationOff }))
    expect(p.onClassificationChange).not.toHaveBeenCalled()
  })

  it('dismisses the menu on deactivation and scope replacement without blocking native creation or disclosure', () => {
    const p = props()
    const view = render(<WorkspaceHeader {...p} />)
    openMenu(p)
    view.rerender(<WorkspaceHeader {...p} active={false} canConfigure={false} />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect((screen.getByRole('button', { name: p.labels.menu }) as HTMLButtonElement).disabled).toBe(true)
    const session = screen.getByRole('button', { name: p.labels.newSession }) as HTMLButtonElement
    expect(session.disabled).toBe(false)
    fireEvent.click(session)
    fireEvent.click(screen.getByRole('button', { name: p.labels.collapse }))
    expect(p.onCreateSession).toHaveBeenCalledTimes(1)
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    view.rerender(<WorkspaceHeader {...p} />)
    expect(screen.queryByRole('menu')).toBeNull()
    openMenu(p)
    view.rerender(<WorkspaceHeader {...p} workspaceKey="another-native-id" />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(p.onClassificationChange).not.toHaveBeenCalled()
  })

  it('leaves synthetic orphan headers without Workspace chrome but keeps category creation and the switch', () => {
    const p = { ...props(), configurable: false, classificationConfigurable: true }
    render(<WorkspaceHeader {...p} />)
    // The bucket has no folder, but its own scope owns the classification preference.
    openMenu(p)
    expect(screen.getByRole('menuitem', { name: p.labels.newCategory })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: p.labels.classificationOff })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: p.labels.newCategory }), { key: 'Escape' })
    expect(screen.getByRole('button', { name: p.labels.collapse }).querySelectorAll('svg')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: p.labels.collapse }))
    fireEvent.click(screen.getByRole('button', { name: p.labels.newSession }))
    expect(p.onToggle).toHaveBeenCalledTimes(1)
    expect(p.onCreateSession).toHaveBeenCalledTimes(1)
    expect(p.onClassificationChange).not.toHaveBeenCalled()
  })

  it('keeps the switch reachable on a bucket that has no categories yet', () => {
    // Off is the bucket's default, so the menu must exist with the switch alone:
    // category creation is absent exactly when classification is off.
    const p = {
      ...props(),
      configurable: false,
      classificationConfigurable: true,
      classificationEnabled: false,
      onCreateCategory: undefined,
      onCreateSession: undefined,
    }
    render(<WorkspaceHeader {...p} />)
    openMenu(p)
    expect(screen.queryByRole('menuitem', { name: p.labels.newCategory })).toBeNull()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: p.labels.classificationOn }), { key: 'Tab' })
    expect(p.onClassificationChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('omits absent optional create actions while keeping classification and disclosure available', () => {
    const p = props()
    render(<WorkspaceHeader {...p} path={undefined} onCreateSession={undefined} onCreateCategory={undefined} />)
    expect(screen.queryByRole('button', { name: p.labels.newSession })).toBeNull()
    expect(screen.queryByRole('button', { name: p.labels.newCategory })).toBeNull()
    openMenu(p)
    expect(screen.getByRole('menuitem', { name: p.labels.classificationOff })).toBeTruthy()
  })

  it('uses the public Menu keyboard Escape, selection and outside-pointer focus lifecycle', async () => {
    // Category creation is omitted so the menu holds exactly the policy item.
    const p = props()
    const view = render(<WorkspaceHeader {...p} onCreateCategory={undefined} />)
    const trigger = openMenu(p)
    let item = screen.getByRole('menuitem', { name: p.labels.classificationOff })
    expect(document.activeElement).toBe(item)
    fireEvent.keyDown(item, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(p.onClassificationChange).not.toHaveBeenCalled()
    openMenu(p)
    item = screen.getByRole('menuitem', { name: p.labels.classificationOff })
    fireEvent.keyDown(item, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(item)
    fireEvent.keyDown(item, { key: 'Tab' })
    expect(p.onClassificationChange).toHaveBeenCalledExactlyOnceWith(false)
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    openMenu(p)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    openMenu(p)
    view.unmount()
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(p.onClassificationChange).toHaveBeenCalledTimes(1)
  })

  it('keeps the full path in a public keyboard-focus Tooltip, never as visible owner/name text', () => {
    const p = { ...props(), name: 'Very long workspace name <not markup> '.repeat(12) }
    render(<WorkspaceHeader {...p} />)
    const disclosure = screen.getByRole('button', { name: p.labels.collapse })
    fireEvent.keyDown(document, { key: 'Tab' })
    fireEvent.focus(disclosure)
    // Ordinary Tooltip bubbles have no id/aria-describedby in public rc.5;
    // only openOnClick explanations associate an id. Do not pin a disclosure tooltip.
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(p.path)
    expect(disclosure.getAttribute('aria-label')).toBe(p.labels.collapse)
    expect(document.querySelector('header')?.getAttribute('data-workspace-key')).toBe(p.workspaceKey)
    expect(screen.getByText(p.name.trim()).getAttribute('title')).toBe(p.name)
    expect(disclosure.querySelector('not')).toBeNull()
    fireEvent.blur(disclosure)
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
  })
})
