/**
 * 数据源适配层：ConversationSnapshot（+ 整会话 turnOutline 投影）→ 扁平大纲项。
 * 本文件是 core 之外唯一依赖 DSH 数据契约的映射模块（类型仅 type-only import，
 * 构建期擦除）。
 *
 * 映射规则（与 docs/technical-plan.md §2 一致）：
 * - user / steering 消息 → level 0 用户问题节点；
 * - assistant 消息的 text block → markdown 标题（reasoning/tool-call 不进大纲）；
 * - partial（流式中）的 text block 同样解析，标记 streaming；
 * - 其余节点类型（tool-result/context/turn-error/...）一律排除。
 *
 * 窗口之外的轮次由 Host 的 `turnOutline` 投影补齐：Chat 目标只持有已加载窗口，
 * 长会话开头只到最新几轮；投影覆盖整个日志，于是比窗口首事件更早、且窗口里没有
 * 对应用户消息的轮次各补一行问题（带 `turn` + `unloaded`），点它先按 `seq` 翻页。
 * 这些行只有 Host 的 prompt 预览，标题仍然要等该轮真正加载后才有。
 */
import {
  legacyOf,
  turnOfSeq,
  type ChatSnapshotLike,
  type ContentBlockLike,
  type TextBlockLike,
  type TurnOutlineEntryLike,
} from './dsh-contract.ts'
import { parseMarkdownHeadings } from './model/markdown-heading.ts'
import type { OutlineItem } from './model/types.ts'

/** 用户问题展示的最大字符数（超出截断 + 省略感由 UI 负责）。 */
const MAX_USER_TEXT = 80

/**
 * 整行只是一条图片占位标记 —— 视觉桥之类的管线写进消息的元数据，不是用户内容。
 *
 * 标记有中英两套文案，且用户可能中途切换语言，所以这里按「整行是一个方括号片段
 * 且提到图片」判断，而不是匹配某个插件的固定措辞。真正的用户内容极少整行只有
 * 这样一个片段，而这类行本身也不适合当作问题摘要。
 */
const IMAGE_PLACEHOLDER_LINE = /^\[[^\]]*(?:图片|图像|image)[^\]]*\]$/i

/**
 * A text block the vision bridge wrote, rather than the reader.
 *
 * The bridge does not merge its output into the question. It appends a block of its own
 * that opens with a bracketed marker and closes with another (`[Original: …]`), and the
 * reader's own words arrive in a later block. Joining the blocks would put a paragraph of
 * image description in front of what was actually asked, so the whole block is metadata.
 *
 * Only a block bracketed at *both* ends is dropped: a bare marker, or a marker followed by
 * real text in the same block, still belongs to the reader and keeps the line filter below.
 * @param text - one text block's raw markdown.
 * @returns true when the block is the bridge's transcription and nothing else.
 */
function isTranscriptionBlock(text: string): boolean {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return false
  return (
    IMAGE_PLACEHOLDER_LINE.test(lines[0] as string) && IMAGE_PLACEHOLDER_LINE.test(lines[lines.length - 1] as string)
  )
}

