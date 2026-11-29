// @vitest-environment jsdom
/**
 * Pane behaviour against real DOM: the outline is only useful if rows appear,
 * filtering narrows them, and a row click scrolls the chat instead of guessing.
 * The loaded window is only the newest part of a long Session, so the list's top
 * edge is also the way back into older history.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { OutlineBody } from '../../src/client/outline/OutlineBody.tsx'
import { COPY } from '../../src/client/outline/locales.ts'
import type {
  ChatSnapshotLike,
  ObservableLike,
  SessionsLike,
  UiConversationLike,
} from '../../src/client/outline/dsh-contract.ts'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const zh = {
  title: '大纲',
  empty: '暂无大纲内容',
  emptyHint: '发送一条消息，或等待助手回复中出现标题',
  'search.placeholder': '搜索大纲…',
  userImageOnly: '图片',
  'search.clear': '清除搜索',
  'action.expandAll': '展开全部',
  'action.collapseAll': '收起全部',
  'action.bookmarkMode': '只看收藏',
  'action.copy': '复制大纲',
  'action.copied': '已复制',
  'action.bookmarkAdd': '收藏',
  'action.bookmarkRemove': '取消收藏',
  'action.scrollTop': '回到顶部',
  'action.scrollBottom': '回到底部',
  'action.unlocatable': '当前节点暂不可定位',
  'history.loadOlder': '加载更早历史',
  'history.loadingOlder': '正在加载更早历史…',
} as Record<string, string>

const t = (key: string): string => zh[key] ?? key

/** The rendered pane, so queries never match the fake chat body behind it. */
const pane = () => within(screen.getByRole('region', { name: '大纲' }))

function chatSnapshot(): ChatSnapshotLike {
  return {
    legacy: {
      nodes: [
        { kind: 'user', content: [{ type: 'text', text: '先看仓库关系' }] },
        { kind: 'assistant', blocks: [{ kind: 'text', text: '## 关系\n正文\n### 细节' }] },
        { kind: 'user', content: [{ type: 'text', text: '再看 skills' }] },
        { kind: 'assistant', blocks: [{ kind: 'text', text: '## 结构' }] },
      ],
      partial: null,
    },
  } as ChatSnapshotLike
}

function source(snapshot: ChatSnapshotLike | undefined): ObservableLike<ChatSnapshotLike | undefined> {
  return { getSnapshot: () => snapshot, subscribe: () => () => {} }
}

function ui(snapshot?: ChatSnapshotLike): UiConversationLike {
  return { binding: () => ({ target: () => source(snapshot) }) } as unknown as UiConversationLike
}

/**
 * A Session whose history window reports `hasMore`, with a load that publishes
 * a fresh snapshot (the Host rebuilds it too, so identity must move) and then
 * settles back to idle.
 */
function fakeSessions(initial: { hasMore: boolean; loadingOlder?: boolean }) {
  let current = { hasMore: initial.hasMore, loadingOlder: initial.loadingOlder ?? false }
  const listeners = new Set<() => void>()
  const publish = (next: Partial<typeof current>): void => {
    current = { ...current, ...next }
    for (const listener of listeners) listener()
  }
  const loadOlder = vi.fn(() => {
    publish({ loadingOlder: true })
    return Promise.resolve().then(() => publish({ loadingOlder: false }))
  })
  const session = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    loadOlder,
  }
  return {
    loadOlder,
    service: { binding: () => ({ session }) } as unknown as SessionsLike,
  }
}

function body(overrides: Partial<Parameters<typeof OutlineBody>[0]> = {}) {
  return render(
    <OutlineBody
      sessionId="session-1"
      visible
      uiConversation={() => ui(chatSnapshot())}
      sessions={() => undefined}
      t={t}
      {...overrides}
    />,
  )
}

/** A chat root shaped like the rc.5 seat, so DOM anchoring has something real to find. */
function chatRoot(): HTMLElement {
  const root = document.createElement('div')
  root.dataset.slot = 'conversation.chat.flow'
  root.innerHTML = [
    '<div data-chat-flow-kind="user">先看仓库关系</div>',
    '<h2>关系</h2>',
    '<h3>细节</h3>',
    '<div data-chat-flow-kind="user">再看 skills</div>',
    '<h2>结构</h2>',
  ].join('')
  root.scrollTo = vi.fn()
  document.body.append(root)
  return root
}

