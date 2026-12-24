// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, within, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RepositoryPickerPanel, createRepositoryPanelState } from '../../src/client/repository-picker.tsx'
import type { RepositoryIndexStore, RepositoryIndexState } from '../../src/client/repositories-store.ts'
import type {
  RepositoryReferencesState,
  RepositoryReferencesStore,
} from '../../src/client/repository-references-store.ts'
import type { RepositoryIndex } from '../../src/repositories/types.js'
import { text, type Translate } from '../../src/client/locale.ts'

const INDEX: RepositoryIndex = {
  schemaVersion: 1,
  root: '/workspace',
  scannedAt: 7,
  notes: [],
  repos: [
    {
      id: 'owner/alpha',
      name: 'alpha',
      owner: 'owner',
      host: 'example.com',
      origin: null,
      primary: '/workspace/owner/alpha',
      checkouts: [
        { path: '/workspace/owner/alpha', kind: 'primary', branch: 'main' },
        { path: '/workspace/owner/alpha@feature', kind: 'worktree', branch: 'feat/x' },
      ],
    },
  ],
}

afterEach(cleanup)

function references(paths: readonly string[]): { store: RepositoryReferencesStore; record: ReturnType<typeof vi.fn> } {
  const state: RepositoryReferencesState = { status: 'ready', paths }
  const record = vi.fn()
  return {
    record,
    store: {
      subscribe: () => () => {},
      getSnapshot: () => state,
      ensure: vi.fn(),
      record,
      dispose: vi.fn(),
    },
  }
}

function fixture(
  t: Translate,
  index = INDEX,
  accept = true,
  extra: { phone?: boolean; referencesStore?: RepositoryReferencesStore } = {},
) {
  const state: RepositoryIndexState = { status: 'ready', index }
  const store: RepositoryIndexStore = {
    subscribe: () => () => {},
    getSnapshot: () => state,
    ensure: vi.fn(),
    dispose: vi.fn(),
  }
  const panelState = createRepositoryPanelState()
  panelState.toggle('session')
  const onInsert = vi.fn((_text: string) => accept)
  const props = {
    t,
    store,
    referencesStore: undefined as RepositoryReferencesStore | undefined,
    summaryStore: undefined,
    panelState,
    sessionId: 'session',
    visible: true,
    onInsert,
    ...extra,
  }
  const view = render(<RepositoryPickerPanel {...props} />)
  const expand = () => fireEvent.click(view.container.querySelector('[data-repository-row]')!)
  const options = () => fireEvent.click(view.container.querySelector('[data-repository-worktree-options]')!)
  return { ...view, panelState, store, onInsert, props, expand, options }
}

describe.each(['zh', 'en'] as const)('repository picker (%s)', (language) => {
  const t: Translate = (key) => text[language][key]
  it('inserts a localized factual directory reference, not a work instruction', () => {
    const f = fixture(t)
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="worktree"]')!)
    expect(f.onInsert).toHaveBeenCalledWith(
      language === 'zh'
        ? '@owner/alpha@feature/ （worktree，当前分支 feat/x）'
        : '@owner/alpha@feature/ (worktree, current branch feat/x)',
    )
    expect(f.panelState.getSnapshot().open).toBe(false)
  })

  it('inserts the default new-worktree intent immediately without a form or creation', () => {
    const f = fixture(t)
    f.expand()
    expect(screen.queryByRole('textbox', { name: t('repoBranch') })).toBeNull()
    fireEvent.click(f.container.querySelector('[data-repository-new-worktree]')!)
    expect(f.onInsert).toHaveBeenCalledWith(
      language === 'zh' ? '为 @owner/alpha/ 新建 worktree' : 'Create a new worktree for @owner/alpha/',
    )
    expect(f.panelState.getSnapshot().open).toBe(false)
  })

  it('keeps branch and start point independently optional behind the options control', () => {
    const f = fixture(t)
    f.expand()
    f.options()
    expect(screen.getByRole('textbox', { name: t('repoBranch') })).not.toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: t('repoStart') }), { target: { value: 'main' } })
    fireEvent.click(screen.getByRole('button', { name: t('repoInsert') }))
    expect(f.onInsert).toHaveBeenCalledWith(
      language === 'zh'
        ? '为 @owner/alpha/ 新建 worktree（起点 main）'
        : 'Create a new worktree for @owner/alpha/ (start point main)',
    )
  })

  it('cancels optional parameters without inserting or closing the repository list', () => {
    const f = fixture(t)
    f.expand()
    f.options()
    fireEvent.change(screen.getByRole('textbox', { name: t('repoBranch') }), { target: { value: 'feat/test' } })
    fireEvent.click(screen.getByRole('button', { name: t('repoCancel') }))
    expect(f.onInsert).not.toHaveBeenCalled()
    expect(f.panelState.getSnapshot().open).toBe(true)
    expect(f.container.querySelector('[data-repository-new-worktree]')).not.toBeNull()
    f.options()
    expect((screen.getByRole('textbox', { name: t('repoBranch') }) as HTMLInputElement).value).toBe('')
  })
})

