// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { ModelFavoriteRow, type FavoriteRowProps } from '../../src/client/model-favorites.tsx'
import type { ModelFavorite } from '../../src/client/model-favorites-model.ts'
import { createFavoritesStore } from '../../src/client/model-favorites-store.ts'

afterEach(cleanup)

const favorite: ModelFavorite = { provider: 'acme', model: 'flash', uses: 7 }

const state = (patch: Partial<ModelDirectoryState> = {}): ModelDirectoryState => ({
  current: null,
  routable: null,
  groups: [{ id: 'acme', name: 'acme-cn', models: [{ id: 'flash', name: 'Model-A · acme-cn' }] }],
  failures: [],
  status: 'ready',
  pending: null,
  error: null,
  ...patch,
})

/**
 * `useSyncExternalStore` compares snapshots by identity, so every test snapshot
 * must be one stable object — the same contract the real store and form keep.
 */
function row(patch: Partial<FavoriteRowProps> = {}) {
  const favorites = [favorite]
  const store =
    patch.store ??
    createFavoritesStore(() => '/x', (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ favorites }),
    })) as never)
  const dismiss = vi.fn()
  const reportFailure = vi.fn()
  const select = vi.fn(async (_selection: unknown) => ({ ok: true as const, value: undefined }))
  const directory = state()
  const unsubscribe = () => {}
  const props = {
    index: 0,
    store,
    form: undefined,
    readDirectory: () => directory,
    subscribeDirectory: () => unsubscribe,
    select,
    t: (key: string) => key,
    locked: false,
    dismiss,
    reportFailure,
    ...patch,
  } as unknown as FavoriteRowProps
  return { props, dismiss, reportFailure, select, directory }
}

describe('model favorite row', () => {
  it('renders the caption once and the catalog name of the rank it owns', async () => {
    const { props } = row()
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    expect(screen.getByText('favoritesTitle')).not.toBeNull()
    expect(screen.getByRole('menuitem').textContent).toContain('Model-A · acme-cn')
  })

  it('hides a favorite this Host no longer serves', async () => {
    const { props, directory } = row()
    ;(directory as { groups: unknown }).groups = []
    await props.store.refresh()
    const { container } = render(<ModelFavoriteRow {...props} />)
    // No catalog entry means no row and no rejection toast to explain.
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing for a rank the Host did not fill', async () => {
    const { props } = row({ index: 3 })
    await props.store.refresh()
    const { container } = render(<ModelFavoriteRow {...props} />)
    expect(container.innerHTML).toBe('')
  })

  it('switches the model and closes the menu', async () => {
    const { props, dismiss, select } = row()
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1))
    expect(select).toHaveBeenCalledWith({ provider: 'acme', model: 'flash' })
  })

  it('switches to the effort the favorite last ran with', async () => {
    const remembered: ModelFavorite = { ...favorite, reasoningEffort: 'low' }
    const { props, dismiss, select } = row({
      store: createFavoritesStore(() => '/x', (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ favorites: [remembered] }),
      })) as never),
    })
    ;(props.readDirectory() as { groups: unknown }).groups = [
      {
        id: 'acme',
        name: 'acme-cn',
        models: [
          {
            id: 'flash',
            name: 'F',
            // The catalog default differs, so the submitted level can only come from the memory.
            reasoning: {
              efforts: [
                { id: 'low', name: 'low' },
                { id: 'high', name: 'high' },
              ],
              defaultEffort: 'high',
            },
          },
        ],
      },
    ]
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1))
    expect(select).toHaveBeenCalledWith({ provider: 'acme', model: 'flash', reasoningEffort: 'low' })
  })

  it('reports a rejected selection and keeps the menu open', async () => {
    const { props, dismiss, reportFailure } = row({
      select: (async () => ({ ok: false as const, error: { code: 'session/writer-held', message: 'busy' } })) as never,
    })
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(reportFailure).toHaveBeenCalledWith('favoritesSessionInUse'))
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('names the Host reason for any other rejection', async () => {
    const { props, dismiss, reportFailure } = row({
      select: (async () => ({
        ok: false as const,
        error: { code: 'session/model-unavailable', message: 'no route' },
      })) as never,
    })
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(reportFailure).toHaveBeenCalledWith('favoritesSelectFailed no route'))
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('marks the current model and disables the row while the composer is locked', async () => {
    const { props, directory } = row({ locked: true })
    ;(directory as { current: unknown }).current = { provider: 'acme', model: 'flash' }
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    expect((screen.getByRole('menuitem') as HTMLButtonElement).disabled).toBe(true)
  })

  it('hides every row when the module switch is off', async () => {
    const snapshot = { status: 'ready' as const, writable: true, value: { modelFavorites: false } }
    const form = { getSnapshot: () => snapshot, subscribe: () => () => {} }
    const { props } = row({ form: form as never })
    await props.store.refresh()
    const { container } = render(<ModelFavoriteRow {...props} />)
    expect(container.innerHTML).toBe('')
  })
})
