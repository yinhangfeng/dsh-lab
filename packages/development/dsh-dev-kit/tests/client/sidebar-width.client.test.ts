// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clampSidebarWidth,
  createSidebarWidthMemory,
  firstTrackWidth,
  readStoredWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_KEY,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  sidebarWidthEnabled,
} from '../../src/client/sidebar-width.ts'

function memory(initial?: string) {
  const values = new Map<string, string>(initial === undefined ? [] : [[SIDEBAR_WIDTH_KEY, initial]])
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  }
}

function form(enabled: boolean) {
  const listeners = new Set<() => void>()
  let value = enabled
  return {
    getSnapshot: () => ({ status: 'ready', value: { sidebarWidthMemory: value } }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next: boolean) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

/** The shell's frame plus the splitter that owns the width action. */
function mountShell(template = '280px minmax(0px, 1fr) minmax(0px, 0px)') {
  const frame = document.createElement('div')
  frame.style.gridTemplateColumns = template
  const sidebar = document.createElement('div')
  sidebar.setAttribute('data-sidebar-workspace-header', '')
  const handle = document.createElement('div')
  handle.dataset.side = 'sidebar'
  const events: string[] = []
  let origin = 0
  handle.addEventListener('pointerdown', (event) => {
    origin = (event as PointerEvent).clientX
    events.push('down')
  })
  handle.addEventListener('pointermove', (event) => {
    // The shell's own rule: the base width plus the pointer delta.
    const dx = (event as PointerEvent).clientX - origin
    frame.style.gridTemplateColumns = `${String(280 + Math.round(dx))}px minmax(0px, 1fr) minmax(0px, 0px)`
    events.push('move')
  })
  handle.addEventListener('pointerup', () => events.push('up'))
  sidebar.appendChild(handle)
  frame.appendChild(sidebar)
  document.body.appendChild(frame)
  return { frame, handle, events }
}

const run = (task: () => void) => task()

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('sidebar width bounds', () => {
  it('reads the leading track and refuses a width the viewport cannot spare', () => {
    expect(firstTrackWidth('280px minmax(0px, 1fr) minmax(0px, 0px)')).toBe(280)
    expect(firstTrackWidth('1fr 280px')).toBeUndefined()
    expect(clampSidebarWidth(10, 1280)).toBe(SIDEBAR_WIDTH_MIN)
    expect(clampSidebarWidth(9999, 1280)).toBe(SIDEBAR_WIDTH_MAX)
    expect(clampSidebarWidth(420, 900)).toBeUndefined()
    expect(clampSidebarWidth(420, 1080)).toBe(360)
    expect(clampSidebarWidth(Number.NaN, 1280)).toBe(SIDEBAR_WIDTH_DEFAULT)
  })
  it('ignores missing, malformed and out-of-range storage values', () => {
    expect(readStoredWidth(memory())).toBeUndefined()
    expect(readStoredWidth(memory('wide'))).toBeUndefined()
    expect(readStoredWidth(memory('999'))).toBeUndefined()
    expect(readStoredWidth(memory('520'))).toBeUndefined()
    expect(readStoredWidth(memory('360'))).toBe(360)
    expect(
      readStoredWidth({
        getItem: () => {
          throw new Error('blocked')
        },
        setItem: () => undefined,
      }),
    ).toBeUndefined()
  })
  it('only accepts an explicit true', () => {
    expect(sidebarWidthEnabled(true)).toBe(true)
    expect(sidebarWidthEnabled('true')).toBe(false)
    expect(sidebarWidthEnabled({ enabled: true })).toBe(false)
  })
})

describe('sidebar width memory', () => {
  it('drives the shell splitter to the remembered width', async () => {
    const { frame, events } = mountShell()
    const controller = createSidebarWidthMemory({ form: form(true), storage: memory('360'), document, schedule: run })
    await vi.waitFor(() => expect(frame.style.gridTemplateColumns.startsWith('360px')).toBe(true))
    // pointerup 与宽度更新不在同一次调度里，慢机器上会晚一拍到达
    await vi.waitFor(() => expect(events).toEqual(['down', 'move', 'up']))
    controller.dispose()
  })
  it('does nothing while the switch is off', async () => {
    const { frame, events } = mountShell()
    const settings = form(false)
    const controller = createSidebarWidthMemory({ form: settings, storage: memory('360'), document, schedule: run })
    await Promise.resolve()
    expect(events).toEqual([])
    expect(frame.style.gridTemplateColumns.startsWith('280px')).toBe(true)
    settings.set(true)
    await vi.waitFor(() => expect(frame.style.gridTemplateColumns.startsWith('360px')).toBe(true))
    controller.dispose()
  })
  it('leaves collapsed, drawer and unaffordable layouts alone', async () => {
    const collapsed = mountShell('56px minmax(0px, 1fr) minmax(0px, 0px)')
    const first = createSidebarWidthMemory({ form: form(true), storage: memory('360'), document, schedule: run })
    await Promise.resolve()
    expect(collapsed.events).toEqual([])
    first.dispose()
    document.body.innerHTML = ''

    const narrow = mountShell()
    Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true })
    const second = createSidebarWidthMemory({ form: form(true), storage: memory('420'), document, schedule: run })
    await Promise.resolve()
    expect(narrow.events).toEqual([])
    second.dispose()
  })
  it('records the width of a real drag', () => {
    const { frame, handle } = mountShell()
    const storage = memory('360')
    const controller = createSidebarWidthMemory({ form: form(false), storage, document, schedule: run })
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    frame.style.gridTemplateColumns = '400px minmax(0px, 1fr) minmax(0px, 0px)'
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    expect(storage.values.get(SIDEBAR_WIDTH_KEY)).toBe('400')
    controller.dispose()
  })
})
