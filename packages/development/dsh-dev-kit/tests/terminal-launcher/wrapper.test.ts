import { describe, expect, it, vi } from 'vitest'
import { nativeModule, controller, frame } from './harness.js'

describe('UI-free header terminal launcher public contracts', () => {
  it('imports no React/sidebar fork and never registers a slot, type, body, close handler or DOM node', async () => {
    const f = await nativeModule(),
      runtime = controller(),
      launcher = f.module.createLauncher(runtime.ctx)
    expect(f.id).toBe('@vuact/dsh-dev-kit/terminal-launcher')
    expect(f.require).not.toHaveBeenCalled()
    expect(f.module.apply).toBeUndefined()
    expect(runtime.ctx.slots.register).not.toHaveBeenCalled()
    expect(runtime.ctx.sidebarRightTabs.register).not.toHaveBeenCalled()
    const id = await launcher.open('seat', '/w', vi.fn()),
      target = runtime.views.get(id)!
    frame(target, '\x1b[?2004h', 1)
    const record = launcher.record(id)
    frame(target, `\x1b]777;dev-kit;${record.nonce};ok\x07`, 2)
    await Promise.resolve()
    expect(target.mount).not.toHaveBeenCalled()
    expect(target.acknowledge).not.toHaveBeenCalled()
    expect(target.connect).not.toHaveBeenCalled()
    launcher.dispose()
    expect(target.close).not.toHaveBeenCalled()
    expect(target.dispose).not.toHaveBeenCalled()
    expect(f.window.document.removeEventListener).toHaveBeenCalledTimes(3)
  })
  it('fails feature detection if public membership/binder or precise input ownership is unavailable', async () => {
    const { module } = await nativeModule(),
      runtime = controller()
    expect(module.available(runtime.ctx)).toBe(true)
    expect(module.available({ sidebarRight: {} })).toBe(false)
    const unavailable = { ...runtime.ctx, sidebarRight: { ...runtime.ctx.sidebarRight, focusedTarget: undefined } }
    expect(() => module.createLauncher(unavailable)).toThrow('service')
  })
  it('binds a delayed membership commit without guessing the active tab or missing an output subscription', async () => {
    const { module } = await nativeModule(),
      runtime = controller(),
      launcher = module.createLauncher(runtime.ctx)
    const commit = runtime.ctx.sidebarRight.openTab.getMockImplementation()!
    runtime.ctx.sidebarRight.openTab.mockImplementationOnce(() => {})
    const id = await launcher.open('seat', '/w', vi.fn())
    expect(runtime.ctx.webTerminals.view).not.toHaveBeenCalled()
    commit('terminal', { params: { terminalId: id } })
    expect(runtime.ctx.webTerminals.view).toHaveBeenCalledWith(
      'seat',
      `tab-${id}`,
      `sidebar://terminal/content-${id}`,
      id,
    )
    launcher.dispose()
  })
  it('contains a native binder failure on membership notification instead of throwing through the public store commit', async () => {
    const { module } = await nativeModule(),
      runtime = controller(),
      launcher = module.createLauncher(runtime.ctx),
      report = vi.fn()
    const commit = runtime.ctx.sidebarRight.openTab.getMockImplementation()!
    runtime.ctx.sidebarRight.openTab.mockImplementationOnce(() => {})
    runtime.ctx.webTerminals.view.mockImplementationOnce(() => {
      throw new Error('raw private failure')
    })
    const id = await launcher.open('seat', '/w', report)
    expect(() => commit('terminal', { params: { terminalId: id } })).not.toThrow()
    expect(report).toHaveBeenCalledWith('service')
    launcher.dispose()
  })
  it('rejects a pre-existing tab id or content address even if its params are redirected to the minted id', async () => {
    const { module } = await nativeModule(),
      runtime = controller()
    runtime.membership.set([{ id: 'tab-new-1', kind: 'terminal', contentId: 'sidebar://terminal/content-new-1' }])
    runtime.occurrences.set('tab-new-1', {
      signal: new AbortController().signal,
      navigation: {
        getSnapshot: () => ({
          params: { terminalId: 'old-pty' },
          address: 'sidebar://terminal/content-new-1',
          revision: 1,
        }),
      },
    })
    const launcher = module.createLauncher(runtime.ctx)
    await expect(launcher.open('seat', '/w', vi.fn())).rejects.toThrow('invalid')
    expect(runtime.ctx.webTerminals.view).not.toHaveBeenCalled()
    launcher.dispose()
  })
  it('tracks navigation identity and cancels pending initialization if the new occurrence is redirected', async () => {
    const { module } = await nativeModule(),
      runtime = controller(),
      launcher = module.createLauncher(runtime.ctx),
      id = await launcher.open('seat', '/w', vi.fn())
    const occurrence = runtime.occurrences.get(`tab-${id}`),
      target = runtime.views.get(id)!
    occurrence.navigation.set({ address: 'sidebar://terminal/other', params: { terminalId: 'old-pty' }, revision: 2 })
    frame(target, '\x1b[?2004h', 1)
    expect(target.write).not.toHaveBeenCalled()
    expect(target.close).not.toHaveBeenCalled()
    launcher.dispose()
  })
})