describe('repository catalog selection', () => {
  const t: Translate = (key) => text.en[key]
  it('keeps all checkouts when a repository is searched by owner/name', () => {
    const original = INDEX.repos[0]!
    const f = fixture(t, {
      ...INDEX,
      repos: [
        {
          ...original,
          primary: '/workspace/alpha',
          checkouts: [
            { path: '/workspace/alpha', kind: 'primary', branch: 'main' },
            { path: '/workspace/alpha@x', kind: 'worktree', branch: 'feat/x' },
          ],
        },
      ],
    })
    fireEvent.change(screen.getByRole('textbox', { name: t('repoSearch') }), { target: { value: 'owner/alpha' } })
    f.expand()
    expect(f.container.querySelectorAll('[data-repository-checkout]')).toHaveLength(2)
  })

  it('expands only the selected clone when owner/name identities collide', () => {
    const original = INDEX.repos[0]!
    const f = fixture(t, {
      ...INDEX,
      repos: [
        original,
        {
          ...original,
          primary: '/workspace/copy',
          checkouts: [{ path: '/workspace/copy', kind: 'primary', branch: 'other' }],
        },
      ],
    })
    const rows = f.container.querySelectorAll('[data-repository-row]')
    fireEvent.click(rows[1]!)
    expect(rows[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(rows[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(f.container.querySelectorAll('[data-repository-checkout]')).toHaveLength(1)
    fireEvent.click(f.container.querySelector('[data-repository-checkout]')!)
    expect(f.onInsert).toHaveBeenCalledWith('@copy/ (primary checkout, current branch other)')
  })

  it('keeps the primary badge visible alongside the current-checkout badge', () => {
    const f = fixture(t)
    const snapshot = {
      status: 'ready',
      summary: {
        schemaVersion: 1,
        sessionId: 'session',
        state: 'ready',
        workspaceRoot: '/workspace',
        currentCwd: '/workspace/owner/alpha/src',
        checkoutRoot: '/workspace/owner/alpha',
        revision: '1',
        recent: [],
      },
    }
    const summaryStore = {
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      getSnapshot: () => snapshot,
    }
    f.rerender(<RepositoryPickerPanel {...f.props} summaryStore={summaryStore as never} />)
    f.expand()
    const primary = f.container.querySelector('[data-repository-checkout="primary"]')!
    expect(primary.textContent).toContain(t('repoPrimary'))
    expect(primary.textContent).toContain(t('repoCurrent'))
  })

  // The Session's own checkout stays marked when the two sides differ only in how the
  // platform spells the same directory, not in which directory they name.
  it('marks the current checkout across a trailing separator', () => {
    const f = fixture(t)
    const snapshot = {
      status: 'ready',
      summary: {
        schemaVersion: 1,
        sessionId: 'session',
        state: 'ready',
        workspaceRoot: '/workspace',
        currentCwd: '/workspace/owner/alpha/src',
        checkoutRoot: '/workspace/owner/alpha/',
        revision: '1',
        recent: [],
      },
    }
    const summaryStore = {
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      getSnapshot: () => snapshot,
    }
    f.rerender(<RepositoryPickerPanel {...f.props} summaryStore={summaryStore as never} />)
    f.expand()
    expect(f.container.querySelector('[data-repository-checkout="primary"]')!.textContent).toContain(t('repoCurrent'))
  })

  it('cancels the owning read when its panel is hidden', () => {
    const f = fixture(t)
    f.store.cancel = vi.fn()
    f.rerender(<RepositoryPickerPanel {...f.props} visible={false} />)
    expect(f.store.cancel).toHaveBeenCalledWith('session')
  })
})

describe('repository picker insertion boundary', () => {
  it('uses the current language when clicked even though the translator identity is stable', () => {
    let language: 'en' | 'zh' = 'zh'
    const t: Translate = (key) => text[language][key]
    const f = fixture(t)
    f.expand()
    language = 'en'
    f.rerender(<RepositoryPickerPanel {...f.props} />)
    expect(screen.getByRole('region', { name: text.en.repoTitle })).not.toBeNull()
    fireEvent.click(f.container.querySelector('[data-repository-new-worktree]')!)
    expect(f.onInsert).toHaveBeenCalledWith('Create a new worktree for @owner/alpha/')
  })

  it('keeps the picker open and shows a local error if draft insertion is refused', () => {
    const t: Translate = (key) => text.en[key]
    const f = fixture(t, INDEX, false)
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="primary"]')!)
    expect(f.panelState.getSnapshot().open).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe(text.en.repoReferenceFailed)
  })

  it('does not insert an unrepresentable path or silently downgrade it', () => {
    const t: Translate = (key) => text.en[key]
    const repo = INDEX.repos[0]!
    const f = fixture(t, { ...INDEX, repos: [{ ...repo, primary: '/workspace/bad"path' }] })
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-new-worktree]')!)
    expect(f.onInsert).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(text.en.repoReferenceFailed)
  })

  it('dismisses without mutation and allows a second independent reference', () => {
    const t: Translate = (key) => text.en[key]
    const f = fixture(t)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(f.onInsert).not.toHaveBeenCalled()
    act(() => f.panelState.toggle('session'))
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="primary"]')!)
    act(() => f.panelState.toggle('session'))
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="worktree"]')!)
    expect(f.onInsert.mock.calls.map((args) => args[0])).toEqual([
      '@owner/alpha/ (primary checkout, current branch main)',
      '@owner/alpha@feature/ (worktree, current branch feat/x)',
    ])
    expect(within(f.container).queryByRole('region')).toBeNull()
  })
})

