// @vitest-environment jsdom
/**
 * The entry owns the generator's lifetime. A generator forked from a side source
 * is an ordinary Session, so every way of abandoning one has to archive it —
 * closing, stopping, regenerating, unmounting, and a successful delivery — or the
 * sidebar slowly fills with leftovers. Delivery failure is the one path that keeps
 * the generator, because the reader may retry with the same text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GenerationHandle, GenerationSettle, HandoffServices } from '../../src/client/handoff/runtime.ts'
import type { LocaleKey } from '../../src/client/locale.ts'
import { handoffRequest, requestHandoff } from '../../src/client/handoff/model.ts'

const archiveSession = vi.fn<(id: SessionId, options?: { stopActivity?: boolean }) => Promise<void>>()
const deliver = vi.fn()
const startGeneration =
  vi.fn<(services: HandoffServices, input: unknown, settle: GenerationSettle) => GenerationHandle>()

vi.mock('../../src/client/handoff/runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/handoff/runtime.ts')>()
  return {
    ...actual,
    clearComposer: vi.fn(async () => {}),
    deliver: (...args: unknown[]) => deliver(...args),
    startGeneration: (...args: Parameters<typeof startGeneration>) => startGeneration(...args),
  }
})

const { HandoffEntry } = await import('../../src/client/handoff/HandoffEntry.tsx')

beforeEach(() => {
  archiveSession.mockReset()
  archiveSession.mockResolvedValue(undefined)
  deliver.mockReset()
  startGeneration.mockReset()
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const ZH: Partial<Record<LocaleKey, string>> = {
  handoffTitle: '转交',
  handoffClose: '关闭',
  cancel: '取消',
  handoffConfirm: '转交',
  handoffExit: '转交到哪里',
  handoffExitNew: '新会话',
  handoffExitExisting: '已有会话',
  handoffExitFork: 'Fork 当前会话',
  handoffExitForkHint: 'fork 已带全部历史，不再生成文案。',
  handoffRequirement: '转交要求',
  handoffRequirementPlaceholder: '要转交什么、转给谁——原样交给生成器。',
  handoffResult: '转交文案',
  handoffResultHint: '投递前可以改。',
  handoffFailed: '生成中断了。',
  handoffGenerating: '正在写… {seconds}s',
  handoffGeneratingHint: '长会话第一次要一两分钟。',
  handoffStop: '停止',
  handoffGenerate: '生成',
  handoffRegenerate: '重新生成',
  handoffDelivery: '投递方式',
  handoffDeliveryDraft: '填入草稿',
  handoffDeliverySend: '直接发送',
  handoffDeliveredNew: '已投递到新会话。',
  handoffDeliverFailed: '投递失败。',
}

const t = (key: LocaleKey, params?: Record<string, string | number>): string => {
  const template = ZH[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

function services(): HandoffServices {
  const rows = {
    src: { displayTitle: '源会话' },
    s1: { displayTitle: '目标会话' },
  } as Record<string, { displayTitle: string }>
  return {
    sessions: {
      list: {
        getSnapshot: () => ({ ids: Object.keys(rows), byId: rows }),
        subscribe: () => () => {},
      },
    } as unknown as HandoffServices['sessions'],
    workspace: { archiveSession } as unknown as HandoffServices['workspace'],
    conversation: {} as HandoffServices['conversation'],
  }
}

/** A generator that lands at once, reporting whatever the case wants. */
function generator(report: (settle: GenerationSettle) => void, child: SessionId = 'gen' as SessionId) {
  return (_services: HandoffServices, _input: unknown, settle: GenerationSettle): GenerationHandle => {
    report(settle)
    return { stop: () => {}, childId: () => child }
  }
}

function mount() {
  const notify = vi.fn()
  const view = render(<HandoffEntry t={t} services={services()} notify={notify} />)
  act(() => requestHandoff('src', '把部署那摊事交出去'))
  return { notify, view }
}

describe('handoff entry generator lifetime', () => {
  it('archives the generator after a successful delivery', async () => {
    startGeneration.mockImplementation(generator((settle) => settle.onDone('交接文案')))
    deliver.mockResolvedValue({ ok: true, kind: 'new' })
    const { notify } = mount()
    fireEvent.click(screen.getByText('生成'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '转交' }))
    })
    expect(archiveSession).toHaveBeenCalledWith('gen', { stopActivity: true })
    expect(notify).toHaveBeenCalledWith('已投递到新会话。')
  })

  it('keeps the generator when delivery fails, so the retry can reuse it', async () => {
    startGeneration.mockImplementation(generator((settle) => settle.onDone('交接文案')))
    deliver.mockResolvedValue({ ok: false, reason: 'target-missing' })
    mount()
    fireEvent.click(screen.getByText('生成'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '转交' }))
    })
    expect(archiveSession).not.toHaveBeenCalled()
  })

  it('archives the generator when the dialog closes', () => {
    startGeneration.mockImplementation(generator((settle) => settle.onText('半个')))
    mount()
    fireEvent.click(screen.getByText('生成'))
    fireEvent.click(screen.getByText('取消'))
    expect(archiveSession).toHaveBeenCalledWith('gen', { stopActivity: true })
  })

  it('archives the previous generator when regenerating', () => {
    startGeneration.mockImplementation(generator((settle) => settle.onDone('写好的文案'), 'first' as SessionId))
    mount()
    fireEvent.click(screen.getByText('生成'))
    expect(handoffRequest()).toBeUndefined()
    fireEvent.click(screen.getByText('重新生成'))
    expect(startGeneration).toHaveBeenCalledTimes(2)
    expect(archiveSession).toHaveBeenCalledWith('first', { stopActivity: true })
  })

  it('archives the generator when the entry unmounts', () => {
    startGeneration.mockImplementation(generator((settle) => settle.onText('半个')))
    const { view } = mount()
    fireEvent.click(screen.getByText('生成'))
    view.unmount()
    expect(archiveSession).toHaveBeenCalledWith('gen', { stopActivity: true })
  })

  it('archives the generator when the reader stops it', () => {
    startGeneration.mockImplementation(generator((settle) => settle.onText('半个')))
    mount()
    fireEvent.click(screen.getByText('生成'))
    fireEvent.click(screen.getByText('停止'))
    expect(archiveSession).toHaveBeenCalledWith('gen', { stopActivity: true })
  })
})
