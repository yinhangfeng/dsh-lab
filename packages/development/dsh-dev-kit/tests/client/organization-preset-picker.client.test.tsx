// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PresetPicker, type PresetPickerLabels } from '../../src/client/organization/PresetPicker.tsx'
import {
  createOrganizationPresetsController,
  type OrganizationPresetsController,
} from '../../src/client/organization/presets-controller.ts'

const url = () => new URL('http://host/dev-kit/api/session-organization/presets')
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const copy = {
  entryPresetLoading: 'Loading preset roster…',
  entryPresetLoadFailed: 'The preset roster could not be loaded.',
  entryPresetRetry: 'Retry preset roster',
} satisfies Record<string, string>
const t = vi.fn((key: string, params?: Record<string, string>): string => {
  if (key === 'entryPresetNotFound') return `Preset “${params?.name}” is not installed.`
  return Object.hasOwn(copy, key) ? copy[key as keyof typeof copy] : key
})
const labels: PresetPickerLabels = {
  inherit: 'Use the workspace default',
  unavailable: 'This Host exposes no preset list.',
  broken: vi.fn((reason: string) => `Cannot compose a session: ${reason}`),
  choose: 'Choose a preset',
  search: 'Search presets',
  empty: 'No matching preset',
}
const controllers: OrganizationPresetsController[] = []
function createController(fetch: typeof globalThis.fetch) {
  const controller = createOrganizationPresetsController({ url, fetch })
  controllers.push(controller)
  return controller
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
const flush = async () => {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve()
  })
}
const trigger = () => screen.getByRole('button', { name: labels.choose }) as HTMLButtonElement
const open = () => {
  fireEvent.click(trigger())
  return screen.getByRole('menu')
}
const props = (controller: OrganizationPresetsController, value = 'saved:id/not-installed') => ({
  id: 'preset-field',
  controller,
  value,
  onChange: vi.fn(),
  disabled: false,
  labels,
  t,
})
const expectNoMissing = () => {
  expect(t.mock.calls.some(([key]) => key === 'entryPresetNotFound')).toBe(false)
  expect(screen.queryByText(/is not installed/)).toBeNull()
}

