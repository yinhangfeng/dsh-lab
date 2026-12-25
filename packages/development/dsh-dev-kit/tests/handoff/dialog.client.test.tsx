// @vitest-environment jsdom
/**
 * The dialog is the only place a handoff brief is visible before it leaves: the
 * reader must be able to see the generator writing, edit the result, switch the
 * destination, and be stopped from confirming something empty or over the limit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { HandoffDialog, type HandoffConfirmInput } from '../../src/client/handoff/HandoffDialog.tsx'
import type { HandoffPhase, HandoffTarget } from '../../src/client/handoff/model.ts'
import type { LocaleKey } from '../../src/client/locale.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const ZH: Partial<Record<LocaleKey, string>> = {
  handoffTitle: '转交',
  handoffClose: '关闭',
  cancel: '取消',
  handoffConfirm: '转交',
  handoffDelivering: '正在投递…',
  handoffExit: '转交到哪里',
  handoffExitNew: '新会话',
  handoffExitExisting: '已有会话',
  handoffExitFork: 'Fork 当前会话',
  handoffExitForkHint: 'fork 已带全部历史，不再生成文案。',
  handoffRequirement: '转交要求',
  handoffRequirementPlaceholder: '要转交什么、转给谁——原样交给生成器。',
  handoffResult: '转交文案',
  handoffResultHint: '投递前可以改。',
  handoffResultEmpty: '生成器什么也没返回。',
  handoffFailed: '生成中断了。',
  handoffGenerating: '正在写… {seconds}s',
  handoffGeneratingHint: '长会话第一次要一两分钟。',
  handoffTrace: '执行过程：已拦下工具调用 {names}',
  handoffStop: '停止',
  handoffGenerate: '生成',
  handoffRegenerate: '重新生成',
  handoffTarget: '目标会话',
  handoffTargetPlaceholder: '选择会话',
  handoffTargetNoWorkspace: '其他会话',
  handoffTargetEmpty: '没有可转交的会话。',
  handoffTargetRunning: '运行中',
  handoffTargetSearch: '搜索会话',
  handoffTargetNoMatch: '没有匹配的会话。',
  handoffDelivery: '投递方式',
  handoffDeliveryDraft: '填入草稿',
  handoffDeliverySend: '直接发送',
  handoffDeliveryDraftHint: '填进目标输入框并切过去。',
  handoffDeliverySendHint: '在后台排队一轮，不切视图。',
  handoffTooLong: '超过 {limit} KB 上限。',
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
  phase?: HandoffPhase
  exit?: 'new' | 'existing' | 'fork'
  delivery?: 'draft' | 'send'
  targetId?: string | null
  initialRequirement?: string
  blocked?: string
  error?: string
  delivering?: boolean
  trace?: readonly string[]
}

function harness(props: HarnessProps = {}) {
  const onConfirm = vi.fn<(input: HandoffConfirmInput) => void>()
  const onGenerate = vi.fn()
  const onExit = vi.fn()
  const onTarget = vi.fn()
  const onClose = vi.fn()
  const view = render(
    <HandoffDialog
      t={t}
      phase={props.phase ?? { kind: 'editing' }}
      trace={props.trace}
      exit={props.exit ?? 'new'}
      delivery={props.delivery ?? 'draft'}
      targets={TARGETS}
      targetId={props.targetId ?? null}
      initialRequirement={props.initialRequirement ?? '把部署那摊事交出去'}
      blocked={props.blocked}
      error={props.error}
      delivering={props.delivering ?? false}
      onExit={onExit}
      onDelivery={vi.fn()}
      onTarget={onTarget}
      onGenerate={onGenerate}
      onStop={vi.fn()}
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  )
  return { ...view, onConfirm, onGenerate, onExit, onTarget, onClose }
}

describe('handoff dialog', () => {
  it('shows the tool calls the generator reached for', () => {
    harness({ phase: { kind: 'generating', text: '' }, trace: ['bash'] })
    expect(screen.getByText('执行过程：已拦下工具调用 bash')).toBeTruthy()
  })

  it('stays quiet about the run when nothing was blocked', () => {
    const view = harness({ phase: { kind: 'generating', text: '写正文' } })
    expect(view.container.querySelector('[data-dev-kit="handoff-trace"]')).toBeNull()
  })

  it('fills the requirement from the composer and generates with those words', () => {
    const view = harness()
    const requirement = screen.getByLabelText('转交要求') as HTMLTextAreaElement
    expect(requirement.value).toBe('把部署那摊事交出去')
    fireEvent.click(screen.getByRole('button', { name: '生成' }))
    expect(view.onGenerate).toHaveBeenCalledWith('把部署那摊事交出去')
  })

  it('will not generate an empty requirement', () => {
    harness({ initialRequirement: '   ' })
    expect((screen.getByRole('button', { name: '生成' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('regenerates through the same button once a brief exists', () => {
    const view = harness({ phase: { kind: 'generated', text: '旧文案' } })
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }))
    expect(view.onGenerate).toHaveBeenCalledWith('把部署那摊事交出去')
    expect(screen.queryByRole('button', { name: '按最新上下文重新生成' })).toBeNull()
  })

  it('names each target by its category and Workspace, never a path', () => {
    harness({ exit: 'existing' })
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    const option = screen.getByRole('option', { name: '部署会话 · 后端' })
    expect(option).toBeTruthy()
    expect(screen.getByRole('group', { name: 'dsh-lab' })).toBeTruthy()
    expect(screen.queryByText(/dsh-lab\/packages\//)).toBeNull()
  })

  it('stops instead of regenerating while the generator writes', () => {
    harness({ phase: { kind: 'generating', text: '正在起草…' } })
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '生成' })).toBeNull()
    expect(screen.getByLabelText('转交文案')).toHaveProperty('readOnly', true)
  })

  it('hands off the edited text, not the generated one', () => {
    const view = harness({ phase: { kind: 'generated', text: '原文' } })
    fireEvent.change(screen.getByLabelText('转交文案'), { target: { value: '改过的文案' } })
    fireEvent.click(screen.getByRole('button', { name: '转交' }))
    expect(view.onConfirm).toHaveBeenCalledWith({
      requirement: '把部署那摊事交出去',
      text: '改过的文案',
      exit: 'new',
      delivery: 'draft',
      targetId: null,
    })
  })

  it('cannot confirm before a brief exists', () => {
    harness()
    expect((screen.getByRole('button', { name: '转交' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('requires a chosen Session on the existing-destination path', () => {
    const view = harness({ exit: 'existing', phase: { kind: 'generated', text: '文案' } })
    expect((screen.getByRole('button', { name: '转交' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    fireEvent.click(screen.getByRole('option', { name: '部署会话 · 后端' }))
    expect(view.onTarget).toHaveBeenCalledWith('s1')
  })

  it('opens a searchable roster instead of a one-row native select', () => {
    harness({ exit: 'existing' })
    const trigger = screen.getByRole('button', { name: '选择会话' })
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox')
    fireEvent.click(trigger)
    // The filter is the first thing the popover offers.
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('')
    // A Session with no Workspace still has to land somewhere, not vanish.
    expect(screen.getByRole('group', { name: '其他会话' })).toBeTruthy()
    expect(screen.getByRole('option', { name: '前端会话 · 运行中' })).toBeTruthy()
  })

  it('filters the roster by title and by Workspace', () => {
    harness({ exit: 'existing' })
    fireEvent.click(screen.getByRole('button', { name: '选择会话' }))
    const filter = screen.getByRole('combobox')
    fireEvent.change(filter, { target: { value: '前端' } })
    expect(screen.queryByRole('option', { name: '部署会话 · 后端' })).toBeNull()
    expect(screen.getByRole('option', { name: '前端会话 · 运行中' })).toBeTruthy()
    // A Workspace name is part of what a reader remembers about a Session.
    fireEvent.change(filter, { target: { value: 'dsh-lab' } })
    expect(screen.getByRole('option', { name: '部署会话 · 后端' })).toBeTruthy()
    fireEvent.change(filter, { target: { value: '没有这个' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByRole('status').textContent).toBe('没有匹配的会话。')
  })

  it('names the chosen Session in the trigger, category included', () => {
    harness({ exit: 'existing', targetId: 's1' })
    expect(screen.getByRole('button', { name: '部署会话 · 后端' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '部署会话 · 后端' }))
    // The Workspace is the group header, so it is never repeated inside the row.
    expect(screen.getByRole('group', { name: 'dsh-lab' })).toBeTruthy()
    expect(screen.getByRole('option', { name: '部署会话 · 后端' }).getAttribute('aria-selected')).toBe('true')
  })

  it('drops the generator on the fork path and sends the requirement itself', () => {
    const view = harness({ exit: 'fork', phase: { kind: 'generated', text: '不该再投递的文案' } })
    expect(screen.queryByLabelText('转交文案')).toBeNull()
    expect(screen.getByText('fork 已带全部历史，不再生成文案。')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '转交' }))
    expect(view.onConfirm).toHaveBeenCalledWith({
      requirement: '把部署那摊事交出去',
      text: '把部署那摊事交出去',
      exit: 'fork',
      delivery: 'draft',
      targetId: null,
    })
  })

  it('reports a blocked source instead of offering a doomed confirm', () => {
    harness({ blocked: '这一轮还没结束。' })
    expect(screen.getByRole('alert').textContent).toBe('这一轮还没结束。')
    expect((screen.getByRole('button', { name: '生成' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '转交' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('keeps the text and reports a failed delivery', () => {
    harness({ phase: { kind: 'generated', text: '文案' }, error: '投递失败' })
    expect(screen.getByLabelText('转交文案')).toHaveProperty('value', '文案')
    expect(screen.getByText('投递失败')).toBeTruthy()
  })

  it('blocks delivery past the byte limit', () => {
    harness({ phase: { kind: 'generated', text: 'x'.repeat(16 * 1024 + 1) } })
    expect(screen.getByRole('alert').textContent).toBe('超过 16 KB 上限。')
    expect((screen.getByRole('button', { name: '转交' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
