import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ForkOriginRecord } from './types.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dev-kit-network-fork': {
      readonly kind: 'dev-kit-network-fork'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

export const FORK_NOTICE_SOURCE_KIND = 'dev-kit-network-fork'

/** Whether one persisted Session event is the one-time fork environment notice. */
export function isForkNoticeEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false
  const record = event as Record<string, unknown>
  if (record.type !== 'user/message') return false
  const data = record.data as { source?: { kind?: unknown }; message?: { source?: { kind?: unknown } } } | undefined
  // Persisted user/message events carry the message fields directly in `data`;
  // some older hand-built fixtures wrapped them under `data.message`.
  return data?.source?.kind === FORK_NOTICE_SOURCE_KIND || data?.message?.source?.kind === FORK_NOTICE_SOURCE_KIND
}

function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

export interface ForkNoticeTarget {
  readonly nodeId: string
  readonly nodeName: string
}

/**
 * Build the model-visible environment note that sits at the fork cut. It is a
 * notice (not a pretend user request), so the transcript stays intact while the
 * Agent learns that paths, processes and capabilities belong to the target node.
 */
export function buildForkNotice(origin: ForkOriginRecord, target: ForkNoticeTarget): UserMessage {
  const source = origin.source
  const sourceCwd = origin.sourceCwd === null ? '未知路径' : origin.sourceCwd
  const mapping: string[] = []
  if (origin.sourceCategory !== null) mapping.push(`来源分类「${origin.sourceCategory}」`)
  if (origin.sourcePreset !== null) mapping.push(`来源预设「${origin.sourcePreset}」`)
  const mappingLine =
    mapping.length === 0 ? '' : `\n- 来源元数据：${mapping.join('、')}；分类和预设在目标节点可能不同或未匹配。`
  const text = [
    `[跨节点 Fork 环境说明] 本会话是从节点「${source.nodeName}」的会话「${source.title}」Fork 出来的副本，继承到第 ${source.atSeq} 个事件（最近完成轮）。源会话仍独立存在，之后的对话不会同步到这里。`,
    `- 历史对话中的路径（${sourceCwd}）、工具环境和运行状态属于源节点「${source.nodeName}」；当前执行节点是「${target.nodeName}」（${target.nodeId}），当前工作目录是 ${origin.targetCwd}。`,
    '- 工作区文件、进程和环境状态没有随 Fork 迁移；继续操作前请先确认当前路径、文件内容和可用工具。',
    `${mappingLine}`,
  ]
    .filter((line) => line !== '')
    .join('\n')
  const summary = bounded(`Fork 自 ${source.nodeName} · ${source.title}`, 160)
  return createUserMessage({
    content: [{ type: 'text', text: bounded(text, 4000) }],
    source: {
      kind: FORK_NOTICE_SOURCE_KIND,
      form: 'notice',
      summary,
    },
  })
}
