/**
 * DOM 锚定：大纲项 → 正文元素。顺序匹配，不逆向 data-chat-flow-key 的内部编码。
 *
 * 依据（demo.htm 实测 + 技术方案 §3）：
 * - 聊天气泡带稳定 data 属性 data-chat-flow-kind="user|steering|assistant-step|tool-call|..."；
 * - 大纲与正文同源同序：第 n 个 user/steering 行 = 第 n 个用户问题（含插队），
 *   第 k 个"非工具/上下文块内的 h1~h6" = 第 k 个标题大纲项；
 * - 失配（虚拟列表/未渲染分页/计数不一致）时按文本回退查找；
 *   仍找不到返回 null，由 UI 呈现"暂不可定位"，绝不静默错位滚动。
 */
import { stripMarkdownInline } from './model/markdown-heading.ts'
import { findScrollableAncestor, scrollElementInContainer } from './model/scroll-utils.ts'
import type { OutlineNode } from './model/types.ts'

const EXCLUDE_ANCESTOR =
  '[data-chat-flow-kind="tool-call"], [data-chat-flow-kind="context"], [data-chat-flow-kind="turn-tail"]'
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6'
const FLASH_CLASS = 'dsho-anchor-flash'
const FLASH_MS = 1600
/** 距底部多少像素内算"已到底"（滚动位置是亚像素值，留一点余量）。 */
const BOTTOM_SLACK = 24

/** Chat roots, most specific first: rc.5 names the flow seat, 0.1.x used the bare seat. */
const CHAT_ROOT_SELECTORS = ['[data-slot="conversation.chat.flow"]', '[data-slot="conversation"]'] as const

export function findChatRoot(doc: Document = document): HTMLElement | null {
  for (const selector of CHAT_ROOT_SELECTORS) {
    const root = doc.querySelector<HTMLElement>(selector)
    if (root !== null) return root
  }
  return null
}

/** 会话滚动容器（每次调用重新取，代价可忽略且避免陈旧引用）。 */
export function findChatScrollContainer(root: HTMLElement): HTMLElement | null {
  const firstFlow = root.querySelector('[data-chat-flow-kind]')
  return findScrollableAncestor(firstFlow)
}

/** 用户问题行：普通 user + 插队 steering，文档序与 outline-source 的 userIndex 对齐。 */
export function collectUserRows(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')]
}

export function collectHeadings(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)].filter((el) => el.closest(EXCLUDE_ANCESTOR) === null)
}

function compactText(value: string): string {
  return value.replaceAll(/\s+/g, '')
}

function matchesUser(el: HTMLElement, item: OutlineNode): boolean {
  const probe = compactText(item.text.slice(0, 20))
  if (probe === '') return true
  return compactText(el.textContent ?? '').includes(probe)
}

/**
 * 标题文本归一化：去掉行内 Markdown 标注并折叠空白。
 * 正文标题由 markdown 渲染（textContent 不含 `` ` `` / `**` 等标注），
 * 大纲项 text 也已在解析时清洗过；此处再对两侧做同一归一化兜底，
 * 兼容渲染器细节差异（空白、实体等），避免带标注的标题无法被定位。
 */
function normalizeHeadingText(value: string): string {
  return stripMarkdownInline(value).replace(/\s+/g, ' ').trim()
}

function matchesHeading(el: HTMLElement, item: OutlineNode): boolean {
  return (
    el.tagName === `H${item.level}` && normalizeHeadingText(el.textContent ?? '') === normalizeHeadingText(item.text)
  )
}

/**
 * 一次遍历内复用的 DOM 索引。
 *
 * 每次查询都重新 `querySelectorAll` 会让"跟随阅读位置"的滚动帧变成 O(条目数) 次全量查询
 * （实测 60 个问题每帧 60 次），因此把两趟收集按需缓存到一次。
 */
export interface DomIndex {
  rows: () => HTMLElement[]
  headings: () => HTMLElement[]
}

/** 收集一次、按需懒加载；同一帧内的所有定位共用它。 */
export function indexDom(root: HTMLElement): DomIndex {
  let rows: HTMLElement[] | undefined
  let headings: HTMLElement[] | undefined
  return {
    rows: () => (rows ??= collectUserRows(root)),
    headings: () => (headings ??= collectHeadings(root)),
  }
}

