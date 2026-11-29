import { describe, expect, it } from 'vitest'
import { harness, source } from './harness.ts'

describe('code-server menu launcher and public iframe body', () => {
  it('registers its own guide, retained editor type and body without original-tab wrappers', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx)
    expect(env.registrations).toEqual([
      {
        id: '@vuact/dsh-dev-kit/code-server',
        kind: 'dev-kit-code-server',
        multiple: true,
        keepMounted: true,
        priority: 'extension',
        title: expect.any(Function),
        guide: [
          {
            id: 'code-server',
            order: 25,
            title: expect.any(Function),
            description: expect.any(Function),
            icon: expect.any(Function),
          },
        ],
      },
    ])
    expect(env.bodies).toHaveLength(1)
    expect(env.bodies[0].options.name).toBe('sidebar.right.pane.tab')
    expect(env.bodies[0].options.key).toBe('@vuact/dsh-dev-kit/code-server')
    expect(launcher.modes('seat', '/root')).toEqual([
      { mode: 'sidebar', enabled: true, reason: null },
      { mode: 'newTab', enabled: true, reason: null },
    ])
    expect(launcher.open('seat', '/root/a b', 'sidebar')).toEqual({ ok: true })
    expect(env.services.sidebarRight.openTab).toHaveBeenCalledExactlyOnceWith('dev-kit-code-server', {
      params: { root: '/root/a b', mode: 'sidebar' },
    })
    launcher.dispose()
    env.disposeEffects()
    expect(env.typeRelease).toHaveBeenCalledTimes(1)
    expect(env.bodyRelease).toHaveBeenCalledTimes(1)
    expect(env.localeRelease).toHaveBeenCalledTimes(1)
    expect(env.services.sidebarRight.mounted.listeners.size).toBe(0)
    expect(launcher.open('seat', '/root', 'sidebar')).toEqual({ ok: false, reason: 'cancelled' })
  })
  it('exposes a validated native-link URL without launching a page or requiring sidebar embedding', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx)
    expect(launcher.link('seat', '/root/a b')).toEqual({
      ok: true,
      url: 'https://host.test:9080/?folder=%2Froot%2Fa%20b',
    })
    expect(env.window.open).not.toHaveBeenCalled()
    expect(env.services.sidebarRight.openTab).not.toHaveBeenCalled()
    env.forms
      .get('dev-kit')!
      .set({ value: { codeServer: { origin: 'https://other.test', port: 9080, basePath: '/' } } })
    expect(launcher.link('seat', '/root')).toEqual({ ok: true, url: 'https://other.test/?folder=%2Froot' })
    expect(launcher.link('seat', '/root?q=secret')).toEqual({ ok: false, reason: 'invalid-folder' })
    env.services.sidebarRight.mounted.set('other')
    expect(launcher.link('seat', '/root')).toEqual({ ok: true, url: 'https://other.test/?folder=%2Froot' })
    launcher.dispose()
    expect(launcher.link('seat', '/root')).toEqual({ ok: false, reason: 'cancelled' })
    env.disposeEffects()
  })
  it('publishes config changes to existing frames and native links without releasing tabs or registrations', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx),
      listener = () => {}
    const release = launcher.subscribe(listener),
      first = launcher.getSnapshot()
    expect(launcher.link('seat', '/workspace/project').url).toContain(':9080/')
    env.forms.get('dev-kit')!.set({
      value: {
        showCodeServerAction: false,
        codeServer: { origin: 'https://host.test:9990', port: 9910, basePath: '/tools/code/' },
      },
    })
    expect(launcher.getSnapshot()).toBeGreaterThan(first)
    expect(launcher.link('seat', '/workspace/project').url).toBe(
      'https://host.test:9990/tools/code/?folder=%2Fworkspace%2Fproject',
    )
    expect(launcher.link('seat', '/root').url).toContain('https://host.test:9990/tools/code/')
    expect(env.typeRelease).not.toHaveBeenCalled()
    expect(env.bodyRelease).not.toHaveBeenCalled()
    release()
    env.disposeEffects()
    env.hooks.dispose()
  })
  it('opens external synchronously, uses isolation, and reports blocked/unconfirmed without lying', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx)
    let beforeReturn = false
    env.window.open.mockImplementation(() => {
      beforeReturn = true
      return {}
    })
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: true })
    expect(beforeReturn).toBe(true)
    expect(env.window.open).toHaveBeenCalledWith(
      'https://host.test:9080/?folder=%2Froot',
      '_blank',
      'noopener,noreferrer',
    )
    env.window.open.mockReturnValue(null)
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: false, reason: 'popup-unconfirmed' })
    env.window.open.mockImplementation(() => {
      throw new Error('PRIVATE content')
    })
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: false, reason: 'popup-blocked' })
    expect(launcher.failureMessage('popup-unconfirmed', 'zh')).toContain('允许弹窗')
    expect(env.services.sidebarRight.openTab).not.toHaveBeenCalled()
    env.disposeEffects()
  })
  it('rejects cancelled/stale sessions/unsafe input and does not open another session', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx),
      abort = new AbortController()
    abort.abort()
    expect(launcher.open('seat', '/root', 'sidebar', abort.signal)).toEqual({ ok: false, reason: 'cancelled' })
    expect(launcher.open('seat', '/root', 'evil')).toEqual({ ok: false, reason: 'invalid-mode' })
    expect(launcher.open('seat', '/root?q=1', 'newTab')).toEqual({ ok: false, reason: 'invalid-folder' })
    env.services.sidebarRight.mounted.set('other')
    for (const mode of ['sidebar', 'newTab'])
      expect(launcher.open('seat', '/root', mode)).toEqual({ ok: false, reason: 'stale-session' })
    expect(env.window.open).not.toHaveBeenCalled()
    expect(env.services.sidebarRight.openTab).not.toHaveBeenCalled()
    // Only the Modal's explicit external-target mode may retain a synchronous
    // browser gesture while a different Session is selected; it cannot dock.
    expect(launcher.open('seat', '/root', 'newTab', undefined, true)).toEqual({ ok: true })
    expect(env.window.open).toHaveBeenCalledWith(
      'https://host.test:9080/?folder=%2Froot',
      '_blank',
      'noopener,noreferrer',
    )
    expect(launcher.open('seat', '/root', 'sidebar', undefined, true)).toEqual({ ok: false, reason: 'stale-session' })
    env.disposeEffects()
  })
  it('keeps external enabled across sites, refuses mixed content, and follows public config updates', async () => {
    const env = await harness(),
      launcher = env.client.createLauncher(env.ctx)
    env.forms.get('dev-kit')!.set({ value: { codeServer: { origin: 'https://other.test:9080', basePath: '/code' } } })
    expect(launcher.modes('seat', '/root')).toEqual([
      { mode: 'sidebar', enabled: false, reason: 'cross-site' },
      { mode: 'newTab', enabled: true, reason: null },
    ])
    expect(launcher.open('seat', '/root', 'sidebar')).toEqual({ ok: false, reason: 'cross-site' })
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: true })
    expect(env.window.open).toHaveBeenCalledWith(
      'https://other.test:9080/code/?folder=%2Froot',
      '_blank',
      'noopener,noreferrer',
    )
    env.forms.get('dev-kit')!.set({ value: { codeServer: { origin: 'http://host.test:9080' } } })
    expect(launcher.modes('seat', '/root')[0].reason).toBe('https-required')
    env.disposeEffects()
  })
  it('reads the legacy config only as a public-field fallback and does not depend on that bundle', async () => {
    const env = await harness()
    env.forms.get('dev-kit')!.set({ value: {} })
    const old = Object.defineProperty(
      { origin: 'https://host.test:9443', port: 9080, basePath: '/legacy' },
      'password',
      {
        get() {
          throw new Error('No secret access')
        },
      },
    )
    env.forms.set('code-server', source({ value: old }))
    const launcher = env.client.createLauncher(env.ctx)
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: true })
    expect(env.window.open.mock.calls[0]?.[0]).toBe('https://host.test:9443/legacy/?folder=%2Froot')
    env.forms.get('dev-kit')!.set({ value: { codeServer: { origin: '', port: 9080, basePath: '/' } } })
    launcher.open('seat', '/root', 'newTab')
    expect(env.window.open.mock.calls[1]?.[0]).toBe('https://host.test:9080/?folder=%2Froot')
    env.disposeEffects()
  })
  // Iframe rendering, navigation rejection, hidden/aborted/stale ownership and config
  // updates now run against the typed source in frame.client.test.tsx with real DOM.
  it('does not shadow another type when registration collides; external remains usable', async () => {
    const env = await harness()
    env.services.sidebarRightTabs.register({ id: 'other-owner', kind: env.client.KIND })
    const launcher = env.client.createLauncher(env.ctx)
    expect(launcher.modes('seat', '/root')[0].reason).toBe('sidebar-unavailable')
    expect(env.services.sidebarRightTabs.get(env.client.KIND).id).toBe('other-owner')
    expect(env.bodies).toHaveLength(0)
    expect(launcher.open('seat', '/root', 'newTab')).toEqual({ ok: true })
    env.disposeEffects()
    expect(env.typeRelease).not.toHaveBeenCalled()
  })
  it('releases type/body after failed body registration and handles public open failure safely', async () => {
    const env = await harness()
    env.services.slots.register.mockImplementation(() => {
      throw new Error('Registration failed')
    })
    env.client.createLauncher(env.ctx)
    expect(env.typeRelease).toHaveBeenCalledTimes(1)
    env.disposeEffects()
    expect(env.typeRelease).toHaveBeenCalledTimes(1)
    const ready = await harness(),
      launcher = ready.client.createLauncher(ready.ctx)
    ready.services.sidebarRight.openTab.mockImplementation(() => {
      throw new Error('PRIVATE')
    })
    expect(launcher.open('seat', '/root', 'sidebar')).toEqual({ ok: false, reason: 'open-failed' })
    ready.disposeEffects()
  })
})
