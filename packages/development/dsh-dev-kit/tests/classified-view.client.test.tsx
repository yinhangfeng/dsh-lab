// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { SlotCore, type PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarWorkspaceViewInjected } from '../src/client/sidebar-shell/index.ts'
import { BatchPanel } from '../src/client/organization/BatchPanel.tsx'
import { CompletionButton } from '../src/client/organization/CompletionButton.tsx'
import { BlankCategoryEntry } from '../src/client/organization/BlankCategoryEntry.tsx'
import { BLANK_CATEGORY_NS } from '../src/client/organization/blank-category-locale.ts'
import type { TaskStateController } from '../src/client/organization/task-state-controller.ts'
import { ORGANIZATION_BATCH_COPY, ORGANIZATION_BATCH_NS } from '../src/client/organization/batch-locale.ts'
import type { OrganizationBatchController } from '../src/client/organization/batch-controller.ts'
import * as batchControllers from '../src/client/organization/batch-controller.ts'
import * as organizationControllers from '../src/client/organization/controller.ts'
import * as presetControllers from '../src/client/organization/presets-controller.ts'
import * as taskStateControllers from '../src/client/organization/task-state-controller.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ViewConfig } from '../src/client/settings.tsx'
import { NS as MAIN_NS, text as MAIN_COPY } from '../src/client/locale.ts'
import { AttentionBody, OrganizationBody, OrganizationSecondary } from '../src/client/organization/OrganizationView.tsx'
import {
  ORGANIZATION_SECONDARY as SECONDARY,
  ORGANIZATION_SECONDARY_DEFAULT,
  ORGANIZATION_TOOLBAR as TOOLBAR,
  ORGANIZATION_TOOLBAR_DEFAULT,
} from '../src/client/organization/contracts.ts'
import { ORGANIZATION_NS } from '../src/client/organization/locale.ts'
import {
  ATTENTION_VIEW_ID as ATTENTION_ID,
  CLASSIFIED_VIEW_BODY as BODY,
  CLASSIFIED_VIEW_COPY as COPY,
  CLASSIFIED_VIEW_ID as ID,
  CLASSIFIED_VIEW_NS as NS,
  CLASSIFIED_VIEW_TAB as TAB,
  ClassifiedViewEmpty,
  ClassifiedViewTab,
  registerClassifiedView,
  type ClassifiedViewConfig,
  type ClassifiedViewEmptyProps,
} from '../src/client/classified-view.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type Dispose = () => void
const INPUT_LEFT = 'conversation.input.left' as const
const INPUT_DOCK = 'conversation.input.dock' as const
const HERO_FRAME = 'conversation.hero.frame' as const
type ViewSlot =
  | typeof TAB
  | typeof BODY
  | typeof SECONDARY
  | typeof TOOLBAR
  | typeof INPUT_LEFT
  | typeof INPUT_DOCK
  | typeof HERO_FRAME
interface Descriptor {
  name: ViewSlot
  id?: string
  key?: string
  order?: number
  label?: () => string
  locale?: string
  children?: Partial<Record<typeof SECONDARY | typeof TOOLBAR, { kind: 'list'; scope: 'root' }>>
  inject?: () => unknown
}
interface Entry {
  descriptor: Descriptor
  component: unknown
}

function snapshot<T>(value: T | undefined, status: ConfigFormSnapshot<T>['status'] = 'ready'): ConfigFormSnapshot<T> {
  return { status, value, writable: true, base: undefined, user: undefined, revision: 1 }
}

