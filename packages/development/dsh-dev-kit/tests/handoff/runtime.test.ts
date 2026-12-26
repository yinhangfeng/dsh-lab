/**
 * The runtime reads two things it must not get wrong: one message's text has to
 * come out of the event window exactly once and without its tool blocks, and
 * which Sessions may take a handoff. Both are pure folds over the controller's
 * snapshots.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  blockedReason,
  deliver,
  handoffTargets,
  messageReadNotice,
  messageText,
  type HandoffServices,
} from '../../src/client/handoff/runtime.ts'

type Entry = {
  type: 'event' | 'transient'
  event: { type: string; seq: number; data?: unknown }
}

function message(seq: number, type: string, id: string, text: string, extra: unknown[] = []): Entry {
  return {
    type: 'event',
    event: {
      type,
      seq,
      data: { message: { id, content: [...(text === '' ? [] : [{ type: 'text', text }]), ...extra] } },
    },
  }
}

/** The shape the real host sends: message fields at the top level of `data`. */
function flatMessage(seq: number, type: string, id: string, text: string): Entry {
  return { type: 'event', event: { type, seq, data: { id, content: [{ type: 'text', text }] } } }
}

function sessionsWith(entries: readonly Entry[]) {
  return {
    retain: () => ({
      ready: Promise.resolve({ eventSource: { getSnapshot: () => ({ entries }) } }),
      release: vi.fn(),
    }),
  } as unknown as Pick<ISessions, 'retain'>
}

