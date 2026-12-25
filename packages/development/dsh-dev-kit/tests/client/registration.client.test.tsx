// @vitest-environment jsdom
/// <reference types="vite/client" />
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import * as JsxRuntime from 'react/jsx-runtime'
import * as SlotCore from '@deepseek-ai/dsh-client-ui-slots/client'
import * as Cordis from '@deepseek-ai/cordis'
import rendererBundle from '@deepseek-ai/dsh-client-ui-renderer/client?raw'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client'
import { apply, inject, __pure } from '../../src/client/index.ts'
import type { ViewConfig } from '../../src/client/settings.tsx'
import type { DevKitSettingsWithCatalogProps } from '../../src/client/organization/SettingsWithCatalog.tsx'

/** Typed public shell-service fixture, not a layout store or a second AppFrame. */
function installLayout(ctx: Context): ILayout {
  const panel = { activePanelId: null }
  const layout: ILayout = {
    panelInfo: { getSnapshot: () => panel, subscribe: () => () => undefined },
    selectPanel: vi.fn(),
    beginNavigation: () => new AbortController().signal,
    toggleSidebar: vi.fn(),
    openRightbar: vi.fn(),
    closeRightbar: vi.fn(),
  }
  ctx.provide('layout')
  ctx.set('layout', layout)
  return layout
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('registers the tree row actions once better-sidebar arrives, not only at first paint', async () => {
  const ctx = new Context(),
    registerFileAction = vi.fn((_descriptor: { id: string }) => vi.fn())
  const install = (name: string, value: unknown) => {
    ctx.provide(name)
    ctx.set(name, value)
  }
  install('locale', {
    register: () => vi.fn(),
    bind: () => (key: keyof typeof __pure.text.en) => __pure.text.en[key],
  })
  installLayout(ctx)
  install('configForms', { get: () => undefined })
  install('slots', {
    inject: (_name: string, acquire: () => () => void) => ctx.effect(acquire),
    register: () => vi.fn(),
  })
  try {
    apply(ctx)
    // Let the plugin's effects settle while the sidebar service is still absent.
    await new Promise((done) => setTimeout(done, 0))
    expect(registerFileAction).not.toHaveBeenCalled()
    install('betterSidebar', { features: ['fileActions'], registerFileAction })
    await vi.waitFor(() => expect(registerFileAction).toHaveBeenCalled())
    const ids = registerFileAction.mock.calls.map((call) => call[0].id)
    // RPX leads: it is the only row action that needs a directory to carry an RPX entry.
    expect(ids).toEqual([
      'dev-kit:tree-rpx',
      'dev-kit:tree-copy-branch',
      'dev-kit:tree-terminal',
      'dev-kit:tree-code-server',
    ])
    const rpx = registerFileAction.mock.calls.find((call) => call[0].id === 'dev-kit:tree-rpx')![0] as {
      dirs?: boolean
      when?: (row: { path: string; isDir: boolean; sessionId?: string }) => boolean
    }
    expect(rpx.dirs).toBe(true)
    // Nothing has been read yet, so no directory is offered the row.
    expect(rpx.when?.({ path: '/workspace/app', isDir: true, sessionId: 'one' })).toBe(false)
    expect(rpx.when?.({ path: '/workspace/app', isDir: false, sessionId: 'one' })).toBe(false)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('registers the original source faces and gives only owned styles, readers and slots back to Cordis', async () => {
  const ctx = new Context(),
    registrations = new Map<
      string,
      { options: Record<string, unknown>; component: React.ComponentType<Record<string, unknown>> }
    >()
  const releases: Array<ReturnType<typeof vi.fn>> = [],
    localeRelease = vi.fn(),
    localeRegister = vi.fn((_namespace: string) => localeRelease)
  // A seat can hold more than one of this plugin's entries (the composer's
  // narrow row does), so every registration is kept beside the per-name map.
  const all: Array<{ name: string; options: Record<string, unknown> }> = []
  const install = (name: string, value: unknown) => {
    ctx.provide(name)
    ctx.set(name, value)
  }
  install('locale', {
    register: localeRegister,
    bind: () => (key: keyof typeof __pure.text.en) => __pure.text.en[key],
  })
  const layout = installLayout(ctx)
  install('configForms', { get: () => undefined })
  install('slots', {
    inject: (_name: string, acquire: () => () => void) => ctx.effect(acquire),
    register(options: Record<string, unknown>, component: unknown) {
      if (typeof component !== 'function') throw new Error('Expected a component registration')
      all.push({ name: String(options.name), options })
      registrations.set(String(options.name), {
        options,
        component: component as React.ComponentType<Record<string, unknown>>,
      })
      const release = vi.fn()
      releases.push(release)
      return release
    },
  })
  const base = document.createElement('base')
  base.href = new URL('/proxy/', window.location.href).href
  document.head.append(base)
  try {
    apply(ctx)
    expect(Array.from(registrations.keys())).toEqual([
      'conversation.session.header.utilities',
      'sidebar.workspaces.session.menu.item',
      'shell.overlay',
      'conversation.composer.dock',
      'conversation.input.dock',
      'conversation.input.left',
      'conversation.chat.assistant-actions',
      'conversation.chat.user-actions',
      'conversation.input.overlay',
      'settings.section',
    ])
    expect(inject).toEqual(expect.arrayContaining(['layout', 'contextMenus']))
    expect(all.filter((entry) => entry.name === 'shell.overlay').map((entry) => entry.options.id)).toEqual([
      'dev-kit:session-directory-menu',
      'dev-kit:phone',
      'dev-kit:question-jump',
      // Draws nothing: it holds the body attribute that keeps the Host's turn rail on
      // screen below the chat view's own width threshold.
      'dev-kit:turn-rail',
      'dev-kit:handoff',
    ])
    expect(registrations.get('conversation.composer.dock')!.options).toMatchObject({
      id: 'dev-kit:directory-strip',
      order: -100,
    })
    // One line above the composer, owned by the strip. The phone affordances add no
    // row of their own: they are gestures and two floating controls.
    expect(all.filter((entry) => entry.name === 'conversation.input.dock').map((entry) => entry.options)).toMatchObject(
      [{ id: 'dev-kit:directory-strip', order: 10, locale: 'plugin.dev-kit' }],
    )
    const settings = registrations.get('settings.section')!
    expect(settings.options).toMatchObject({ id: 'dev-kit', order: 65, locale: 'plugin.dev-kit' })
    expect((settings.options.label as () => string)()).toBe('DevKit')
    // Registrant business props come from descriptor.inject; the renderer owns the namespace-bound t seat.
    const injected = (settings.options.inject as () => DevKitSettingsWithCatalogProps)()
    expect(Object.keys(injected).sort()).toEqual([
      'catalog',
      'form',
      'hasBetterSidebar',
      'legacyForm',
      'sidebarPages',
      't',
    ])
    expect(injected.catalog.getSnapshot()).toEqual({ status: 'idle', choices: [] })
    render(
      React.createElement(settings.component, { ...injected, t: ctx.locale.bind(settings.options.locale as string) }),
    )
    expect(screen.getByRole('heading', { name: 'DevKit' })).not.toBeNull()
    expect((window.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([url]) => String(url).endsWith('/models'))).toBe(
      false,
    )
    cleanup()
    // The phone affordances are one seat: Main's swipe, widened-drawer and
    // side-card-close contributions merged there, so no footer action is registered.
    expect(registrations.has('sidebar.footer.action')).toBe(false)
    await ctx.fiber.dispose()
    // Styles now come from the compiled CSS module, so nothing of ours injects a raw <style> tag.
    expect(document.head.querySelectorAll('style[data-plugin-css]').length).toBeLessThanOrEqual(1)
    expect(localeRegister.mock.calls.map(([namespace]) => namespace)).toEqual([
      // This stub exposes only register/inject, so the sidebar shell skips itself.
      'plugin.dev-kit',
      'plugin.dev-kit-classified-view',
      'plugin.dev-kit-organization',
      'plugin.dev-kit-organization-batch',
    ])
    expect(localeRelease).toHaveBeenCalledTimes(4)
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
    base.remove()
    await ctx.fiber.dispose()
  }
})

it('uses the published SlotRegistry/Core renderer for catalog inject, locale and Context-owned HTTP cancellation', async () => {
  // Load the published renderer factory with real shared modules, not its source-only shim types or fake hooks.
  let definition: { factory(require: (name: string) => unknown): { apply(ctx: Context): void } } | undefined
  new Function('window', rendererBundle)({
    document,
    __ModuleLoader__: {
      load(value: typeof definition) {
        definition = value
      },
    },
  })
  const modules: Record<string, unknown> = {
    react: React,
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOMClient,
    'react/jsx-runtime': JsxRuntime,
    '@deepseek-ai/dsh-client-ui-slots/client': SlotCore,
    '@deepseek-ai/cordis': Cordis,
  }
  if (!definition) throw new Error('Published renderer did not register a factory')
  const renderer = definition.factory((name) => {
    if (!(name in modules)) throw new Error(`Unexpected renderer shared module: ${name}`)
    return modules[name]
  })
  const ctx = new Context(),
    dictionaries = new Map<string, Record<string, string>>()
  const localeRelease = vi.fn(),
    localeRevision = { revision: 0 }
  const locale = {
    register: vi.fn((namespace: string, copy: { en: Record<string, string> }) => {
      dictionaries.set(namespace, copy.en)
      return () => {
        dictionaries.delete(namespace)
        localeRelease(namespace)
      }
    }),
    bind: (namespace: string) => (key: string) => dictionaries.get(namespace)?.[key] ?? key,
    getSnapshot: () => localeRevision,
    subscribe: () => () => undefined,
  }
  let snapshot: ConfigFormSnapshot<ViewConfig> = {
    status: 'ready',
    writable: true,
    revision: 1,
    base: {},
    user: {},
    value: {
      sessionOrganization: false,
      directoryMenu: false,
      quickCommands: false,
      modelFavorites: false,
      gwm: { enabled: false },
      idleRestart: { enabled: false },
    },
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
  ctx.provide('locale')
  ctx.set('locale', locale)
  installLayout(ctx)
  ctx.provide('configForms')
  ctx.set('configForms', { get: (name: string) => (name === 'dev-kit' ? form : undefined) })
  ctx.provide('contextMenus')
  // The published service registers contributions and hands back their disposer.
  const menuRegister = vi.fn((_contribution: unknown) => () => undefined)
  ctx.set('contextMenus', {
    active: { getSnapshot: () => null, subscribe: () => () => undefined },
    register: menuRegister,
    open: vi.fn(),
    close: vi.fn(),
  })
  renderer.apply(ctx)
  const slots: SlotRegistry = ctx.slots
  slots.installLocale(locale)
  // The real root renderer always establishes session-maybe, even for a root-only Settings entry.
  const absent = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
  const absentSource = { getSnapshot: () => absent, subscribe: () => () => undefined }
  slots.installScope('session', { current: absentSource, bindingSource: () => absentSource })
  // Only the existing Settings seat is declared/rendered; unrelated declarations stay absent.
  slots.register({ name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } } }, (props) =>
    props.renderSlot('settings.section', { close: () => undefined }),
  )
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>((done) => {
    resolve = done
  })
  const fetch = vi.fn<typeof globalThis.fetch>((input) =>
    String(input).endsWith('/models') ? pending : Promise.resolve(Response.json({})),
  )
  vi.stubGlobal('fetch', fetch)
  const added = vi.spyOn(document, 'addEventListener'),
    removed = vi.spyOn(document, 'removeEventListener')
  try {
    apply(ctx)
    const entry = slots.entriesOfSlot('settings.section')[0]!
    expect(entry.locale).toBe('plugin.dev-kit')
    const injected = entry.inject!() as unknown as DevKitSettingsWithCatalogProps
    expect(Object.keys(injected).sort()).toEqual([
      'catalog',
      'form',
      'hasBetterSidebar',
      'legacyForm',
      'sidebarPages',
      't',
    ])
    expect(injected.form).toBe(form)
    render(slots.renderSlot('root', {}))
    expect(screen.getByRole('heading', { name: dictionaries.get('plugin.dev-kit')!.settingsTitle! })).not.toBeNull()
    expect(fetch.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(0)
    expect(injected.catalog.getSnapshot()).toEqual({ status: 'idle', choices: [] })
    await act(() => {
      snapshot = { ...snapshot, value: { ...snapshot.value, sessionOrganization: true } }
      for (const listener of Array.from(listeners)) listener()
    })
    await waitFor(() => expect(fetch.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(1))
    const [input, request] = fetch.mock.calls.find(([target]) => String(target).endsWith('/models'))!
    expect(new URL(String(input)).origin).toBe(window.location.origin)
    expect(request).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' })
    const visibility = added.mock.calls.find(([name]) => name === 'visibilitychange')![1]
    expect(request!.signal!.aborted).toBe(false)
    // The manual move and the classifier preview are two independent Session menu entries:
    // the first names a destination, the second asks the classifier for one.
    expect(menuRegister.mock.calls.map(([contribution]) => (contribution as { readonly id: string }).id)).toEqual(
      expect.arrayContaining(['dev-kit:move-to-category', 'dev-kit:reclassify']),
    )
    // Keep an owned lease while unmounting the shell so scope teardown cannot rerender a disposed framework.
    // The HTTP request stays live after UI release; Context disposal, not UI unmount, must abort it.
    const retained = injected.catalog.retain()
    cleanup()
    expect(request!.signal!.aborted).toBe(false)
    await act(() => ctx.fiber.dispose())
    expect(request!.signal!.aborted).toBe(true)
    retained.dispose()
    expect(removed).toHaveBeenCalledWith('visibilitychange', visibility)
    expect(locale.register.mock.calls.map(([namespace]) => namespace)).toEqual([
      'plugin.dev-kit.sidebar-shell',
      'plugin.dev-kit',
      'plugin.dev-kit-classified-view',
      'plugin.dev-kit-organization',
      'plugin.dev-kit-organization-batch',
      'plugin.dev-kit-blank-category',
    ])
    for (const [namespace] of locale.register.mock.calls)
      expect(localeRelease.mock.calls.filter(([released]) => released === namespace)).toHaveLength(1)
    expect(form.mutate).not.toHaveBeenCalled()
    cleanup()
    const stopped = injected.catalog.getSnapshot()
    await act(async () => {
      resolve(Response.json({ choices: [{ provider: 'p', model: 'late', label: 'Late' }], available: true }))
      await Promise.resolve()
    })
    expect(injected.catalog.getSnapshot()).toBe(stopped)
    await injected.catalog.refresh()
    expect(fetch.mock.calls.filter(([target]) => String(target).endsWith('/models'))).toHaveLength(1)
  } finally {
    resolve(Response.json({ choices: [], available: true }))
    cleanup()
    await ctx.fiber.dispose()
  }
})
