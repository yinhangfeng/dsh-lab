// @vitest-environment jsdom
/**
 * The dialog is the last place a handoff's text is visible before it leaves: the
 * reader must see the picked message, be able to edit it, switch the destination
 * and the delivery, and be stopped from confirming something empty, over the
 * limit, or without a target. There is nothing to generate here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { HandoffDialog, type HandoffConfirmInput } from '../../src/client/handoff/HandoffDialog.tsx'
import type { HandoffTarget } from '../../src/client/handoff/model.ts'
import type { LocaleKey } from '../../src/client/locale.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const ZH: Partial<Record<LocaleKey, string>> = {
  handoffTitle: '转交',
  handoffClose: '关闭',
  cancel: '取消',
  handoffDelivering: '正在投递…',
  handoffText: '转交文案',
  handoffTextHint: '投递前可以修改；没点确认之前，什么都不会发出去。',
  handoffTextCounter: '{used} / {limit} B',
  handoffTooLong: '文案超过 {limit} B 上限。',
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
  handoffDeliveryDraftHint: '填进目标会话的输入框并切过去，由你发送。',
  handoffDeliverySendHint: '在目标会话里排队一轮，不切视图。',
  handoffFillDraft: '填入草稿',
  handoffSendNow: '直接发送',
}

const t = (key: LocaleKey, params?: Record<string, string | number>): string => {
  const template = ZH[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

const TARGETS: readonly HandoffTarget[] = [
  { id: 's1', title: '部署会话', workspace: 'dsh-lab', category: '后端' },
  { id: 's2', title: '前端会话', running: true },
]

interface HarnessProps {
  text?: string
  exit?: 'new' | 'existing'
  delivery?: 'draft' | 'send'
  targetId?: string | null
  blocked?: string
  error?: string
  delivering?: boolean
  targets?: readonly HandoffTarget[]
}

function harness(props: HarnessProps = {}) {
  const onConfirm = vi.fn<(input: HandoffConfirmInput) => void>()
  const onExit = vi.fn()
  const onDelivery = vi.fn()
  const onTarget = vi.fn()
  const onClose = vi.fn()
  const view = render(
    <HandoffDialog
      t={t}
      text={props.text ?? '这条消息的正文'}
      exit={props.exit ?? 'new'}
      delivery={props.delivery ?? 'draft'}
      targets={props.targets ?? TARGETS}
      targetId={props.targetId ?? null}
      blocked={props.blocked}
      error={props.error}
      delivering={props.delivering ?? false}
      onExit={onExit}
      onDelivery={onDelivery}
      onTarget={onTarget}
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  )
  return { ...view, onConfirm, onExit, onDelivery, onTarget, onClose }
}

describe('handoff dialog', () => {
  it('opens with the picked message already in the editor', () => {
    harness({ text: '上一轮的结论' })
    expect((screen.getByLabelText('转交文案') as HTMLTextAreaElement).value).toBe('上一轮的结论')
  })

  it('counts bytes, not characters, and refuses an oversized text', () => {
    harness({ text: '你好' })
    expect(screen.getByText('6 / 16384 B')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('转交文案'), { target: { value: 'x'.repeat(16 * 1024 + 1) } })
    expect(screen.getByText('文案超过 16384 B 上限。')).toBeTruthy()
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('labels the destination tabs with the question they answer', () => {
    harness()
    expect(screen.getByText('转交到哪里')).toBeTruthy()
    expect(screen.queryByText('目标会话')).toBeNull()
    expect(screen.getByRole('tablist', { name: '转交到哪里' })).toBeTruthy()
  })

  it('has no generator left: no generate, stop, or run trace', () => {
    harness()
    expect(screen.queryByRole('button', { name: '生成' })).toBeNull()
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
    expect(screen.queryByText(/执行过程/)).toBeNull()
  })

  it('names the confirm button after the delivery it will perform', () => {
    const view = harness()
    fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    expect(view.onConfirm).toHaveBeenCalledWith({
      text: '这条消息的正文',
      exit: 'new',
      delivery: 'draft',
      targetId: null,
    })
    cleanup()
    harness({ delivery: 'send' })
    expect(screen.getByRole('button', { name: '直接发送' })).toBeTruthy()
  })

  it('delivers the edited text, not the original one', () => {
    const view = harness()
    fireEvent.change(screen.getByLabelText('转交文案'), { target: { value: '改过的文案' } })
    fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    expect(view.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ text: '改过的文案' }))
  })

  it('cannot confirm an empty text', () => {
    harness({ text: '   ' })
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('requires a chosen Session on the existing-destination path', () => {
    harness({ exit: 'existing' })
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    harness({ exit: 'existing', targetId: 's1' })
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('reports the destination, the delivery and the target the reader picked', () => {
    const view = harness({ exit: 'existing' })
    fireEvent.click(screen.getByRole('tab', { name: '直接发送' }))
    expect(view.onDelivery).toHaveBeenCalledWith('send')
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    fireEvent.click(screen.getByRole('option', { name: '部署会话 · 后端' }))
    expect(view.onTarget).toHaveBeenCalledWith('s1')
    fireEvent.click(screen.getByRole('tab', { name: '新会话' }))
    expect(view.onExit).toHaveBeenCalledWith('new')
  })

  it('labels the destination tab group with the exit label', () => {
    harness()
    expect(screen.getByRole('tablist', { name: '转交到哪里' })).toBeTruthy()
  })

  it('offers exactly two destinations, with no fork exit', () => {
    harness()
    expect(screen.queryByRole('tab', { name: /Fork/ })).toBeNull()
    expect(screen.getByRole('tab', { name: '新会话' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '已有会话' })).toBeTruthy()
  })

  it('keeps a new Session on the draft path without offering a delivery choice', () => {
    harness()
    expect(screen.queryByRole('tab', { name: '直接发送' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '填入草稿' })).toBeNull()
    cleanup()
    harness({ exit: 'existing', targetId: 's1' })
    expect(screen.getByRole('tab', { name: '直接发送' })).toBeTruthy()
  })

  it('draws both choice groups at one control size', () => {
    harness({ exit: 'existing', targetId: 's1' })
    const groups = screen.getAllByRole('tablist')
    expect(groups).toHaveLength(2)
    const sizes = new Set(groups.map((group) => group.getAttribute('data-size')))
    expect(sizes.size).toBe(1)
  })

  it('opens a searchable roster instead of a one-row native select', () => {
    harness({ exit: 'existing' })
    const trigger = screen.getByRole('button', { name: '选择会话' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox')
    fireEvent.click(trigger)
    expect(screen.getByRole('group', { name: 'dsh-lab' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '其他会话' })).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '前端' } })
    expect(screen.queryByRole('option', { name: '部署会话 · 后端' })).toBeNull()
    expect(screen.getByRole('option', { name: '前端会话 · 运行中' })).toBeTruthy()
  })

  it('shows the blocked reason and the last delivery failure', () => {
    harness({ blocked: '子代理的会话不能发起转交。', error: '投递失败，目标会话没有被改动。' })
    expect(screen.getByText('子代理的会话不能发起转交。')).toBeTruthy()
    expect(screen.getByText('投递失败，目标会话没有被改动。')).toBeTruthy()
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('locks the editor and the confirm button while delivering', () => {
    harness({ delivering: true })
    expect((screen.getByLabelText('转交文案') as HTMLTextAreaElement).disabled).toBe(true)
    expect(screen.getByRole('button', { name: '正在投递…' })).toBeTruthy()
  })
})
