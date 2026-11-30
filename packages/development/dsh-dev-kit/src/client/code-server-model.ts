export const KIND = 'dev-kit-code-server',
  ID = '@vuact/dsh-dev-kit/code-server'
export const BODY = 'sidebar.right.pane.tab'
export const DEFAULTS = Object.freeze({ origin: '', port: 8080, basePath: '/' })
export const SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-downloads allow-popups'
export const COPY = {
  en: {
    title: 'code-server',
    description: 'Open an editor for this session’s workspace.',
    switchDirectory: 'Switch directory',
    selectedDirectory: 'Selected directory',
    chooseDirectory: 'Choose a directory in the tree.',
    directoryTreeUnavailable:
      'The directory tree is unavailable. Check that the task directory tree is enabled in DevKit settings.',
    cancelSwitch: 'Cancel',
    closeSwitch: 'Close',
    viewTitle: 'Editor',
    'directory-unavailable': 'The session directory is unavailable. Open a folder from Task directories instead.',
    'invalid-folder': 'The selected folder is invalid.',
    'invalid-config': 'Check the code-server origin, port and mount path in Dev Kit settings.',
    'https-required': 'The sidebar needs HTTPS for both DSH and code-server. Use a new browser tab instead.',
    'cross-site': 'The sidebar needs the same HTTPS hostname as DSH. Use a new browser tab instead.',
    'sidebar-unavailable': 'The public right sidebar is unavailable.',
    'stale-session': 'This session is no longer on screen. Open the menu again.',
    'invalid-mode': 'Choose a supported code-server opening mode.',
    cancelled: 'Opening was cancelled.',
    'popup-unconfirmed': 'The browser did not confirm a new tab. If no tab appeared, allow popups and try again.',
    'popup-blocked': 'The browser blocked the new tab. Allow popups and try again.',
    'open-failed': 'The code-server page could not be opened.',
    'invalid-navigation': 'This saved code-server page is invalid. Open the folder again from the session menu.',
  },
  zh: {
    title: 'code-server',
    description: '在此会话的工作区中打开编辑器。',
    switchDirectory: '切换目录',
    selectedDirectory: '所选目录',
    chooseDirectory: '请在目录树中选择目录。',
    directoryTreeUnavailable: '目录树暂不可用，请确认 DevKit 设置中的任务目录树已启用。',
    cancelSwitch: '取消',
    closeSwitch: '关闭',
    viewTitle: '编辑器',
    'directory-unavailable': '无法读取此会话的目录，请从「任务目录」中打开文件夹。',
    'invalid-folder': '所选文件夹无效。',
    'invalid-config': '请检查 Dev Kit 设置中的 code-server 地址、端口和挂载路径。',
    'https-required': '侧栏要求 DSH 和 code-server 都使用 HTTPS；请改用新浏览器标签页。',
    'cross-site': '侧栏要求 code-server 与 DSH 使用相同的 HTTPS 主机名；请改用新浏览器标签页。',
    'sidebar-unavailable': '公开右侧栏能力暂不可用。',
    'stale-session': '此会话已不在当前页面，请重新打开菜单。',
    'invalid-mode': '请选择支持的 code-server 打开方式。',
    cancelled: '已取消打开。',
    'popup-unconfirmed': '浏览器未确认新标签页；若未出现，请允许弹窗后重试。',
    'popup-blocked': '浏览器阻止了新标签页，请允许弹窗后重试。',
    'open-failed': '无法打开 code-server 页面。',
    'invalid-navigation': '保存的 code-server 页面无效，请从会话菜单重新打开文件夹。',
  },
}
export type LocaleKey = keyof typeof COPY.en
export type FailureReason = Exclude<
  LocaleKey,
  | 'title'
  | 'description'
  | 'switchDirectory'
  | 'selectedDirectory'
  | 'chooseDirectory'
  | 'directoryTreeUnavailable'
  | 'cancelSwitch'
  | 'closeSwitch'
  | 'viewTitle'
