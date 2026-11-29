import { describe, expect, it, vi } from 'vitest'
import { OutlineManager } from '../../src/client/outline/model/outline-manager.ts'
import type { OutlineItem } from '../../src/client/outline/model/types.ts'

type SourceItem = Omit<OutlineItem, 'id'>

function source(): SourceItem[] {
  return [
    { level: 0, text: '问题一', isUserQuery: true, userIndex: 0 },
    { level: 2, text: '关系', headingIndex: 0 },
    { level: 3, text: '细节', headingIndex: 1 },
    { level: 0, text: '问题二', isUserQuery: true, userIndex: 1 },
    { level: 2, text: '结构', headingIndex: 2 },
  ]
}

/** A conversation whose deepest heading is H4 — deeper than `source()`. */
function deepSource(): SourceItem[] {
  return [
    { level: 0, text: '问题一', isUserQuery: true, userIndex: 0 },
    { level: 2, text: '关系', headingIndex: 0 },
    { level: 3, text: '细节', headingIndex: 1 },
    { level: 4, text: '更细', headingIndex: 2 },
  ]
}

function manager(options = {}): OutlineManager {
  const instance = new OutlineManager(options)
  instance.setItems(source())
  return instance
}

/** A manager with every level shown, for tests about collapse/search/bookmark state. */
function expanded(options = {}): OutlineManager {
  const instance = manager(options)
  instance.expandAll()
  return instance
}

