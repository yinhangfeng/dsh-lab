/**
 * The runtime reads two things it must not get wrong: which assistant text is the
 * generator's own output (inherited history is not output), and which Sessions may
 * take a handoff. Both are pure folds over the controller's snapshots.
 */
import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  blockedReason,
  foldAssistantText,
  generatorFork,
  generatorSignal,
  handoffTargets,
  highestSeq,
  promptRefusal,
} from '../../src/client/handoff/runtime.ts'

type Entry = Parameters<typeof foldAssistantText>[0][number]

function durable(seq: number, text: string, type = 'assistant/message'): Entry {
  return {
    type: 'event',
    event: { type, seq, data: { message: { content: [{ type: 'text', text }] } } },
  }
}

/** A step's assistant message that still carries a tool call, i.e. not the brief. */
function step(seq: number, text: string): Entry {
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq,
      data: {
        message: {
          content: [
            ...(text === '' ? [] : [{ type: 'text', text }]),
            { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    },
  }
}

function event(seq: number, type: string): Entry {
  return { type: 'event', event: { type, seq, data: {} } }
}

function live(seq: number, text: string): Entry {
  return {
    type: 'transient',
    event: { type: 'assistant/live-chunk', seq, data: { chunk: { type: 'text-delta', text } } },
  }
}

describe('handoff generator signal', () => {
  it('treats an intermediate step message as work, not as the brief', () => {
    const signal = generatorSignal([event(4, 'turn/start'), step(5, '')], 3)
    expect(signal.usedTool).toBe(true)
    expect(signal.finished).toBe(false)
    expect(signal.text).toBe('')
  })

  it('names the tool calls the attempt reached for', () => {
    const call = (seq: number, name: string): Entry => ({
      type: 'event',
      event: { type: 'tool/call', seq, data: { turn: 1, step: 1, callId: 'c', name, arguments: '{}' } },
    })
    const signal = generatorSignal([call(5, 'bash'), call(6, 'read_file')], 3)
    expect(signal.tools).toEqual(['bash', 'read_file'])
  })

  it('keeps the prose a tool-happy generator already wrote', () => {
    const signal = generatorSignal([step(5, '先看看知识库。'), event(6, 'tool/call')], 3)
    expect(signal.usedTool).toBe(true)
    expect(signal.text).toBe('先看看知识库。')
  })

  it('reads a prose-only message as a finished brief', () => {
    const signal = generatorSignal([durable(5, '简报正文')], 3)
    expect(signal.usedTool).toBe(false)
    expect(signal.finished).toBe(true)
    expect(signal.text).toBe('简报正文')
  })

  it('ignores the inherited history when judging the attempt', () => {
    const signal = generatorSignal([step(2, '旧步骤'), durable(3, '旧简报')], 3)
    expect(signal.usedTool).toBe(false)
    expect(signal.finished).toBe(false)
    expect(signal.text).toBe('')
  })

  it('settles on a turn end even without a durable message', () => {
    expect(generatorSignal([event(5, 'turn/end')], 3).finished).toBe(true)
  })
})

describe('handoff runtime folding', () => {
  it('ignores the inherited history the fork started from', () => {
    const entries = [durable(3, '源会话的旧回答'), durable(9, '新写的简报')]
    expect(foldAssistantText(entries, 3)).toBe('新写的简报')
  })

  it('takes the last durable message, not every intermediate step', () => {
    const entries = [durable(10, '先看一眼'), durable(12, '最终简报')]
    expect(foldAssistantText(entries, 0)).toBe('最终简报')
  })

  it('appends live deltas that arrived after the last durable message', () => {
    const entries = [durable(10, '已定稿'), live(11, '正在'), live(11, '续写')]
    expect(foldAssistantText(entries, 0)).toBe('已定稿正在续写')
  })

  it('drops live deltas the durable message already superseded', () => {
    const entries = [live(11, '草稿'), durable(12, '定稿')]
    expect(foldAssistantText(entries, 0)).toBe('定稿')
  })

  it('skips non-assistant events and empty text', () => {
    const entries: Entry[] = [
      { type: 'event', event: { type: 'user/message', seq: 4, data: {} } },
      durable(5, ''),
      durable(6, '有内容'),
    ]
    expect(foldAssistantText(entries, 0)).toBe('有内容')
  })

  it('reads the highest durable seq, ignoring transient rows', () => {
    expect(highestSeq([durable(7, 'x'), live(99, 'y')])).toBe(7)
    expect(highestSeq([])).toBe(0)
  })
})

interface Row {
  displayTitle: string
  origin?: string
  parentId?: string
  running?: boolean
  blank?: boolean
  cwd?: string
}

function sessionsOf(ids: string[], byId: Record<string, Row>) {
  return {
    list: {
      getSnapshot: () => ({ ids, byId }),
    },
  } as unknown as Parameters<typeof handoffTargets>[0]
}

describe('handoff generator fork', () => {
  it('forks an ordinary child from a side source', () => {
    const sessions = sessionsOf(['a'], { a: { displayTitle: '侧边', origin: 'side' } })
    expect(generatorFork(sessions, 'a' as SessionId)).toEqual({ sessionId: 'a' })
    expect('origin' in generatorFork(sessions, 'a' as SessionId)).toBe(false)
  })

  it('forks a side child from an ordinary source', () => {
    const sessions = sessionsOf(['a'], { a: { displayTitle: '普通' } })
    expect(generatorFork(sessions, 'a' as SessionId)).toEqual({ sessionId: 'a', origin: 'side' })
  })
})

describe('handoff prompt refusal', () => {
  it("reports this turn's Host message", () => {
    expect(promptRefusal(null, '权限不足')).toBe('权限不足')
  })

  it('prefers it over an older Agent error', () => {
    expect(promptRefusal('上一轮的错误', '权限不足')).toBe('权限不足')
  })

  it('falls back to the Agent error only when the message is empty', () => {
    expect(promptRefusal('旧错误', '')).toBe('旧错误')
    expect(promptRefusal('旧错误', undefined)).toBe('旧错误')
    expect(promptRefusal('', '')).toBe('')
  })
})

describe('handoff targets', () => {
  it('lists ordinary Sessions only, never the source itself', () => {
    const sessions = sessionsOf(['a', 'b', 'c', 'd', 'e'], {
      a: { displayTitle: '源' },
      b: { displayTitle: '目标', cwd: '/work/x' },
      c: { displayTitle: '侧边', origin: 'side' },
      d: { displayTitle: '子代理', parentId: 'a' },
      e: { displayTitle: '运行中', running: true },
    })
    const rows = handoffTargets(sessions, 'a' as SessionId)
    expect(rows.map((row) => row.title)).toEqual(['目标', '运行中'])
    expect(rows[0]).toMatchObject({ id: 'b' })
    expect(rows[1]?.running).toBe(true)
  })

  it('names the Workspace and category when the classifier knows them', () => {
    const sessions = sessionsOf(['a', 'b'], {
      a: { displayTitle: '源' },
      b: { displayTitle: '目标', cwd: '/work/x' },
    })
    const rows = handoffTargets(sessions, 'a' as SessionId, {
      workspace: () => 'dsh-lab',
      category: () => '后端',
    })
    expect(rows[0]).toMatchObject({ id: 'b', workspace: 'dsh-lab', category: '后端' })
  })

  it('falls back to the directory name when the classifier is silent', () => {
    const sessions = sessionsOf(['a', 'b'], {
      a: { displayTitle: '源' },
      b: { displayTitle: '目标', cwd: '/work/x' },
    })
    const rows = handoffTargets(sessions, 'a' as SessionId)
    expect(rows[0]).toMatchObject({ id: 'b', workspace: 'x' })
    expect(rows[0]?.category).toBeUndefined()
  })

  it('lets a side conversation hand off, like the ordinary Session it forked from', () => {
    const sessions = sessionsOf(['a', 'b', 'c', 'd', 'e'], {
      a: { displayTitle: '侧边', origin: 'side', parentId: 'src' },
      b: { displayTitle: '空白', blank: true },
      c: { displayTitle: '普通' },
      d: { displayTitle: '子代理', origin: 'subagent', parentId: 'c' },
      // A fork — ordinary or side — records its source as parentId and is still a
      // conversation the reader can hand off from.
      e: { displayTitle: 'fork 出来的普通会话', parentId: 'c' },
    })
    expect(blockedReason(sessions, 'a' as SessionId)).toBeUndefined()
    expect(blockedReason(sessions, 'c' as SessionId)).toBeUndefined()
    expect(blockedReason(sessions, 'e' as SessionId)).toBeUndefined()
    expect(blockedReason(sessions, 'd' as SessionId)).toBe('handoffSourceIsSubagent')
    expect(blockedReason(sessions, 'b' as SessionId)).toBe('handoffNoTurn')
    expect(blockedReason(sessions, 'zzz' as SessionId)).toBe('handoffNoTurn')
  })
})
