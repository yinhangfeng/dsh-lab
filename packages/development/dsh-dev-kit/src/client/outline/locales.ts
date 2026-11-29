/** `plugin.dev-kit-outline` dictionaries (zh 为键集合基准，en 对齐检查）。 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  title: '大纲',
  description: '本任务的问题与标题索引，可点击定位',
  empty: '暂无大纲内容',
  emptyHint: '发送一条消息，或等待助手回复中出现标题',
  userImageOnly: '图片',
  'search.placeholder': '搜索大纲…',
  'search.clear': '清除搜索',
  'search.matchCount': '{count} 个匹配',
  'action.expandAll': '展开全部',
  'action.collapseAll': '收起全部',
  'action.bookmarkMode': '只看收藏',
  'action.bookmarkAdd': '收藏',
  'action.bookmarkRemove': '取消收藏',
  'action.copy': '复制大纲',
  'action.copied': '已复制',
  'action.scrollTop': '回到顶部',
  'action.scrollBottom': '回到底部',
  'action.unlocatable': '当前节点暂不可定位',
  'action.loadTurn': '这一轮还没加载，点击翻到该轮',
  turnLabel: '第 {turn} 轮',
  'history.loadOlder': '加载更早历史',
  'history.loadingOlder': '正在加载更早历史…',
} satisfies Record<string, string>

/** English dictionary, checked complete against the zh key set. */
export const en = {
  title: 'Outline',
  description: 'Questions and headings for this task, with click-to-locate',
  empty: 'No outline yet',
  emptyHint: 'Send a message, or wait for headings in the assistant reply',
  userImageOnly: 'Image',
  'search.placeholder': 'Search outline…',
  'search.clear': 'Clear search',
  'search.matchCount': '{count} matches',
  'action.expandAll': 'Expand all',
  'action.collapseAll': 'Collapse all',
  'action.bookmarkMode': 'Bookmarks only',
  'action.bookmarkAdd': 'Bookmark',
  'action.bookmarkRemove': 'Remove bookmark',
  'action.copy': 'Copy outline',
  'action.copied': 'Copied',
  'action.scrollTop': 'Scroll to top',
  'action.scrollBottom': 'Scroll to bottom',
  'action.unlocatable': 'This item is not available yet',
  'action.loadTurn': 'Not loaded yet — click to page back to this turn',
  turnLabel: 'Turn {turn}',
  'history.loadOlder': 'Load older history',
  'history.loadingOlder': 'Loading older history…',
} satisfies Record<keyof typeof zh, string>

/** Locale key union for the tab's namespace. */
export type LocaleKey = keyof typeof zh

/** Dictionary bundle registered under `plugin.dev-kit-outline`. */
export const COPY = { zh, en }

/** Pure surface for tests: no DOM, no registration. */
export const __pure = { COPY }
