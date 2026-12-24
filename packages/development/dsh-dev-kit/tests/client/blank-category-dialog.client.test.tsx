// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { loadEntryMode, saveEntryMode } from '../../src/client/organization/blank-category-entry-mode.ts'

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
    onCreate: vi.fn<(name: string) => Promise<BlankCategoryApplyResult>>().mockResolvedValue({ status: 'applied' }),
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
function categoryRadio(name: string) {
  return screen.getByRole('radio', { name }) as HTMLInputElement
}
function chooseCategory(name: string) {
  fireEvent.click(categoryRadio(name))
}
function categorySearch() {
  return screen.getByRole('searchbox', { name: t('search') }) as HTMLInputElement
}
/** Every row carries its own entry-settings checkbox; without a name this is the selected row's. */
function applyEntrySettings(name?: string) {
  if (name !== undefined)
    return screen.getByRole('checkbox', { name: t('applyEntrySettingsFor', { name }) }) as HTMLInputElement
  const row = screen.getByRole('radiogroup').querySelector('[data-selected]')
  return within(row as HTMLElement).getByRole('checkbox') as HTMLInputElement
}
/** The single checkbox replaced the old tabs: checked applies the entry settings with the category. */
function chooseTemplate() {
  const toggle = applyEntrySettings()
  if (!toggle.checked) fireEvent.click(toggle)
}
function chooseCategoryOnly() {
  const toggle = applyEntrySettings()
  if (toggle.checked) fireEvent.click(toggle)
}
function applyButton() {
  return screen.getByRole('button', { name: t('apply') }) as HTMLButtonElement
}
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const copyText = vi.fn<(text: string) => Promise<void>>()
beforeEach(() => {
  // The checkbox is remembered per Workspace and category; every test starts from the default.
  window.localStorage.clear()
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
  it('opens directly onto search and every native radio, seeds focus and gates the preview behind the checkbox', async () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    const dialog = screen.getByRole('dialog', { name: t('title') })
    // The simplified modal carries no supporting sentence under its title: the header is followed
    // directly by the dialog body, with no description paragraph in between.
    expect(dialog.getAttribute('aria-describedby')).toBeNull()
    expect(screen.queryByRole('dialog', { description: /.+/ })).toBeNull()
    const heading = within(dialog).getByRole('heading', { name: t('title') })
    expect(heading.parentElement?.parentElement?.children).toHaveLength(2)
    const search = categorySearch()
    expect(search.type).toBe('search')
    expect(search.value).toBe('')
    expect(search.hasAttribute('data-modal-autofocus')).toBe(false)
    const group = within(dialog).getByRole('radiogroup', { name: t('category') })
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[]
    expect(radios).toHaveLength(p.snapshot.taskSets.length + 1)
    expect(radios.map((radio) => radio.value).sort()).toEqual(['', 'cat-a', 'cat-b'])
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1)
    for (const radio of radios) {
      expect(radio.tagName).toBe('INPUT')
      expect(radio.type).toBe('radio')
      expect(radio.name).not.toBe('')
      expect(radio.disabled).toBe(false)
      expect(radio.getAttribute('aria-labelledby')).toBeTruthy()
    }
    const research = categoryRadio('Research')
    expect(research.checked).toBe(true)
    expect(categoryRadio('Implementation').checked).toBe(false)
    expect(categoryRadio(t('unspecified')).checked).toBe(false)
    expect(research.getAttribute('data-modal-autofocus')).toBe('')
    expect(categoryRadio('Implementation').hasAttribute('data-modal-autofocus')).toBe(false)
    expect(within(group).getByRole('radio', { name: 'Research', description: 'Explore current source' })).toBe(research)
    expect(
      within(group).getByRole('radio', {
        name: 'Implementation',
        description: 'Build the approved feature',
      }),
    ).toBe(categoryRadio('Implementation'))
    expect(categoryRadio(t('unspecified')).hasAttribute('aria-describedby')).toBe(false)
    // One bare checkbox per row, outside the radio's label, named after its own category; the sentence
    // explaining it is said once above the roster instead of being repeated on every row.
    const checkboxes = within(group).getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes).toHaveLength(radios.length)
    expect(screen.getAllByText(t('applyEntrySettings'))).toHaveLength(1)
    expect(within(group).queryByText(t('applyEntrySettings'))).toBeNull()
    for (const [index, radio] of radios.entries()) {
      const checkbox = checkboxes[index]!
      expect(checkbox.tagName).toBe('INPUT')
      expect(checkbox.type).toBe('checkbox')
      expect(checkbox.disabled).toBe(false)
      expect(checkbox.labels![0]!.textContent).toBe('')
      expect(radio.closest('label')!.contains(checkbox)).toBe(false)
      expect(checkbox.closest('label')!.contains(radio)).toBe(false)
      expect(checkbox.getAttribute('aria-describedby')).toBe(screen.getByText(t('applyEntrySettings')).id)
      expect(checkbox.getAttribute('aria-label')).toBe(
        t('applyEntrySettingsFor', { name: document.getElementById(`${radio.id}-name`)!.textContent! }),
      )
    }
    expect(applyEntrySettings('Research')).toBe(checkboxes[1])
    expect(applyEntrySettings('Implementation')).toBe(checkboxes[2])
    expect(applyEntrySettings(t('unspecified'))).toBe(checkboxes[0])
    expect(screen.queryByRole('button', { name: t('trigger') })).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(research))
    // Entry settings are the default: one checkbox, no tabs, and the preview follows the checkbox.
    expect(applyEntrySettings().checked).toBe(true)
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    // The retired mode copy is gone with the tabs; the checkbox label carries the only mode affordance.
    expect(screen.queryByText(t('categoryMode'))).toBeNull()
    expect(screen.queryByText(t('templateMode'))).toBeNull()
    const preview = screen.getByRole('region', { name: t('preview') })
    const prompt = within(preview).getByRole('region', { name: t('prompt') })
    const preset = within(preview).getByRole('region', { name: t('preset') })
    expect(within(prompt).getByText(t('promptSourceCategory', { name: 'Research' }))).toBeDefined()
    expect(within(prompt).getByText('Category prompt')).toBeDefined()
    expect(within(preset).getByText(t('presetSourceWorkspace'))).toBeDefined()
    expect(within(preset).getByText('Workspace Agent')).toBeDefined()
    expect(within(preset).getByText('preset-w')).toBeDefined()
    expect(p.onApply).not.toHaveBeenCalled()
    chooseCategoryOnly()
    expect(applyEntrySettings().checked).toBe(false)
    // Unchecked is category-only: no preview in the DOM at all.
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    expect(screen.queryByRole('region', { name: t('preset') })).toBeNull()
    expect(screen.queryByText('Category prompt')).toBeNull()
    expect(p.onApply).not.toHaveBeenCalled()
  })

  it.each([
    ['name', '  IMPLEMENTATION  '],
    ['description', 'approved feature'],
  ])('filters category %s without choosing the matching radio', (_field, query) => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    fireEvent.change(categorySearch(), { target: { value: query } })
    const group = screen.getByRole('radiogroup', { name: t('category') })
    // The create option is not a category: only the filtered roster counts here.
    const rows = (within(group).getAllByRole('radio') as HTMLInputElement[]).filter(
      (radio) => radio.value !== '__create__',
    )
    expect(rows).toHaveLength(1)
    expect(within(group).queryByRole('radio', { name: 'Research' })).toBeNull()
    expect(categoryRadio('Implementation').checked).toBe(false)
    expect(screen.getByText(t('hiddenSelection', { name: 'Research' }))).toBeDefined()
    expect(screen.getByText('Category prompt')).toBeDefined()
    expect(applyButton().disabled).toBe(false)
    expect(p.onApply).not.toHaveBeenCalled()
    fireEvent.change(categorySearch(), { target: { value: '' } })
    expect(within(group).getAllByRole('radio')).toHaveLength(3)
    expect(categoryRadio('Research').checked).toBe(true)
    expect(applyEntrySettings().checked).toBe(true)
  })

  it('preserves the current selection through no matches and applies the selection, not the query', async () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    chooseCategory('Implementation')
    // A category without a remembered choice opens checked; unchecked means category-only and unmounts the preview.
    expect(applyEntrySettings().checked).toBe(true)
    chooseCategoryOnly()
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    chooseTemplate()
    // The checkbox lives on the selected row, so it is reachable while that row is listed.
    expect(applyEntrySettings()).toBe(applyEntrySettings('Implementation'))
    fireEvent.change(categorySearch(), { target: { value: 'Research' } })
    expect(categoryRadio('Research').checked).toBe(false)
    fireEvent.change(categorySearch(), { target: { value: 'no matching category' } })
    const group = screen.getByRole('radiogroup', { name: t('category') })
    expect(within(group).queryByRole('radio', { name: 'Research' })).toBeNull()
    expect(within(group).queryByRole('radio', { name: 'Implementation' })).toBeNull()
    // No category owns this name, so the roster's last row offers to create it instead
    // of reporting an empty list.
    expect(
      within(group).getByRole('radio', { name: t('createOption', { name: 'no matching category' }) }),
    ).toBeDefined()
    expect(within(group).queryByRole('status')).toBeNull()
    expect(screen.getByText(t('hiddenSelection', { name: 'Implementation' }))).toBeDefined()
    expect(screen.getByText('Workspace prompt')).toBeDefined()
    expect(screen.getByText('Implementation Agent')).toBeDefined()
    expect(applyButton().disabled).toBe(false)
    expect(p.onApply).not.toHaveBeenCalled()
    // The checkbox belongs to the hidden row, so it is not reachable until the search is cleared.
    expect(within(group).queryAllByRole('checkbox')).toHaveLength(0)
    fireEvent.change(categorySearch(), { target: { value: '' } })
    chooseCategoryOnly()
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    fireEvent.click(applyButton())
    await flush()
    expect(p.onApply).toHaveBeenCalledExactlyOnceWith({
      taskSetId: 'cat-b',
      mode: 'category',
      replaceDraft: false,
    })
  })

  it('changes a single radio selection and the entry-settings checkbox immediately without applying anything', () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    chooseCategory('Implementation')
    expect(categoryRadio('Implementation').checked).toBe(true)
    expect(categoryRadio('Research').checked).toBe(false)
    expect(screen.getByRole('radiogroup').querySelectorAll('input[type=radio]:checked')).toHaveLength(1)
    expect(categorySearch()).toBeDefined()
    expect(screen.getAllByRole('radio')).toHaveLength(3)
    expect(screen.queryByRole('menu')).toBeNull()
    chooseCategoryOnly()
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    chooseTemplate()
    expect(applyEntrySettings().checked).toBe(true)
    const prompt = screen.getByRole('region', { name: t('prompt') })
    expect(within(prompt).getByText('Workspace prompt')).toBeDefined()
    expect(within(prompt).getByText(t('promptSourceWorkspace'))).toBeDefined()
    const preset = screen.getByRole('region', { name: t('preset') })
    expect(within(preset).getByText(t('presetSourceCategory', { name: 'Implementation' }))).toBeDefined()
    expect(within(preset).getByText('Implementation Agent')).toBeDefined()
    expect(p.onApply).not.toHaveBeenCalled()
    expect(p.onRetryPresets).not.toHaveBeenCalled()
  })

  it('keeps Unspecified eligible for automatic classification and applies it only explicitly', async () => {
    const p = props({ currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    const unspecified = categoryRadio(t('unspecified'))
    expect(unspecified.checked).toBe(true)
    expect(unspecified.getAttribute('data-modal-autofocus')).toBe('')
    await waitFor(() => expect(document.activeElement).toBe(unspecified))
    // Nothing is hidden while the selected row is listed; Unspecified is applied category-only only when unchecked.
    expect(screen.queryByText(t('hiddenSelection', { name: t('unspecified') }))).toBeNull()
    chooseCategoryOnly()
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    fireEvent.click(applyButton())
    await flush()
    expect(p.onApply).toHaveBeenCalledExactlyOnceWith({ taskSetId: null, mode: 'category', replaceDraft: false })
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it('names the Host default preset without a source line and never concatenates prompts', () => {
    const value = snapshot()
    const p = props({ snapshot: { ...value, defaults: { prompt: 'Workspace prompt' } }, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    const preset = screen.getByRole('region', { name: t('preset') })
    // A Host default is not an explicit configuration, so it carries no source text.
    expect(within(preset).queryByText(t('presetSourceHost'))).toBeNull()
    expect(within(preset).queryByText(t('presetSourceWorkspace'))).toBeNull()
    expect(within(preset).getByText('Host Agent')).toBeDefined()
    expect(within(preset).getByText('host-default')).toBeDefined()
    expect(within(preset).getByText(t('presetDefault'))).toBeDefined()
    const prompt = screen.getByRole('region', { name: t('prompt') })
    expect(within(prompt).getByText(t('promptSourceWorkspace'))).toBeDefined()
    expect(within(prompt).getByText('Workspace prompt')).toBeDefined()
    chooseCategory('Research')
    expect(screen.queryByText('Workspace prompt')).toBeNull()
    expect(screen.getByText('Category prompt')).toBeDefined()
    expect(screen.getByText(t('promptSourceCategory', { name: 'Research' }))).toBeDefined()
  })

  it('shows only the empty-prompt line and uses the Host default without inventing values', () => {
    const value = snapshot()
    const { defaults: _defaults, ...withoutDefaults } = value
    const p = props({ snapshot: withoutDefaults, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    expect(screen.getByText(t('promptNone'))).toBeDefined()
    expect(screen.queryByText(t('promptSourceWorkspace'))).toBeNull()
    expect(screen.queryByText(t('presetSourceHost'))).toBeNull()
    expect(screen.queryByRole('button', { name: t('copyPrompt') })).toBeNull()
    expect(screen.queryByRole('button', { name: t('expandPrompt') })).toBeNull()
    expect(screen.getByText('Host Agent')).toBeDefined()
    expect(applyButton().disabled).toBe(false)
  })

  it('expands, scroll-focuses and copies the exact long prompt including whitespace and markup', async () => {
    const longPrompt = `  <script>not executed</script>\n${'Review exact source 🧭\n'.repeat(100)}  `
    const p = props({ snapshot: { ...snapshot(), defaults: { prompt: longPrompt } }, currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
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
    chooseTemplate()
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
      chooseTemplate()
      expect(screen.queryByText(t('presetMissing', { name: 'preset-w' }))).toBeNull()
      expect(screen.getByText('preset-w')).toBeDefined()
      expect(applyButton().disabled).toBe(true)
      if (status === 'failed') {
        fireEvent.click(screen.getByRole('button', { name: t('retry') }))
        expect(p.onRetryPresets).toHaveBeenCalledTimes(1)
      }
      chooseCategoryOnly()
      expect(applyEntrySettings().checked).toBe(false)
      expect(applyButton().disabled).toBe(false)
      expect(p.onApply).not.toHaveBeenCalled()
    },
  )

  it('distinguishes a successfully read missing preset from a broken one, but allows category-only application', () => {
    const p = props({
      presets: { status: 'ready', available: true, presets: [{ id: 'host-default', isDefault: true }] },
    })
    const view = render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    expect(screen.getByText(t('presetMissing', { name: 'preset-w' }))).toBeDefined()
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
    chooseCategoryOnly()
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
    chooseCategoryOnly()
    expect(applyButton().disabled).toBe(false)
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
    expect(categoryRadio('cat-a').checked).toBe(true)
    expect(categoryRadio('cat-a').disabled).toBe(true)
    expect(categoryRadio('cat-a').hasAttribute('data-modal-autofocus')).toBe(false)
    expect(screen.getByRole('radiogroup').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toBe(t('categoryUnavailable'))
    expect(applyButton().disabled).toBe(true)
    fireEvent.change(categorySearch(), { target: { value: 'Implementation' } })
    expect(categoryRadio('Implementation').checked).toBe(false)
    expect(screen.getByText(t('hiddenSelection', { name: 'cat-a' }))).toBeDefined()
    expect(applyButton().disabled).toBe(true)
    fireEvent.change(categorySearch(), { target: { value: 'nothing matches this search' } })
    // The only radio left is the create option: the removed selection stays selected and
    // remains the reason Confirm is refused.
    const remaining = Array.from(screen.getByRole('radiogroup').querySelectorAll('input')).filter(
      (input) => input.type === 'radio' && input.value !== '__create__',
    )
    expect(remaining).toHaveLength(0)
    expect(
      within(screen.getByRole('radiogroup')).getByRole('radio', {
        name: t('createOption', { name: 'nothing matches this search' }),
      }),
    ).toBeDefined()
    expect(applyButton().disabled).toBe(true)
    fireEvent.click(applyButton())
    expect(p.onApply).not.toHaveBeenCalled()
    fireEvent.change(categorySearch(), { target: { value: '' } })
    chooseCategory('Implementation')
    expect(categoryRadio('Implementation').checked).toBe(true)
    expect(screen.getByRole('radiogroup').getAttribute('aria-invalid')).toBe('false')
    expect(applyButton().disabled).toBe(false)
  })

  it('resets category, mode and confirmation for another workspace', async () => {
    const onApply = vi.fn<BlankCategoryDialogProps['onApply']>().mockResolvedValue({ status: 'confirm-replace' })
    const p = props({ onApply })
    const view = render(<BlankCategoryDialog {...p} />)
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('button', { name: t('confirmReplace') })).toBeDefined()
    fireEvent.change(categorySearch(), { target: { value: 'Research' } })
    view.rerender(
      <BlankCategoryDialog {...p} currentTaskSetId={null} snapshot={{ ...p.snapshot, workspaceId: 'ws-two' }} />,
    )
    expect(categorySearch().value).toBe('')
    expect(screen.getAllByRole('radio')).toHaveLength(3)
    expect(categoryRadio(t('unspecified')).checked).toBe(true)
    // The other Workspace has no remembered choice, so it opens on the default.
    expect(applyEntrySettings().checked).toBe(true)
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
    // The checked checkbox is what turns the payload into template mode, including the confirmations.
    expect(onApply.mock.calls.map(([selection]) => selection.mode)).toEqual(['template', 'template', 'template'])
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
      else if (change === 'mode') chooseCategoryOnly()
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

  it('retains replacement confirmation when search only hides or matches another category', async () => {
    const p = props({
      onApply: vi
        .fn<BlankCategoryDialogProps['onApply']>()
        .mockResolvedValue({ status: 'applied' })
        .mockResolvedValueOnce({ status: 'confirm-replace' }),
    })
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    fireEvent.click(applyButton())
    await flush()
    for (const query of ['Implementation', 'no matching category']) {
      fireEvent.change(categorySearch(), { target: { value: query } })
      expect(screen.getByRole('button', { name: t('confirmReplace') })).toBeDefined()
      expect(screen.getByText(t('hiddenSelection', { name: 'Research' }))).toBeDefined()
      expect(screen.getByText('Category prompt')).toBeDefined()
      expect(p.onApply).toHaveBeenCalledTimes(1)
    }
    fireEvent.click(screen.getByRole('button', { name: t('confirmReplace') }))
    await flush()
    expect(p.onApply).toHaveBeenLastCalledWith({ taskSetId: 'cat-a', mode: 'template', replaceDraft: true })
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it('prevents synchronous selection and repeated application while busy, but allows closing without late navigation', async () => {
    const work = deferred<BlankCategoryApplyResult>()
    const onApply = vi.fn<BlankCategoryDialogProps['onApply']>().mockReturnValue(work.promise)
    const p = props({ onApply })
    render(<BlankCategoryDialog {...p} />)
    chooseCategoryOnly()
    const apply = applyButton()
    const implementation = categoryRadio('Implementation')
    // Batch both events before busy renders: the selection guard must not rely on disabled DOM alone.
    act(() => {
      fireEvent.click(apply)
      expect(implementation.disabled).toBe(false)
      fireEvent.click(implementation)
      fireEvent.click(apply)
    })
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ taskSetId: 'cat-a', mode: 'category', replaceDraft: false })
    expect(categoryRadio('Research').checked).toBe(true)
    expect(implementation.checked).toBe(false)
    // Category-only mode never mounted a preview, and the checkbox itself is frozen while applying.
    expect(screen.queryByRole('region', { name: t('prompt') })).toBeNull()
    expect(applyEntrySettings().disabled).toBe(true)
    expect(categorySearch().disabled).toBe(true)
    for (const radio of screen.getAllByRole('radio') as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true)
      expect(radio.hasAttribute('data-modal-autofocus')).toBe(false)
    }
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

  it('blocks Apply after a category read failure and retries without applying the preview', () => {
    const p = props({ categoryReadFailed: true, onRetryCategories: vi.fn() })
    const view = render(<BlankCategoryDialog {...p} />)
    expect(screen.getByRole('alert').textContent).toBe(t('readFailed'))
    expect(applyButton().disabled).toBe(true)
    // The default-checked preview is shown, but a read failure still blocks Apply.
    expect(screen.getByText('Category prompt')).toBeDefined()
    chooseCategory('Implementation')
    expect(categoryRadio('Implementation').checked).toBe(true)
    expect(applyEntrySettings().checked).toBe(true)
    expect(screen.getByText('Workspace prompt')).toBeDefined()
    expect(applyButton().disabled).toBe(true)
    fireEvent.click(applyButton())
    fireEvent.click(screen.getByRole('button', { name: t('retry') }))
    expect(p.onRetryCategories).toHaveBeenCalledTimes(1)
    expect(p.onApply).not.toHaveBeenCalled()
    view.rerender(<BlankCategoryDialog {...p} categoryReadFailed={false} />)
    expect(applyButton().disabled).toBe(false)
    expect(categoryRadio('Implementation').checked).toBe(true)
    expect(applyEntrySettings().checked).toBe(true)
  })

  it('disables application and category changes in a classification-off scope and keeps locale key sets aligned', () => {
    const p = props({ snapshot: { ...snapshot(), classificationEnabled: false } })
    render(<BlankCategoryDialog {...p} />)
    expect(screen.getByRole('alert').textContent).toBe(t('classificationOff'))
    expect(applyButton().disabled).toBe(true)
    expect(categorySearch().disabled).toBe(true)
    for (const radio of screen.getAllByRole('radio') as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true)
      expect(radio.hasAttribute('data-modal-autofocus')).toBe(false)
    }
    chooseCategory('Implementation')
    fireEvent.click(applyButton())
    expect(categoryRadio('Research').checked).toBe(true)
    expect(categoryRadio('Implementation').checked).toBe(false)
    expect(applyEntrySettings().checked).toBe(true)
    expect(p.onApply).not.toHaveBeenCalled()
    expect(Object.keys(BLANK_CATEGORY_COPY.zh).sort()).toEqual(Object.keys(BLANK_CATEGORY_COPY.en).sort())
    for (const key of Object.keys(BLANK_CATEGORY_COPY.en) as BlankCategoryLocaleKey[])
      expect(BLANK_CATEGORY_COPY.zh[key]).not.toBe('')
  })

  it('remembers the entry-settings checkbox per category and Workspace, opening checked without a record', () => {
    const p = props()
    const view = render(<BlankCategoryDialog {...p} />)
    expect(applyEntrySettings().checked).toBe(true)
    expect(screen.getByRole('region', { name: t('preview') })).toBeDefined()
    // Unchecking Research is remembered immediately, before anything is applied.
    chooseCategoryOnly()
    expect(loadEntryMode('ws-one', 'cat-a')).toBe('category')
    // Toggling another row's checkbox records that category without selecting it or touching this one.
    fireEvent.click(applyEntrySettings('Implementation'))
    expect(loadEntryMode('ws-one', 'cat-b')).toBe('category')
    expect(categoryRadio('Research').checked).toBe(true)
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    fireEvent.click(applyEntrySettings('Implementation'))
    expect(loadEntryMode('ws-one', 'cat-b')).toBe('template')
    // Another category has no record yet, so it opens on the default.
    chooseCategory('Implementation')
    expect(applyEntrySettings().checked).toBe(true)
    expect(screen.getByText('Implementation Agent')).toBeDefined()
    // Returning to Research restores its own remembered choice.
    chooseCategory('Research')
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    // Unspecified is a selection of its own and keeps a separate record.
    chooseCategory(t('unspecified'))
    expect(applyEntrySettings().checked).toBe(true)
    chooseCategoryOnly()
    expect(loadEntryMode('ws-one', null)).toBe('category')
    chooseCategory('Implementation')
    expect(applyEntrySettings().checked).toBe(true)
    expect(p.onApply).not.toHaveBeenCalled()
    // A fresh dialog, as after closing and reopening, starts from the stored choices.
    view.unmount()
    render(<BlankCategoryDialog {...p} />)
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    // Another Workspace never inherits this Workspace's record.
    expect(loadEntryMode('ws-two', 'cat-a')).toBe('template')
    expect(loadEntryMode('ws-one', 'cat-b')).toBe('template')
  })

  it('applies with the remembered mode and keeps the record when the dialog is cancelled', async () => {
    saveEntryMode('ws-one', 'cat-a', 'category')
    const p = props()
    const view = render(<BlankCategoryDialog {...p} />)
    expect(applyEntrySettings().checked).toBe(false)
    fireEvent.click(applyButton())
    await flush()
    expect(p.onApply).toHaveBeenCalledExactlyOnceWith({ taskSetId: 'cat-a', mode: 'category', replaceDraft: false })
    view.unmount()
    render(<BlankCategoryDialog {...p} />)
    chooseTemplate()
    fireEvent.click(screen.getByRole('button', { name: t('cancel') }))
    expect(p.onApply).toHaveBeenCalledTimes(1)
    expect(loadEntryMode('ws-one', 'cat-a')).toBe('template')
  })

  it('offers the typed name as the last row and creates it only on Confirm', async () => {
    const p = props({ currentTaskSetId: null })
    const view = render(<BlankCategoryDialog {...p} />)
    fireEvent.change(categorySearch(), { target: { value: '  Weekly   review  ' } })
    const group = screen.getByRole('radiogroup', { name: t('category') })
    const create = within(group).getByRole('radio', {
      name: t('createOption', { name: 'Weekly review' }),
    }) as HTMLInputElement
    // Last row: after Unspecified and every listed category, never displacing a match.
    expect(within(group).getAllByRole('radio').at(-1)).toBe(create)
    expect(create.checked).toBe(false)
    expect(p.onCreate).not.toHaveBeenCalled()
    fireEvent.click(create)
    expect(create.checked).toBe(true)
    // A name that does not exist yet has nothing configured to apply: no preview, no checkbox column row.
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    expect(screen.getByText(t('createHint', { name: 'Weekly review' }))).toBeDefined()
    expect(applyButton().disabled).toBe(false)
    fireEvent.click(applyButton())
    await flush()
    // The normalized name is what the owner creates; the selection is never "applied" as an id.
    expect(p.onCreate).toHaveBeenCalledExactlyOnceWith('Weekly review')
    expect(p.onApply).not.toHaveBeenCalled()
    expect(p.onClose).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('keeps the create row bound to the query and cancels it when the query is cleared', () => {
    const p = props({ currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    fireEvent.change(categorySearch(), { target: { value: 'Weekly' } })
    fireEvent.click(categoryRadio(t('createOption', { name: 'Weekly' })))
    fireEvent.change(categorySearch(), { target: { value: 'Weekly review' } })
    const group = screen.getByRole('radiogroup', { name: t('category') })
    const renamed = within(group).getByRole('radio', {
      name: t('createOption', { name: 'Weekly review' }),
    }) as HTMLInputElement
    expect(renamed.checked).toBe(true)
    fireEvent.change(categorySearch(), { target: { value: '' } })
    expect(screen.queryByRole('radio', { name: t('createOption', { name: 'Weekly review' }) })).toBeNull()
    // The row is gone, so the value falls back to Unspecified rather than holding a hidden name.
    expect(categoryRadio(t('unspecified')).checked).toBe(true)
    expect(screen.queryByText(t('createHint', { name: 'Weekly review' }))).toBeNull()
  })

  it('never offers creation for a name a category already owns', () => {
    const p = props()
    render(<BlankCategoryDialog {...p} />)
    fireEvent.change(categorySearch(), { target: { value: ' research ' } })
    expect(screen.queryByRole('radio', { name: t('createOption', { name: 'research' }) })).toBeNull()
    const values = (screen.getAllByRole('radio') as HTMLInputElement[]).map((radio) => radio.value)
    expect(values).not.toContain('__create__')
    // Typing an existing name keeps the ordinary selection; it does not switch to creation.
    expect(categoryRadio('Research').checked).toBe(true)
  })

  it('hands the value back to the category whose name was typed in full', () => {
    const p = props({ currentTaskSetId: null })
    render(<BlankCategoryDialog {...p} />)
    fireEvent.change(categorySearch(), { target: { value: 'Week' } })
    fireEvent.click(categoryRadio(t('createOption', { name: 'Week' })))
    fireEvent.change(categorySearch(), { target: { value: 'Research' } })
    // The create row disappeared with the exact match, so that row owns the value again.
    expect(categoryRadio('Research').checked).toBe(true)
    expect(screen.getByRole('region', { name: t('preview') })).toBeDefined()
  })

  it('reports a create conflict and a created-but-unfiled category without closing', async () => {
    const onCreate = vi
      .fn<BlankCategoryDialogProps['onCreate']>()
      .mockResolvedValueOnce({ status: 'failed', reason: 'createConflict' })
      .mockResolvedValueOnce({ status: 'failed', reason: 'assignmentFailed', createApplied: true })
    const p = props({ currentTaskSetId: null, onCreate })
    render(<BlankCategoryDialog {...p} />)
    fireEvent.change(categorySearch(), { target: { value: 'Weekly review' } })
    fireEvent.click(categoryRadio(t('createOption', { name: 'Weekly review' })))
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(t('createConflict'))
    expect(p.onClose).not.toHaveBeenCalled()
    // A created-but-unfiled category reports both facts; Confirm stays available for the next step.
    fireEvent.click(applyButton())
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(`${t('categoryCreated')} ${t('assignmentFailed')}`)
    expect(p.onClose).not.toHaveBeenCalled()
    expect(onCreate).toHaveBeenCalledTimes(2)
  })

  it('falls back to the checked default for a corrupt record and keeps working when storage is unavailable', () => {
    window.localStorage.setItem('dsh-blank-category:entry-mode:ws-one:cat-a', 'yes')
    expect(loadEntryMode('ws-one', 'cat-a')).toBe('template')
    const p = props()
    const view = render(<BlankCategoryDialog {...p} />)
    expect(applyEntrySettings().checked).toBe(true)
    view.unmount()
    // Ids containing the separator stay distinct keys.
    saveEntryMode('ws:a', 'cat:b', 'category')
    expect(loadEntryMode('ws:a', 'cat:b')).toBe('category')
    expect(loadEntryMode('ws', 'a:cat:b')).toBe('template')
    expect(loadEntryMode('ws:a:cat', 'b')).toBe('template')
    // A storage that refuses to read or write is the same as no record at all.
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    })
    expect(loadEntryMode('ws:a', 'cat:b')).toBe('template')
    expect(() => saveEntryMode('ws-one', 'cat-a', 'category')).not.toThrow()
    render(<BlankCategoryDialog {...p} />)
    expect(applyEntrySettings().checked).toBe(true)
    chooseCategoryOnly()
    expect(applyEntrySettings().checked).toBe(false)
    expect(screen.queryByRole('region', { name: t('preview') })).toBeNull()
    expect(applyButton().disabled).toBe(false)
  })
})