function createForm<T extends ClassifiedViewConfig>(initial: ConfigFormSnapshot<T>) {
  let current = initial
  const listeners = new Set<() => void>()
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener)
    return vi.fn(() => {
      listeners.delete(listener)
    })
  })
  const form: ConfigForm<T> = {
    getSnapshot: () => current,
    subscribe,
    mutate: vi.fn(async () => true),
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
  }
  return {
    form,
    listeners,
    subscribe,
    publish(next: ConfigFormSnapshot<T>) {
      current = next
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

/** Synchronous Cordis/slot contract harness; it is not a real browser Loader or adapter. */
function harness(declarations: readonly ViewSlot[] = [TAB, BODY], core?: SlotCore) {
  const effects: Dispose[] = []
  const events = new Map<string, Set<() => void>>()
  const declared = new Set(declarations)
  const entries = new Map<string, Entry>()
  const entryKey = (descriptor: Descriptor): string =>
    descriptor.id === ATTENTION_ID || descriptor.key === ATTENTION_ID
      ? `${descriptor.name}:${ATTENTION_ID}`
      : descriptor.name
  const history: Entry[] = []
  const dictionaries = new Map<string, Record<'zh' | 'en', Record<string, string>>>([[MAIN_NS, MAIN_COPY]])
  const waits = new Map<ViewSlot, Set<{ activate: () => void; deactivate: () => void; dispose: Dispose }>>()
  let language: 'en' | 'zh' = 'en'
  let failRegister: ViewSlot | undefined
  let failRegisterId: string | undefined
  const localeRelease = vi.fn()
  const ctx = {
    on(name: string, listener: () => void) {
      const listeners = events.get(name) ?? new Set<() => void>()
      events.set(name, listeners)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    contextMenus: {
      active: { getSnapshot: () => null },
      opener: { getSnapshot: () => null },
      // The published service registers contributions and hands back their disposer.
      register: vi.fn(() => () => undefined),
      close: vi.fn(),
    },
    // Drain iterable effects transactionally and release their yielded resources in reverse order.
    effect(execute: () => Dispose | Iterable<Dispose>) {
      const resources: Dispose[] = []
      let stopped = false
      const dispose = (): void => {
        if (stopped) return
        stopped = true
        for (const release of resources.splice(0).reverse()) release()
      }
      try {
        const result = execute()
        if (typeof result === 'function') resources.push(result)
        else for (const release of result) resources.push(release)
      } catch (error) {
        dispose()
        throw error
      }
      effects.push(dispose)
      return dispose
    },
    locale: {
      register(namespace: string, copy: Record<'zh' | 'en', Record<string, string>>) {
        dictionaries.set(namespace, copy)
        return () => {
          localeRelease(namespace)
          dictionaries.delete(namespace)
        }
      },
      bind:
        (namespace: string) =>
        (key: string): string =>
          dictionaries.get(namespace)?.[language][key] ?? key,
    },
    slots: {
      inject(name: ViewSlot, install: () => Dispose): Dispose {
        const group = waits.get(name) ?? new Set()
        waits.set(name, group)
        let active: Dispose | undefined
        let stopped = false
        const wait = {
          activate() {
            if (!stopped && active === undefined) active = install()
          },
          deactivate() {
            const release = active
            active = undefined
            release?.()
          },
          dispose() {
            if (stopped) return
            stopped = true
            group.delete(wait)
            wait.deactivate()
          },
        }
        group.add(wait)
        try {
          if (declared.has(name)) wait.activate()
        } catch (error) {
          wait.dispose()
          throw error
        }
        return wait.dispose
      },
      register(descriptor: Descriptor, component: Entry['component']): Dispose {
        if (!declared.has(descriptor.name)) throw new Error('slot is not declared')
        if (
          failRegister === descriptor.name &&
          (failRegisterId === undefined || failRegisterId === (descriptor.key ?? descriptor.id))
        )
          throw new Error('registration refused')
        const key = entryKey(descriptor)
        if (entries.has(key)) throw new Error('duplicate registration')
        // Delegate metadata validation/child declaration ownership to the real
        // rc.5 SlotCore when requested; this test-only boundary is type-erased.
        const releaseCore =
          core && (core.register.bind(core) as (options: Descriptor, value: unknown) => Dispose)(descriptor, component)
        const entry = { descriptor, component }
        entries.set(key, entry)
        history.push(entry)
        const children = Object.keys(descriptor.children ?? {}) as ViewSlot[]
        for (const child of children) declared.add(child)
        return () => {
          if (entries.get(key) !== entry) return
          releaseCore?.()
          entries.delete(key)
          for (const child of children) {
            declared.delete(child)
            entries.delete(child)
          }
        }
      },
    },
  }
  return {
    ctx: ctx as unknown as Context,
    entries,
    history,
    dictionaries,
    emit: (event: string) => {
      for (const listener of Array.from(events.get(event) ?? [])) listener()
    },
    eventListeners: (event: string) => events.get(event)?.size ?? 0,
    localeRelease,
    waitCount: () => [...waits.values()].reduce((total, group) => total + group.size, 0),
    failRegistrationAt(name: ViewSlot | undefined, id?: string) {
      failRegister = name
      failRegisterId = id
    },
    declare(name: ViewSlot) {
      declared.add(name)
      for (const wait of Array.from(waits.get(name) ?? [])) wait.activate()
    },
    undeclare(name: ViewSlot) {
      declared.delete(name)
      for (const wait of Array.from(waits.get(name) ?? [])) wait.deactivate()
    },
    language(next: 'en' | 'zh') {
      language = next
    },
    t: ctx.locale.bind(NS),
    unload() {
      for (const dispose of effects.splice(0).reverse()) dispose()
    },
  }
}

type SessionSearchResult = { ids: readonly string[]; hasMore: boolean; available: boolean; limit: number }
type SessionSearchCall = (query: string, signal: AbortSignal, archived: string) => Promise<SessionSearchResult>

/** Register the classified view against a Sessions runtime and return its content-search binding. */
function wireSessionRuntime(mount: ReturnType<typeof harness>, sessions: Record<string, unknown>): SessionSearchCall {
  const noop = vi.fn(async () => undefined)
  Object.assign(mount.ctx as unknown as Record<string, unknown>, {
    get: (name: string) => (name === 'sessions' ? sessions : undefined),
    uiWorkspace: { archiveSession: noop, unarchiveSession: noop, pinSession: noop, unpinSession: noop },
  })
  const host = createForm(snapshot({ sessionOrganization: true }))
  registerClassifiedView(mount.ctx, host.form)
  const body = mount.entries.get(BODY)!.descriptor.inject!() as Record<string, unknown>
  return body.onSearchSessions as SessionSearchCall
}

describe('classified view registration lifetime', () => {
  it('repulls presets and Host task states on reset and unregisters both listeners with their owner', () => {
    const makePresets = presetControllers.createOrganizationPresetsController
    const invalidate = vi.fn()
    vi.spyOn(presetControllers, 'createOrganizationPresetsController').mockImplementation((options) => ({
      ...makePresets(options),
      invalidate,
    }))
    const makeStates = taskStateControllers.createTaskStateController
    const refresh = vi.fn()
    vi.spyOn(taskStateControllers, 'createTaskStateController').mockImplementation((options) => ({
      ...makeStates(options),
      refresh,
    }))
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    const dispose = registerClassifiedView(mount.ctx, host.form)
    expect(mount.eventListeners('connection/reset')).toBe(3)
    mount.emit('connection/reset')
    expect(invalidate).toHaveBeenCalledOnce()
    // A new connection generation is the moment a client can no longer trust its copy of
    // the Host-owned markers; waiting for the five-second poll leaves them stale while the
    // Session list has already resynced.
    expect(refresh).toHaveBeenCalledOnce()
    dispose()
    expect(mount.eventListeners('connection/reset')).toBe(0)
    mount.emit('connection/reset')
    expect(invalidate).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
    mount.unload()
  })

  it('shares the sidebar acknowledgement controller with a conditionally rendered composer-left action', async () => {
    const mount = harness([TAB, BODY, INPUT_LEFT])
    const state = createForm(snapshot<ClassifiedViewConfig>({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, state.form)
    const footer = mount.entries.get(INPUT_LEFT)!
    const body = mount.entries.get(BODY)!
    const footerState = footer.descriptor.inject!() as { states: TaskStateController }
    const bodyState = body.descriptor.inject!() as { states: TaskStateController }
    expect(footer.component).toBe(CompletionButton)
    expect(footer.descriptor).toMatchObject({
      name: INPUT_LEFT,
      id: 'dev-kit:mark-session-done',
      order: 30,
      locale: ORGANIZATION_NS,
    })
    expect(footerState.states).toBe(bodyState.states)
    expect(mount.entries.size).toBe(7)
    state.publish(snapshot({ sessionOrganization: false }))
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    expect(await footerState.states.acknowledge('a')).toBe(false)
    mount.unload()
  })

  it('shares the organization and preset controllers with the blank-session accessory and unregisters it on off', () => {
    const mount = harness([TAB, BODY, INPUT_DOCK, HERO_FRAME])
    const host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const entry = mount.entries.get(INPUT_DOCK)!
    expect(entry.component).toBe(BlankCategoryEntry)
    expect(mount.entries.get(HERO_FRAME)?.descriptor).toMatchObject({ id: 'dev-kit:blank-category-scope', order: 20 })
    expect(entry.descriptor).toMatchObject({ id: 'dev-kit:blank-category', order: 20, locale: BLANK_CATEGORY_NS })
    const accessory = entry.descriptor.inject!() as { controller: unknown; presets: unknown }
    const body = mount.entries.get(BODY)!.descriptor.inject!() as { controller: unknown; presets: unknown }
    expect(accessory.controller).toBe(body.controller)
    expect(accessory.presets).toBe(body.presets)
    host.publish(snapshot({ sessionOrganization: false }))
    expect(mount.entries.has(INPUT_DOCK)).toBe(false)
    expect(mount.dictionaries.has(BLANK_CATEGORY_NS)).toBe(false)
    mount.unload()
  })

  it('owns and withdraws the pending composer-left declaration along with classification', () => {
    const mount = harness([TAB, BODY])
    const state = createForm(snapshot<ClassifiedViewConfig>({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, state.form)
    expect(mount.entries.has(INPUT_LEFT)).toBe(false)
    expect(mount.waitCount()).toBe(6)
    mount.declare(INPUT_LEFT)
    expect(mount.entries.get(INPUT_LEFT)?.component).toBe(CompletionButton)
    state.publish(snapshot({ sessionOrganization: false }))
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    mount.declare(INPUT_LEFT)
    expect(mount.entries.size).toBe(0)
    mount.unload()
  })

  it('fails closed without a form and for omitted, false, loading or unavailable accepted values', () => {
    const absent = harness()
    registerClassifiedView(absent.ctx, undefined)
    expect(absent.entries.size).toBe(0)
    expect(absent.waitCount()).toBe(0)
    absent.unload()
    for (const initial of [
      snapshot<ClassifiedViewConfig>(undefined),
      snapshot<ClassifiedViewConfig>({}),
      snapshot<ClassifiedViewConfig>({ sessionOrganization: false }),
      snapshot<ClassifiedViewConfig>({ sessionOrganization: true }, 'loading'),
      snapshot<ClassifiedViewConfig>({ sessionOrganization: true }, 'unavailable'),
    ]) {
      const mount = harness()
      const host = createForm(initial)
      registerClassifiedView(mount.ctx, host.form)
      expect(mount.entries.size).toBe(0)
      expect(mount.waitCount()).toBe(0)
      mount.unload()
      expect(host.listeners.size).toBe(0)
    }
  })

  it('registers independent attention and classified tabs/bodies under the same accepted ConfigForm', () => {
    const mount = harness()
    const host = createForm<ViewConfig>(snapshot({ sessionOrganization: true, directoryMenu: false }))
    registerClassifiedView(mount.ctx, host.form)
    expect(mount.entries.size).toBe(6)
    expect(mount.entries.get(TAB)?.descriptor).toMatchObject({ name: TAB, id: ID, order: 100, locale: NS })
    expect(mount.entries.get(TAB)?.descriptor.label?.()).toBe(COPY.en.tab)
    expect(mount.entries.get(BODY)?.descriptor).toMatchObject({
      name: BODY,
      key: ID,
      locale: ORGANIZATION_NS,
      children: { [SECONDARY]: { kind: 'list', scope: 'root' }, [TOOLBAR]: { kind: 'list', scope: 'root' } },
      inject: expect.any(Function),
    })
    expect(mount.entries.get(SECONDARY)?.descriptor).toMatchObject({
      name: SECONDARY,
      id: ORGANIZATION_SECONDARY_DEFAULT,
      locale: ORGANIZATION_NS,
    })
    expect(mount.entries.get(SECONDARY)?.component).toBe(OrganizationSecondary)
    expect(mount.entries.get(TOOLBAR)?.descriptor).toMatchObject({
      name: TOOLBAR,
      id: ORGANIZATION_TOOLBAR_DEFAULT,
      locale: ORGANIZATION_BATCH_NS,
    })
    expect(mount.entries.get(TOOLBAR)?.component).toBe(BatchPanel)
    const toolbar = mount.entries.get(TOOLBAR)?.descriptor.inject?.() as {
      controller: OrganizationBatchController
      catalog: import('../src/client/organization/catalog-controller.ts').OrganizationCatalogController
    }
    expect(Object.keys(toolbar)).toEqual(['controller', 'catalog'])
    expect(toolbar.catalog.getSnapshot()).toEqual({ status: 'idle', choices: [] })
    expect(mount.dictionaries.get(ORGANIZATION_BATCH_NS)).toBe(ORGANIZATION_BATCH_COPY)
    expect(mount.entries.get(TAB)?.component).toBe(ClassifiedViewTab)
    expect(mount.entries.get(BODY)?.component).toBe(OrganizationBody)
    const attentionTab = mount.entries.get(`${TAB}:${ATTENTION_ID}`)!
    const attentionBody = mount.entries.get(`${BODY}:${ATTENTION_ID}`)!
    expect(attentionTab.descriptor).toMatchObject({ name: TAB, id: ATTENTION_ID, order: 50, locale: NS })
    expect(attentionTab.descriptor.label?.()).toBe('Needs attention')
    expect(attentionBody.descriptor).toMatchObject({ name: BODY, key: ATTENTION_ID, locale: ORGANIZATION_NS })
    expect(attentionBody.descriptor.children).toBeUndefined()
    expect(attentionBody.component).toBe(AttentionBody)
    expect(mount.history.filter(({ descriptor }) => descriptor.children)).toHaveLength(1)
    const classified = mount.entries.get(BODY)!.descriptor.inject!() as Record<string, unknown>
    const attention = attentionBody.descriptor.inject!() as Record<string, unknown>
    for (const field of ['controller', 'states', 'presets']) expect(attention[field]).toBe(classified[field])
    expect(attention).not.toHaveProperty('presentation')
    expect(attention).not.toHaveProperty('searchRequest')
    expect(host.form.mutate).not.toHaveBeenCalled()
    expect(host.form.set).not.toHaveBeenCalled()
    expect(host.form.unset).not.toHaveBeenCalled()
    mount.unload()
  })

  it('keeps registration and component identities stable across repeated ready snapshots and duplicate calls', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    const dispose = registerClassifiedView(mount.ctx, host.form)
    expect(registerClassifiedView(mount.ctx, host.form)).toBe(dispose)
    host.publish(snapshot({ sessionOrganization: true }))
    host.publish(snapshot({ sessionOrganization: true }))
    expect(mount.history).toHaveLength(6)
    expect(mount.waitCount()).toBe(6)
    expect(host.subscribe).toHaveBeenCalledTimes(1)
    dispose()
    dispose()
    mount.unload()
    expect(mount.localeRelease).toHaveBeenCalledTimes(4)
    expect(host.listeners.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    expect(mount.entries.size).toBe(0)
  })

  it('really unregisters both seats on disable or unavailable, then re-enables the same stable components', () => {
    const mount = harness()
    const host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    host.publish(snapshot({ sessionOrganization: false }))
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    host.publish(snapshot({ sessionOrganization: true }))
    expect(mount.entries.size).toBe(6)
    expect(mount.entries.get(BODY)?.component).toBe(OrganizationBody)
    expect(mount.entries.get(TAB)?.component).toBe(ClassifiedViewTab)
    host.publish(snapshot({ sessionOrganization: true }, 'unavailable'))
    expect(mount.entries.size).toBe(0)
    host.publish(snapshot({ sessionOrganization: true }, 'loading'))
    expect(mount.entries.size).toBe(0)
    host.publish(snapshot({ sessionOrganization: true }))
    expect(mount.entries.size).toBe(6)
    mount.unload()
  })

  it('unsubscribes on Context unload, fences a saved listener and supports a later registration lifetime', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    const first = registerClassifiedView(mount.ctx, host.form)
    const staleListener = [...host.listeners][0]!
    mount.unload()
    staleListener()
    first()
    expect(host.listeners.size).toBe(0)
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    const second = registerClassifiedView(mount.ctx, host.form)
    expect(second).not.toBe(first)
    expect(mount.entries.size).toBe(6)
    second()
    expect(mount.entries.size).toBe(0)
  })

  it('releases an old form when the caller replaces it and does not let its disposer delete the new lifetime', () => {
    const mount = harness()
    const oldHost = createForm(snapshot({ sessionOrganization: true }))
    const nextHost = createForm(snapshot({ sessionOrganization: true }))
    const oldDispose = registerClassifiedView(mount.ctx, oldHost.form)
    const nextDispose = registerClassifiedView(mount.ctx, nextHost.form)
    expect(oldHost.listeners.size).toBe(0)
    expect(nextHost.listeners.size).toBe(1)
    oldDispose()
    expect(registerClassifiedView(mount.ctx, nextHost.form)).toBe(nextDispose)
    expect(mount.entries.size).toBe(6)
    mount.unload()
  })

  it('waits for declarations in either order and re-registers when the adapter declaration returns', () => {
    for (const order of [
      [TAB, BODY],
      [BODY, TAB],
    ] as const) {
      const mount = harness([])
      const host = createForm(snapshot({ sessionOrganization: true }))
      registerClassifiedView(mount.ctx, host.form)
      expect(mount.waitCount()).toBe(6)
      expect(mount.entries.size).toBe(0)
      mount.declare(order[0])
      expect(mount.entries.size).toBe(order[0] === BODY ? 4 : 2)
      expect(mount.entries.has(SECONDARY)).toBe(order[0] === BODY)
      expect(mount.entries.has(TOOLBAR)).toBe(order[0] === BODY)
      mount.declare(order[1])
      expect(mount.entries.size).toBe(6)
      mount.undeclare(BODY)
      expect(mount.entries.has(BODY)).toBe(false)
      expect(mount.entries.has(`${BODY}:${ATTENTION_ID}`)).toBe(false)
      expect(mount.entries.has(SECONDARY)).toBe(false)
      expect(mount.entries.has(TOOLBAR)).toBe(false)
      mount.declare(BODY)
      expect(mount.entries.get(BODY)?.component).toBe(OrganizationBody)
      mount.unload()
      expect(mount.waitCount()).toBe(0)
    }
  })

  it('cancels not-yet-declared waits when disabled or disposed without resurrecting a tab later', () => {
    for (const action of ['disable', 'dispose'] as const) {
      const mount = harness([])
      const host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
      const dispose = registerClassifiedView(mount.ctx, host.form)
      if (action === 'disable') host.publish(snapshot({ sessionOrganization: false }))
      else dispose()
      expect(mount.waitCount()).toBe(0)
      mount.declare(TAB)
      mount.declare(BODY)
      expect(mount.entries.size).toBe(0)
      mount.unload()
    }
  })

  it('releases registrations, the subscription and dictionary through a real Cordis Context effect', async () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    const ctx = new Context()
    ctx.provide('slots')
    ctx.set('slots', mount.ctx.slots)
    ctx.provide('locale')
    ctx.set('locale', mount.ctx.locale)
    ctx.provide('contextMenus')
    ctx.set('contextMenus', mount.ctx.contextMenus)
    try {
      const dispose = registerClassifiedView(ctx, host.form)
      expect(mount.entries.size).toBe(6)
      await ctx.fiber.dispose()
      expect(mount.entries.size).toBe(0)
      expect(mount.waitCount()).toBe(0)
      expect(host.listeners.size).toBe(0)
      expect(mount.dictionaries.has(NS)).toBe(false)
      expect(mount.dictionaries.has(ORGANIZATION_NS)).toBe(false)
      expect(mount.dictionaries.has(ORGANIZATION_BATCH_NS)).toBe(false)
      dispose()
      expect(mount.localeRelease).toHaveBeenCalledTimes(4)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rolls the pair, subscription and dictionary back when initial second-seat registration fails', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    mount.failRegistrationAt(TAB)
    expect(() => registerClassifiedView(mount.ctx, host.form)).toThrow('registration refused')
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    expect(host.listeners.size).toBe(0)
    expect(mount.dictionaries.has(NS)).toBe(false)
    expect(mount.dictionaries.has(ORGANIZATION_NS)).toBe(false)
    expect(mount.dictionaries.has(ORGANIZATION_BATCH_NS)).toBe(false)
    mount.failRegistrationAt(undefined)
    const dispose = registerClassifiedView(mount.ctx, host.form)
    expect(mount.entries.size).toBe(6)
    dispose()
  })

  it('rolls the sibling back on a delayed declaration failure and allows an explicit off/on retry', () => {
    const mount = harness([BODY])
    const host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    expect(mount.entries.has(BODY)).toBe(true)
    mount.failRegistrationAt(TAB)
    expect(() => mount.declare(TAB)).toThrow('registration refused')
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    mount.failRegistrationAt(undefined)
    host.publish(snapshot({ sessionOrganization: false }))
    host.publish(snapshot({ sessionOrganization: true }))
    expect(mount.entries.size).toBe(6)
    mount.unload()
  })

  it('wires row actions and content search on a 0.4 sessions runtime without the removed search method', async () => {
    const mount = harness()
    const using = vi.fn()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'matches' as const, items: [{ sessionId: 'a' }, { sessionId: 'b' }] }
        yield { type: 'done' as const, hasMore: true, available: true, complete: true }
      })(),
    )
    const sessions = { using, searchResultLimit: 20, searchStream }
    expect('search' in sessions).toBe(false)
    const archiveSession = vi.fn(async () => undefined)
    const unarchiveSession = vi.fn(async () => undefined)
    const pinSession = vi.fn(async () => undefined)
    const unpinSession = vi.fn(async () => undefined)
    Object.assign(mount.ctx as unknown as Record<string, unknown>, {
      get: (name: string) => (name === 'sessions' ? sessions : undefined),
      uiWorkspace: { archiveSession, unarchiveSession, pinSession, unpinSession },
    })
    const host = createForm(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const body = mount.entries.get(BODY)!.descriptor.inject!() as Record<string, unknown> & {
      hooks: { contextMenuOpener: unknown }
    }
    expect(body.hooks.contextMenuOpener).toBe(mount.ctx.contextMenus.opener)
    expect(typeof body.onRenameSession).toBe('function')
    expect(typeof body.onArchiveSession).toBe('function')
    expect(typeof body.onStopAndArchiveSession).toBe('function')
    expect(typeof body.onUnarchiveSession).toBe('function')
    expect(typeof body.onPinSession).toBe('function')
    expect(typeof body.onUnpinSession).toBe('function')
    expect(typeof body.onSearchSessions).toBe('function')
    await expect((body.onArchiveSession as (id: string) => Promise<string>)('a')).resolves.toBe('archived')
    expect(archiveSession).toHaveBeenCalledWith('a')
    const signal = new AbortController().signal
    await expect(
      (
        body.onSearchSessions as (
          query: string,
          signal: AbortSignal,
          archived: string,
        ) => Promise<{ ids: readonly string[]; hasMore: boolean; available: boolean; limit: number }>
      )('needle', signal, 'only'),
    ).resolves.toEqual({ ids: ['a', 'b'], hasMore: true, available: true, limit: 20 })
    expect(searchStream).toHaveBeenCalledWith({ query: 'needle', archived: 'only' }, signal)
    mount.unload()
  })

  it('merges multiple streamed match batches and deduplicates session ids', async () => {
    const mount = harness()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'matches' as const, items: [{ sessionId: 'a' }, { sessionId: 'b' }] }
        yield { type: 'matches' as const, items: [{ sessionId: 'b' }, { sessionId: 'c' }] }
        yield { type: 'done' as const, hasMore: false, available: true, complete: true }
      })(),
    )
    const searchSessions = wireSessionRuntime(mount, { using: vi.fn(), searchResultLimit: 20, searchStream })
    await expect(searchSessions('needle', new AbortController().signal, 'only')).resolves.toEqual({
      ids: ['a', 'b', 'c'],
      hasMore: false,
      available: true,
      limit: 20,
    })
    mount.unload()
  })

  it('reports an unavailable index from the done frame', async () => {
    const mount = harness()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'done' as const, hasMore: false, available: false, complete: true }
      })(),
    )
    const searchSessions = wireSessionRuntime(mount, { using: vi.fn(), searchResultLimit: 20, searchStream })
    await expect(searchSessions('needle', new AbortController().signal, 'only')).resolves.toEqual({
      ids: [],
      hasMore: false,
      available: false,
      limit: 20,
    })
    mount.unload()
  })

  it('suppresses the more-results hint for an empty window and a missing search result limit', async () => {
    const emptyMount = harness()
    const emptyStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'done' as const, hasMore: true, available: true, complete: true }
      })(),
    )
    const emptySearch = wireSessionRuntime(emptyMount, {
      using: vi.fn(),
      searchResultLimit: 20,
      searchStream: emptyStream,
    })
    await expect(emptySearch('needle', new AbortController().signal, 'only')).resolves.toEqual({
      ids: [],
      hasMore: false,
      available: true,
      limit: 20,
    })
    emptyMount.unload()

    const mount = harness()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'matches' as const, items: [{ sessionId: 'a' }] }
        yield { type: 'done' as const, hasMore: true, available: true, complete: true }
      })(),
    )
    const searchSessions = wireSessionRuntime(mount, { using: vi.fn(), searchStream })
    await expect(searchSessions('needle', new AbortController().signal, 'only')).resolves.toEqual({
      ids: ['a'],
      hasMore: false,
      available: true,
      limit: 0,
    })
    mount.unload()
  })

  it('rejects a stream that ends without a done frame', async () => {
    const mount = harness()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'matches' as const, items: [{ sessionId: 'a' }] }
      })(),
    )
    const searchSessions = wireSessionRuntime(mount, { using: vi.fn(), searchResultLimit: 20, searchStream })
    await expect(searchSessions('needle', new AbortController().signal, 'only')).rejects.toThrow(
      'Session content search ended without a completion frame',
    )
    mount.unload()
  })

  it('propagates a mid-stream search failure', async () => {
    const mount = harness()
    const searchStream = vi.fn((_request: unknown, _signal: AbortSignal) =>
      (async function* () {
        yield { type: 'matches' as const, items: [{ sessionId: 'a' }] }
        throw new Error('search exploded')
      })(),
    )
    const searchSessions = wireSessionRuntime(mount, { using: vi.fn(), searchResultLimit: 20, searchStream })
    await expect(searchSessions('needle', new AbortController().signal, 'only')).rejects.toThrow('search exploded')
    mount.unload()
  })

  it('keeps archive and pin callbacks even when the sessions service is absent', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const body = mount.entries.get(BODY)!.descriptor.inject!() as Record<string, unknown>
    expect(typeof body.onArchiveSession).toBe('function')
    expect(typeof body.onPinSession).toBe('function')
    expect(body.onRenameSession).toBeUndefined()
    expect(body.onSearchSessions).toBeUndefined()
    mount.unload()
  })
})

