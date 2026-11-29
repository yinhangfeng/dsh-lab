/**
 * 上滑分页的纯逻辑：一次上滑只换一页的请求闸门（无 DOM、无 DSH 依赖）。
 *
 * 闸门存在的理由：滚到顶部会持续触发 scroll 事件，而一页历史未必带来新的
 * 大纲行（那几轮可能只有工具调用）。没有闸门就会在顶部连发请求，把一个几千
 * 条消息的会话在用户没要求的情况下一次拉完。
 */

/** 距顶部多少像素内算"已经滑到顶"。 */
export const HISTORY_TOP_PX = 24

/**
 * 记录一次滚动位置，返回新的上膛状态。
 * 离开顶部即重新上膛：一次上滑最多换一页，下一页要用户再滑一次。
 * @param armed - 上一次的闸门状态。
 * @param scrollTop - 当前滚动位置。
 * @returns 是否上膛。
 */
export function nextArmed(armed: boolean, scrollTop: number): boolean {
  return armed || scrollTop > HISTORY_TOP_PX
}

/** 一次滚动是否值得请求更早的一页。 */
export interface HistoryRequestInput {
  /** 用户自上次请求后离开过顶部。 */
  readonly armed: boolean
  /** 当前滚动位置。 */
  readonly scrollTop: number
  /** 窗口之外还有更早的历史。 */
  readonly hasMore: boolean
  /** 已有一页在加载中。 */
  readonly loading: boolean
  /** 面板是否显示；隐藏的面板不替用户拉历史。 */
  readonly visible: boolean
}

/**
 * 是否应请求更早的一页。
 * @param input - 当前闸门、滚动、历史与可见状态。
 * @returns 需要请求时为 true。
 */
export function shouldRequestOlder(input: HistoryRequestInput): boolean {
  if (!input.visible || !input.armed || input.loading || !input.hasMore) return false
  return input.scrollTop <= HISTORY_TOP_PX
}
