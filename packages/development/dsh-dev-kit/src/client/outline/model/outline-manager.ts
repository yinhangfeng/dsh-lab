/**
 * OutlineManager：面板侧唯一状态所有者（框架无关，可单测）。
 * 组合 outline-tree 的纯函数，持有展开意图 / 搜索 / 收藏状态并对外通知。
 */
import { itemSignature } from './signature.ts'
import {
  buildTree,
  captureCollapseState,
  clearForceExpandedState,
  clearForceVisible,
  flattenVisible,
  markBookmarkedPaths,
  maxActualLevel,
  restoreCollapseState,
  revealPath,
} from './outline-tree.ts'
import type { OutlineItem, OutlineNode, OutlineState } from './types.ts'
import type { CollapseRecord } from './outline-tree.ts'

export interface OutlineManagerOptions {
  /** 初始展开意图（持久化恢复）：true = 全部展开，false = 只看问题。 */
  expanded?: boolean
  /** 初始收藏 id 集（持久化恢复）。 */
  bookmarks?: Iterable<string>
  /** 展开意图变化回调（持久化偏好用）。 */
  onExpandedChange?: (expanded: boolean) => void
  /** 收藏集变化回调（持久化用）。 */
  onBookmarksChange?: (ids: ReadonlySet<string>) => void
}

export class OutlineManager {
  private items: OutlineItem[] = []
  private tree: OutlineNode[] = []
  /** 用户意图；展开深度由它和当前内容共同决定，从不单独持久化。 */
  private expanded: boolean
  private expandLevel = 0
  private searchQuery = ''
  private matchCount = 0
  private bookmarkMode = false
  private bookmarkIds: Set<string>
  private readonly onExpandedChange: ((expanded: boolean) => void) | undefined
  private readonly onBookmarksChange: ((ids: ReadonlySet<string>) => void) | undefined
  private listeners = new Set<() => void>()

  constructor(options: OutlineManagerOptions = {}) {
    this.expanded = options.expanded ?? false
    this.bookmarkIds = new Set(options.bookmarks ?? [])
    this.onExpandedChange = options.onExpandedChange
    this.onBookmarksChange = options.onBookmarksChange
  }