>
export type Failure = { ok: false; reason: FailureReason }
export type Result<T> = ({ ok: true } & T) | Failure
export const fail = (reason: FailureReason): Failure => ({ ok: false, reason })
export function isValidFolderPath(root: unknown): root is string {
  if (
    typeof root !== 'string' ||
    !root ||
    root.length > 32768 ||
    // eslint-disable-next-line no-control-regex -- Reject control bytes at the folder boundary.
    /[\x00-\x1f\x7f?#]/.test(root) ||
    root.includes('://')
  )
    return false
  if (
    !(root.startsWith('/') && !root.startsWith('//')) &&
    !/^[A-Za-z]:[\\/]/.test(root) &&
    !/^\\\\[^\\/]+[\\/][^\\/]+/.test(root)
  )
    return false
  if (root.split(/[\\/]/).some((part) => part === '.' || part === '..')) return false
  try {
    encodeURIComponent(root)
    return true
  } catch {
    return false
  }
}
export function parseOrigin(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.includes('@') || !/^https?:\/\/[^/?#\\\s]+\/?$/.test(value)) return undefined
  try {
    const url = new URL(value)
    if (!url.hostname || url.username || url.password || url.search || url.hash || url.pathname !== '/')
      return undefined
    return url
  } catch {
    return undefined
  }
}
export function safeBasePath(value: unknown): string | undefined {
  // eslint-disable-next-line no-control-regex -- Reject control bytes and ambiguous proxy prefixes.
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || /[\x00-\x20\x7f\\?#%]/.test(value))
    return undefined
  if (value === '/') return '/'
  const parts = value.replace(/\/$/, '').slice(1).split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined
  try {
    return '/' + parts.map((part) => encodeURIComponent(part)).join('/') + '/'
  } catch {
    return undefined
  }
}
interface PublicFields {
  origin: unknown
  port: unknown
  basePath: unknown
}
export function publicConfig(value: unknown): PublicFields | undefined {
  if (value === undefined) return { ...DEFAULTS }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  // Read only connection fields; never spread credential or process-management values.
  return {
    origin: 'origin' in value && value.origin !== undefined ? value.origin : DEFAULTS.origin,
    port: 'port' in value && value.port !== undefined ? value.port : DEFAULTS.port,
    basePath: 'basePath' in value && value.basePath !== undefined ? value.basePath : DEFAULTS.basePath,
  }
}
export function codeServerUrl(
  pageOrigin: string,
  config: unknown,
  root: unknown,
): Result<{ url: string; origin: string }> {
  if (!isValidFolderPath(root)) return fail('invalid-folder')
  const cfg = publicConfig(config),
    page = parseOrigin(pageOrigin),
    prefix = cfg && safeBasePath(cfg.basePath)
  if (
    !cfg ||
    !page ||
    typeof cfg.port !== 'number' ||
    !Number.isInteger(cfg.port) ||
    cfg.port < 1 ||
    cfg.port > 65535 ||
    prefix === undefined ||
    typeof cfg.origin !== 'string'
  )
    return fail('invalid-config')
  const origin = cfg.origin === '' ? new URL(page.origin) : parseOrigin(cfg.origin)
  if (!origin) return fail('invalid-config')
  if (cfg.origin === '') origin.port = String(cfg.port)
  return { ok: true, url: `${origin.origin}${prefix}?folder=${encodeURIComponent(root)}`, origin: origin.origin }
}
export function sameSite(left: string, right: string): boolean {
  const a = parseOrigin(left),
    b = parseOrigin(right)
  return !!a && !!b && a.protocol === b.protocol && a.hostname === b.hostname
}
export function embedReason(pageOrigin: string, origin: string): FailureReason | null {
  const page = parseOrigin(pageOrigin),
    target = parseOrigin(origin)
  if (!page || !target) return 'invalid-config'
  if (page.protocol !== 'https:' || target.protocol !== 'https:') return 'https-required'
  return sameSite(page.origin, target.origin) ? null : 'cross-site'
}
export interface Navigation {
  root: string
  mode: 'sidebar'
}
export function validNavigation(params: unknown): params is Navigation {
  return (
    !!params &&
    typeof params === 'object' &&
    !Array.isArray(params) &&
    Object.keys(params).length === 2 &&
    Object.keys(params).every((key) => key === 'root' || key === 'mode') &&
    'mode' in params &&
    params.mode === 'sidebar' &&
    'root' in params &&
    isValidFolderPath(params.root)
  )
}
export function failureMessage(reason: string, language?: string): string {
  const table = language === 'zh' || String(language).startsWith('zh-') ? COPY.zh : COPY.en
  return reason in table ? table[reason as LocaleKey] : COPY.en['open-failed']
}
export const __pure = {
  isValidFolderPath,
  parseOrigin,
  safeBasePath,
  publicConfig,
  codeServerUrl,
  sameSite,
  embedReason,
  validNavigation,
}
export const __constants = { ID, BODY, DEFAULTS, SANDBOX }
