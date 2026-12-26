// @vitest-environment jsdom
/**
 * The dialog is the last place a handoff's text is visible before it leaves: the
 * reader must see the picked message, be able to edit it, choose where it goes,
 * and be stopped from confirming something empty, over the limit, or without a
 * usable target. The two footer actions name the delivery, so there is no
 * separate mode to set. There is nothing to generate here.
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
  handoffText: '转交文案',
  handoffTextHint: '投递前可以修改；没点确认之前，什么都不会发出去。',
  handoffTextCounter: '{used} / {limit} B',
  handoffTooLong: '文案超过 {limit} B 上限。',
  handoffExit: '转交到哪里',
  handoffTarget: '目标会话',
  handoffTargetNew: '新建会话',
  handoffTargetNoWorkspace: '其他会话',
  handoffTargetEmpty: '没有可以接手的会话。',
  handoffTargetRunning: '运行中',
  handoffTargetSearch: '搜索会话',
  handoffTargetNoMatch: '没有匹配的会话。',
  handoffNewDraftOnly: '新建会话只能填入草稿。',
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
  targetId?: string | null
  blocked?: string
  error?: string
  delivering?: boolean
  targets?: readonly HandoffTarget[]
}

function harness(props: HarnessProps = {}) {
  const onConfirm = vi.fn<(input: HandoffConfirmInput) => void>()
  const onTarget = vi.fn()
  const onClose = vi.fn()
  const view = render(
    <HandoffDialog
      t={t}
      text={props.text ?? '这条消息的正文'}
      targets={props.targets ?? TARGETS}
      targetId={props.targetId ?? null}
      blocked={props.blocked}
      error={props.error}
      delivering={props.delivering ?? false}
      onTarget={onTarget}
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  )
  return { ...view, onConfirm, onTarget, onClose }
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
    expect((screen.getByRole('button', { name: '直接发送' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('labels the destination with the question it answers', () => {
    harness()
    expect(screen.getByText('转交到哪里')).toBeTruthy()
    expect(screen.queryByText('目标会话')).toBeNull()
    expect(screen.getByLabelText('搜索会话')).toBeTruthy()
    expect((screen.getByRole('radio', { name: '新建会话' }) as HTMLInputElement).checked).toBe(true)
  })

  it('has no generator left: no generate, stop, or run trace', () => {
    harness()
    expect(screen.queryByRole('button', { name: '生成' })).toBeNull()
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull()
    expect(screen.queryByText(/执行过程/)).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('offers draft and send as footer actions; a new Session only accepts the draft', () => {
    harness()
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: '直接发送' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('新建会话只能填入草稿。')).toBeTruthy()
  })

  it('enables both actions once an existing Session is chosen', () => {
    const view = harness({ targetId: 's1' })
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '直接发送' }))
    expect(view.onConfirm).toHaveBeenCalledWith({
      text: '这条消息的正文',
      exit: 'existing',
      delivery: 'send',
      targetId: 's1',
    })
    cleanup()
    const draft = harness({ targetId: 's1' })
    fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    expect(draft.onConfirm).toHaveBeenCalledWith({
      text: '这条消息的正文',
      exit: 'existing',
      delivery: 'draft',
      targetId: 's1',
    })
  })

  it('confirms a new Session as a draft with no target id', () => {
    const view = harness()
    fireEvent.click(screen.getByRole('button', { name: '填入草稿' }))
    expect(view.onConfirm).toHaveBeenCalledWith({
      text: '这条消息的正文',
      exit: 'new',
      delivery: 'draft',
      targetId: null,
    })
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
    expect((screen.getByRole('button', { name: '直接发送' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('puts New Session first in the roster and reports the choice', () => {
    const view = harness({ targetId: 's1' })
    const radios = screen.getAllByRole('radio')
    expect(radios[0]?.closest('label')?.textContent).toContain('新建会话')
    fireEvent.click(screen.getByRole('radio', { name: '新建会话' }))
    expect(view.onTarget).toHaveBeenCalledWith(null)
    cleanup()
    const existing = harness()
    fireEvent.click(screen.getByRole('radio', { name: '部署会话 · 后端' }))
    expect(existing.onTarget).toHaveBeenCalledWith('s1')
  })

  it('filters the roster while keeping New Session at the top', () => {
    harness()
    expect(screen.getByRole('group', { name: 'dsh-lab' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '其他会话' })).toBeTruthy()
    expect(screen.getAllByRole('radio')[0]?.closest('label')?.textContent).toContain('新建会话')
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '前端' } })
    expect(screen.queryByRole('radio', { name: '部署会话 · 后端' })).toBeNull()
    expect(screen.getByRole('radio', { name: '前端会话 · 运行中' })).toBeTruthy()
    expect(screen.getAllByRole('radio')[0]?.closest('label')?.textContent).toContain('新建会话')
  })

  it('disables both actions when the chosen id is no longer in the roster', () => {
    harness({ targetId: 'gone' })
    expect(screen.getByLabelText('搜索会话')).toBeTruthy()
    expect(screen.queryByRole('radio', { checked: true })).toBeNull()
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '直接发送' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the blocked reason and the last delivery failure', () => {
    harness({ blocked: '子代理的会话不能发起转交。', error: '投递失败，目标会话没有被改动。' })
    expect(screen.getByText('子代理的会话不能发起转交。')).toBeTruthy()
    expect(screen.getByText('投递失败，目标会话没有被改动。')).toBeTruthy()
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('locks the editor and both actions while delivering', () => {
    harness({ delivering: true })
    expect((screen.getByLabelText('转交文案') as HTMLTextAreaElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '填入草稿' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '直接发送' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
