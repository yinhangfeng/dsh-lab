// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { registerModelFavorites } from '../../src/client/model-favorites.tsx'
import { FAVORITE_ROWS } from '../../src/client/model-favorites-model.ts'
import { createFavoritesStore } from '../../src/client/model-favorites-store.ts'

afterEach(cleanup)

const state: ModelDirectoryState = {
  current: null,
  routable: null,
  groups: [{ id: 'traex', name: 'traex-cn', models: [{ id: 'flash', name: 'DeepSeek-V4.1-Flash · traex-cn' }] }],
  failures: [],
  status: 'ready',
  pending: null,
  error: null,
}

const favorites = [{ provider: 'traex', model: 'flash', uses: 9 }]

function mount(options: { directory?: boolean } = {}) {
  const registrations: Array<{ descriptor: Record<string, unknown>; component: (props: never) => unknown }> = []
  const scopes: string[][] = []
  const select = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const store = createFavoritesStore(() => '/dev-kit/api/model-usage', (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ favorites }),
  })) as never)
  const ctx = {
    inject: (deps: string[], callback: (scope: unknown) => void) => {
      scopes.push(deps)
      callback({
        slots: {
          // The registry drains the generator, so the fake must iterate it too.
          inject: (_name: string, register: () => Iterable<() => void>) => {
            for (const dispose of register()) void dispose
            return () => {}
          },
          register: (descriptor: Record<string, unknown>, component: (props: never) => unknown) => {
            registrations.push({ descriptor, component })
            return () => {}
          },
        },
        modelDirectories: {
          directoryFor: () => {
            if (options.directory === false) throw new Error('no directory')
            return { store: { getSnapshot: () => state, subscribe: () => () => {} }, select }
          },
        },
      })
    },
  }
  registerModelFavorites(ctx as never, { store, form: undefined, t: (key: string) => key })
  return { registrations, scopes, select, store }
}

describe('常用模型 slot registration', () => {
  it('waits for the slot and the directory service, then fills one row per rank', () => {
    const { registrations, scopes } = mount()
    expect(scopes).toEqual([['slots', 'modelDirectories']])
    expect(registrations).toHaveLength(FAVORITE_ROWS)
    expect(registrations.map((item) => item.descriptor.id)).toEqual(
      Array.from({ length: FAVORITE_ROWS }, (_, index) => `dev-kit:favorites:${index}`),
    )
    expect(registrations.every((item) => item.descriptor.name === 'conversation.input.model.options')).toBe(true)
    // Rank order is the display order.
    expect(registrations.map((item) => item.descriptor.order)).toEqual(
      Array.from({ length: FAVORITE_ROWS }, (_, index) => 20 + index),
    )
  })

  it('renders the ranking through the registered component and applies the selection', async () => {
    const { registrations, select } = mount()
    const Row = registrations[0]!.component as (props: never) => React.ReactElement
    const dismiss = vi.fn()
    render(
      React.createElement(
        Row as never,
        {
          sessionId: 's1',
          locked: false,
          dismiss,
          reportFailure: vi.fn(),
        } as never,
      ),
    )
    await waitFor(() => expect(screen.getByRole('menuitem').textContent).toContain('DeepSeek-V4.1-Flash'))
    fireEvent.click(screen.getByRole('menuitem'))
    await waitFor(() => expect(select).toHaveBeenCalledWith({ provider: 'traex', model: 'flash' }))
    expect(dismiss).toHaveBeenCalled()
  })

  it('degrades to no row when the service holds no directory for the Session', async () => {
    const { registrations } = mount({ directory: false })
    const Row = registrations[0]!.component as (props: never) => React.ReactElement
    const { container } = render(
      React.createElement(
        Row as never,
        {
          sessionId: 'subagent',
          locked: false,
          dismiss: vi.fn(),
          reportFailure: vi.fn(),
        } as never,
      ),
    )
    // The ranking arrives, but with no catalog and no directory the row stays hidden.
    await waitFor(() => expect(container.innerHTML).toBe(''))
  })
})