describe('OutlineManager', () => {
  it('starts at questions only', () => {
    const state = manager().getState()
    expect(state.tree).toHaveLength(2)
    expect(state.expandLevel).toBe(0)
    expect(state.visible.map((node) => node.text)).toEqual(['问题一', '问题二'])
    expect(state.isAllExpanded).toBe(false)
    expect(state.bookmarkIds.size).toBe(0)
  })

  it('offers only questions when the conversation has no headings', () => {
    const instance = new OutlineManager()
    instance.setItems([{ level: 0, text: '只有问题', isUserQuery: true, userIndex: 0 }])
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['只有问题'])
  })

  it('notifies subscribers and unsubscribes', () => {
    const instance = expanded()
    const listener = vi.fn()
    const off = instance.subscribe(listener)
    instance.collapseAll()
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    instance.expandAll()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('persists the intent, not the depth it resolved to', () => {
    const onExpandedChange = vi.fn()
    const instance = manager({ onExpandedChange })
    instance.expandAll()
    instance.collapseAll()
    // The callback carries two states; a depth would be content-dependent and
    // would not survive being replayed on a differently shaped conversation.
    expect(onExpandedChange.mock.calls).toEqual([[true], [false]])
  })

  it('collapses to questions only and expands back to the deepest level', () => {
    const instance = manager()
    instance.collapseAll()
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题一', '问题二'])
    expect(instance.getState().isAllExpanded).toBe(false)
    instance.expandAll()
    expect(instance.getState().visible).toHaveLength(5)
    expect(instance.getState().isAllExpanded).toBe(true)
  })

  it('re-resolves the depth when deeper headings arrive later', () => {
    const instance = new OutlineManager({ expanded: true })
    instance.setItems([
      { level: 0, text: '问题一', isUserQuery: true, userIndex: 0 },
      { level: 2, text: '关系', headingIndex: 0 },
    ])
    expect(instance.getState().expandLevel).toBe(2)
    instance.setItems(deepSource())
    // The intent is "expanded", so newly deeper content is expanded too rather
    // than leaving the view on the previous conversation's depth.
    expect(instance.getState().expandLevel).toBe(4)
    expect(instance.getState().visible).toHaveLength(4)
  })

  it('toggles one node and ignores leaves and unknown indexes', () => {
    const instance = expanded()
    const leaf = instance.getState().tree[0]!.children[0]!.children[0]!
    instance.toggleNode(leaf.index)
    expect(instance.getState().visible).toHaveLength(5)
    instance.toggleNode(99)
    expect(instance.getState().visible).toHaveLength(5)
    const branch = instance.getState().tree[0]!
    instance.toggleNode(branch.index)
    expect(branch.collapsed).toBe(true)
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题一', '问题二', '结构'])
  })

  it('reveals a node hidden by the current level', () => {
    const instance = expanded()
    instance.collapseAll()
    const target = instance.getState().tree[0]!.children[0]!.children[0]!
    expect(instance.getState().visible.map((node) => node.text)).not.toContain('细节')
    instance.revealNode(target.index)
    expect(instance.getState().visible.map((node) => node.text)).toContain('细节')
  })

  it('searches case-insensitively and clears back to the level rules', () => {
    const instance = expanded()
    instance.setSearchQuery('结构')
    expect(instance.getState().matchCount).toBe(1)
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题二', '结构'])
    instance.setSearchQuery('')
    expect(instance.getState().matchCount).toBe(0)
    expect(instance.getState().visible).toHaveLength(5)
  })

  it('keeps ancestors of a match expanded while searching', () => {
    const instance = expanded()
    instance.collapseAll()
    instance.setSearchQuery('细节')
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题一', '关系', '细节'])
  })

  it('toggles bookmarks, notifies persistence and filters by bookmark mode', () => {
    const onBookmarksChange = vi.fn()
    const instance = expanded({ onBookmarksChange, bookmarks: [] })
    const structure = instance.getState().tree[1]!.children[0]!
    instance.toggleBookmark(structure.index)
    expect(onBookmarksChange).toHaveBeenCalledTimes(1)
    expect([...instance.getState().bookmarkIds]).toEqual([structure.id])
    instance.setBookmarkMode(true)
    expect(instance.getState().bookmarkMode).toBe(true)
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题二', '结构'])
    instance.toggleBookmark(structure.index)
    expect(instance.getState().bookmarkIds.size).toBe(0)
    instance.toggleBookmark(99)
    expect(instance.getState().bookmarkIds.size).toBe(0)
  })

  it('starts from restored bookmarks and keeps them across rebuilds', () => {
    const first = expanded()
    const node = first.getState().tree[0]!.children[0]!
    first.toggleBookmark(node.index)
    const restored = manager({ bookmarks: first.getState().bookmarkIds })
    expect(restored.getState().bookmarkIds.has(node.id)).toBe(true)
    restored.expandAll()
    restored.setBookmarkMode(true)
    expect(restored.getState().visible.map((item) => item.text)).toEqual(['问题一', '关系'])
  })

  it('ignores an identical item list but rebuilds when content changes', () => {
    const instance = expanded()
    const before = instance.getState().tree
    instance.setItems(source())
    expect(instance.getState().tree).toBe(before)
    instance.setItems([...source(), { level: 2, text: '新增', headingIndex: 3 }])
    expect(instance.getState().tree).not.toBe(before)
    expect(instance.getState().visible.map((node) => node.text)).toContain('新增')
  })
})

describe('expanded intent across conversations', () => {
  it('opens a deeper conversation fully expanded under an expanded intent', () => {
    const instance = new OutlineManager({ expanded: true })
    instance.setItems(deepSource())
    const state = instance.getState()
    expect(state.isAllExpanded).toBe(true)
    expect(state.visible.map((node) => node.text)).toEqual(['问题一', '关系', '细节', '更细'])
  })

  it('keeps a shallower conversation fully expanded under the same intent', () => {
    const instance = new OutlineManager({ expanded: true })
    instance.setItems(source())
    expect(instance.getState().isAllExpanded).toBe(true)
    expect(instance.getState().visible).toHaveLength(5)
  })

  it('stays on questions only under a collapsed intent, whatever the depth', () => {
    const instance = new OutlineManager({ expanded: false })
    instance.setItems(deepSource())
    expect(instance.getState().visible.map((node) => node.text)).toEqual(['问题一'])
  })
})

describe('轮次身份', () => {
  it('同一轮的问题行共用按轮次生成的身份，占位行被真实行替换时不换 id', () => {
    const instance = new OutlineManager()
    // 窗口之外的占位行：只有 Host 的 prompt 预览。
    instance.setItems([
      { level: 0, text: '很早的问题', isUserQuery: true, turn: 0, unloaded: true },
      { level: 0, text: '当前问题', isUserQuery: true, turn: 1, userIndex: 0 },
    ])
    const before = instance.getState().tree.map((node) => node.id)
    // 翻页之后同一轮真正加载出来：文本变长（完整消息）、unloaded 消失，身份不变。
    instance.setItems([
      { level: 0, text: '很早的问题（完整）', isUserQuery: true, turn: 0, userIndex: 0 },
      { level: 0, text: '当前问题', isUserQuery: true, turn: 1, userIndex: 1 },
    ])
    expect(instance.getState().tree.map((node) => node.id)).toEqual(before)
  })
  it('同一轮里的多条用户消息按轮内次序消歧', () => {
    const instance = new OutlineManager()
    instance.setItems([
      { level: 0, text: '第一条', isUserQuery: true, turn: 3, userIndex: 0 },
      { level: 0, text: '插队的话', isUserQuery: true, turn: 3, userIndex: 1 },
    ])
    const ids = instance.getState().tree.map((node) => node.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids).toEqual(['u:3:0', 'u:3:1'])
  })
  it('没有轮次信息的标题仍然按内容签名，占位标记变化会触发重建', () => {
    const instance = new OutlineManager()
    instance.setItems([{ level: 0, text: '问题', isUserQuery: true, turn: 1, userIndex: 0 }])
    const first = instance.getState().tree[0]?.id
    expect(first).toBe('u:1:0')
    instance.setItems([{ level: 0, text: '问题', isUserQuery: true, turn: 1, unloaded: true, userIndex: 0 }])
    // 同一轮、同文本，只是 unloaded 变了：内容比较必须认出这是不同的一行。
    expect(instance.getState().tree[0]?.id).toBe('u:1:0')
    expect(instance.getState().tree[0]?.unloaded).toBe(true)
  })
})
