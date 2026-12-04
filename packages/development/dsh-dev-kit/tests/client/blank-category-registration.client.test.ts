// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { OrganizationClientController } from '../../src/session-organization/types.ts'
import type { OrganizationPresetsController } from '../../src/client/organization/presets-controller.ts'
import { registerBlankCategoryEntry } from '../../src/client/organization/register-blank-category.ts'
import { BLANK_CATEGORY_NS } from '../../src/client/organization/blank-category-locale.ts'
import type { BlankCategoryEntryProps } from '../../src/client/organization/BlankCategoryEntry.tsx'

const applied = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => unknown>(() => vi.fn().mockResolvedValue({ status: 'applied' })),
)
vi.mock('../../src/client/organization/blank-category-apply.ts', () => ({ createBlankCategoryApply: applied }))

function harness(withAbilities = true, reject = false) {
  const events = new Map<string, () => void>()
  const localeRelease = vi.fn()
  const releaseEntry = vi.fn()
  const releaseWait = vi.fn()
  let injected: Pick<BlankCategoryEntryProps, 'controller' | 'presets' | 'createApply' | 'lifecycle'> | undefined
  let releaseAbilities = () => {}
  let activateAbilities = () => {}
  const input = { for: vi.fn() }
  const remote = { select: vi.fn() }
  const sessions = { using: vi.fn(), binding: vi.fn() }
  const disposeFiber = vi.fn(() => releaseAbilities())
  const ctx = {
    locale: { register: vi.fn(() => localeRelease) },
    on: (name: string, listener: () => void) => {
      events.set(name, listener)
      return () => {
        events.delete(name)
      }
    },
    sessions,
    inject: vi.fn((_deps: readonly string[], callback: (scope: unknown) => void) => {
      activateAbilities = () =>
        callback({
          conversation: { input },
          remote: { agentPresets: remote },
          effect: (install: () => () => void) => {
            releaseAbilities = install()
          },
        })
      if (withAbilities) activateAbilities()
      return { dispose: disposeFiber }
    }),
    slots: {
      inject: vi.fn((_name: string, install: () => () => void) => {
        const cleanup = install()
        return () => {
          cleanup()
          releaseWait()
        }
      }),
      register: vi.fn((descriptor) => {
        if (reject) throw new Error('registration rejected')
        if (descriptor.inject) injected = descriptor.inject()
        return releaseEntry
      }),
    },
  }
  const resources = {
    controller: { getSnapshot: vi.fn(), mutate: vi.fn(), refresh: vi.fn() } as unknown as OrganizationClientController,
    presets: { getSnapshot: vi.fn() } as unknown as OrganizationPresetsController,
  }
  return {
    ctx: ctx as unknown as Context,
    raw: ctx,
    resources,
    events,
    localeRelease,
    releaseEntry,
    releaseWait,
    disposeFiber,
    injected: () => injected!,
    releaseAbilities: () => releaseAbilities(),
    activateAbilities: () => activateAbilities(),
    input,
    remote,
    sessions,
  }
}

