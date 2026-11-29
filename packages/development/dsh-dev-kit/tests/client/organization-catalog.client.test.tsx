// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  createOrganizationCatalogController,
  organizationCatalogUrl,
  readOrganizationCatalogBody,
  validOrganizationCatalog,
} from '../../src/client/organization/catalog-controller.ts'
import { DevKitSettingsWithCatalog } from '../../src/client/organization/SettingsWithCatalog.tsx'
import type { ViewConfig } from '../../src/client/settings.tsx'
import { text } from '../../src/client/locale.ts'

const choice = { provider: '@official/scoped', model: 'small/1', label: 'Official / Small' }
const dto = () => ({ choices: [{ ...choice }], available: true })
const url = () => new URL('https://host.example/base/dev-kit/api/session-organization/models')
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
  set(value: DocumentVisibilityState) {
    this.visibilityState = value
    this.dispatchEvent(new Event('visibilitychange'))
  }
}
function fixture(body: unknown = dto(), status = 200) {
  const fetch = vi.fn(async () => Response.json(body, { status }))
  const catalog = createOrganizationCatalogController({ url, fetch })
  return { fetch, catalog }
}
async function ready(f: ReturnType<typeof fixture>) {
  const lease = f.catalog.retain()
  await waitFor(() => expect(f.catalog.getSnapshot().status).toBe('ready'))
  return lease
}
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  )
  // Missing jsdom layout APIs only; public Menu/Input implementations stay real.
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
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('finite read-only catalog DTO and bounded raw body', () => {
  it('resolves models relative to Parent deployment base with no fixed port or current route', () => {
    expect(organizationCatalogUrl('https://example.org/nested/', 'https://example.org').href).toBe(
      'https://example.org/nested/dev-kit/api/session-organization/models',
    )
    expect(() => organizationCatalogUrl('file:///tmp/')).toThrow('invalid-origin')
    expect(() => organizationCatalogUrl('https://example.org/', 'https://another.org')).toThrow('invalid-origin')
  })
  it('accepts finite exact Unicode limits and safe partial/empty/unavailable DTOs', () => {
    expect(validOrganizationCatalog(dto())).toBe(true)
    expect(validOrganizationCatalog({ choices: [], available: true })).toBe(true)
    expect(validOrganizationCatalog({ ...dto(), error: 'partial' })).toBe(true)
    expect(validOrganizationCatalog({ choices: [], available: false, error: 'timeout' })).toBe(true)
    expect(
      validOrganizationCatalog({
        choices: [{ provider: '界'.repeat(256), model: '😀'.repeat(128), label: '界'.repeat(400) }],
        available: true,
      }),
    ).toBe(true)
  })
  it.each([
    null,
    { ...dto(), credential: 'secret' },
    { ...dto(), choices: [{ ...choice, contextWindow: 32000 }] },
    { ...dto(), choices: [{ ...choice, provider: 'x'.repeat(257) }] },
    { ...dto(), choices: [{ ...choice, model: '😀'.repeat(129) }] },
    { ...dto(), choices: [{ ...choice, label: 'x'.repeat(401) }] },
    { ...dto(), choices: [{ ...choice, provider: 'bad\0' }] },
    { ...dto(), choices: [{ ...choice, model: '\ud800' }] },
    { ...dto(), choices: [{ ...choice, label: '' }] },
    { ...dto(), choices: [{ ...choice }, { ...choice }] },
    { ...dto(), choices: Array.from({ length: 513 }, (_, i) => ({ ...choice, model: `${i}` })) },
    { ...dto(), error: 'https://private/error?token=secret' },
    { ...dto(), error: 'unavailable' },
    { choices: [{ ...choice }], available: false, error: 'unavailable' },
    { choices: [], available: false },
    { choices: [], available: false, error: 'partial' },
  ])('rejects unknown fields, invalid Unicode, bounds and inconsistent capabilities: %j', (body) => {
    expect(validOrganizationCatalog(body)).toBe(false)
  })
  it('rejects actual NUL characters independently of escaped test literals', () => {
    for (const key of ['provider', 'model', 'label'])
      expect(
        validOrganizationCatalog({ ...dto(), choices: [{ ...choice, [key]: `bad${String.fromCharCode(0)}` }] }),
      ).toBe(false)
  })
  it('accepts valid declared byte lengths and split UTF-8 without replacement characters', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ choices: [{ ...choice, label: '界😀' }], available: true }))
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (let index = 0; index < bytes.length; index++) controller.enqueue(bytes.slice(index, index + 1))
          controller.close()
        },
      }),
      { headers: { 'content-length': String(bytes.length) } },
    )
    expect(await readOrganizationCatalogBody(response)).toEqual({
      choices: [{ ...choice, label: '界😀' }],
      available: true,
    })
  })
  it('uses fatal UTF-8, rejects invalid JSON, and cancels malformed/oversize declared bodies', async () => {
    await expect(readOrganizationCatalogBody(new Response(new Uint8Array([0xc3, 0x28])))).rejects.toThrow()
    await expect(readOrganizationCatalogBody(new Response('{'))).rejects.toThrow()
    for (const length of ['8388609', 'bad', '-1']) {
      const response = new Response('{}', { headers: { 'content-length': length } }),
        cancel = vi.spyOn(response.body!, 'cancel')
      await expect(readOrganizationCatalogBody(response)).rejects.toThrow('invalid-response')
      expect(cancel).toHaveBeenCalledOnce()
    }
  })
  it('caps streamed bytes and the arrayBuffer fallback at 8 MiB, including already aborted reads', async () => {
    const response = new Response(new Uint8Array(8 * 1024 * 1024 + 1))
    await expect(readOrganizationCatalogBody(response)).rejects.toThrow('invalid-response')
    const fallback = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new ArrayBuffer(8 * 1024 * 1024 + 1),
    }
    await expect(readOrganizationCatalogBody(fallback as Response)).rejects.toThrow('invalid-response')
    const small = { ...fallback, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(dto())).buffer }
    expect(await readOrganizationCatalogBody(small as Response)).toEqual(dto())
    const aborted = new AbortController()
    aborted.abort()
    await expect(readOrganizationCatalogBody(new Response('{}'), aborted.signal)).rejects.toThrow('cancelled')
  })
  it('cancels an unfinished reader promptly on abort', async () => {
    const cancel = vi.fn(),
      controller = new AbortController()
    const response = new Response(new ReadableStream({ cancel }))
    const work = readOrganizationCatalogBody(response, controller.signal)
    controller.abort()
    await expect(work).rejects.toThrow('cancelled')
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('on-demand catalog controller lifecycle', () => {
  it('does nothing on construction, subscription or refresh without a Settings lease', async () => {
    const f = fixture(),
      listener = vi.fn(),
      unsubscribe = f.catalog.subscribe(listener)
    await f.catalog.refresh()
    expect(f.catalog.getSnapshot()).toEqual({ status: 'idle', choices: [] })
    expect(f.fetch).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
    f.catalog.dispose()
  })
  it('shares one fetch among retained views, caches it across close, and never automatically polls', async () => {
    const f = fixture(),
      listener = vi.fn(),
      unsubscribe = f.catalog.subscribe(listener)
    const first = await ready(f),
      second = f.catalog.retain()
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
      url(),
      expect.objectContaining({ method: 'GET', credentials: 'same-origin', cache: 'no-store' }),
    )
    expect(listener).toHaveBeenCalledTimes(2)
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    first.dispose()
    first.dispose()
    second.dispose()
    const reopened = f.catalog.retain()
    expect(f.fetch).toHaveBeenCalledOnce()
    reopened.dispose()
    unsubscribe()
    f.catalog.dispose()
  })
  it('retains an available empty catalog as ready after a refresh abort, without fetching again on reopen', async () => {
    const f = fixture({ choices: [], available: true }),
      lease = await ready(f),
      gate = deferred<Response>()
    f.fetch.mockReturnValue(gate.promise)
    const work = f.catalog.refresh()
    lease.dispose()
    expect(f.catalog.getSnapshot()).toEqual({ status: 'ready', choices: [] })
    const reopened = f.catalog.retain()
    expect(f.fetch).toHaveBeenCalledTimes(2)
    gate.resolve(Response.json(dto()))
    await work
    expect(f.catalog.getSnapshot()).toEqual({ status: 'ready', choices: [] })
    reopened.dispose()
    f.catalog.dispose()
  })
  it('does not reauthorize stale choices when an unavailable catalog refresh is aborted', async () => {
    const f = fixture(),
      lease = await ready(f)
    f.fetch.mockResolvedValueOnce(
      Response.json({ choices: [], available: false, error: 'unavailable' }, { status: 503 }),
    )
    await f.catalog.refresh()
    const gate = deferred<Response>()
    f.fetch.mockReturnValue(gate.promise)
    const work = f.catalog.refresh()
    lease.dispose()
    expect(f.catalog.getSnapshot()).toEqual({ status: 'unavailable', choices: [choice], error: 'unavailable' })
    gate.resolve(Response.json(dto()))
    await work
    expect(f.catalog.getSnapshot().status).toBe('unavailable')
    f.catalog.dispose()
  })
  it('publishes fresh deeply frozen DTOs and manual refresh only while retained', async () => {
    const f = fixture(),
      lease = await ready(f),
      first = f.catalog.getSnapshot()
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.choices)).toBe(true)
    expect(Object.isFrozen(first.choices[0])).toBe(true)
    expect(() => {
      ;(first.choices[0] as { label: string }).label = 'corrupt'
    }).toThrow()
    await f.catalog.refresh()
    expect(f.catalog.getSnapshot().choices).not.toBe(first.choices)
    expect(f.catalog.getSnapshot().choices[0]).not.toBe(first.choices[0])
    expect(f.catalog.getSnapshot().choices).toEqual([choice])
    lease.dispose()
    await f.catalog.refresh()
    expect(f.fetch).toHaveBeenCalledTimes(2)
    f.catalog.dispose()
  })
  it('aborts on the last release, retains old data and fences a fetch that ignores abort', async () => {
    const f = fixture(),
      lease = await ready(f),
      gate = deferred<Response>()
    f.fetch.mockReturnValue(gate.promise)
    const work = f.catalog.refresh()
    const signal = (f.fetch.mock.calls.at(-1) as unknown as [URL, RequestInit])[1].signal!
    lease.dispose()
    expect(signal.aborted).toBe(true)
    expect(f.catalog.getSnapshot()).toEqual({ status: 'ready', choices: [choice] })
    gate.resolve(Response.json({ choices: [{ ...choice, model: 'late' }], available: true }))
    await work
    expect(f.catalog.getSnapshot().choices).toEqual([choice])
    f.catalog.dispose()
  })
  it('supersedes generations and never publishes old requests over manual refresh', async () => {
    const first = deferred<Response>(),
      second = deferred<Response>(),
      fetch = vi.fn<typeof globalThis.fetch>()
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const catalog = createOrganizationCatalogController({ url, fetch }),
      lease = catalog.retain()
    const work = catalog.refresh()
    second.resolve(Response.json(dto()))
    await work
    first.resolve(Response.json({ choices: [{ ...choice, model: 'late' }], available: true }))
    await Promise.resolve()
    await Promise.resolve()
    expect(catalog.getSnapshot().choices).toEqual([choice])
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    lease.dispose()
    catalog.dispose()
  })
  it('does not fetch while hidden, resumes an interrupted first request once, and removes its listener', async () => {
    const document = new Visibility(),
      fetch = vi.fn<typeof globalThis.fetch>(),
      first = deferred<Response>()
    const add = vi.spyOn(document, 'addEventListener'),
      remove = vi.spyOn(document, 'removeEventListener')
    document.set('hidden')
    fetch.mockReturnValueOnce(first.promise).mockResolvedValue(Response.json(dto()))
    const catalog = createOrganizationCatalogController({ url, fetch, document, pollMs: 1 }),
      lease = catalog.retain()
    expect(fetch).not.toHaveBeenCalled()
    document.set('visible')
    expect(fetch).toHaveBeenCalledOnce()
    document.set('hidden')
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    expect(catalog.getSnapshot().status).toBe('idle')
    document.set('visible')
    await waitFor(() => expect(catalog.getSnapshot().status).toBe('ready'))
    first.resolve(Response.json({ choices: [], available: true }))
    await Promise.resolve()
    await Promise.resolve()
    expect(catalog.getSnapshot().choices).toEqual([choice])
    document.set('hidden')
    document.set('visible')
    expect(fetch).toHaveBeenCalledTimes(2)
    lease.dispose()
    expect(add).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledOnce()
    catalog.dispose()
  })
  it.each([401, 403])('treats %s as unavailable, without reading private bodies or auto retry', async (status) => {
    const response = new Response('token=private', { status }),
      fetch = vi.fn(async () => response),
      json = vi.spyOn(response, 'json')
    const catalog = createOrganizationCatalogController({ url, fetch }),
      lease = catalog.retain()
    await waitFor(() => expect(catalog.getSnapshot().status).toBe('unavailable'))
    expect(catalog.getSnapshot().error).toBe('unavailable')
    expect(json).not.toHaveBeenCalled()
    lease.dispose()
    const reopen = catalog.retain()
    expect(fetch).toHaveBeenCalledOnce()
    reopen.dispose()
    catalog.dispose()
  })
  it('exposes only safe errors, refuses inconsistent HTTP success, and retains old data on metadata failure', async () => {
    const f = fixture(),
      lease = await ready(f)
    f.fetch.mockResolvedValueOnce(Response.json({ choices: [], available: false, error: 'timeout' }, { status: 503 }))
    await f.catalog.refresh()
    expect(f.catalog.getSnapshot()).toEqual({ status: 'unavailable', choices: [choice], error: 'timeout' })
    f.fetch.mockResolvedValueOnce(Response.json({ choices: [], available: false, error: 'unavailable' }))
    await f.catalog.refresh()
    expect(f.catalog.getSnapshot().error).toBe('invalid-response')
    f.fetch.mockRejectedValueOnce(new Error('credential=private'))
    await f.catalog.refresh()
    expect(f.catalog.getSnapshot()).toEqual({ status: 'failed', choices: [choice], error: 'invalid-response' })
    lease.dispose()
    f.catalog.dispose()
  })
  it('disposes with cancellation and no further subscriptions or retained requests', async () => {
    const gate = deferred<Response>(),
      fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(gate.promise)
    const catalog = createOrganizationCatalogController({ url, fetch }),
      listener = vi.fn()
    catalog.subscribe(listener)
    const lease = catalog.retain()
    catalog.dispose()
    catalog.dispose()
    lease.dispose()
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    const calls = listener.mock.calls.length
    gate.resolve(Response.json(dto()))
    await Promise.resolve()
    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(calls)
    catalog.subscribe(listener)()
    catalog.retain().dispose()
    await catalog.refresh()
    expect(fetch).toHaveBeenCalledOnce()
  })
})