describe('outline pane body', () => {
  it('opens on questions only, with no depth strip of its own', () => {
    chatRoot()
    body()
    expect(pane().getByText('先看仓库关系')).toBeTruthy()
    expect(pane().getByText('再看 skills')).toBeTruthy()
    expect(pane().queryByText('关系')).toBeNull()
    // The strip duplicated the toolbar's expand/collapse toggle whenever the
    // conversation used a single heading level, so it is gone outright.
    expect(pane().queryByRole('group', { name: '显示层级' })).toBeNull()
    expect(pane().queryByRole('button', { name: 'H2' })).toBeNull()
  })

  it('shows the question itself, with no sequence badge in front of it', () => {
    chatRoot()
    body()
    const row = pane().getByText('先看仓库关系').closest('[data-dsho-id]')
    // A long Session only loads its newest window, so a per-row number counted
    // from the top of whatever was loaded and renumbered itself on every page.
    expect(row?.textContent).toBe('先看仓库关系')
  })

  it('asks for no copy the tab does not ship', () => {
    const missing = new Set<string>()
    const shipped = (key: string): string => {
      const value = (COPY.zh as Record<string, string>)[key]
      if (value === undefined) missing.add(key)
      return value ?? key
    }
    chatRoot()
    const pane_ = body({ t: shipped, sessions: () => fakeSessions({ hasMore: true }).service })
    pane_.unmount()
    render(
      <OutlineBody
        sessionId={undefined}
        visible
        uiConversation={() => ui(undefined)}
        sessions={() => undefined}
        t={shipped}
      />,
    )
    // A key the dictionary does not carry renders as the key itself, which is how
    // the empty state used to read "panel.empty" instead of its sentence.
    expect([...missing]).toEqual([])
  })

  it('reveals every heading from the toolbar toggle', () => {
    chatRoot()
    body()
    fireEvent.click(pane().getByRole('button', { name: '展开全部' }))
    expect(pane().getByText('关系')).toBeTruthy()
    expect(pane().getByText('细节')).toBeTruthy()
    fireEvent.click(pane().getByRole('button', { name: '收起全部' }))
    expect(pane().queryByText('关系')).toBeNull()
  })

  it('remembers the expand toggle across mounts instead of a depth', () => {
    chatRoot()
    const first = body()
    fireEvent.click(pane().getByRole('button', { name: '展开全部' }))
    expect(pane().getByText('细节')).toBeTruthy()
    first.unmount()
    // A fresh mount reads the stored intent back. Storing the depth instead
    // would open this conversation on whatever number it happened to have.
    body()
    expect(pane().getByText('细节')).toBeTruthy()
    expect(pane().getByRole('button', { name: '收起全部' })).toBeTruthy()
  })

  it('offers the whole question in a hover bubble, not just the summary line', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    chatRoot()
    body({
      uiConversation: () =>
        ui({
          legacy: {
            nodes: [{ kind: 'user', content: [{ type: 'text', text: '第一行\n第二行' }] }],
            partial: null,
          },
        } as ChatSnapshotLike),
    })
    const row = pane().getByText('第一行').closest('[data-dsho-id]')
    expect(row).toBeTruthy()
    // The summary line alone is not a bubble: the anchor carries no native title.
    expect(row!.getAttribute('title')).toBeNull()
    // React synthesises onPointerEnter from pointerover, not from pointerenter.
    fireEvent.pointerOver(row!)
    // The bubble is rendered hidden until it is measured, so it is outside the
    // accessibility tree; `hidden: true` is what lets the query reach it.
    const bubble = await screen.findByRole('tooltip', { hidden: true })
    expect(bubble.textContent).toBe('第一行\n第二行')
    fireEvent.pointerLeave(row!)
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })

  it('gives a single-line question no bubble at all', () => {
    chatRoot()
    body({
      uiConversation: () =>
        ui({
          legacy: { nodes: [{ kind: 'user', content: [{ type: 'text', text: '只有一行' }] }], partial: null },
        } as ChatSnapshotLike),
    })
    const row = pane().getByText('只有一行').closest('[data-dsho-id]')
    fireEvent.pointerOver(row!)
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })

  it('labels an image-only question instead of showing its placeholder', () => {
    chatRoot()
    body({
      uiConversation: () =>
        ui({
          legacy: {
            nodes: [
              {
                kind: 'user',
                content: [{ type: 'text', text: '[Image "shot.png" transcribed by the vision bridge]' }],
              },
            ],
            partial: null,
          },
        } as ChatSnapshotLike),
    })
    expect(pane().getByText('图片')).toBeTruthy()
    expect(pane().queryByText(/transcribed by the vision bridge/)).toBeNull()
  })

  it('filters rows while searching', () => {
    chatRoot()
    body()
    fireEvent.change(pane().getByRole('searchbox'), { target: { value: '结构' } })
    expect(pane().queryByText('先看仓库关系')).toBeNull()
    expect(pane().getByText('再看 skills')).toBeTruthy()
  })

  it('scrolls the chat and flashes the target when a row is clicked', () => {
    const root = chatRoot()
    Element.prototype.scrollIntoView = vi.fn()
    body()
    fireEvent.click(pane().getByText('再看 skills'))
    const scrolled =
      (Element.prototype.scrollIntoView as unknown as ReturnType<typeof vi.fn>).mock.calls.length +
      (root.scrollTo as ReturnType<typeof vi.fn>).mock.calls.length
    expect(scrolled).toBeGreaterThan(0)
    expect(document.querySelector('.dsho-anchor-flash')).not.toBeNull()
  })

  it('reports an unlocatable row instead of scrolling somewhere wrong', () => {
    body()
    fireEvent.click(pane().getByText('再看 skills'))
    expect(pane().getByText('当前节点暂不可定位')).toBeTruthy()
  })

  it('expands and collapses every level from the toolbar', () => {
    chatRoot()
    body()
    fireEvent.click(pane().getByRole('button', { name: '展开全部' }))
    expect(pane().getByText('细节')).toBeTruthy()
    fireEvent.click(pane().getByRole('button', { name: '收起全部' }))
    expect(pane().queryByText('关系')).toBeNull()
  })

  it('toggles bookmark mode and filters to bookmarked rows', () => {
    chatRoot()
    body()
    fireEvent.click(pane().getByRole('button', { name: '只看收藏' }))
    expect(pane().getByText('暂无大纲内容')).toBeTruthy()
  })

  it('stays empty when the Chat service is absent instead of blocking the tab', () => {
    render(
      <OutlineBody sessionId="session-1" visible uiConversation={() => undefined} sessions={() => undefined} t={t} />,
    )
    expect(screen.getByText('暂无大纲内容')).toBeTruthy()
  })

  it('shows the empty state without a session', () => {
    render(
      <OutlineBody
        sessionId={undefined}
        visible
        uiConversation={() => ui(undefined)}
        sessions={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText('暂无大纲内容')).toBeTruthy()
  })
})