describe('expanded repository', () => {
  const t: Translate = (key) => text.en[key]
  it('leads with the new-worktree entry, ahead of the checkouts that already exist', () => {
    const f = fixture(t)
    f.expand()
    const children = [...f.container.querySelectorAll('[data-repository-new-worktree], [data-repository-checkout]')]
    expect(children.length).toBeGreaterThan(1)
    expect(children[0]?.hasAttribute('data-repository-new-worktree')).toBe(true)
    expect(children.slice(1).every((element) => element.hasAttribute('data-repository-checkout'))).toBe(true)
  })
  it('keeps the options form in that leading seat', () => {
    const f = fixture(t)
    f.expand()
    f.options()
    const form = f.container.querySelector('[data-repository-intent-insert]')!.closest('div')!
    const first = f.container.querySelector('[data-repository-checkout]')!
    expect(form.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('phone focus', () => {
  const t: Translate = (key) => text.en[key]
  it('parks focus on the card instead of raising the keyboard over the list', () => {
    fixture(t, INDEX, true, { phone: true })
    const panel = screen.getByRole('region', { name: t('repoTitle') })
    expect(document.activeElement).toBe(panel)
    expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: t('repoSearch') }))
  })
  it('still focuses the search field where a hardware keyboard is available', () => {
    fixture(t)
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: t('repoSearch') }))
  })
})

describe('reference recency', () => {
  const t: Translate = (key) => text.en[key]
  const alpha = INDEX.repos[0]!
  const beta = {
    ...alpha,
    id: 'owner/beta',
    name: 'beta',
    primary: '/workspace/owner/beta',
    checkouts: [{ path: '/workspace/owner/beta', kind: 'primary' as const, branch: 'main' }],
  }

  it('records the checkout the operator picked', () => {
    const picked = references([])
    const f = fixture(t, INDEX, true, { referencesStore: picked.store })
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="worktree"]')!)
    expect(picked.record).toHaveBeenCalledWith('session', '/workspace/owner/alpha@feature')
  })

  it('records the repository locator behind a new-worktree intent', () => {
    const picked = references([])
    const f = fixture(t, INDEX, true, { referencesStore: picked.store })
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-new-worktree]')!)
    expect(picked.record).toHaveBeenCalledWith('session', '/workspace/owner/alpha')
  })

  it('never records a pick the draft refused', () => {
    const picked = references([])
    const f = fixture(t, INDEX, false, { referencesStore: picked.store })
    f.expand()
    fireEvent.click(f.container.querySelector('[data-repository-checkout="primary"]')!)
    expect(picked.record).not.toHaveBeenCalled()
  })

  it('ranks a referenced repository ahead of the identity order', () => {
    const picked = references(['/workspace/owner/beta'])
    const f = fixture(t, { ...INDEX, repos: [alpha, beta] }, true, { referencesStore: picked.store })
    const rows = [...f.container.querySelectorAll('[data-repository-row]')]
    expect(rows.map((row) => row.getAttribute('data-repository-row'))).toEqual(['owner/beta', 'owner/alpha'])
  })

  it('ranks a referenced checkout ahead of the primary inside its repository', () => {
    const picked = references(['/workspace/owner/alpha@feature'])
    const f = fixture(t, INDEX, true, { referencesStore: picked.store })
    f.expand()
    const checkouts = [...f.container.querySelectorAll('[data-repository-checkout]')]
    expect(checkouts.map((row) => row.getAttribute('data-repository-checkout'))).toEqual(['worktree', 'primary'])
  })

  it('keeps the referenced repository first while searching', () => {
    const picked = references(['/workspace/owner/beta'])
    const f = fixture(t, { ...INDEX, repos: [alpha, beta] }, true, { referencesStore: picked.store })
    fireEvent.change(screen.getByRole('textbox', { name: t('repoSearch') }), { target: { value: 'owner' } })
    const rows = [...f.container.querySelectorAll('[data-repository-row]')]
    expect(rows.map((row) => row.getAttribute('data-repository-row'))).toEqual(['owner/beta', 'owner/alpha'])
  })
})
