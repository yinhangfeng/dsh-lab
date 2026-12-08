/**
 * 空白会话分类对话框里「同时应用该分类的入口提示词和 Agent 预设」复选框的本地偏好。
 *
 * 每个 Workspace 的每个分类各记一份：分类 id 只在所属 Workspace 内有意义，所以键里带上
 * Workspace，换 Workspace 不会继承上一个对话框的勾选。没有记录、记录损坏或存储不可用
 * 时一律按勾上处理——这是界面偏好，不是 Session 数据，写失败就当没记过。
 */

export type BlankCategoryEntryMode = 'category' | 'template'

const STORAGE_PREFIX = 'dsh-blank-category:entry-mode:'

function storageKey(workspaceId: string, taskSetId: string | null): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(taskSetId ?? '')}`
}

function isEntryMode(value: unknown): value is BlankCategoryEntryMode {
  return value === 'category' || value === 'template'
}

/** 读取某个分类上次记住的勾选；没有记录或读不到时返回默认的「勾上」。 */
export function loadEntryMode(workspaceId: string, taskSetId: string | null): BlankCategoryEntryMode {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(workspaceId, taskSetId))
    return isEntryMode(raw) ? raw : 'template'
  } catch {
    return 'template'
  }
}

/** 记住某个分类这次的勾选；存储不可用时静默放弃，不影响本次应用。 */
export function saveEntryMode(workspaceId: string, taskSetId: string | null, mode: BlankCategoryEntryMode): void {
  try {
    globalThis.localStorage?.setItem(storageKey(workspaceId, taskSetId), mode)
  } catch {
    // 隐私模式等写失败场景：偏好丢失可接受，不兜底伪造
  }
}