/** 顺序匹配 + 文本校验 + 回退扫描，列表由调用方提供。找不到返回 null。 */
export function locateIn(index: DomIndex, item: OutlineNode): HTMLElement | null {
  if (item.isUserQuery === true) {
    const rows = index.rows()
    const direct = item.userIndex === undefined ? undefined : rows[item.userIndex]
    if (direct !== undefined && matchesUser(direct, item)) return direct
    // 回退：索引被插队行打乱或虚拟列表错位时按文本找，绝不拿错行滚动
    if (compactText(item.text) === '') return null
    return rows.find((el) => matchesUser(el, item)) ?? null
  }

  const headings = index.headings()
  const direct = item.headingIndex === undefined ? undefined : headings[item.headingIndex]
  if (direct !== undefined && matchesHeading(direct, item)) return direct
  // 回退：取第一个 (level, text) 匹配项——重复标题场景由顺序主路径负责，回退只负责"找得到"
  return headings.find((el) => matchesHeading(el, item)) ?? null
}

/** 单次定位：收集并查询一次。批量场景请复用 {@link indexDom}。 */
export function locateItem(root: HTMLElement, item: OutlineNode): HTMLElement | null {
  return locateIn(indexDom(root), item)
}

/** 点击定位：滚动到目标并短暂高亮。返回是否成功。 */
export function scrollToItem(root: HTMLElement, item: OutlineNode): boolean {
  const el = locateItem(root, item)
  if (el === null) return false
  const container = findChatScrollContainer(root)
  if (container !== null) {
    scrollElementInContainer(el, container)
  } else {
    el.scrollIntoView({ block: 'start' })
  }
  el.classList.add(FLASH_CLASS)
  window.setTimeout(() => {
    el.classList.remove(FLASH_CLASS)
  }, FLASH_MS)
  return true
}

/**
 * 滚到某一轮的正文位置。
 *
 * 用 Chat 自己的 `data-chat-turn` 标记定位：它按轮次写在每个 flow 行上，所以这里
 * 不需要再按序号/文本猜。优先选该轮的用户气泡，没有就退回该轮的第一行。
 * @param root - Chat 根。
 * @param turn - 轮次号。
 * @returns 是否找到并滚动。
 */
export function scrollToTurn(root: HTMLElement, turn: number): boolean {
  const selector = `[data-chat-turn="${turn}"]`
  const rows = [...root.querySelectorAll<HTMLElement>(selector)]
  const target =
    rows.find((el) => {
      const kind = el.getAttribute('data-chat-flow-kind')
      return kind === 'user' || kind === 'steering'
    }) ?? rows[0]
  if (target === undefined) return false
  const container = findChatScrollContainer(root)
  if (container !== null) scrollElementInContainer(target, container)
  else target.scrollIntoView({ block: 'start' })
  target.classList.add(FLASH_CLASS)
  window.setTimeout(() => {
    target.classList.remove(FLASH_CLASS)
  }, FLASH_MS)
  return true
}

export function scrollChatToTop(root: HTMLElement): void {
  findChatScrollContainer(root)?.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
}

export function scrollChatToBottom(root: HTMLElement): void {
  const container = findChatScrollContainer(root)
  if (container !== null) {
    container.scrollTo({ top: container.scrollHeight, behavior: 'instant' as ScrollBehavior })
  }
}

/**
 * 阅读位置追踪：返回当前可视区顶部最近的锚点项 id（无则 null）。
 * 由调用方用 scroll 事件 + rAF 节流驱动。
 */
export function computeActiveItemId(root: HTMLElement, items: readonly OutlineNode[]): string | null {
  const container = findChatScrollContainer(root)
  if (container === null) return null
  // 滚到底部时最后一条消息的顶边可能仍在阈值之下（短消息贴着视口底部），
  // 只按上边缘判定会一直停在倒数第二条；阅读位置应落到最后一项。
  // 内容不足以滚动时不套用该规则，否则一进来就会把末项标成当前位置。
  const overflow = container.scrollHeight - container.clientHeight
  if (
    overflow > BOTTOM_SLACK &&
    container.scrollTop + container.clientHeight >= container.scrollHeight - BOTTOM_SLACK
  ) {
    const last = items[items.length - 1]
    if (last !== undefined) return last.id
  }
  const threshold = container.getBoundingClientRect().top + 80
  let active: OutlineNode | null = null
  // 整趟只收集一次 DOM：逐个条目定位不能各查一次。
  const index = indexDom(root)
  for (const item of items) {
    const el = locateIn(index, item)
    if (el === null) continue
    if (el.getBoundingClientRect().top <= threshold) {
      active = item
    } else {
      break // items 与 DOM 同序，越过阈值后即可停
    }
  }
  return active?.id ?? null
}