describe('organization toolbar ownership transaction', () => {
  it('wraps attention without borrowing or rendering the classified entry’s child seats', () => {
    const props = { wide: true, active: true } as React.ComponentProps<typeof AttentionBody>
    const body = AttentionBody(props)
    expect(body.type).toBe(OrganizationBody)
    expect(body.props.attentionFirst).toBe(true)
    expect(body.props.wide).toBe(true)
    expect(body.props.active).toBe(true)
    expect(body.props.renderSlot(SECONDARY, {})).toBeNull()
    expect(body.props.renderSlot(TOOLBAR, {})).toBeNull()
  })

  it.each([BODY, TAB] as const)('rolls back both views when the attention %s registration is refused', (slot) => {
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    mount.failRegistrationAt(slot, ATTENTION_ID)
    expect(() => registerClassifiedView(mount.ctx, host.form)).toThrow('registration refused')
    expect(mount.entries.size).toBe(0)
    expect(mount.waitCount()).toBe(0)
    expect(host.listeners.size).toBe(0)
    expect(mount.dictionaries.has(ORGANIZATION_NS)).toBe(false)
    mount.unload()
  })

  it('declares root/list metadata once with real SlotCore and removes both child seats on off/on', () => {
    const core = new SlotCore()
    const viewInjected: SidebarWorkspaceViewInjected = {
      hooks: { sectionScroller: (_standard, { useSectionScroller }) => useSectionScroller },
    }
    const children = {
      [TAB]: { kind: 'list', scope: 'root' },
      [BODY]: { kind: 'keyed', scope: 'root', inject: viewInjected },
    } as const
    const releaseRoot = core.register(
      { name: 'root', children },
      (_props: PropsRenderSlots<typeof TAB | typeof BODY>) => null,
    )
    const mount = harness([TAB, BODY], core),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    expect(core.spec(TOOLBAR)).toMatchObject({ kind: 'list', scope: 'root' })
    expect(core.spec(SECONDARY)).toMatchObject({ kind: 'list', scope: 'root' })
    expect(
      core
        .entriesOfSlot(BODY)
        .map((entry) => entry.options.key)
        .sort(),
    ).toEqual([ATTENTION_ID, ID].sort())
    expect(
      core
        .entriesOfSlot(TAB)
        .map((entry) => entry.options.id)
        .sort(),
    ).toEqual([ATTENTION_ID, ID].sort())
    expect(mount.history.filter(({ descriptor }) => descriptor.children)).toHaveLength(1)
    expect(mount.entries.get(`${BODY}:${ATTENTION_ID}`)?.descriptor.children).toBeUndefined()
    expect(core.entriesOfSlot(SECONDARY).map((entry) => entry.options.id)).toEqual([ORGANIZATION_SECONDARY_DEFAULT])
    expect(core.entriesOfSlot(TOOLBAR).map((entry) => entry.options.id)).toEqual([ORGANIZATION_TOOLBAR_DEFAULT])
    host.publish(snapshot({ sessionOrganization: true, sessionOrganizationDetails: true }))
    expect(core.entriesOfSlot(TOOLBAR)).toHaveLength(1)
    host.publish(snapshot({ sessionOrganization: false }))
    expect(core.spec(TOOLBAR)).toBeUndefined()
    expect(core.spec(SECONDARY)).toBeUndefined()
    expect(core.entriesOfSlot(TOOLBAR)).toHaveLength(0)
    host.publish(snapshot({ sessionOrganization: true }))
    expect(core.entriesOfSlot(TOOLBAR)).toHaveLength(1)
    mount.unload()
    expect(core.spec(TOOLBAR)).toBeUndefined()
    releaseRoot()
  })
  it.each(['initial', 'late'] as const)(
    'rolls toolbar failure back with siblings, both controllers and owned locales (%s)',
    (mode) => {
      const nativeBatchFactory = batchControllers.createOrganizationBatchController
      const nativeOrganizationFactory = organizationControllers.createOrganizationController
      const batchDispose = vi.fn(),
        organizationDispose = vi.fn()
      vi.spyOn(batchControllers, 'createOrganizationBatchController').mockImplementation((options) => {
        const controller = nativeBatchFactory(options)
        return {
          ...controller,
          dispose: () => {
            batchDispose()
            controller.dispose()
          },
        }
      })
      vi.spyOn(organizationControllers, 'createOrganizationController').mockImplementation((options) => {
        const controller = nativeOrganizationFactory(options)
        return {
          ...controller,
          dispose: () => {
            organizationDispose()
            controller.dispose()
          },
        }
      })
      const mount = harness(mode === 'initial' ? [TAB, BODY] : [TAB]),
        host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
      mount.failRegistrationAt(TOOLBAR)
      if (mode === 'initial') expect(() => registerClassifiedView(mount.ctx, host.form)).toThrow('registration refused')
      else {
        registerClassifiedView(mount.ctx, host.form)
        expect(() => mount.declare(BODY)).toThrow('registration refused')
      }
      expect(batchDispose).toHaveBeenCalledTimes(1)
      expect(organizationDispose).toHaveBeenCalledTimes(1)
      expect(mount.entries.size).toBe(0)
      expect(mount.waitCount()).toBe(0)
      expect(mount.entries.has(SECONDARY)).toBe(false)
      expect(mount.entries.has(TOOLBAR)).toBe(false)
      mount.unload()
      expect(host.listeners.size).toBe(0)
      expect(mount.localeRelease.mock.calls.map(([namespace]) => namespace).sort()).toEqual(
        [NS, ORGANIZATION_NS, ORGANIZATION_BATCH_NS, BLANK_CATEGORY_NS].sort(),
      )
      expect(mount.dictionaries.get(MAIN_NS)).toBe(MAIN_COPY)
    },
  )
  it('keeps Batch controller lazy and disposes HTTP waits without cancelling durable Host work when module turns off', () => {
    const fetch = vi.fn<typeof window.fetch>(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetch)
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const face = mount.entries.get(TOOLBAR)?.descriptor.inject?.() as { controller: OrganizationBatchController }
    face.controller.getSnapshot('ws')
    const unsubscribe = face.controller.subscribe('ws', vi.fn())
    expect(fetch).not.toHaveBeenCalled()
    const lease = face.controller.retain('ws')
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, options] = fetch.mock.calls[0]!
    expect(new URL(String(url)).pathname).toBe('/dev-kit/api/session-organization/batch')
    expect(new URL(String(url)).searchParams.get('workspaceId')).toBe('ws')
    const cancel = vi.spyOn(face.controller, 'cancel')
    host.publish(snapshot({ sessionOrganization: false }))
    expect(options?.signal?.aborted).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    face.controller.retain('ws')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(mount.entries.size).toBe(0)
    lease.dispose()
    unsubscribe()
    mount.unload()
  })
})

