export const zh = {
  'panels.unpinTooltip': '从左侧栏取消固定',
  'panels.unpin': '从侧边栏取消固定{name}',
  'session.new': '新会话',
  'session.new.label': '新建会话',
  'toggle.open': '打开侧边栏',
  'toggle.collapse': '收起侧边栏',
  'panels.label': '全局面板',
  'navigation.label': '导航',
  'panels.more': '更多',
  'version.copied': '版本号复制成功',
  'brand.localBuild': 'DeepSeek',
  'views.label': '会话浏览视图',
  'views.native': '会话',
  'views.unavailable': '视图不可用，请回到会话列表。',
  'views.interaction': '请先关闭目录选择或结束拖动，再切换视图。',
} satisfies Record<string, string>
export type SidebarAdapterKey = keyof typeof zh
export const en = {
  'panels.unpinTooltip': 'Unpin from left sidebar',
  'panels.unpin': 'Unpin {name} from sidebar',
  'session.new': 'New Session',
  'session.new.label': 'New session',
  'toggle.open': 'Open sidebar',
  'toggle.collapse': 'Collapse sidebar',
  'panels.label': 'Global panels',
  'navigation.label': 'Navigation',
  'panels.more': 'More',
  'version.copied': 'Version copied',
  'brand.localBuild': 'DeepSeek',
  'views.label': 'Session browser views',
  'views.native': 'Sessions',
  'views.unavailable': 'This view is unavailable. Return to Sessions.',
  'views.interaction': 'Close the directory picker or finish dragging before switching views.',
} satisfies Record<SidebarAdapterKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'plugin.dev-kit.sidebar-shell': SidebarAdapterKey
  }
}