function formFixture(enabled = true) {
  let snapshot: ConfigFormSnapshot<ViewConfig> = {
    status: 'ready',
    writable: true,
    revision: 7,
    base: {},
    user: {},
    value: { sessionOrganization: enabled, gwm: { enabled: false }, idleRestart: { enabled: false } },
  }
  const listeners = new Set<() => void>()
  const form: ConfigForm<ViewConfig> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
    mutate: vi.fn(async () => true),
  }
  return {
    form,
    replace(patch: Partial<ConfigFormSnapshot<ViewConfig>>) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners) listener()
    },
  }
}
const en = text.en,
  t = (key: keyof typeof en) => en[key]
/**
 * The session-organization group as the page shows it open: every group starts collapsed, so a
 * query into this group has to open it first.
 */
const region = () => {
  const section = screen.getByRole('region', { name: en.moduleSessionOrganization })
  const toggle = within(section).getByRole('button', { name: en.moduleSessionOrganization })
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle)
  return section
}
const routeSelect = () =>
  within(region()).getByRole('combobox', { name: en.organizationModelRoute }) as HTMLSelectElement
const modelButton = () =>
  within(region()).getByRole('button', { name: en.organizationModelChoice }) as HTMLButtonElement
function openModelPicker() {
  modelButton().focus()
  fireEvent.click(modelButton())
  return screen.getByRole('menu')
}
function chooseModel(label: string) {
  const menu = openModelPicker()
  fireEvent.click(within(menu).getByText(label).closest('button[role="menuitem"]')!)
}
const save = () => screen.getByRole('button', { name: en.save }) as HTMLButtonElement

