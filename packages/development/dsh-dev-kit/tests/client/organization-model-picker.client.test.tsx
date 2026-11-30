// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  SearchableModelPicker,
  type ModelPickerOption,
  type SearchableModelPickerProps,
} from '../../src/client/organization/SearchableModelPicker.tsx'

const options: readonly ModelPickerOption[] = [
  { id: 'session-default', label: 'Follow session', searchText: 'Follow session default' },
  {
    id: 'opaque:id/with::slashes',
    label: 'Reasoner',
    detail: 'North Provider · model/v3',
    searchText: 'Reasoner North Provider model/v3',
  },
  {
    id: '{"not":"a route"}',
    label: 'Writer',
    detail: 'South Provider · writer-ID',
    searchText: 'Writer South Provider writer-ID',
  },
  { id: '中文模型', label: '中文推理', detail: '中文提供方', searchText: '中文推理 中文提供方' },
]
const copy = { label: 'Choose route', searchPlaceholder: 'Find model or provider', emptyText: 'Nothing matches' }
const props = (extra: Partial<SearchableModelPickerProps> = {}): SearchableModelPickerProps => ({
  ...copy,
  value: 'session-default',
  options,
  onSelect: vi.fn(),
  ...extra,
})
const trigger = (label = copy.label) => screen.getByRole('button', { name: label }) as HTMLButtonElement
const input = () => screen.getByRole('textbox', { name: copy.searchPlaceholder }) as HTMLInputElement
function open() {
  trigger().focus()
  fireEvent.click(trigger())
  return screen.getByRole('menu')
}
const search = (query: string) => fireEvent.change(input(), { target: { value: query } })
const flush = async () => {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  // Real published primitives measure portal geometry and input modality. These
  // stubs supply missing jsdom APIs, not layout/browser-placement evidence.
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('pure searchable model picker with real rc.5 primitives', () => {
  it('uses the supplied field id, copy and standard menu semantics, with a visible searchable portal', () => {
    const view = render(<SearchableModelPicker {...props({ id: 'model-field' })} />)
    expect(trigger().id).toBe('model-field')
    expect(trigger().textContent).toContain('Follow session')
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('textbox')).toBeNull()
    const menu = open()
    expect(view.container.contains(menu)).toBe(false)
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(input().placeholder).toBe(copy.searchPlaceholder)
    expect(document.activeElement).toBe(input())
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(4)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.queryByRole('option')).toBeNull()
    expect(within(menu).getByText('North Provider · model/v3').getAttribute('title')).toBe('North Provider · model/v3')
    expect(within(menu).getByText('Reasoner').getAttribute('title')).toBe('Reasoner')
  })

  it.each([
    ['rEaSoNeR', 'Reasoner'],
    ['NORTH PROVIDER', 'Reasoner'],
    ['MODEL/V3', 'Reasoner'],
    ['writer-id', 'Writer'],
    ['中文提供方', '中文推理'],
  ])('searches label, provider or model id case-insensitively: %s', (query, label) => {
    render(<SearchableModelPicker {...props()} />)
    open()
    search(query)
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(screen.getByRole('menuitem').textContent).toContain(label)
  })

  it('also searches label/detail without searchText, supports fuzzy ranking, and clearing restores catalog order', () => {
    render(
      <SearchableModelPicker
        {...props({
          options: [
            { id: 'a', label: 'Alpha', detail: 'Provider One' },
            { id: 'b', label: 'Beta', detail: 'Provider Two' },
          ],
        })}
      />,
    )
    open()
    search('prvdtw')
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(screen.getByRole('menuitem').textContent).toContain('Beta')
    search('')
    expect(screen.getAllByRole('menuitem').map((row) => row.textContent)).toEqual([
      'AlphaProvider One',
      'BetaProvider Two',
    ])
    expect(document.activeElement).toBe(input())
  })

  it('uses fallbackLabel for saved opaque values absent from catalog, without inventing an option or selecting it', () => {
    const p = props({ value: 'saved:opaque/value', fallbackLabel: 'Retained custom route' })
    const view = render(<SearchableModelPicker {...p} />)
    expect(trigger().textContent).toContain('Retained custom route')
    open()
    expect(screen.getAllByRole('menuitem')).toHaveLength(options.length)
    expect(screen.queryByRole('menuitem', { name: 'Retained custom route' })).toBeNull()
    expect(p.onSelect).not.toHaveBeenCalled()
    view.rerender(
      <SearchableModelPicker {...p} options={[...options, { id: p.value, label: 'Restored catalog route' }]} />,
    )
    expect(trigger().textContent).toContain('Restored catalog route')
    view.rerender(<SearchableModelPicker {...props({ value: p.value, onSelect: p.onSelect })} />)
    expect(trigger().textContent).toContain('saved:opaque/value')
    expect(p.onSelect).not.toHaveBeenCalled()
  })

  it('forwards invalid state on the associated trigger without hiding the retained saved value', () => {
    const p = props({ id: 'saved-model', value: 'unknown', fallbackLabel: 'Retained value', invalid: true })
    const view = render(
      <>
        <label htmlFor="saved-model">{copy.label}</label>
        <SearchableModelPicker {...p} />
      </>,
    )
    expect(screen.getByLabelText(copy.label)).toBe(trigger())
    expect(trigger().getAttribute('aria-invalid')).toBe('true')
    expect(trigger().textContent).toContain('Retained value')
    view.rerender(<SearchableModelPicker {...p} invalid={false} />)
    expect(trigger().getAttribute('aria-invalid')).toBe('false')
    expect(p.onSelect).not.toHaveBeenCalled()
  })

  it('selects an exact opaque id by pointer and restores trigger focus', async () => {
    const p = props()
    render(<SearchableModelPicker {...p} />)
    open()
    const row = screen.getByRole('menuitem', { name: /Reasoner/ })
    row.focus()
    fireEvent.click(row)
    await flush()
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('opaque:id/with::slashes')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('search Enter chooses the first enabled match without submitting its parent form', () => {
    const p = props({
      options: [
        { id: 'disabled', label: 'Exact match', disabled: true },
        { id: 'enabled::opaque/id', label: 'Exact match two' },
      ],
    })
    const submit = vi.fn((event: React.FormEvent) => event.preventDefault())
    render(
      <form onSubmit={submit}>
        <SearchableModelPicker {...p} />
      </form>,
    )
    open()
    search('exact')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('enabled::opaque/id')
    expect(submit).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('shows supplied empty-result copy and Enter does nothing for empty or disabled-only matches', () => {
    const p = props({ options: [{ id: 'off', label: 'Unavailable', disabled: true }] })
    render(<SearchableModelPicker {...p} />)
    open()
    fireEvent.keyDown(input(), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem'))
    expect(p.onSelect).not.toHaveBeenCalled()
    search('no matching candidate')
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(copy.emptyText)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(document.activeElement).toBe(input())
  })

  it('lets shared arrows walk only enabled results and shared Tab select the focused row', async () => {
    const p = props({
      options: [
        { id: 'off', label: 'Disabled', disabled: true },
        { id: 'first', label: 'First' },
        { id: 'second', label: 'Second' },
      ],
    })
    render(<SearchableModelPicker {...p} />)
    open()
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Second' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Second' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    await flush()
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('second')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('opens from trigger arrows, preserves Input text-edit keys and leaves search Tab to browser traversal', () => {
    const p = props()
    render(<SearchableModelPicker {...p} />)
    trigger().focus()
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(input())
    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'Tab']) {
      expect(fireEvent.keyDown(input(), { key })).toBe(true)
      expect(p.onSelect).not.toHaveBeenCalled()
      expect(screen.getByRole('menu')).toBeTruthy()
    }
    // jsdom has no native Tab traversal. Focus the next native button explicitly;
    // shared Menu will settle it on Tab, covered separately above.
    expect(document.activeElement).toBe(input())
    fireEvent.keyDown(input(), { key: 'Tab', shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('catalog updates never select removed/disabled rows and recover invalid focused results to search', () => {
    const p = props({
      options: [
        { id: 'first', label: 'First' },
        { id: 'second', label: 'Second' },
      ],
    })
    const view = render(<SearchableModelPicker {...p} />)
    open()
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }))
    view.rerender(<SearchableModelPicker {...p} options={[{ id: 'second', label: 'Second', disabled: true }]} />)
    expect(document.activeElement).toBe(input())
    expect(screen.queryByRole('menuitem', { name: 'First' })).toBeNull()
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).not.toHaveBeenCalled()
    view.rerender(<SearchableModelPicker {...p} options={[{ id: 'third', label: 'Third' }]} />)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('third')
  })

  it('a focused row becoming disabled returns to search and can never activate', () => {
    const p = props({ options: [{ id: 'same', label: 'Same' }] })
    const view = render(<SearchableModelPicker {...p} />)
    open()
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    view.rerender(<SearchableModelPicker {...p} options={[{ id: 'same', label: 'Same', disabled: true }]} />)
    expect(document.activeElement).toBe(input())
    fireEvent.click(screen.getByRole('menuitem'))
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).not.toHaveBeenCalled()
  })

  it('guards composing and late composition-end Enter, keyCode 229, and repeated Enter', () => {
    const p = props({ options: [{ id: 'zh', label: '中文推理' }] })
    render(<SearchableModelPicker {...p} />)
    open()
    fireEvent.compositionStart(input())
    search('中文')
    fireEvent.keyDown(input(), { key: 'ArrowDown', isComposing: true })
    expect(document.activeElement).toBe(input())
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input(), { key: 'Escape', isComposing: true })
    expect(p.onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.compositionEnd(input())
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).not.toHaveBeenCalled()
    fireEvent.keyUp(input(), { key: 'Enter' })
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(input(), { key: 'Enter', repeat: true })
    expect(p.onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('zh')
  })

  it('Escape closes only this menu inside a shared Modal, restores focus, then another Escape may close the Modal', () => {
    const closeModal = vi.fn()
    render(
      <Modal open title="Parent dialog" closeLabel="Close dialog" onClose={closeModal}>
        <SearchableModelPicker {...props()} />
      </Modal>,
    )
    open()
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Parent dialog' })).toBeTruthy()
    expect(closeModal).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger())
    fireEvent.keyDown(trigger(), { key: 'Escape' })
    expect(closeModal).toHaveBeenCalledTimes(1)
  })

  it('outside pointer dismisses, reopening resets search, and disabled/unmount leave no portal or keyboard handler', () => {
    const p = props()
    const view = render(<SearchableModelPicker {...p} />)
    open()
    search('reasoner')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    open()
    expect(input().value).toBe('')
    view.rerender(<SearchableModelPicker {...p} disabled />)
    expect(trigger().disabled).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(trigger())
    expect(screen.queryByRole('menu')).toBeNull()
    view.rerender(<SearchableModelPicker {...p} />)
    expect(screen.queryByRole('menu')).toBeNull()
    open()
    view.unmount()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true)
    expect(p.onSelect).not.toHaveBeenCalled()
  })

  it('touch pointer use does not require hover and selects the supplied id once', async () => {
    const p = props()
    render(<SearchableModelPicker {...p} />)
    trigger().focus()
    fireEvent.pointerDown(trigger(), { pointerType: 'touch' })
    fireEvent.click(trigger())
    const row = screen.getByRole('menuitem', { name: /Writer/ })
    fireEvent.pointerDown(row, { pointerType: 'touch' })
    fireEvent.click(row)
    await flush()
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith('{"not":"a route"}')
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
