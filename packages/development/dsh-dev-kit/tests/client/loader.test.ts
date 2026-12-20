import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_SHELL_PAGE, appliedClient, loadClient } from './harness.ts'

// The cache key must follow the package version; reading it here keeps the two in step.
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  .version as string
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
afterEach(() => vi.useRealTimers())

describe('independent header transport and pure launcher preloading', () => {
  it('preserves document-base reverse-proxy prefixes and rejects arbitrary or foreign routes', async () => {
    const { client } = await loadClient(),
      url = client.__pure.hostUrl
    expect(
      url('dev-kit/api/directories', { baseURI: 'https://host/prefix/?token=x' }, { origin: 'https://host' }),
    ).toBe('https://host/prefix/dev-kit/api/directories')
    expect(url('dev-kit/assets/terminal.js', { baseURI: 'https://host/' }, { origin: 'https://host' })).toBe(
      'https://host/dev-kit/assets/terminal.js',
    )
    // Every self-owned asset the client preloads must be on the whitelist: a route
    // missing here makes the module fail with `invalid-route` and the tab never
    // appears, which is exactly how the outline tab was lost after the merge.
    for (const asset of ['terminal', 'code-server', 'outline', 'session-docs'])
      expect(url(`dev-kit/assets/${asset}.js`, { baseURI: 'https://host/' }, { origin: 'https://host' })).toBe(
        `https://host/dev-kit/assets/${asset}.js`,
      )
    expect(url('dev-kit/api/network/fork', { baseURI: 'https://host/' }, { origin: 'https://host' })).toBe(
      'https://host/dev-kit/api/network/fork',
    )
    expect(() => url('/dev-kit/api/directories')).toThrow('invalid-route')
    expect(() => url('dev-kit/api/directories', { baseURI: 'https://foreign/' }, { origin: 'https://host' })).toThrow(
      'invalid-origin',
    )
  })
  it('resolves the desktop shell page, which is served from its own dsh-app scheme', async () => {
    // The official desktop shell serves the GUI from `dsh-app://app/` and forwards every
    // non-static path to the Host same-origin. A http(s)-only whitelist threw
    // `invalid-origin` there, the throw escaped the client entry's `apply`, and the left
    // column stayed empty because DevKit's patch disables the official sidebar shell.
    // Chromium reports `dsh-app://app` as that page's origin; Node's URL keeps a
    // non-special scheme opaque (`null`) for both the base and the route, so the
    // same-origin comparison holds in either engine.
    const { client } = await loadClient(),
      url = client.__pure.hostUrl
    expect(
      url('dev-kit/api/directories', { baseURI: 'dsh-app://app/' }, { href: 'dsh-app://app/', origin: 'null' }),
    ).toBe('dsh-app://app/dev-kit/api/directories')
  })
  it('activates on the desktop shell page instead of throwing the entry away', async () => {
    // `apply` resolves the directory route eagerly. When that threw, the Host dropped
    // the whole DevKit entry — and since the bundle patch disables the official
    // `ui-sidebar`, the left column had nothing left to render.
    await expect(appliedClient(undefined, DESKTOP_SHELL_PAGE)).resolves.toBeTruthy()
  })
  async function fixture(kind = 'terminal', importer?: (id: string) => Promise<any>) {
    const launcher = { open: vi.fn(), dispose: vi.fn() },
      createLauncher = vi.fn(() => launcher)
    const asyncImport = vi
      .fn(importer ?? (async () => ({ createLauncher, available: () => true })))
      .mockRejectedValueOnce(new Error('not-registered'))
    const { client, window } = await loadClient(undefined, asyncImport)
    const events: Record<string, () => void> = {}
    const script = {
      async: false,
      src: '',
      addEventListener: vi.fn((name: string, callback: () => void) => {
        events[name] = callback
      }),
      remove: vi.fn(),
    }
    Object.assign(window.document, { createElement: vi.fn(() => script), head: { append: vi.fn() } })
    const scope = { get: vi.fn() },
      state = client.__pure.createLauncherState()
    const dispose = client.__pure.preloadLauncher(scope, kind, state)
    await flush()
    return { client, window, scope, state, events, script, dispose, asyncImport, createLauncher, launcher }
  }
  it('loads a fixed asset then creates only the pure launcher, no Cordis plugin/body wrapper', async () => {
    const f = await fixture()
    expect(new URL(f.script.src).pathname).toBe('/proxy/dev-kit/assets/terminal.js')
    expect(new URL(f.script.src).searchParams.get('v')).toBe(PACKAGE_VERSION)
    f.events.load!()
    await flush()
    expect(f.asyncImport).toHaveBeenLastCalledWith('@vuact/dsh-dev-kit/terminal-launcher')
    expect(f.createLauncher).toHaveBeenCalledWith(f.scope)
    expect(f.state.getSnapshot().terminal).toBe(f.launcher)
    f.dispose()
    expect(f.launcher.dispose).toHaveBeenCalledTimes(1)
  })
  it('preloads code-server separately with the agreed sibling id', async () => {
    const f = await fixture('codeServer')
    f.events.load!()
    await flush()
    expect(new URL(f.script.src).pathname).toBe('/proxy/dev-kit/assets/code-server.js')
    expect(f.asyncImport).toHaveBeenLastCalledWith('@vuact/dsh-dev-kit/code-server')
    f.dispose()
  })
  it('reuses a registered sibling without executing the script twice', async () => {
    const launcher = { open() {}, dispose: vi.fn() },
      createLauncher = vi.fn(() => launcher)
    const { client, window } = await loadClient(undefined, async () => ({ createLauncher, available: () => true }))
    const createElement = vi.fn()
    Object.assign(window.document, { createElement })
    const state = client.__pure.createLauncherState(),
      dispose = client.__pure.preloadLauncher({}, 'terminal', state)
    await flush()
    expect(createElement).not.toHaveBeenCalled()
    expect(createLauncher).toHaveBeenCalledTimes(1)
    dispose()
  })
  it('cancels late import results after disposal and gives explicit failure on timeout', async () => {
    let resolve: (value: any) => void = () => undefined
    const late = await fixture(
      'terminal',
      () =>
        new Promise((done) => {
          resolve = done
        }),
    )
    late.events.load!()
    await flush()
    late.dispose()
    const createLauncher = vi.fn()
    resolve({ createLauncher })
    await flush()
    expect(createLauncher).not.toHaveBeenCalled()
    vi.useFakeTimers()
    const timed = await fixture()
    await vi.advanceTimersByTimeAsync(15000)
    expect(timed.state.getSnapshot().terminalError).toBe('terminal-unavailable')
    expect(timed.script.remove).toHaveBeenCalled()
    timed.dispose()
  })
  it('loads the session-docs registrar with the current asset version', async () => {
    // Regression: the registrar path once kept a stale cache key, so the browser
    // served an old module while the launcher path had already been bumped.
    const launcherDispose = vi.fn()
    const createLauncher = vi.fn(() => ({ dispose: launcherDispose }))
    const asyncImport = vi.fn(async () => ({ createLauncher })).mockRejectedValueOnce(new Error('not-registered'))
    const { client, window } = await loadClient(undefined, asyncImport)
    const events: Record<string, () => void> = {}
    const script = {
      async: false,
      src: '',
      addEventListener: vi.fn((name: string, callback: () => void) => {
        events[name] = callback
      }),
      remove: vi.fn(),
    }
    Object.assign(window.document, { createElement: vi.fn(() => script), head: { append: vi.fn() } })
    const scope = { get: vi.fn() }
    const dispose = client.__pure.preloadRegistrar(scope, 'sessionDocs')
    await flush()
    expect(new URL(script.src).pathname).toBe('/proxy/dev-kit/assets/session-docs.js')
    // One shared cache key for every separately loaded browser module.
    expect(new URL(script.src).searchParams.get('v')).toBe(PACKAGE_VERSION)
    events.load!()
    await flush()
    expect(asyncImport).toHaveBeenLastCalledWith('@vuact/dsh-dev-kit/session-docs')
    expect(createLauncher).toHaveBeenCalledWith(scope)
    dispose()
    // Disposing the registrar releases the tab type it registered, which is what
    // lets a module switch turn the tab off without reloading the Host.
    expect(launcherDispose).toHaveBeenCalledTimes(1)
  })
  it('shares snapshot stores without any better-sidebar service', async () => {
    const { client } = await loadClient(),
      main = client.acquireDirectoryStore(),
      second = client.acquireDirectoryStore()
    expect(main.store).toBe(second.store)
    const dispose = vi.spyOn(main.store, 'dispose')
    main.dispose()
    expect(dispose).not.toHaveBeenCalled()
    second.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
