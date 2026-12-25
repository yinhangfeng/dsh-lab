// @vitest-environment jsdom
/**
 * The entry answers one request: the dialog opens on the message's own text, the
 * delivery carries exactly what the reader confirmed, and a failure keeps the
 * dialog open so the text is not lost. No side conversation is ever created.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { HandoffServices } from '../../src/client/handoff/runtime.ts'
import type { LocaleKey } from '../../src/client/locale.ts'
import { clearHandoff, handoffRequest, requestHandoff } from '../../src/client/handoff/model.ts'

const deliver = vi.fn()
vi.mock('../../src/client/handoff/runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/handoff/runtime.ts')>()
  return { ...actual, deliver: (...args: unknown[]) => deliver(...args) }
})

const { HandoffEntry } = await import('../../src/client/handoff/HandoffEntry.tsx')

beforeEach(() => {
  deliver.mockReset()
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  const pendingRequest = handoffRequest()
  if (pendingRequest !== undefined) clearHandoff(pendingRequest.serial)
})

const ZH: Partial<Record<LocaleKey, string>> = {
  handoffTitle: '转交',
  handoffClose: '关闭',
  cancel: '取消',
  handoffDelivering: '正在投递…',
  handoffText: '转交文案',
  handoffTextHint: '投递前可以修改。',
  handoffTextCounter: '{used} / {limit} B',
  handoffExit: '转交到哪里',
  handoffExitNew: '新会话',
  handoffExitExisting: '已有会话',
  handoffTarget: '目标会话',
  handoffTargetPlaceholder: '选择会话',
  handoffTargetNoWorkspace: '其他会话',
  handoffTargetEmpty: '没有可以接手的会话。',
  handoffTargetRunning: '运行中',
  handoffTargetSearch: '搜索会话',
  handoffTargetNoMatch: '没有匹配的会话。',
  handoffDelivery: '投递方式',
  handoffDeliveryDraft: '填入草稿',
  handoffDeliverySend: '直接发送',
  handoffDeliveryDraftHint: '填进目标输入框。',
  handoffDeliverySendHint: '在后台排队一轮。',
  handoffFillDraft: '填入草稿',
  handoffSendNow: '直接发送',
  handoffDelivered: '已转交给「{name}」。',
  handoffDeliveredNew: '已把这段文案填入新会话的输入框，作为草稿。',
  handoffDeliverFailed: '投递失败，目标会话没有被改动。',
  handoffDeliverTargetMissing: '目标会话已不存在。',
  handoffDeliverDraftBlocked: '目标输入框拒绝了这次草稿。',
  handoffDeliverRejected: '目标会话没有接受这条消息。',
  handoffNoTurn: '先聊一轮再转交。',
  handoffSourceIsSubagent: '子代理的会话不能发起转交。',
}

const t = (key: LocaleKey, params?: Record<string, string | number>): string => {
  const template = ZH[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

function services(rows: Record<string, { displayTitle: string }> = { a: { displayTitle: '源会话' } }) {
  const ids = Object.keys(rows)
  const list = {
    getSnapshot: () => ({ ids, byId: rows }),
    subscribe: () => () => {},
  }
  return {
    sessions: { list, retain: vi.fn(), using: vi.fn(), binding: vi.fn() },
    workspace: { startSession: vi.fn(), openSession: vi.fn() },
    conversation: { input: { requestDraftInitialization: vi.fn() } },
  } as unknown as HandoffServices
}

async function open(servicesValue: HandoffServices, text = '这条消息的正文') {
  const notify = vi.fn()
  render(<HandoffEntry t={t} services={servicesValue} notify={notify} />)
  await act(async () => {
    requestHandoff('a', text)
  })
  return { notify }
}

describe('handoff entry', () => {
  it('opens the dialog on the message text the request carried', async () => {
    await open(services(), '上一轮的结论')
    expect(screen.getByRole('dialog', { name: '转交' })).toBeTruthy()
    expect((screen.getByLabelText('转交文案') as HTMLTextAreaElement).value).toBe('上一轮的结论')
  })

  it('ignores a request for a Session the controller no longer lists', async () => {
    const notify = vi.fn()
    render(<HandoffEntry t={t} services={services()} notify={notify} />)
    await act(async () => {
      requestHandoff('gone', '正文')
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('delivers to a new Session, then says so and closes', async () => {
    deliver.mockResolvedValue({ ok: true, kind: 'new' })
    const { notify } = await open(services())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    })
    await waitFor(() => expect(deliver).toHaveBeenCalledOnce())
    expect(deliver).toHaveBeenCalledWith(expect.anything(), {
      exit: 'new',
      delivery: 'draft',
      targetId: null,
      text: '这条消息的正文',
    })
    expect(notify).toHaveBeenCalledWith('已把这段文案填入新会话的输入框，作为草稿。')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('carries the chosen target through to the delivery', async () => {
    deliver.mockResolvedValue({ ok: true, kind: 'existing', name: '目标会话' })
    await open(services({ a: { displayTitle: '源会话' }, b: { displayTitle: '目标会话' } }))
    fireEvent.click(screen.getByRole('tab', { name: '已有会话' }))
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    fireEvent.click(screen.getByRole('option', { name: '目标会话' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    })
    await waitFor(() => expect(deliver).toHaveBeenCalledOnce())
    expect(deliver.mock.calls[0]?.[1]).toMatchObject({ exit: 'existing', targetId: 'b' })
  })

  it('keeps the dialog and its text when delivery fails', async () => {
    deliver.mockResolvedValue({ ok: false, reason: 'failed' })
    await open(services(), '不要丢的文案')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    })
    await waitFor(() => expect(screen.getByText('投递失败，目标会话没有被改动。')).toBeTruthy())
    expect((screen.getByLabelText('转交文案') as HTMLTextAreaElement).value).toBe('不要丢的文案')
  })

  it('names the reason a draft was refused', async () => {
    deliver.mockResolvedValue({ ok: false, reason: 'blocked' })
    await open(services(), '不要丢的文案')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    })
    await waitFor(() => expect(screen.getByText('目标输入框拒绝了这次草稿。')).toBeTruthy())
  })

  it('resets a previously chosen send mode when switching back to a new Session', async () => {
    deliver.mockResolvedValue({ ok: true, kind: 'new' })
    await open(services({ a: { displayTitle: '源会话' }, b: { displayTitle: '目标会话' } }))
    fireEvent.click(screen.getByRole('tab', { name: '已有会话' }))
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    fireEvent.click(screen.getByRole('option', { name: '目标会话' }))
    fireEvent.click(screen.getByRole('tab', { name: '直接发送' }))
    fireEvent.click(screen.getByRole('tab', { name: '新会话' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    })
    await waitFor(() => expect(deliver).toHaveBeenCalledOnce())
    expect(deliver.mock.calls[0]?.[1]).toMatchObject({ exit: 'new', delivery: 'draft', targetId: null })
  })

  it('closing retires the request, so a remount does not reopen it', async () => {
    await open(services())
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(handoffRequest()).toBeUndefined()
  })
})
