// @vitest-environment jsdom
/**
 * 窗口之外的轮次：`turnOutline` 投影让大纲能看到整个会话的问题，
 * 而 Chat 目标只持有最新的一段窗口。这里覆盖三件事——投影怎么读、
 * 哪些轮次补成占位行、点了之后怎么翻页。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { OutlineBody } from '../../src/client/outline/OutlineBody.tsx'
import {
  TURN_OUTLINE_KEY,
  readTurnOutline,
  turnOfSeq,
  type ChatSnapshotLike,
  type ObservableLike,
  type SessionsLike,
  type UiConversationLike,
} from '../../src/client/outline/dsh-contract.ts'
import { buildOutlineItems } from '../../src/client/outline/outline-source.ts'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const t = (key: string, params?: Record<string, unknown>): string =>
  key === 'turnLabel' ? `第 ${String(params?.turn)} 轮` : key

/** 一轮：turn/start 的 seq 与人类提问预览。 */
const turn = (n: number, seq: number, prompt: string) => ({ turn: n, seq, prompt, response: '' })

describe('turnOutline 投影读取', () => {
  it('保留合法条目，丢掉缺 turn/seq 的条目，预览降级为空串', () => {
    expect(readTurnOutline(undefined)).toEqual([])
    expect(readTurnOutline('nope')).toEqual([])
    expect(
      readTurnOutline([
        { turn: 0, seq: 10, prompt: '问题', response: '回答' },
        { turn: -1, seq: 11, prompt: 'x', response: '' },
        { turn: 1.5, seq: 12, prompt: 'x', response: '' },
        { turn: 2, seq: -3, prompt: 'x', response: '' },
        { turn: 3, prompt: '缺 seq', response: '' },
        { turn: 4, seq: 40, prompt: 7, response: null },
      ]),
    ).toEqual([
      { turn: 0, seq: 10, prompt: '问题', response: '回答' },
      { turn: 4, seq: 40, prompt: '', response: '' },
    ])
  })

  it('按 seq 找出所属轮次', () => {
    const entries = [turn(0, 10, 'a'), turn(1, 50, 'b'), turn(2, 90, 'c')]
    expect(turnOfSeq(entries, 9)).toBeUndefined()
    expect(turnOfSeq(entries, 10)).toBe(0)
    expect(turnOfSeq(entries, 49)).toBe(0)
    expect(turnOfSeq(entries, 50)).toBe(1)
    expect(turnOfSeq(entries, 120)).toBe(2)
    expect(turnOfSeq([], 10)).toBeUndefined()
  })
})

describe('窗口外的轮次补成占位行', () => {
  const snapshot = (nodes: unknown[]): ChatSnapshotLike => ({ legacy: { nodes, partial: null } }) as ChatSnapshotLike

  it('只补比窗口首事件更早、且窗口里没有用户消息的轮次', () => {
    const items = buildOutlineItems(
      snapshot([
        { kind: 'user', seq: 50, content: [{ type: 'text', text: '当前这一轮' }] },
        { kind: 'assistant', seq: 60, blocks: [{ kind: 'text', text: '## 标题' }] },
      ]),
      [turn(0, 10, '最早的问题'), turn(1, 30, '第二个问题'), turn(2, 50, '当前这一轮')],
    )
    expect(items.map((item) => [item.text, item.unloaded === true, item.turn])).toEqual([
      ['最早的问题', true, 0],
      ['第二个问题', true, 1],
      ['当前这一轮', false, 2],
      ['标题', false, undefined],
    ])
    // 占位行不占 DOM 序号：它没有正文行，序号必须留给真正加载出来的行。
    expect(items[0]?.userIndex).toBeUndefined()
    expect(items[2]?.userIndex).toBe(0)
  })

  it('窗口从一轮中间切开时不重复：该轮已有用户消息就不补占位行', () => {
    const items = buildOutlineItems(
      snapshot([{ kind: 'user', seq: 30, content: [{ type: 'text', text: '这一轮的后半段' }] }]),
      [turn(0, 10, '更早'), turn(1, 25, '被切开的那轮')],
    )
    expect(items.map((item) => item.text)).toEqual(['更早', '这一轮的后半段'])
    expect(items.filter((item) => item.unloaded === true)).toHaveLength(1)
  })

  it('没有投影、或窗口里读不到 seq 时完全不补行', () => {
    const nodes = [{ kind: 'user', content: [{ type: 'text', text: '只有窗口' }] }]
    expect(buildOutlineItems(snapshot(nodes), [turn(0, 10, '更早')]).map((item) => item.text)).toEqual(['只有窗口'])
    expect(
      buildOutlineItems(snapshot([{ kind: 'user', seq: 5, content: [{ type: 'text', text: '有 seq' }] }]), []),
    ).toHaveLength(1)
  })

  it('空 prompt 的轮次照样列出来，交给 UI 用轮次号称呼', () => {
    const items = buildOutlineItems(snapshot([{ kind: 'user', seq: 90, content: [{ type: 'text', text: '最新' }] }]), [
      turn(0, 10, ''),
      turn(1, 90, '最新'),
    ])
    expect(items[0]).toMatchObject({ text: '', unloaded: true, isImageOnly: true, turn: 0 })
  })
})

