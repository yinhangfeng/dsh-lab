// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BlankCategoryDialog,
  type BlankCategoryApplyResult,
  type BlankCategoryDialogProps,
} from '../../src/client/organization/BlankCategoryDialog.tsx'
import {
  BLANK_CATEGORY_COPY,
  type BlankCategoryLocaleKey,
  type BlankCategoryTranslate,
} from '../../src/client/organization/blank-category-locale.ts'
import type { OrganizationSnapshot } from '../../src/session-organization/types.ts'
import type { OrganizationPresetsState } from '../../src/client/organization/presets-controller.ts'

const t: BlankCategoryTranslate = (key, params) => {
  let text: string = BLANK_CATEGORY_COPY.en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, value)
  return text
}
const snapshot = (): OrganizationSnapshot => ({
  schemaVersion: 1,
  workspaceId: 'ws-one',
  revision: 'durable:one',
  rosterRevision: 1,
  classificationEnabled: true,
  taskSets: [
    {
      id: 'cat-a',
      name: 'Research',
      description: 'Explore current source',
      prompt: 'Category prompt',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'cat-b',
      name: 'Implementation',
      description: 'Build the approved feature',
      agentPreset: 'preset-b',
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  assignments: [],
  sessionOrder: [],
  defaults: { prompt: 'Workspace prompt', agentPreset: 'preset-w' },
})
const presets = (): OrganizationPresetsState => ({
  status: 'ready',
  available: true,
  presets: [
    { id: 'host-default', name: 'Host Agent', isDefault: true },
    { id: 'preset-w', name: 'Workspace Agent', isDefault: false },
    { id: 'preset-b', name: 'Implementation Agent', isDefault: false },
  ],
})
function props(overrides: Partial<BlankCategoryDialogProps> = {}) {
  return {
    snapshot: snapshot(),
    currentTaskSetId: 'cat-a',
    presets: presets(),
    onRetryPresets: vi.fn(),
    onApply: vi
      .fn<(selection: Parameters<BlankCategoryDialogProps['onApply']>[0]) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue({ status: 'applied' }),
    onClose: vi.fn(),
    t,
    ...overrides,
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
async function flush() {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve()
  })
}
function chooseCategory(name: string) {
  fireEvent.click(screen.getByRole('button', { name: t('trigger') }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: new RegExp(name) }))
}
function chooseTemplate() {
  fireEvent.click(screen.getByRole('tab', { name: t('templateMode') }))
}
function applyButton() {
  return screen.getByRole('button', { name: t('apply') }) as HTMLButtonElement
}
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const copyText = vi.fn<(text: string) => Promise<void>>()
beforeEach(() => {
  copyText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copyText } })
  // Real rc.5 primitives; jsdom proves semantics and lifecycle, not layout/portal placement.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }))
})
afterEach(() => {
  cleanup()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('blank category dialog with real shared primitives', () => {
  it('seeds the current category, defaults to category only and previews independent field sources', () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    expect(screen.getByRole('dialog', { name: t('title') })).toBeDefined()
    expect(screen.getByRole('button', { name: t('trigger') }).textContent).toContain('Research')
    expect(screen.getByRole('tab', { name: t('categoryMode') }).getAttribute('aria-selected')).toBe('true')
    const prompt = screen.getByRole('region', { name: t('prompt') })
    const preset = screen.getByRole('region', { name: t('preset') })
    expect(within(prompt).getByText(t('promptSourceCategory', { name: 'Research' }))).toBeDefined()
    expect(within(prompt).getByText('Category prompt')).toBeDefined()
    expect(within(preset).getByText(t('presetSourceWorkspace'))).toBeDefined()
    expect(within(preset).getByText('Workspace Agent')).toBeDefined()
    expect(within(preset).getByText('preset-w')).toBeDefined()
    expect(screen.getByText(t('previewOnly'))).toBeDefined()
    expect(p.onApply).not.toHaveBeenCalled()
  })

  it('searches a single category selection and changes method without applying anything', () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    fireEvent.click(screen.getByRole('button', { name: t('trigger') }))
    fireEvent.change(screen.getByRole('textbox', { name: t('search') }), { target: { value: 'Implementation' } })
    const menu = screen.getByRole('menu')
    expect(within(menu).queryByRole('menuitem', { name: /Research/ })).toBeNull()
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Implementation/ }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: t('trigger') }).textContent).toContain('Implementation')
    expect(within(screen.getByRole('region', { name: t('prompt') })).getByText('Workspace prompt')).toBeDefined()
    expect(
      within(screen.getByRole('region', { name: t('preset') })).getByText(
        t('presetSourceCategory', { name: 'Implementation' }),
      ),
    ).toBeDefined()
    chooseTemplate()
    expect(screen.getByRole('tab', { name: t('templateMode') }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByText(t('previewOnly'))).toBeNull()
    const panel = screen.getByRole('tabpanel')
    expect(panel.id).toBe(screen.getByRole('tab', { name: t('templateMode') }).getAttribute('aria-controls'))
    expect(p.onApply).not.toHaveBeenCalled()
    expect(p.onRetryPresets).not.toHaveBeenCalled()
  })

  it('keeps Unspecified eligible for automatic classification and applies it only explicitly', async () => {
    const p = props({ currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    expect(screen.getByRole('button', { name: t('trigger') }).textContent).toContain(t('unspecified'))
    expect(screen.getByText(t('unspecifiedHint'))).toBeDefined()
    fireEvent.click(applyButton())
    await flush()
    expect(p.onApply).toHaveBeenCalledExactlyOnceWith({ taskSetId: null, mode: 'category', replaceDraft: false })
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it('shows Host default name and identity when no entry preset is configured, never concatenating prompts', () => {
    const value = snapshot()
    const p = props({ snapshot: { ...value, defaults: { prompt: 'Workspace prompt' } }, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    const preset = screen.getByRole('region', { name: t('preset') })
    expect(within(preset).getByText(t('presetSourceHost'))).toBeDefined()
    expect(within(preset).getByText('Host Agent')).toBeDefined()
    expect(within(preset).getByText('host-default')).toBeDefined()
    expect(within(preset).getByText(t('presetDefault'))).toBeDefined()
    chooseCategory('Research')
    expect(screen.queryByText('Workspace prompt')).toBeNull()
    expect(screen.getByText('Category prompt')).toBeDefined()
  })

  it('shows no configured prompt and uses the Host default without inventing values', () => {
    const value = snapshot()
    const { defaults: _defaults, ...withoutDefaults } = value
    const p = props({ snapshot: withoutDefaults, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    expect(screen.getByText(t('promptNone'))).toBeDefined()
    expect(screen.getByText(t('promptSourceNone'))).toBeDefined()
    expect(screen.queryByRole('button', { name: t('copyPrompt') })).toBeNull()
    chooseTemplate()
    expect(applyButton().disabled).toBe(false)
  })

  it('expands, scroll-focuses and copies the exact long prompt including whitespace and markup', async () => {
    const longPrompt = `  <script>not executed</script>\n${'Review exact source 🧭\n'.repeat(100)}  `
    const p = props({ snapshot: { ...snapshot(), defaults: { prompt: longPrompt } }, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    const prompt = screen.getByLabelText(t('promptFull'))
    expect(prompt.textContent).not.toBe(longPrompt)
    expect(prompt.textContent?.length).toBeLessThan(300)
    fireEvent.click(screen.getByRole('button', { name: t('expandPrompt') }))
    expect(prompt.textContent).toBe(longPrompt)
    expect(prompt.getAttribute('tabindex')).toBe('0')
    expect(prompt.querySelector('script')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('copyPrompt') }))
    await flush()
    expect(copyText).toHaveBeenCalledExactlyOnceWith(longPrompt)
    expect(screen.getByRole('status').textContent).toBe(t('copied'))
    fireEvent.click(screen.getByRole('button', { name: t('collapsePrompt') }))
    expect(prompt.textContent).not.toBe(longPrompt)
    expect(p.onApply).not.toHaveBeenCalled()
  })

  it('reports clipboard refusal without saying copied or applying the selection', async () => {
    copyText.mockRejectedValueOnce(new Error('clipboard denied'))
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    fireEvent.click(screen.getByRole('button', { name: t('copyPrompt') }))
    await flush()
    expect(screen.getByRole('status').textContent).toBe(t('copyFailed'))
    expect(p.onApply).not.toHaveBeenCalled()
  })

  it.each(['idle', 'loading', 'unavailable', 'failed'] as const)(
    'does not claim a stored preset is missing when its roster is %s',
    (status) => {
      const p = props({ presets: { status, available: false, presets: [] } })
      render(<BlankCategoryDialog {...p} />)
      expect(screen.queryByText(t('presetMissing', { name: 'preset-w' }))).toBeNull()
      expect(screen.getByText('preset-w')).toBeDefined()
      chooseTemplate()
      expect(applyButton().disabled).toBe(true)
      if (status === 'failed') {
        fireEvent.click(screen.getByRole('button', { name: t('retry') }))
        expect(p.onRetryPresets).toHaveBeenCalledTimes(1)
      }
      fireEvent.click(screen.getByRole('tab', { name: t('categoryMode') }))
      expect(applyButton().disabled).toBe(false)
      expect(p.onApply).not.toHaveBeenCalled()
    },
  )

  it('distinguishes a successfully read missing preset from a broken one, but allows category-only application', () => {
    const p = props({
      presets: { status: 'ready', available: true, presets: [{ id: 'host-default', isDefault: true }] },
    })
    const view = render(<BlankCategoryDialog {...p} />)
    expect(screen.getByText(t('presetMissing', { name: 'preset-w' }))).toBeDefined()
    chooseTemplate()
    expect(applyButton().disabled).toBe(true)
    view.rerender(
      <BlankCategoryDialog
        {...p}
        presets={{
          status: 'ready',
          available: true,
          presets: [{ id: 'preset-w', name: 'Broken Agent', broken: 'Plugin is absent', isDefault: true }],
        }}
      />,
    )
    expect(screen.queryByText(t('presetMissing', { name: 'preset-w' }))).toBeNull()
    expect(screen.getByText(t('presetBroken', { reason: 'Plugin is absent' }))).toBeDefined()
    expect(applyButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: t('categoryMode') }))
    expect(applyButton().disabled).toBe(false)
  })

  it('refuses template application when the ready roster has no usable Host default', () => {
    const p = props({
      currentTaskSetId: null,
      snapshot: { ...snapshot(), defaults: {} },
      presets: { status: 'ready', available: true, presets: [] },
    })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    expect(applyButton().disabled).toBe(true)
    expect(screen.getByText(t('presetUnavailable'))).toBeDefined()
  })

  it('keeps a removed selected category visible and refuses Apply instead of silently choosing null', () => {
    const p = props()
    const view = render(<BlankCategoryDialog {...p} />)
    view.rerender(
      <BlankCategoryDialog
        {...p}
        snapshot={{ ...p.snapshot, taskSets: p.snapshot.taskSets.filter((item) => item.id !== 'cat-a') }}
      />,
    )
    expect(screen.getByRole('button', { name: t('trigger') }).textContent).toContain('cat-a')
    expect(screen.getByRole('alert').textContent).toBe(t('categoryUnavailable'))
    expect(applyButton().disabled).toBe(true)
    fireEvent.click(applyButton())
    expect(p.onApply).not.toHaveBeenCalled()
    chooseCategory('Implementation')
    expect(applyButton().disabled).toBe(false)
  })

  it('resets category, mode and confirmation for another workspace', async () => {
    const onApply = vi.fn<BlankCategoryDialogProps['onApply']>().mockResolvedValue({ status: 'confirm-replace' })
    const p = props({ onApply })
    const view = render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('button', { name: t('confirmReplace') })).toBeDefined()
    view.rerender(
      <BlankCategoryDialog {...p} currentTaskSetId={null} snapshot={{ ...p.snapshot, workspaceId: 'ws-two' }} />,
    )
    expect(screen.getByRole('button', { name: t('trigger') }).textContent).toContain(t('unspecified'))
    expect(screen.getByRole('tab', { name: t('categoryMode') }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('button', { name: t('confirmReplace') })).toBeNull()
    expect(applyButton().disabled).toBe(false)
  })

  it('confirms replacement in place and asks again when the applying owner reports a changed draft', async () => {
    const onApply = vi
      .fn<BlankCategoryDialogProps['onApply']>()
      .mockResolvedValueOnce({ status: 'confirm-replace' })
      .mockResolvedValueOnce({ status: 'confirm-replace', reason: 'draftChanged' })
      .mockResolvedValueOnce({ status: 'applied' })
    const p = props({ onApply })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    fireEvent.click(applyButton())
    await flush()
    expect(p.onClose).not.toHaveBeenCalled()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByText(t('confirmHint'))).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: t('confirmReplace') }))
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(t('draftChanged'))
    expect(p.onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: t('confirmReplace') }))
    await flush()
    expect(onApply.mock.calls.map(([selection]) => selection.replaceDraft)).toEqual([false, true, true])
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it.each(['category', 'mode', 'configuration'] as const)(
    'clears a replacement confirmation when the %s changes',
    async (change) => {
      const p = props({
        onApply: vi.fn<BlankCategoryDialogProps['onApply']>().mockResolvedValue({ status: 'confirm-replace' }),
      })
      const view = render(<BlankCategoryDialog {...p} />)
      chooseTemplate()
      fireEvent.click(applyButton())
      await flush()
      if (change === 'category') chooseCategory('Implementation')
      else if (change === 'mode') fireEvent.click(screen.getByRole('tab', { name: t('categoryMode') }))
      else
        view.rerender(
          <BlankCategoryDialog
            {...p}
            snapshot={{
              ...p.snapshot,
              taskSets: p.snapshot.taskSets.map((item) =>
                item.id === 'cat-a' ? { ...item, prompt: 'New entry' } : item,
              ),
            }}
          />,
        )
      expect(screen.queryByRole('button', { name: t('confirmReplace') })).toBeNull()
      expect(applyButton()).toBeDefined()
    },
  )

  it('prevents repeated application while busy and still allows closing without late navigation', async () => {
    const work = deferred<BlankCategoryApplyResult>()
    const onApply = vi.fn<BlankCategoryDialogProps['onApply']>().mockReturnValue(work.promise)
    const p = props({ onApply })
    render(<BlankCategoryDialog {...p} />)
    const apply = applyButton()
    fireEvent.click(apply)
    fireEvent.click(apply)
    expect(onApply).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('button', { name: t('applying') }) as HTMLButtonElement).disabled).toBe(true)
    const cancel = screen.getByRole('button', { name: t('cancel') }) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    fireEvent.click(cancel)
    expect(p.onClose).toHaveBeenCalledTimes(1)
    await act(async () => {
      work.resolve({ status: 'applied' })
    })
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it('cancels without applying and restores the modal trigger focus on unmount', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const p = props()
    const view = render(<BlankCategoryDialog {...p} />)
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    expect(p.onClose).toHaveBeenCalledTimes(1)
    expect(p.onApply).not.toHaveBeenCalled()
    view.unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('fences late results after workspace replacement or unmount', async () => {
    const work = deferred<BlankCategoryApplyResult>()
    const p = props({ onApply: vi.fn<BlankCategoryDialogProps['onApply']>().mockReturnValue(work.promise) })
    const view = render(<BlankCategoryDialog {...p} />)
    fireEvent.click(applyButton())
    view.rerender(
      <BlankCategoryDialog {...p} currentTaskSetId={null} snapshot={{ ...p.snapshot, workspaceId: 'ws-two' }} />,
    )
    await act(async () => {
      work.resolve({ status: 'confirm-replace' })
    })
    expect(screen.queryByRole('button', { name: t('confirmReplace') })).toBeNull()
    expect(p.onClose).not.toHaveBeenCalled()
    view.unmount()
  })

  it('reports partially applied categories separately from the reason and handles thrown failures', async () => {
    const onApply = vi
      .fn<BlankCategoryDialogProps['onApply']>()
      .mockResolvedValueOnce({ status: 'failed', reason: 'presetFailed', categoryApplied: true })
      .mockRejectedValueOnce(new Error('private transport detail'))
    const p = props({ onApply })
    render(<BlankCategoryDialog {...p} />)
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(`${t('categoryAlreadyApplied')} ${t('presetFailed')}`)
    chooseCategory('Implementation')
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(t('applyFailed'))
    expect(screen.queryByText('private transport detail')).toBeNull()
    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('disables application in a classification-off scope and keeps locale key sets aligned', () => {
    const p = props({ snapshot: { ...snapshot(), classificationEnabled: false } })
    render(<BlankCategoryDialog {...p} />)
    expect(screen.getByRole('alert').textContent).toBe(t('classificationOff'))
    expect(applyButton().disabled).toBe(true)
    expect(Object.keys(BLANK_CATEGORY_COPY.zh).sort()).toEqual(Object.keys(BLANK_CATEGORY_COPY.en).sort())
    for (const key of Object.keys(BLANK_CATEGORY_COPY.en) as BlankCategoryLocaleKey[])
      expect(BLANK_CATEGORY_COPY.zh[key]).not.toBe('')
  })
})