beforeEach(() => {
  vi.clearAllMocks()
  // Real rc.5 primitives; jsdom supplies no layout or portal-placement evidence.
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
  for (const controller of controllers.splice(0)) controller.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('preset picker with real rc.5 primitives', () => {
  it('explains loading and failure, then retries the retained controller from a standard Button', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        json({ available: true, presets: [{ id: 'standard', name: 'Standard', isDefault: true }] }),
      )
    const controller = createController(fetch as typeof globalThis.fetch)
    const p = props(controller, 'standard')
    render(<PresetPicker {...p} />)
    expect(trigger().id).toBe('preset-field')
    expect(screen.getByRole('status').textContent).toBe(copy.entryPresetLoading)
    expect(trigger().textContent).toContain('standard')
    expectNoMissing()
    await flush()
    expect(screen.getByRole('alert').textContent).toBe(copy.entryPresetLoadFailed)
    expect(screen.queryByRole('status')).toBeNull()
    const retry = screen.getByRole('button', { name: copy.entryPresetRetry }) as HTMLButtonElement
    expect(retry.type).toBe('button')
    expect(retry.disabled).toBe(false)
    expectNoMissing()
    fireEvent.click(retry)
    expect(screen.getByRole('status').textContent).toBe(copy.entryPresetLoading)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: copy.entryPresetRetry })).toBeNull()
    await flush()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(trigger().textContent).toContain('Standard')
    expect(screen.queryByRole('status')).toBeNull()
    expect(p.onChange).not.toHaveBeenCalled()
  })

  it('does not classify a saved id as missing during loading, failed reads or an unavailable registry', async () => {
    const first = deferred<Response>()
    const fetch = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(json({ available: false, presets: [] }))
    const controller = createController(fetch as typeof globalThis.fetch)
    const p = props(controller)
    render(<PresetPicker {...p} />)
    expect(trigger().textContent).toContain(p.value)
    expect(within(open()).getAllByRole('menuitem')).toHaveLength(1)
    expectNoMissing()
    first.resolve(json({}, 500))
    await flush()
    expectNoMissing()
    fireEvent.click(screen.getByRole('button', { name: copy.entryPresetRetry }))
    await flush()
    expect(screen.getByText(labels.unavailable)).toBeTruthy()
    expect(trigger().textContent).toContain(p.value)
    expect(screen.queryByRole('alert')).toBeNull()
    expectNoMissing()
    fireEvent.click(screen.getByRole('menuitem', { name: labels.inherit }))
    expect(p.onChange).toHaveBeenCalledExactlyOnceWith('')
  })

  it('reports an uninstalled saved id only after a valid ready roster, without a nested fallback-success explanation', async () => {
    const controller = createController((async () => json({ available: true, presets: [] })) as typeof globalThis.fetch)
    const p = props(controller)
    render(<PresetPicker {...p} />)
    expectNoMissing()
    await flush()
    const menu = open()
    const missing = within(menu).getByRole('menuitem', { name: /is not installed/ }) as HTMLButtonElement
    expect(missing.textContent).toBe(`${p.value}Preset “${p.value}” is not installed.`)
    expect(missing.disabled).toBe(true)
    expect(t).toHaveBeenCalledWith('entryPresetNotFound', { name: p.value })
    expect(labels.broken).not.toHaveBeenCalled()
    expect(screen.queryByText(/used the Host default|Cannot compose a session/)).toBeNull()
    fireEvent.click(missing)
    expect(p.onChange).not.toHaveBeenCalled()
    fireEvent.click(within(menu).getByRole('menuitem', { name: labels.inherit }))
    expect(p.onChange).toHaveBeenCalledExactlyOnceWith('')
  })

  it('retains the roster description or broken reason without treating a listed id as missing', async () => {
    const controller = createController((async () =>
      json({
        available: true,
        presets: [
          { id: 'working', name: 'Working', description: 'A normal preset', isDefault: true },
          { id: 'broken', name: 'Broken', broken: 'No matching provider', isDefault: false },
        ],
      })) as typeof globalThis.fetch)
    render(<PresetPicker {...props(controller, 'broken')} />)
    await flush()
    const menu = open()
    expect(within(menu).getByText('A normal preset')).toBeTruthy()
    expect(within(menu).getByText('Cannot compose a session: No matching provider')).toBeTruthy()
    expect(labels.broken).toHaveBeenCalledWith('No matching provider')
    expectNoMissing()
  })

  it('keeps retry disabled with the rest of a disabled field', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'))
    const controller = createController(fetch as typeof globalThis.fetch)
    render(<PresetPicker {...props(controller)} disabled />)
    await flush()
    const retry = screen.getByRole('button', { name: copy.entryPresetRetry }) as HTMLButtonElement
    expect(trigger().disabled).toBe(true)
    expect(retry.disabled).toBe(true)
    fireEvent.click(retry)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('releases an unfinished first read on unmount and reloads when the picker reopens', async () => {
    const first = deferred<Response>()
    const second = deferred<Response>()
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const controller = createController(fetch as typeof globalThis.fetch)
    const p = props(controller, 'fresh')
    const initial = render(<PresetPicker {...p} />)
    initial.unmount()
    expect(controller.getSnapshot().status).toBe('idle')
    expect((fetch.mock.calls[0]![1] as RequestInit).signal!.aborted).toBe(true)
    render(<PresetPicker {...p} />)
    expect(fetch).toHaveBeenCalledTimes(2)
    first.resolve(json({ available: true, presets: [{ id: 'stale', isDefault: true }] }))
    await flush()
    expect(screen.getByRole('status').textContent).toBe(copy.entryPresetLoading)
    expectNoMissing()
    second.resolve(json({ available: true, presets: [{ id: 'fresh', name: 'Fresh', isDefault: true }] }))
    await flush()
    expect(trigger().textContent).toContain('Fresh')
    expect(screen.queryByRole('status')).toBeNull()
  })
})