describe('点占位行', () => {
  function harness(options: { loadThrough?: (seq: number) => Promise<void> } = {}) {
    const listeners = new Set<() => void>()
    let history = { hasMore: true, loadingOlder: false }
    const publish = (next: Partial<typeof history>): void => {
      history = { ...history, ...next }
      for (const listener of listeners) listener()
    }
    const loadThrough = vi.fn((seq: number) => {
      publish({ loadingOlder: true })
      const run = options.loadThrough ?? (() => Promise.resolve())
      return run(seq).finally(() => publish({ loadingOlder: false }))
    })
    const session = {
      getSnapshot: () => history,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      loadOlder: vi.fn(() => Promise.resolve()),
      loadThrough,
    }
    const sessions = { binding: () => ({ session }) } as unknown as SessionsLike
    const chat: ChatSnapshotLike = {
      legacy: {
        nodes: [{ kind: 'user', seq: 50, content: [{ type: 'text', text: '当前这一轮' }] }],
        partial: null,
      },
    } as ChatSnapshotLike
    const ui: UiConversationLike = {
      binding: () => ({ target: () => ({ getSnapshot: () => chat, subscribe: () => () => {} }) }),
    } as unknown as UiConversationLike
    const projection = (key: string): unknown =>
      key === TURN_OUTLINE_KEY ? [turn(0, 10, '很早以前的提问'), turn(1, 50, '当前这一轮')] : undefined
    return { loadThrough, sessions, ui, projection }
  }

  it('按该轮 seq 翻页，翻完再定位到正文的那一轮', async () => {
    const h = harness()
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    root.scrollTo = vi.fn()
    document.body.append(root)
    render(
      <OutlineBody
        sessionId="s1"
        visible
        uiConversation={() => h.ui}
        sessions={() => h.sessions}
        projection={h.projection}
        t={t}
      />,
    )
    const row = within(screen.getByRole('region', { name: 'title' })).getByText('很早以前的提问')
    fireEvent.click(row)
    await waitFor(() => expect(h.loadThrough).toHaveBeenCalledWith(10))
  })

  it('投影缺席时退回原来的行为：只在已加载窗口里定位', async () => {
    const h = harness()
    const root = document.createElement('div')
    root.dataset.slot = 'conversation.chat.flow'
    root.scrollTo = vi.fn()
    root.innerHTML = '<div data-chat-flow-kind="user" data-chat-turn="0">当前这一轮</div>'
    document.body.append(root)
    render(<OutlineBody sessionId="s1" visible uiConversation={() => h.ui} sessions={() => h.sessions} t={t} />)
    const rows = within(screen.getByRole('region', { name: 'title' })).getAllByRole('button')
    expect(rows.length).toBeGreaterThan(0)
    expect(h.loadThrough).not.toHaveBeenCalled()
  })
})