describe('blank category public slot registration lifetime', () => {
  it('shares existing controllers, declares optional service reads and publishes an accessory slot', () => {
    const f = harness()
    const dispose = registerBlankCategoryEntry(f.ctx, f.resources)
    expect(f.raw.locale.register).toHaveBeenCalledWith(BLANK_CATEGORY_NS, expect.any(Object))
    expect(f.raw.inject).toHaveBeenCalledWith(['conversation', 'remote.agentPresets'], expect.any(Function))
    expect(f.raw.slots.inject).toHaveBeenCalledWith('conversation.hero.options', expect.any(Function))
    expect(f.raw.slots.inject).toHaveBeenCalledWith('conversation.input.dock', expect.any(Function))
    expect(f.raw.slots.register).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'conversation.hero.options', id: 'dev-kit:blank-category', order: 10 }),
      expect.any(Function),
    )
    expect(f.raw.slots.register).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'conversation.input.dock', id: 'dev-kit:blank-category', order: 20 }),
      expect.any(Function),
    )
    expect(f.injected().controller).toBe(f.resources.controller)
    // The dock entry is the narrow-screen seat; the hero row gets its own registration.
    expect((f.injected() as { placement?: string }).placement).toBe('row')
    expect(f.injected().presets).toBe(f.resources.presets)
    applied.mockClear()
    const abort = new AbortController()
    f.injected().createApply('workspace', 'blank', { current: () => true, signal: abort.signal })
    expect(applied).toHaveBeenCalledWith(
      expect.objectContaining({ organization: f.resources.controller, sessions: f.sessions, input: f.input }),
      'workspace',
      'blank',
    )
    const dependencies = applied.mock.calls[0]![0] as unknown as { current(): boolean; getPresetRemote(): unknown }
    expect(dependencies.current()).toBe(true)
    expect(dependencies.getPresetRemote()).toBe(f.remote)
    dispose()
    expect(dependencies.current()).toBe(false)
    expect(f.releaseEntry).toHaveBeenCalledTimes(3)
    expect(f.releaseWait).toHaveBeenCalledTimes(3)
    expect(f.localeRelease).toHaveBeenCalledOnce()
    expect(f.disposeFiber).toHaveBeenCalledOnce()
    expect(f.events.size).toBe(0)
    dispose()
    expect(f.releaseEntry).toHaveBeenCalledTimes(3)
  })
  it('keeps manual classification registered without template services', () => {
    const f = harness(false)
    const dispose = registerBlankCategoryEntry(f.ctx, f.resources)
    applied.mockClear()
    f.injected().createApply('workspace', 'blank', { current: () => true, signal: new AbortController().signal })
    const dependencies = applied.mock.calls[0]![0] as unknown as { input: unknown; getPresetRemote(): unknown }
    expect(dependencies.input).toBeUndefined()
    expect(dependencies.getPresetRemote()).toBeUndefined()
    expect(f.raw.slots.register).toHaveBeenCalledTimes(3)
    dispose()
  })
  it('invalidates dialog scope and old application closures on connection reset or service loss', () => {
    const f = harness()
    const dispose = registerBlankCategoryEntry(f.ctx, f.resources)
    const lifecycle = f.injected().lifecycle!
    const changed = vi.fn()
    const unsubscribe = lifecycle.subscribe(changed)
    applied.mockClear()
    f.injected().createApply('workspace', 'blank', { current: () => true, signal: new AbortController().signal })
    const dependencies = applied.mock.calls[0]![0] as unknown as { current(): boolean; getPresetRemote(): unknown }
    expect(dependencies.current()).toBe(true)
    const previous = lifecycle.getSnapshot()
    f.events.get('connection/reset')!()
    expect(lifecycle.getSnapshot()).toBeGreaterThan(previous)
    expect(changed).toHaveBeenCalledOnce()
    expect(dependencies.current()).toBe(false)
    f.releaseAbilities()
    expect(dependencies.getPresetRemote()).toBeUndefined()
    expect(changed).toHaveBeenCalledTimes(2)
    unsubscribe()
    dispose()
  })
  it('invalidates an old dialog owner when optional template services arrive late', () => {
    const f = harness(false)
    const dispose = registerBlankCategoryEntry(f.ctx, f.resources)
    const lifecycle = f.injected().lifecycle!
    const changed = vi.fn()
    const unsubscribe = lifecycle.subscribe(changed)
    applied.mockClear()
    f.injected().createApply('workspace', 'blank', { current: () => true, signal: new AbortController().signal })
    const old = applied.mock.calls[0]![0] as { current(): boolean; input: unknown }
    expect(old.input).toBeUndefined()
    expect(old.current()).toBe(true)
    f.activateAbilities()
    expect(changed).toHaveBeenCalledOnce()
    expect(old.current()).toBe(false)
    f.injected().createApply('workspace', 'blank', { current: () => true, signal: new AbortController().signal })
    const fresh = applied.mock.calls[1]![0] as { current(): boolean; input: unknown }
    expect(fresh.input).toBe(f.input)
    expect(fresh.current()).toBe(true)
    unsubscribe()
    dispose()
  })
  it('rolls back owned locale and service resources when slot registration fails', () => {
    const f = harness(true, true)
    expect(() => registerBlankCategoryEntry(f.ctx, f.resources)).toThrow('registration rejected')
    expect(f.disposeFiber).toHaveBeenCalledOnce()
    expect(f.localeRelease).toHaveBeenCalledOnce()
    expect(f.events.size).toBe(0)
  })
})