/** 消息里的非空文本行（保留占位标记，供调用方判断"有没有真实内容"）。 */
function textLinesOf(content: readonly ContentBlockLike[] | undefined): string[] {
  return (content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .filter((text) => !isTranscriptionBlock(text))
    .join('\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

export type SourceItem = Omit<OutlineItem, 'id'>

/**
 * 窗口之外、投影里有的轮次 → 占位问题行。
 *
 * 判据是「该轮 `turn/start` 的 seq 早于窗口里最小的事件 seq」：窗口是连续的日志
 * 尾部，比它更早的轮次一定没加载。窗口可能从一轮中间切开，那种轮次已经有加载出来
 * 的用户消息，`loadedTurns` 会把它排除掉，避免同一轮出现两行。
 * @param turns - 整会话投影（按 turn 升序）。
 * @param loadedTurns - 窗口里已有用户消息的轮次。
 * @param windowStartSeq - 窗口里最小的事件 seq；缺省表示读不到，不补任何行。
 * @returns 按 turn 升序的占位行。
 */
function unloadedQuestionRows(
  turns: readonly TurnOutlineEntryLike[],
  loadedTurns: ReadonlySet<number>,
  windowStartSeq: number | undefined,
): SourceItem[] {
  if (windowStartSeq === undefined) return []
  const rows: SourceItem[] = []
  for (const entry of turns) {
    if (entry.seq >= windowStartSeq) continue
    if (loadedTurns.has(entry.turn)) continue
    // 投影的 prompt 已由 Host 归一化并截断；空串表示还没落到人类提问（如纯图片），
    // UI 用轮次号兜底，不在这里编造内容。
    rows.push({
      level: 0,
      text: entry.prompt,
      isUserQuery: true,
      turn: entry.turn,
      unloaded: true,
      ...(entry.prompt === '' ? { isImageOnly: true } : {}),
    })
  }
  return rows
}

export function buildOutlineItems(
  snapshot: ChatSnapshotLike | undefined,
  turns: readonly TurnOutlineEntryLike[] = [],
): SourceItem[] {
  const items: SourceItem[] = []
  let userIndex = 0
  let headingIndex = 0

  const pushHeadings = (markdown: string, streaming: boolean): void => {
    for (const heading of parseMarkdownHeadings(markdown)) {
      items.push({
        level: heading.level,
        text: heading.text,
        headingIndex: headingIndex++,
        ...(streaming ? { streaming: true } : {}),
      })
    }
  }

  const legacy = legacyOf(snapshot)
  const nodes = legacy.nodes ?? []
  // 窗口的首个事件 seq：比它更早的轮次一定没加载（窗口是连续的日志尾部）。
  let windowStartSeq: number | undefined
  for (const node of nodes) {
    if (typeof node.seq === 'number' && Number.isSafeInteger(node.seq) && node.seq >= 0) {
      windowStartSeq = windowStartSeq === undefined ? node.seq : Math.min(windowStartSeq, node.seq)
    }
  }
  // 窗口里已经有用户消息的轮次：这些轮次不需要再补占位行。
  const loadedTurns = new Set<number>()

  for (const node of nodes) {
    if (node.kind === 'user' || node.kind === 'steering') {
      // A message whose text was entirely bridge metadata still gets a row: it is a real
      // question, listed under the localized "image" label instead of the description. A
      // message with no text at all stays out, as before.
      const hadText = (node.content ?? []).some(
        (block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '',
      )
      const lines = textLinesOf(node.content)
      if (lines.length === 0 && !hadText) continue
      // 图片占位标记不参与摘要：跳过它取后面第一行真实内容。
      const meaningful = lines.filter((line) => !IMAGE_PLACEHOLDER_LINE.test(line))
      const text = meaningful[0] ?? ''
      // 轮次只用来给同一轮的多条用户消息同一个稳定身份，以及排除重复占位行。
      const turn = typeof node.seq === 'number' ? turnOfSeq(turns, node.seq) : undefined
      if (turn !== undefined) loadedTurns.add(turn)
      items.push({
        level: 0,
        text: text.length > MAX_USER_TEXT ? text.slice(0, MAX_USER_TEXT) : text,
        // 悬停展示完整消息：这里存真实内容的全文，不含占位标记。
        ...(meaningful.length > 0 ? { fullText: meaningful.join('\n') } : {}),
        isUserQuery: true,
        userIndex: userIndex++,
        ...(turn === undefined ? {} : { turn }),
        // 整条消息只有图片：摘要交给 UI 的本地化标签，这里只标记。
        ...(text === '' ? { isImageOnly: true } : {}),
        ...(text.length > MAX_USER_TEXT ? { isTruncated: true } : {}),
      })
      continue
    }
    if (node.kind === 'assistant') {
      for (const block of node.blocks ?? []) {
        if (block.kind === 'text') pushHeadings(block.text ?? '', false)
      }
    }
  }

  // 流式中的 assistant 片段：标题随生成实时出现
  if (legacy.partial != null) {
    for (const block of legacy.partial.blocks ?? []) {
      if (block.kind === 'text') pushHeadings(block.text ?? '', true)
    }
  }

  // 窗口之外的更早轮次：只有问题、没有标题，等真正加载后由上面那趟接管。
  const earlier = unloadedQuestionRows(turns, loadedTurns, windowStartSeq)
  return earlier.length === 0 ? items : [...earlier, ...items]
}
