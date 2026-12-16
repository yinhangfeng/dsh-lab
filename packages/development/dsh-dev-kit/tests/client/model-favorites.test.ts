import { describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {
  FAVORITE_ROWS,
  favoriteModelName,
  favoriteSelected,
  favoriteSelection,
  readFavorites,
  visibleFavorites,
  type ModelFavorite,
  type FavoritesSnapshot,
} from '../../src/client/model-favorites-model.ts'
import { createFavoritesStore } from '../../src/client/model-favorites-store.ts'

const favorite = (patch: Partial<ModelFavorite> = {}): ModelFavorite => ({
  provider: 'acme',
  model: 'flash',
  uses: 3,
  ...patch,
})

const directory = (patch: Partial<ModelDirectoryState> = {}): ModelDirectoryState => ({
  current: null,
  routable: null,
  groups: [
    {
      id: 'acme',
      name: 'acme-cn',
      models: [
        {
          id: 'flash',
          name: 'Model-A · acme-cn',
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
  ],
  failures: [],
  status: 'ready',
  pending: null,
  error: null,
  ...patch,
})

const snapshot = (patch: Partial<FavoritesSnapshot> = {}): FavoritesSnapshot => ({
  status: 'ready',
  entries: [favorite()],
  count: 5,
  ...patch,
})

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

describe('model favorites payload', () => {
  it('reads the ranking and the row count, and rejects anything that is not one', () => {
    expect(readFavorites({ favorites: [favorite()], count: 3, seeded: true })).toEqual({
      entries: [favorite()],
      count: 3,
    })
    expect(readFavorites({ favorites: [favorite({ reasoningEffort: 'low' })] })).toEqual({
      entries: [favorite({ reasoningEffort: 'low' })],
      count: FAVORITE_ROWS,
    })
    expect(readFavorites({ favorites: [favorite({ reasoningEffort: '' })] })).toBeUndefined()
    // The validator must reject a non-string effort; the cast is only to state that
    // intent, because a correctly typed literal would never reach the reader.
    expect(readFavorites({ favorites: [favorite({ reasoningEffort: 7 as never })] })).toBeUndefined()
    expect(readFavorites({ favorites: [] })).toEqual({ entries: [], count: FAVORITE_ROWS })
    expect(readFavorites({ favorites: [{ provider: 'p' }] })).toBeUndefined()
    expect(readFavorites({ favorites: [favorite({ uses: -1 })] })).toBeUndefined()
    expect(
      readFavorites({ favorites: Array.from({ length: FAVORITE_ROWS * 2 + 1 }, () => favorite()) }),
    ).toBeUndefined()
    expect(readFavorites({ favorites: [], count: 0 })).toBeUndefined()
    expect(readFavorites({ favorites: [], count: FAVORITE_ROWS + 1 })).toBeUndefined()
    expect(readFavorites({})).toBeUndefined()
    expect(readFavorites(null)).toBeUndefined()
  })
})

describe('model favorites projection', () => {
  it('names a favorite from the picker catalog and marks the current model', () => {
    expect(favoriteModelName(directory(), favorite())).toBe('Model-A · acme-cn')
    expect(favoriteModelName(directory(), favorite({ provider: 'gone' }))).toBeUndefined()
    expect(favoriteModelName(directory(), favorite({ model: 'gone' }))).toBeUndefined()
    expect(favoriteSelected(directory(), favorite())).toBe(false)
    expect(favoriteSelected(directory({ current: { provider: 'acme', model: 'flash' } }), favorite())).toBe(true)
    expect(favoriteSelected(directory({ current: { provider: 'acme', model: 'other' } }), favorite())).toBe(false)
  })

  it('drops favorites this Host cannot select and still fills the row count', () => {
    const entries = [
      favorite({ provider: 'ferry', model: 'retired' }),
      favorite({ model: 'flash' }),
      favorite({ model: 'also-gone' }),
    ]
    expect(visibleFavorites(directory(), snapshot({ entries })).map((item) => item.model)).toEqual(['flash'])
    const twoLive = [favorite({ provider: 'ferry', model: 'retired' }), favorite({ model: 'flash' })]
    expect(visibleFavorites(directory(), snapshot({ entries: twoLive, count: 1 }))).toHaveLength(1)
  })

  it('keeps the effort of the model already in use instead of resetting it', () => {
    const current = { provider: 'acme', model: 'flash', reasoningEffort: 'low' }
    // Same route: a row that looks like the current model must not change the effort.
    expect(favoriteSelection(directory({ current }), favorite())).toEqual({
      provider: 'acme',
      model: 'flash',
      reasoningEffort: 'low',
    })
    // No explicit effort stored yet: stay without one rather than inventing a value.
    expect(favoriteSelection(directory({ current: { provider: 'acme', model: 'flash' } }), favorite())).toEqual({
      provider: 'acme',
      model: 'flash',
    })
  })

  it('starts another model from its own catalog default effort', () => {
    const current = { provider: 'acme', model: 'other', reasoningEffort: 'low' }
    expect(favoriteSelection(directory({ current }), favorite())).toEqual({
      provider: 'acme',
      model: 'flash',
      reasoningEffort: 'high',
    })
    const noMetadata: ModelDirectoryState = {
      ...directory(),
      groups: [{ id: 'acme', name: 'acme-cn', models: [{ id: 'flash', name: 'F' }] }],
    }
    expect(favoriteSelection(noMetadata, favorite())).toEqual({ provider: 'acme', model: 'flash' })
  })

  it('restores the effort another model last ran with instead of its catalog default', () => {
    const current = { provider: 'acme', model: 'other', reasoningEffort: 'low' }
    expect(favoriteSelection(directory({ current }), favorite({ reasoningEffort: 'low' }))).toEqual({
      provider: 'acme',
      model: 'flash',
      reasoningEffort: 'low',
    })
    // The current model's effort never leaks into the remembered one.
    expect(favoriteSelection(directory({ current }), favorite({ reasoningEffort: 'high' }))).toEqual({
      provider: 'acme',
      model: 'flash',
      reasoningEffort: 'high',
    })
    // Same route: the Session's live effort wins over what the Host remembers for the pair.
    expect(
      favoriteSelection(
        directory({ current: { provider: 'acme', model: 'flash', reasoningEffort: 'low' } }),
        favorite({ reasoningEffort: 'high' }),
      ),
    ).toEqual({ provider: 'acme', model: 'flash', reasoningEffort: 'low' })
  })

  it('falls back to the catalog default when the remembered effort is no longer offered', () => {
    const current = { provider: 'acme', model: 'other' }
    // Not in the model's effort list: submitting it would only be rejected.
    expect(favoriteSelection(directory({ current }), favorite({ reasoningEffort: 'medium' }))).toEqual({
      provider: 'acme',
      model: 'flash',
      reasoningEffort: 'high',
    })
    // A model without reasoning metadata ignores the remembered effort entirely.
    const noMetadata: ModelDirectoryState = {
      ...directory(),
      groups: [{ id: 'acme', name: 'acme-cn', models: [{ id: 'flash', name: 'F' }] }],
    }
    expect(favoriteSelection(noMetadata, favorite({ reasoningEffort: 'low' }))).toEqual({
      provider: 'acme',
      model: 'flash',
    })
    // A provider that left the catalog cannot vouch for the effort either.
    expect(favoriteSelection(directory({ current }), favorite({ provider: 'gone', reasoningEffort: 'low' }))).toEqual({
      provider: 'gone',
      model: 'flash',
    })
    // Remembered but no longer offered, and no catalog default to fall back to: submit no effort.
    const noDefault: ModelDirectoryState = {
      ...directory(),
      groups: [
        {
          id: 'acme',
          name: 'acme-cn',
          models: [{ id: 'flash', name: 'F', reasoning: { efforts: [{ id: 'low', name: 'low' }] } }],
        },
      ],
    }
    expect(favoriteSelection(noDefault, favorite({ reasoningEffort: 'high' }))).toEqual({
      provider: 'acme',
      model: 'flash',
    })
  })
})

describe('model favorites store', () => {
  it('publishes the ranking once and shares one request between rows', async () => {
    const fetchImpl = vi.fn(async () => response({ favorites: [favorite()], count: 5, seeded: true }))
    const store = createFavoritesStore(() => '/dev-kit/api/model-usage', fetchImpl as never)
    const seen: string[] = []
    const stop = store.subscribe(() => seen.push(store.getSnapshot().status))
    expect(store.getSnapshot().status).toBe('idle')
    await Promise.all([store.refresh(), store.refresh()])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot()).toEqual({ status: 'ready', entries: [favorite()], count: 5 })
    expect(seen).toEqual(['loading', 'ready'])
    stop()
    await store.refresh()
    expect(seen).toHaveLength(2)
  })

  it('reports an unavailable route and a malformed body without inventing rows', async () => {
    const missing = createFavoritesStore(() => '/x', (async () => response({}, 404)) as never)
    await missing.refresh()
    expect(missing.getSnapshot().status).toBe('unavailable')
    const malformed = createFavoritesStore(() => '/x', (async () => response({ favorites: 'nope' })) as never)
    await malformed.refresh()
    expect(malformed.getSnapshot().status).toBe('invalid')
  })

  it('keeps the previous ranking when a refresh fails', async () => {
    let fail = false
    const fetchImpl = async () =>
      fail ? Promise.reject(new Error('offline')) : response({ favorites: [favorite()], count: 5, seeded: true })
    const store = createFavoritesStore(() => '/x', fetchImpl as never)
    await store.refresh()
    fail = true
    await store.refresh()
    expect(store.getSnapshot()).toEqual({ status: 'stale', entries: [favorite()], count: 5 })

    const cold = createFavoritesStore(() => '/x', (async () => Promise.reject(new Error('offline'))) as never)
    await cold.refresh()
    expect(cold.getSnapshot().status).toBe('failed')
    expect(cold.getSnapshot().entries).toEqual([])
  })

  it('stops notifying after disposal', async () => {
    const store = createFavoritesStore(() => '/x', (async () => response({ favorites: [] })) as never)
    const listener = vi.fn()
    store.subscribe(listener)
    store.dispose()
    await store.refresh()
    expect(listener).not.toHaveBeenCalled()
  })

  it('posts one pair to the remove route and publishes the returned ranking', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? response({ favorites: [favorite({ model: 'pro', uses: 1 })], count: 5 })
        : response({ favorites: [favorite()], count: 5 }),
    )
    const store = createFavoritesStore(() => '/dev-kit/api/model-usage', fetchImpl as never)
    await store.refresh()
    await expect(store.remove('acme', 'flash')).resolves.toBe(true)
    expect(fetchImpl).toHaveBeenLastCalledWith('/dev-kit/api/model-usage/remove', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'acme', model: 'flash' }),
    })
    expect(store.getSnapshot()).toEqual({
      status: 'ready',
      entries: [favorite({ model: 'pro', uses: 1 })],
      count: 5,
    })
  })

  it('keeps the current ranking and reports failure when removal is refused or unreadable', async () => {
    const refused = createFavoritesStore(() => '/x', (async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? response({ error: 'unavailable' }, 503)
        : response({ favorites: [favorite()], count: 5 })) as never)
    await refused.refresh()
    await expect(refused.remove('acme', 'flash')).resolves.toBe(false)
    expect(refused.getSnapshot()).toEqual({ status: 'ready', entries: [favorite()], count: 5 })

    const unreadable = createFavoritesStore(() => '/x', (async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? response({ favorites: 'nope' })
        : response({ favorites: [favorite()], count: 5 })) as never)
    await unreadable.refresh()
    await expect(unreadable.remove('acme', 'flash')).resolves.toBe(false)
    expect(unreadable.getSnapshot().entries).toEqual([favorite()])

    const offline = createFavoritesStore(() => '/x', (async (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST') throw new Error('offline')
      return response({ favorites: [favorite()], count: 5 })
    }) as never)
    await offline.refresh()
    await expect(offline.remove('acme', 'flash')).resolves.toBe(false)
  })

  it('lets a pending refresh finish before removing so its older ranking cannot land last', async () => {
    let releaseRefresh: (value: unknown) => void = () => {}
    const gate = new Promise((resolve) => {
      releaseRefresh = resolve
    })
    let calls = 0
    const fetchImpl = vi.fn(async (url: string, init?: { method?: string }) => {
      calls += 1
      if (init?.method === 'POST') return response({ favorites: [], count: 5 })
      if (calls === 1) {
        await gate
        return response({ favorites: [favorite()], count: 5 })
      }
      return response({ favorites: [], count: 5 })
    })
    const store = createFavoritesStore(() => '/x', fetchImpl as never)
    const refreshing = store.refresh()
    const removing = store.remove('acme', 'flash')
    releaseRefresh(undefined)
    await Promise.all([refreshing, removing])
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST'])
    expect(store.getSnapshot()).toEqual({ status: 'ready', entries: [], count: 5 })
  })
})