describe('official unified Settings catalog wrapper, not a new runtime entry', () => {
  it('fetches only when the selected Settings section has accepted overall organization enabled', async () => {
    const f = fixture(),
      form = formFixture(false)
    const view = render(<DevKitSettingsWithCatalog catalog={f.catalog} form={form.form} t={t} />)
    expect(f.fetch).not.toHaveBeenCalled()
    act(() => form.replace({ status: 'loading', value: { sessionOrganization: true } }))
    expect(f.fetch).not.toHaveBeenCalled()
    act(() => form.replace({ status: 'ready' }))
    await waitFor(() => expect(f.catalog.getSnapshot().status).toBe('ready'))
    expect(f.fetch).toHaveBeenCalledOnce()
    view.unmount()
    f.catalog.dispose()
  })
  it('gates active=false, releases on unmount/off, and permits a read-only accepted form to browse metadata', async () => {
    const f = fixture(),
      form = formFixture()
    act(() =>
      form.replace({
        writable: false,
        value: {
          ...form.form.getSnapshot().value,
          sessionOrganizationModel: { route: 'explicit', provider: choice.provider, model: choice.model },
        },
      }),
    )
    const view = render(<DevKitSettingsWithCatalog catalog={f.catalog} form={form.form} t={t} active={false} />)
    expect(f.fetch).not.toHaveBeenCalled()
    view.rerender(<DevKitSettingsWithCatalog catalog={f.catalog} form={form.form} t={t} active />)
    await waitFor(() => expect(f.catalog.getSnapshot().status).toBe('ready'))
    expect(modelButton().textContent).toBe(choice.label)
    expect(modelButton().disabled).toBe(true)
    expect(modelButton().getAttribute('aria-invalid')).toBe('false')
    fireEvent.click(modelButton())
    expect(screen.queryByRole('menu')).toBeNull()
    act(() => form.replace({ value: { sessionOrganization: false } }))
    await f.catalog.refresh()
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(form.form.mutate).not.toHaveBeenCalled()
    view.unmount()
    f.catalog.dispose()
  })
  it.each([
    ['oFfIcIaL / sMaLl', 'display name'],
    ['@OFFICIAL/SCOPED', 'provider id'],
    ['SMALL/1', 'model id'],
  ])('injects validated choices searchable by %s (%s), saving only confirmed auxiliary leaves', async (query) => {
    const f = fixture(),
      form = formFixture()
    const view = render(<DevKitSettingsWithCatalog catalog={f.catalog} form={form.form} t={t} />)
    await waitFor(() => expect(f.catalog.getSnapshot().status).toBe('ready'))
    expect([...routeSelect().options].map((option) => option.value)).toEqual(['session', 'explicit'])
    fireEvent.change(routeSelect(), { target: { value: 'explicit' } })
    expect(modelButton().textContent).toBe(en.organizationChooseModel)
    expect(save().disabled).toBe(true)
    expect(within(region()).queryByRole('combobox', { name: en.organizationModelChoice })).toBeNull()
    expect(within(region()).queryByRole('textbox', { name: en.organizationModelChoice })).toBeNull()
    const menu = openModelPicker()
    const search = screen.getByRole('textbox', { name: en.organizationModelSearch })
    fireEvent.change(search, { target: { value: 'no matching route' } })
    expect(within(menu).getByRole('status').textContent).toBe(en.organizationModelNoMatch)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(form.form.mutate).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: query } })
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(1)
    expect(within(menu).getByRole('menuitem').textContent).toBe(`${choice.label}${choice.provider} / ${choice.model}`)
    expect(modelButton().textContent).toBe(en.organizationChooseModel)
    expect(save().disabled).toBe(true)
    expect(form.form.mutate).not.toHaveBeenCalled()
    expect(f.fetch).toHaveBeenCalledOnce()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(modelButton().textContent).toBe(choice.label)
    expect(modelButton().getAttribute('aria-invalid')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(save().disabled).toBe(false)
    expect(form.form.mutate).not.toHaveBeenCalled()
    expect(form.form.getSnapshot().value?.sessionOrganizationModel).toBeUndefined()
    expect(f.fetch).toHaveBeenCalledOnce()
    fireEvent.click(save())
    await waitFor(() =>
      expect(form.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['sessionOrganizationModel', 'route'], value: 'explicit' },
          { op: 'set', path: ['sessionOrganizationModel', 'provider'], value: choice.provider },
          { op: 'set', path: ['sessionOrganizationModel', 'model'], value: choice.model },
        ],
        7,
      ),
    )
    expect(form.form.set).not.toHaveBeenCalled()
    expect(f.fetch).toHaveBeenCalledOnce()
    view.unmount()
    f.catalog.dispose()
  })
  it('rejects a disappeared or failed catalog without replacing an invalid draft with a fake model', async () => {
    const f = fixture(),
      form = formFixture()
    const view = render(<DevKitSettingsWithCatalog catalog={f.catalog} form={form.form} t={t} />)
    await waitFor(() => expect(f.catalog.getSnapshot().status).toBe('ready'))
    fireEvent.change(routeSelect(), { target: { value: 'explicit' } })
    chooseModel(choice.label)
    expect(save().disabled).toBe(false)
    openModelPicker()
    expect(screen.getByRole('menu')).toBeTruthy()
    f.fetch.mockResolvedValueOnce(Response.json({ choices: [], available: true }))
    await act(() => f.catalog.refresh())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(modelButton().textContent).toBe(
      en.organizationUnknownChoice.replace('{value}', JSON.stringify([choice.provider, choice.model])),
    )
    expect(modelButton().getAttribute('aria-invalid')).toBe('true')
    expect(modelButton().disabled).toBe(true)
    fireEvent.click(modelButton())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(save().disabled).toBe(true)
    f.fetch.mockResolvedValueOnce(
      Response.json({ choices: [], available: false, error: 'unavailable' }, { status: 503 }),
    )
    await act(() => f.catalog.refresh())
    expect(within(region()).getByText(en.organizationCatalogUnavailable)).not.toBeNull()
    expect(form.form.mutate).not.toHaveBeenCalled()
    view.unmount()
    f.catalog.dispose()
  })
})