describe('message text', () => {
  it('folds the text blocks of the picked assistant message', () => {
    const sessions = sessionsWith([
      message(1, 'user/message', 'u1', '请解释一下'),
      message(2, 'assistant/message', 'm1', '第一段'),
      message(3, 'assistant/message', 'm2', '第二段'),
    ])
    return expect(messageText(sessions, 'a' as SessionId, 'm1')).resolves.toBe('第一段')
  })

  it('reads a user message too', () => {
    const sessions = sessionsWith([message(1, 'user/message', 'u1', '请解释一下')])
    return expect(messageText(sessions, 'a' as SessionId, 'u1')).resolves.toBe('请解释一下')
  })

  it('drops tool calls and other non-text blocks', () => {
    const sessions = sessionsWith([
      message(1, 'assistant/message', 'm1', '看完了', [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }]),
    ])
    return expect(messageText(sessions, 'a' as SessionId, 'm1')).resolves.toBe('看完了')
  })

  it('reads a message whose fields sit at the top level of the event data', () => {
    const sessions = sessionsWith([flatMessage(1, 'assistant/message', 'm1', '顶层消息')])
    return expect(messageText(sessions, 'a' as SessionId, 'm1')).resolves.toBe('顶层消息')
  })

  it('returns empty for a present message with no text blocks', () => {
    const sessions = sessionsWith([message(1, 'assistant/message', 'm1', '')])
    return expect(messageText(sessions, 'a' as SessionId, 'm1')).resolves.toBe('')
  })

  it('returns undefined when the message is outside the window', () => {
    const sessions = sessionsWith([message(1, 'assistant/message', 'm1', '有内容')])
    return expect(messageText(sessions, 'a' as SessionId, 'nope')).resolves.toBeUndefined()
  })

  it('returns undefined when the window never becomes ready', async () => {
    vi.useFakeTimers()
    try {
      const release = vi.fn()
      const sessions = { retain: () => ({ ready: new Promise(() => {}), release }) } as unknown as Pick<
        ISessions,
        'retain'
      >
      const pending = messageText(sessions, 'a' as SessionId, 'm1')
      await vi.advanceTimersByTimeAsync(5000)
      await expect(pending).resolves.toBeUndefined()
      expect(release).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases the reference even when the read throws', async () => {
    const release = vi.fn()
    const sessions = {
      retain: () => ({ ready: Promise.reject(new Error('gone')), release }),
    } as unknown as Pick<ISessions, 'retain'>
    await expect(messageText(sessions, 'a' as SessionId, 'm1')).rejects.toThrow('gone')
    expect(release).toHaveBeenCalledOnce()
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

describe('message read notice', () => {
  it('distinguishes a paged-out message from a present message without text', () => {
    expect(messageReadNotice(undefined)).toBe('handoffMessageUnavailable')
    expect(messageReadNotice('   ')).toBe('handoffMessageEmpty')
    expect(messageReadNotice('正文')).toBeUndefined()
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

  it('skips the blank New Session placeholder, whose title is only a directory', () => {
    const sessions = sessionsOf(['a', 'b', 'c'], {
      a: { displayTitle: '源' },
      b: { displayTitle: 'acme-infra', blank: true, cwd: '/work/acme-infra' },
      c: { displayTitle: '目标', cwd: '/work/x' },
    })
    expect(handoffTargets(sessions, 'a' as SessionId).map((row) => row.title)).toEqual(['目标'])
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

function deliveryServices(
  options: {
    targetExists?: boolean
    promptOk?: boolean
    draftResult?: 'applied' | 'preserved' | 'blocked'
    binding?: boolean
    usingThrows?: boolean
  } = {},
) {
  const startSession = vi.fn()
  const openSession = vi.fn()
  const requestDraftInitialization = vi.fn(() => options.draftResult ?? ('applied' as const))
  const prompt = vi.fn(async () => ({ ok: options.promptOk ?? true, value: { accepted: true } }))
  const using = vi.fn(async (_id: SessionId, _options: unknown, run: (ref: unknown) => unknown) => {
    if (options.usingThrows === true) throw new Error('transport down')
    return run({ binding: { session: { prompt } } })
  })
  const services = {
    sessions: {
      list: {
        getSnapshot: () => ({
          ids: options.targetExists === false ? [] : ['t1'],
          byId: options.targetExists === false ? {} : { t1: { displayTitle: '目标会话' } },
        }),
      },
      retain: vi.fn(),
      using,
      binding: () => (options.binding === false ? undefined : { session: { prompt } }),
    },
    workspace: { startSession, openSession },
    conversation: { input: { requestDraftInitialization } },
  } as unknown as HandoffServices
  return { services, startSession, openSession, requestDraftInitialization, prompt }
}

describe('deliver', () => {
  it('starts a new Session with the text as its prompt', async () => {
    const { services, startSession } = deliveryServices()
    await expect(deliver(services, { exit: 'new', delivery: 'draft', targetId: null, text: '文案' })).resolves.toEqual({
      ok: true,
      kind: 'new',
    })
    expect(startSession).toHaveBeenCalledWith(undefined, { prompt: '文案', whenDraftExists: 'append' })
  })

  it('fills an existing target draft and switches to it', async () => {
    const { services, openSession, requestDraftInitialization } = deliveryServices()
    await expect(
      deliver(services, { exit: 'existing', delivery: 'draft', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: true, kind: 'existing', name: '目标会话' })
    expect(openSession).toHaveBeenCalledWith('t1')
    expect(requestDraftInitialization).toHaveBeenCalledWith(expect.anything(), {
      prompt: '文案',
      whenDraftExists: 'append',
    })
  })

  it('queues one turn when the reader asked to send', async () => {
    const { services, prompt } = deliveryServices()
    await expect(
      deliver(services, { exit: 'existing', delivery: 'send', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: true, kind: 'existing', name: '目标会话' })
    expect(prompt).toHaveBeenCalledWith([{ type: 'text', text: '文案' }], 'queue')
  })

  it('fails when the target is gone', async () => {
    const { services } = deliveryServices({ targetExists: false })
    await expect(
      deliver(services, { exit: 'existing', delivery: 'draft', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'missing' })
  })

  it('fails when no target was chosen', async () => {
    const { services } = deliveryServices()
    await expect(
      deliver(services, { exit: 'existing', delivery: 'draft', targetId: null, text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'missing' })
  })

  it('reports a rejected send instead of a generic failure', async () => {
    const { services } = deliveryServices({ promptOk: false })
    await expect(
      deliver(services, { exit: 'existing', delivery: 'send', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'rejected' })
  })

  it('reports a draft the target composer refused', async () => {
    const { services } = deliveryServices({ draftResult: 'blocked' })
    await expect(
      deliver(services, { exit: 'existing', delivery: 'draft', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'blocked' })
  })

  it('reports a target that never publishes its binding', async () => {
    const { services } = deliveryServices({ binding: false })
    await expect(
      deliver(services, { exit: 'existing', delivery: 'draft', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'missing' })
  })

  it('catches transport errors as a generic failure', async () => {
    const { services } = deliveryServices({ usingThrows: true })
    await expect(
      deliver(services, { exit: 'existing', delivery: 'send', targetId: 't1', text: '文案' }),
    ).resolves.toEqual({ ok: false, reason: 'failed' })
  })
})