describe('organization paired-resource cleanup', () => {
  it('fences sibling occurrence cleanup against the current exact menu owner', () => {
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    type MenuFace = { rememberMenu: (target: unknown) => void; closeOwnedMenu: (expected?: unknown) => void }
    const classified = mount.entries.get(BODY)!.descriptor.inject!() as MenuFace
    const attention = mount.entries.get(`${BODY}:${ATTENTION_ID}`)!.descriptor.inject!() as MenuFace
    const a = { kind: 'session' as const, value: { sessionId: 'a' as never, displayTitle: 'A' } }
    const b = { kind: 'session' as const, value: { sessionId: 'b' as never, displayTitle: 'B' } }
    const active = vi.spyOn(mount.ctx.contextMenus.active, 'getSnapshot')
    const close = vi.spyOn(mount.ctx.contextMenus, 'close')
    attention.rememberMenu(a)
    classified.rememberMenu(b)
    active.mockReturnValue(b)
    attention.closeOwnedMenu(a)
    expect(close).not.toHaveBeenCalled()
    classified.closeOwnedMenu(b)
    expect(close).toHaveBeenCalledOnce()
    attention.rememberMenu(a)
    active.mockReturnValue({ ...a })
    attention.closeOwnedMenu(a)
    expect(close).toHaveBeenCalledOnce()
    mount.unload()
  })

  it('observes the official pickers flow availability without declaring it or calling the native picker', () => {
    const mount = harness()
    const host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    let occupied = false
    const listeners = new Set<() => void>()
    const entries = vi.fn((slot: string) => {
      expect(slot).toBe('workspace.picker.directoryFlow')
      return occupied ? [{}] : []
    })
    const unsubscribe = vi.fn()
    const subscribe = vi.fn((slot: string, listener: () => void) => {
      expect(slot).toBe('workspace.picker.directoryFlow')
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        unsubscribe()
      }
    })
    const pickDirectory = vi.fn()
    Object.assign(mount.ctx.slots, { entries, subscribe })
    Object.assign(mount.ctx, { uiWorkspace: { pickDirectory }, workspaces: { create: vi.fn() } })
    registerClassifiedView(mount.ctx, host.form)
    const inject = mount.entries.get(BODY)!.descriptor.inject!
    type Face = {
      hooks: { workspaceAddAvailable: { getSnapshot: () => boolean; subscribe: (notify: () => void) => Dispose } }
      onAddWorkspace?: unknown
    }
    const face = inject() as Face
    const source = face.hooks.workspaceAddAvailable
    expect((inject() as Face).hooks.workspaceAddAvailable).toBe(source)
    expect(source.getSnapshot()).toBe(false)
    const notify = vi.fn()
    const release = source.subscribe(notify)
    occupied = true
    for (const listener of listeners) listener()
    expect(source.getSnapshot()).toBe(true)
    expect(notify).toHaveBeenCalledOnce()
    expect(face.onAddWorkspace).toBeUndefined()
    expect(pickDirectory).not.toHaveBeenCalled()
    expect(mount.entries.get(BODY)!.descriptor.children).not.toHaveProperty('workspace.picker.directoryFlow')
    release()
    expect(listeners.size).toBe(0)
    expect(unsubscribe).toHaveBeenCalledOnce()
    mount.unload()
  })

  it('uses an owned bare observable for the renderer-generated details Hook and fails closed without shared menus', () => {
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const face = mount.entries.get(BODY)?.descriptor.inject?.() as {
      hooks: { details: { getSnapshot: () => boolean; subscribe: (listener: () => void) => Dispose } }
      useDetails?: unknown
    }
    expect(face.useDetails).toBeUndefined()
    expect(face.hooks.details.getSnapshot()).toBe(false)
    const listener = vi.fn(),
      unsubscribe = face.hooks.details.subscribe(listener)
    host.publish(snapshot({ sessionOrganization: true, sessionOrganizationDetails: true }))
    expect(face.hooks.details.getSnapshot()).toBe(true)
    expect(listener).toHaveBeenCalled()
    unsubscribe()
    mount.unload()
    expect(host.listeners.size).toBe(0)
    const missing = harness()
    delete (missing.ctx as unknown as { contextMenus?: unknown }).contextMenus
    const unavailable = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    expect(() => registerClassifiedView(missing.ctx, unavailable.form)).toThrow('public contextMenus service')
    expect(missing.entries.size).toBe(0)
    expect(unavailable.listeners.size).toBe(0)
  })
  it('closes only the exact owned shared menu target and never a native menu for the same Session', () => {
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const face = mount.entries.get(BODY)?.descriptor.inject?.() as {
      rememberMenu: (target: unknown) => void
      closeOwnedMenu: () => void
    }
    const owned = { kind: 'session' as const, value: { sessionId: 'sid' as never, displayTitle: 'Title' } }
    const active = vi.spyOn(mount.ctx.contextMenus.active, 'getSnapshot')
    const close = vi.spyOn(mount.ctx.contextMenus, 'close')
    face.rememberMenu(owned)
    active.mockReturnValue({ ...owned })
    face.closeOwnedMenu()
    expect(close).not.toHaveBeenCalled()
    face.rememberMenu(owned)
    active.mockReturnValue(owned)
    face.closeOwnedMenu()
    expect(close).toHaveBeenCalledTimes(1)
    mount.unload()
  })
  it('rolls the body child declaration back when default-secondary registration fails initially or late', () => {
    for (const declarations of [[TAB, BODY], [TAB]] as const) {
      const mount = harness(declarations),
        host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: true }))
      mount.failRegistrationAt(SECONDARY)
      if (declarations.includes(BODY as never))
        expect(() => registerClassifiedView(mount.ctx, host.form)).toThrow('registration refused')
      else {
        registerClassifiedView(mount.ctx, host.form)
        expect(() => mount.declare(BODY)).toThrow('registration refused')
      }
      expect(mount.entries.size).toBe(0)
      expect(mount.waitCount()).toBe(0)
      expect(mount.entries.has(SECONDARY)).toBe(false)
      expect(mount.entries.has(TOOLBAR)).toBe(false)
      mount.unload()
      expect(host.listeners.size).toBe(0)
    }
  })
  it('starts no network while off; module disable aborts owned in-flight requests and listeners', () => {
    const fetch = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetch)
    const mount = harness(),
      host = createForm<ClassifiedViewConfig>(snapshot({ sessionOrganization: false }))
    registerClassifiedView(mount.ctx, host.form)
    expect(fetch).not.toHaveBeenCalled()
    host.publish(snapshot({ sessionOrganization: true }))
    expect(fetch).not.toHaveBeenCalled()
    const injected = mount.entries.get(BODY)?.descriptor.inject?.() as {
      controller: import('../src/session-organization/types.ts').OrganizationClientController
    }
    const c = injected.controller,
      lease = c.retain('ws')
    expect(fetch).toHaveBeenCalledTimes(1)
    const signal = (fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].signal!
    host.publish(snapshot({ sessionOrganization: false }))
    expect(signal.aborted).toBe(true)
    c.retain('ws')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(c.getSnapshot('ws').snapshot).toBeUndefined()
    expect(mount.entries.size).toBe(0)
    expect(mount.entries.has(SECONDARY)).toBe(false)
    lease.dispose()
    mount.unload()
    expect(host.listeners.size).toBe(0)
  })
})