  /** 把意图解成当前内容上的深度：展开意图就是内容的最深层级，收起就是 0。 */
  private depthFor(expanded: boolean): number {
    return expanded ? maxActualLevel(this.items) : 0
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private notify(): void {
    for (const fn of this.listeners) fn()
  }

  /** 逐字段浅比较当前批次与上一批；长度不同或任一字段变化即判定不等。 */
  private itemsEqual(items: readonly Omit<OutlineItem, 'id'>[]): boolean {
    const prev = this.items
    if (items.length !== prev.length) return false
    for (let i = 0; i < items.length; i++) {
      const a = items[i]
      const b = prev[i]
      // 长度相等时下标必然存在，这里仅满足 noUncheckedIndexedAccess
      if (a === undefined || b === undefined) return false
      if (
        a.level !== b.level ||
        a.text !== b.text ||
        a.isUserQuery !== b.isUserQuery ||
        a.userIndex !== b.userIndex ||
        a.headingIndex !== b.headingIndex ||
        a.streaming !== b.streaming ||
        a.isTruncated !== b.isTruncated ||
        a.turn !== b.turn ||
        a.unloaded !== b.unloaded
      )
        return false
    }
    return true
  }

  /** 数据源推送新一批扁平项。签名按当前批次重算（同文本多次出现按序消歧）。 */
  setItems(items: readonly Omit<OutlineItem, 'id'>[]): void {
    // 浅比较：内容未变（层级/文本/角色/序号/流式标记）则跳过整树重建与通知，
    // 避免无关快照更新（如 partial 里非 text block）引发无谓重建。
    if (this.itemsEqual(items)) return
    const seen = new Map<string, number>()
    const signed: OutlineItem[] = items.map((item) => {
      // 有轮次的问题行按轮次定身份：占位行被真正加载出来的行替换时，收藏、展开和
      // 「刚刚点的是哪一行」都不跳位。同一轮的多条消息（插队）按轮内次序消歧。
      if (item.turn !== undefined && item.isUserQuery === true) {
        const base = `u:${item.turn}`
        const occ = seen.get(base) ?? 0
        seen.set(base, occ + 1)
        return { ...item, id: `${base}:${occ}` }
      }
      const base = `${item.level}:${item.text}`
      const occ = seen.get(base) ?? 0
      seen.set(base, occ + 1)
      return { ...item, id: itemSignature(item.level, item.text, occ) }
    })

    const saved: Map<string, CollapseRecord> = this.tree.length > 0 ? captureCollapseState(this.tree) : new Map()
    this.items = signed
    this.tree = buildTree(signed)
    // 内容变了，意图对应的深度跟着重算：一个「全部展开」的偏好在更深的新内容上
    // 仍然是全部展开，而不是停在上一份内容的某个层级上。
    this.expandLevel = this.depthFor(this.expanded)
    restoreCollapseState(this.tree, saved, this.expandLevel)
    markBookmarkedPaths(this.tree, this.bookmarkIds)
    if (this.searchQuery !== '') this.performSearch(this.searchQuery)
    this.notify()
  }

  getState(): OutlineState {
    return {
      tree: this.tree,
      visible: flattenVisible(this.tree, {
        expandLevel: this.expandLevel,
        searching: this.searchQuery !== '',
        bookmarkMode: this.bookmarkMode,
      }),
      expandLevel: this.expandLevel,
      isAllExpanded: this.expandLevel >= maxActualLevel(this.items),
      searchQuery: this.searchQuery,
      matchCount: this.matchCount,
      bookmarkMode: this.bookmarkMode,
      bookmarkIds: this.bookmarkIds,
    }
  }

  /**
   * 记录展开意图并落到当前内容上。只有「全部展开 / 只看问题」两态：深度是内容的
   * 函数，不是可以单独存下来的数字，否则换个层级不同的会话读回来就是谁也表达不
   * 出来的中间态。
   */
  private setExpanded(expanded: boolean): void {
    this.expanded = expanded
    this.expandLevel = this.depthFor(expanded)
    clearForceExpandedState(this.tree, this.expandLevel)
    this.onExpandedChange?.(expanded)
    this.notify()
  }

  expandAll(): void {
    this.setExpanded(true)
  }

  collapseAll(): void {
    this.setExpanded(false)
  }

  /** 单节点折叠/展开；展开打 forceExpanded，调层前不被层级规则误收。 */
  toggleNode(index: number): void {
    const node = this.findNode(index)
    if (node === null || node.children.length === 0) return
    node.collapsed = !node.collapsed
    if (!node.collapsed) node.forceExpanded = true
    this.notify()
  }

  /** 点击定位时揭示目标路径（若目标当前不可见）。 */
  revealNode(index: number): void {
    clearForceVisible(this.tree, this.expandLevel)
    if (revealPath(this.tree, index)) this.notify()
  }

  setSearchQuery(query: string): void {
    this.searchQuery = query
    if (query === '') {
      this.matchCount = 0
      // 退出搜索：回到层级规则
      clearForceExpandedState(this.tree, this.expandLevel)
    } else {
      this.performSearch(query)
    }
    this.notify()
  }

  private performSearch(query: string): void {
    const needle = query.toLowerCase()
    let count = 0
    const traverse = (nodes: OutlineNode[]): boolean => {
      let anyMatch = false
      for (const node of nodes) {
        node.isMatch = node.text.toLowerCase().includes(needle)
        if (node.isMatch) count++
        node.hasMatchedDescendant = traverse(node.children)
        if (node.hasMatchedDescendant) node.collapsed = false
        if (node.isMatch || node.hasMatchedDescendant) anyMatch = true
      }
      return anyMatch
    }
    traverse(this.tree)
    this.matchCount = count
  }

  setBookmarkMode(on: boolean): void {
    this.bookmarkMode = on
    this.notify()
  }

  toggleBookmark(index: number): void {
    const node = this.findNode(index)
    if (node === null) return
    if (this.bookmarkIds.has(node.id)) {
      this.bookmarkIds.delete(node.id)
    } else {
      this.bookmarkIds.add(node.id)
    }
    markBookmarkedPaths(this.tree, this.bookmarkIds)
    this.onBookmarksChange?.(this.bookmarkIds)
    this.notify()
  }

  private findNode(index: number): OutlineNode | null {
    const walk = (nodes: readonly OutlineNode[]): OutlineNode | null => {
      for (const node of nodes) {
        if (node.index === index) return node
        const hit = walk(node.children)
        if (hit !== null) return hit
      }
      return null
    }
    return walk(this.tree)
  }
}
