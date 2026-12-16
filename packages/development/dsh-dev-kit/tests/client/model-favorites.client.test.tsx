// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { ModelFavoriteRow, type FavoriteRowProps } from '../../src/client/model-favorites.tsx'
import type { ModelFavorite } from '../../src/client/model-favorites-model.ts'
import { createFavoritesStore } from '../../src/client/model-favorites-store.ts'

if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
}

afterEach(cleanup)

const favorite: ModelFavorite = { provider: 'acme', model: 'flash', uses: 7 }

const modelMenuItem = () => screen.getAllByRole('menuitem')[0] as HTMLButtonElement
const removeMenuItem = () => screen.getByRole('menuitem', { name: 'favoritesRemoveLabel' }) as HTMLButtonElement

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
    expect(modelMenuItem().textContent).toContain('Model-A · acme-cn')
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
    fireEvent.click(modelMenuItem())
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
    fireEvent.click(modelMenuItem())
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1))
    expect(select).toHaveBeenCalledWith({ provider: 'acme', model: 'flash', reasoningEffort: 'low' })
  })

  it('reports a rejected selection and keeps the menu open', async () => {
    const { props, dismiss, reportFailure } = row({
      select: (async () => ({ ok: false as const, error: { code: 'session/writer-held', message: 'busy' } })) as never,
    })
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(modelMenuItem())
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
    fireEvent.click(modelMenuItem())
    await waitFor(() => expect(reportFailure).toHaveBeenCalledWith('favoritesSelectFailed no route'))
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('marks the current model and disables the row while the composer is locked', async () => {
    const { props, directory } = row({ locked: true })
    ;(directory as { current: unknown }).current = { provider: 'acme', model: 'flash' }
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    expect(modelMenuItem().disabled).toBe(true)
    expect(removeMenuItem().disabled).toBe(true)
  })

  it('hides every row when the module switch is off', async () => {
    const snapshot = { status: 'ready' as const, writable: true, value: { modelFavorites: false } }
    const form = { getSnapshot: () => snapshot, subscribe: () => () => {} }
    const { props } = row({ form: form as never })
    await props.store.refresh()
    const { container } = render(<ModelFavoriteRow {...props} />)
    expect(container.innerHTML).toBe('')
  })

  it('asks before clearing a favorite and leaves the ranking alone on cancel', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: { method?: string }) => ({
      ok: true,
      status: 200,
      json: async () => ({ favorites: [favorite], count: 8 }),
    }))
    const { props, select } = row({ store: createFavoritesStore(() => '/x', fetchImpl as never) })
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(removeMenuItem())
    expect(screen.getByText('favoritesRemoveConfirm')).not.toBeNull()
    expect(screen.getByRole('menuitem', { name: 'favoritesRemoveCancel' })).not.toBeNull()
    expect(screen.getByRole('menuitem', { name: 'favoritesRemoveAction' })).not.toBeNull()
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    expect(select).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('menuitem', { name: 'favoritesRemoveCancel' }))
    expect(screen.queryByText('favoritesRemoveConfirm')).toBeNull()
    expect(modelMenuItem().textContent).toContain('Model-A · acme-cn')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('clears the model on confirm and shows the next favorite in the same slot', async () => {
    const second: ModelFavorite = { provider: 'acme', model: 'pro', uses: 2 }
    const fetchImpl = vi.fn(async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? { ok: true, status: 200, json: async () => ({ favorites: [second], count: 8 }) }
        : { ok: true, status: 200, json: async () => ({ favorites: [favorite, second], count: 8 }) },
    )
    const directory = state({
      groups: [
        {
          id: 'acme',
          name: 'acme-cn',
          models: [
            { id: 'flash', name: 'Model-A · acme-cn' },
            { id: 'pro', name: 'DeepSeek-V4.1-Pro · acme-cn' },
          ],
        },
      ],
    })
    const store = createFavoritesStore(() => '/dev-kit/api/model-usage', fetchImpl as never)
    const { props } = row({ store, readDirectory: () => directory, subscribeDirectory: () => () => {} })
    await store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(removeMenuItem())
    fireEvent.click(screen.getByRole('menuitem', { name: 'favoritesRemoveAction' }))
    await waitFor(() => expect(modelMenuItem().textContent).toContain('DeepSeek-V4.1-Pro'))
    expect(fetchImpl).toHaveBeenLastCalledWith(
      '/dev-kit/api/model-usage/remove',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ provider: 'acme', model: 'flash' }),
      }),
    )
    expect(store.getSnapshot().entries).toEqual([second])
  })

  it('keeps the confirmation open and reports a failed removal', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }
        : { ok: true, status: 200, json: async () => ({ favorites: [favorite], count: 8 }) },
    )
    const { props, reportFailure } = row({ store: createFavoritesStore(() => '/x', fetchImpl as never) })
    await props.store.refresh()
    render(<ModelFavoriteRow {...props} />)
    fireEvent.click(removeMenuItem())
    fireEvent.click(screen.getByRole('menuitem', { name: 'favoritesRemoveAction' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('favoritesRemoveFailed'))
    expect(screen.getByRole('menuitem', { name: 'favoritesRemoveAction' })).not.toBeNull()
    expect(reportFailure).not.toHaveBeenCalled()
  })
})