describe('classified empty view and independent locale', () => {
  it('keeps matching English/Chinese key sets and does not change the main DevKit dictionary', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    expect(NS).not.toBe(MAIN_NS)
    expect(Object.keys(COPY.en).sort()).toEqual(Object.keys(COPY.zh).sort())
    registerClassifiedView(mount.ctx, host.form)
    expect(mount.dictionaries.get(MAIN_NS)).toBe(MAIN_COPY)
    const label = mount.entries.get(TAB)?.descriptor.label
    const attentionLabel = mount.entries.get(`${TAB}:${ATTENTION_ID}`)?.descriptor.label
    expect(label?.()).toBe('Classified')
    expect(attentionLabel?.()).toBe('Needs attention')
    mount.language('zh')
    expect(label?.()).toBe('分类')
    expect(attentionLabel?.()).toBe('待处理')
    expect(mount.history).toHaveLength(6)
    mount.unload()
    expect(mount.dictionaries.has(NS)).toBe(false)
    expect(mount.dictionaries.has(ORGANIZATION_NS)).toBe(false)
    expect(mount.dictionaries.has(ORGANIZATION_BATCH_NS)).toBe(false)
    expect(mount.dictionaries.get(MAIN_NS)).toBe(MAIN_COPY)
  })

  it('renders explicit prototype copy in both languages with no fake actions or background work', () => {
    const mount = harness()
    const host = createForm(snapshot({ sessionOrganization: true }))
    registerClassifiedView(mount.ctx, host.form)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const timer = vi.spyOn(window, 'setInterval')
    const bindScrollerRef = vi.fn()
    const useSectionScroller = vi.fn(() => ({ bindScrollerRef }))
    const props = { wide: true, useSectionScroller, t: mount.t }
    const view = render(<ClassifiedViewEmpty {...props} />)
    const section = screen.getByRole('region', { name: COPY.en.title })
    expect(bindScrollerRef).toHaveBeenCalledWith(section)
    expect(screen.getByText(COPY.en.description)).toBeTruthy()
    expect(screen.getByText(COPY.en.boundary)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    mount.language('zh')
    view.rerender(<ClassifiedViewEmpty {...props} />)
    expect(screen.getByRole('region', { name: COPY.zh.title })).toBe(section)
    expect(screen.getByText(COPY.zh.boundary)).toBeTruthy()
    view.unmount()
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
    expect(fetch).not.toHaveBeenCalled()
    expect(timer).not.toHaveBeenCalled()
    expect(host.form.mutate).not.toHaveBeenCalled()
    mount.unload()
  })

  it('unbinds its own scroller in rail mode and on unmount; the tab stub renders no extra control', () => {
    const bindScrollerRef = vi.fn()
    const props: ClassifiedViewEmptyProps = {
      wide: true,
      useSectionScroller: () => ({ bindScrollerRef }),
      t: (key) => (Object.hasOwn(COPY.en, key) ? COPY.en[key as keyof typeof COPY.en] : key),
    }
    const view = render(<ClassifiedViewEmpty {...props} />)
    expect(screen.getByRole('region')).toBeTruthy()
    view.rerender(<ClassifiedViewEmpty {...props} wide={false} />)
    expect(view.container.innerHTML).toBe('')
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
    view.rerender(<ClassifiedViewEmpty {...props} />)
    expect(screen.getByRole('region')).toBeTruthy()
    view.unmount()
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
    const tab = render(<ClassifiedViewTab />)
    expect(tab.container.innerHTML).toBe('')
  })
})
