/**
 * 轻量偏好持久化：展开意图与收藏。
 * 只记用户显式偏好；会话数据一律来自 runtime，不写第二份。
 */

/** 展开意图只有「全部展开 / 只看问题」两态，不存层级深度。 */
const EXPANDED_KEY = 'dsh-outline:expanded'
/**
 * 旧版层级档位的键。那个控件已被移除，它存下的数字（2、3…）脱离当时的内容就没有
 * 意义，跨会话重放会把面板打开成谁也表达不出来的中间态。读到就清掉，不留一个无人
 * 读取却含义过期的值。
 */
const LEGACY_LEVEL_KEY = 'dsh-outline:expandLevel'
const BOOKMARKS_PREFIX = 'dsh-outline:bookmarks:'
const BOOKMARKS_CAP = 200

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key)
    return raw === null ? null : (JSON.parse(raw) as T)
  } catch {
    return null
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 隐私模式等写失败场景：偏好丢失可接受，不兜底伪造
  }
}

function removeKey(key: string): void {
  try {
    window.localStorage.removeItem(key)
  } catch {
    // 同上：清不掉旧键不影响本次行为
  }
}

/**
 * 读展开意图。只有显式存过 `true` 才算「全部展开」，缺省是「只看问题」——
 * 大纲回答的是「我们聊过什么」，标题默认收着。
 * @returns 是否按「全部展开」打开。
 */
export function loadExpanded(): boolean {
  const expanded = readJson<boolean>(EXPANDED_KEY) === true
  // 旧档位键已经没有读取方，顺手清掉，避免它一直留着一个过期含义。
  removeKey(LEGACY_LEVEL_KEY)
  return expanded
}

export function saveExpanded(expanded: boolean): void {
  writeJson(EXPANDED_KEY, expanded)
}

export function loadBookmarks(sessionId: string): string[] {
  const value = readJson<string[]>(`${BOOKMARKS_PREFIX}${sessionId}`)
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

export function saveBookmarks(sessionId: string, ids: ReadonlySet<string>): void {
  writeJson(`${BOOKMARKS_PREFIX}${sessionId}`, [...ids].slice(-BOOKMARKS_CAP))
}