describe('older history', () => {
  const list = (): HTMLElement => {
    const found = document.querySelector('[data-dsho-list]')
    expect(found).toBeTruthy()
    return found as HTMLElement
  }

  it('offers the older page as a row while the window is not at the start', () => {
    chatRoot()
    body({ sessions: () => fakeSessions({ hasMore: true }).service })
    expect(pane().getByRole('button', { name: '加载更早历史' })).toBeTruthy()
  })

  it('offers nothing once the window reaches the start of history', () => {
    chatRoot()
    body({ sessions: () => fakeSessions({ hasMore: false }).service })
    expect(pane().queryByRole('button', { name: '加载更早历史' })).toBeNull()
  })

  it('requests one page from that row and reports the wait', async () => {
    chatRoot()
    const fake = fakeSessions({ hasMore: true })
    body({ sessions: () => fake.service })
    fireEvent.click(pane().getByRole('button', { name: '加载更早历史' }))
    expect(fake.loadOlder).toHaveBeenCalledTimes(1)
    const busy = pane().getByRole('button', { name: '正在加载更早历史…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    // 请求结束后回到可点状态，用户想要下一页可以再点一次
    await screen.findByRole('button', { name: '加载更早历史' })
  })

  it('pages from the top edge only after an upward gesture', async () => {
    chatRoot()
    const fake = fakeSessions({ hasMore: true })
    body({ sessions: () => fake.service })
    const scroller = list()
    // 停在中段：不请求
    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    expect(fake.loadOlder).not.toHaveBeenCalled()
    // 滑到顶：请求一页
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    expect(fake.loadOlder).toHaveBeenCalledTimes(1)
    // 一次上滑只换一页：没有新的上滑手势时，停在顶部不再连发
    await screen.findByRole('button', { name: '加载更早历史' })
    fireEvent.scroll(scroller)
    expect(fake.loadOlder).toHaveBeenCalledTimes(1)
    // 离开顶部再滑回来，才算下一次上滑
    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    expect(fake.loadOlder).toHaveBeenCalledTimes(2)
  })

  it('does not page history for a pane the user is not looking at', () => {
    chatRoot()
    const fake = fakeSessions({ hasMore: true })
    body({ sessions: () => fake.service, visible: false })
    const scroller = list()
    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    expect(fake.loadOlder).not.toHaveBeenCalled()
  })
})
