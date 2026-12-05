// @vitest-environment jsdom
/**
 * The picker behind one Session menu click. It is a pure component: the entry supplies the
 * snapshot, the current category and one apply callback, so these tests cover the roster,
 * the search, the refusal to write an unchanged choice, and both write outcomes.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MoveToCategoryDialog,
  type MoveToCategoryDialogProps,
  type MoveToCategoryTranslate,
} from '../../src/client/organization/MoveToCategoryDialog.tsx'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import type { OrganizationSnapshot } from '../../src/session-organization/types.ts'

afterEach(cleanup)

const t: MoveToCategoryTranslate = (key, params) => {
  let text: string = ORGANIZATION_COPY.en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const snapshot = (overrides: Partial<OrganizationSnapshot> = {}): OrganizationSnapshot => ({
  schemaVersion: 1,
  workspaceId: 'ws-one',
  revision: 'durable:one',
  rosterRevision: 1,
  classificationEnabled: true,
  taskSets: [
    { id: 'cat-a', name: 'Research', description: 'Explore current source', createdAt: 1, updatedAt: 1 },
    { id: 'cat-b', name: 'Implementation', description: '', createdAt: 1, updatedAt: 1 },
  ],
  assignments: [
    {
      workspaceId: 'ws-one',
      sessionId: 's-one',
      taskSetId: 'cat-a',
      source: 'manual',
      locked: false,
      reason: '',
      revision: 3,
      updatedAt: 5,
    },
  ],
  sessionOrder: ['s-one'],
  ...overrides,
})

function props(overrides: Partial<MoveToCategoryDialogProps> = {}): MoveToCategoryDialogProps {
  return {
    snapshot: snapshot(),
    status: 'ready',
    currentTaskSetId: 'cat-a',
    onApply: vi.fn(async () => true),
    onClose: vi.fn(),
    onRetry: vi.fn(),
    t,
    ...overrides,
  }
}

describe('MoveToCategoryDialog', () => {
  it('starts on the current category and refuses to write an unchanged choice', () => {
    const onApply = vi.fn(async () => true)
    render(<MoveToCategoryDialog {...props({ onApply })} />)
    expect(screen.getByRole('dialog', { name: t('moveToCategory') })).not.toBeNull()
    const research = screen.getByRole('radio', { name: /Research/ }) as HTMLInputElement
    expect(research.checked).toBe(true)
    expect(screen.getByText(t('moveToCategoryCurrent'))).not.toBeNull()
    const move = screen.getByRole('button', { name: t('moveToCategoryApply') }) as HTMLButtonElement
    expect(move.disabled).toBe(true)
    fireEvent.click(move)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('moves to the chosen category and closes on an acknowledged write', async () => {
    const onApply = vi.fn(async () => true)
    const onClose = vi.fn()
    render(<MoveToCategoryDialog {...props({ onApply, onClose })} />)
    fireEvent.click(screen.getByRole('radio', { name: /Implementation/ }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('cat-b'))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('can move a Session back to Uncategorized', async () => {
    const onApply = vi.fn(async () => true)
    render(<MoveToCategoryDialog {...props({ onApply })} />)
    fireEvent.click(screen.getByRole('radio', { name: t('uncategorized') }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(null))
  })

  it('keeps the dialog open and reports a refused write', async () => {
    const onApply = vi.fn(async () => false)
    const onClose = vi.fn()
    render(<MoveToCategoryDialog {...props({ onApply, onClose })} />)
    fireEvent.click(screen.getByRole('radio', { name: /Implementation/ }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() => expect(screen.getByText(t('moveToCategoryApplyFailed'))).not.toBeNull())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reports a rejected write instead of closing', async () => {
    const onApply = vi.fn(async () => {
      throw new Error('carrier')
    })
    const onClose = vi.fn()
    render(<MoveToCategoryDialog {...props({ onApply, onClose })} />)
    fireEvent.click(screen.getByRole('radio', { name: /Implementation/ }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() => expect(screen.getByText(t('moveToCategoryApplyFailed'))).not.toBeNull())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('filters the roster by name and says when nothing matches', () => {
    render(<MoveToCategoryDialog {...props()} />)
    const search = screen.getByRole('searchbox', { name: t('moveToCategorySearch') })
    fireEvent.change(search, { target: { value: 'impl' } })
    expect(screen.getByRole('radio', { name: /Implementation/ })).not.toBeNull()
    expect(screen.queryByRole('radio', { name: /Research/ })).toBeNull()
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.getByText(t('moveToCategoryEmpty'))).not.toBeNull()
  })

  it('shows the read in progress, then a retry for a failed read', () => {
    const onRetry = vi.fn()
    const view = render(<MoveToCategoryDialog {...props({ snapshot: undefined, status: 'loading' })} />)
    expect(screen.getByText(t('moveToCategoryLoading'))).not.toBeNull()
    view.rerender(<MoveToCategoryDialog {...props({ snapshot: undefined, status: 'failed', onRetry })} />)
    fireEvent.click(screen.getByRole('button', { name: t('retry') }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('button', { name: t('moveToCategoryApply') }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('refuses every choice when the Workspace has categories switched off', () => {
    render(
      <MoveToCategoryDialog
        {...props({ snapshot: snapshot({ classificationEnabled: false }), currentTaskSetId: null })}
      />,
    )
    expect(screen.getByText(t('moveToCategoryClassificationOff'))).not.toBeNull()
    expect((screen.getByRole('radio', { name: t('uncategorized') }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: t('moveToCategoryApply') }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('says so when the Workspace has no categories yet', () => {
    render(
      <MoveToCategoryDialog
        {...props({ snapshot: snapshot({ taskSets: [], assignments: [] }), currentTaskSetId: null })}
      />,
    )
    expect(screen.getByText(t('moveToCategoryNoCategories'))).not.toBeNull()
    expect(screen.getByRole('radio', { name: t('uncategorized') })).not.toBeNull()
  })

  it('closes on Cancel without writing', () => {
    const onClose = vi.fn()
    const onApply = vi.fn(async () => true)
    render(<MoveToCategoryDialog {...props({ onApply, onClose })} />)
    fireEvent.click(screen.getByRole('button', { name: t('cancel') }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('keeps the reader’s own choice when the snapshot refreshes', () => {
    const view = render(<MoveToCategoryDialog {...props()} />)
    fireEvent.click(screen.getByRole('radio', { name: /Implementation/ }))
    view.rerender(<MoveToCategoryDialog {...props({ snapshot: snapshot({ revision: 'durable:two' }) })} />)
    expect((screen.getByRole('radio', { name: /Implementation/ }) as HTMLInputElement).checked).toBe(true)
  })
})

/** The dictionary must stay in step with the component's keys. */
describe('move-to-category copy', () => {
  it('carries every key the dialog reads in both languages', () => {
    const keys: OrganizationLocaleKey[] = [
      'moveToCategory',
      'moveToCategoryPrompt',
      'moveToCategorySearch',
      'moveToCategoryEmpty',
      'moveToCategoryLoading',
      'moveToCategoryReadFailed',
      'moveToCategoryApplyFailed',
      'moveToCategoryApplied',
      'moveToCategoryClassificationOff',
      'moveToCategoryNoCategories',
      'moveToCategoryCurrent',
      'moveToCategoryApply',
      'moveToCategoryMoving',
      'retry',
    ]
    for (const key of keys) {
      expect(ORGANIZATION_COPY.en[key]).toBeTruthy()
      expect(ORGANIZATION_COPY.zh[key]).toBeTruthy()
    }
  })
})
