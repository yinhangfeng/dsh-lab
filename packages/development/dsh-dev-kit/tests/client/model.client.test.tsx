// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __pure, __quick } from '../../src/client/index.ts'
import type { DirectoryFetch } from '../../src/client/directory-types.ts'
import { snapshot } from './snapshot-fixture.ts'

afterEach(() => vi.useRealTimers())

describe('typed DevKit source model and boundaries', () => {
  it('accepts additive wire fields but rejects malformed own facts without throwing', () => {
    expect(__pure.validSnapshot(snapshot(), 'seat')).toBe(true)
    expect(__pure.validSnapshot({ ...snapshot(), agents: [null] }, 'seat')).toBe(false)
    expect(__pure.validSnapshot({ ...snapshot(), sessionId: 'other' }, 'seat')).toBe(false)
    expect(__pure.validSnapshot({ ...snapshot(), coverage: {} }, 'seat')).toBe(false)
    expect(
      __pure.validSnapshot({ ...snapshot(), gitStatus: { '/w': { state: 'clean', checkedAt: -1 } } }, 'seat'),
    ).toBe(false)
    const data = snapshot()
    data.agents[0]!.lastActivityTime = -1
    expect(__pure.validSnapshot(data, 'seat')).toBe(false)
  })
  it.each(['', 'relative', '/a\nb', '/a\0b', 'https://evil.test'])('rejects inadmissible paths %s', (value) =>
    expect(__pure.validPath(value)).toBe(false),
  )
  it('preserves POSIX/Windows path identity and separator-boundary containment', () => {
    expect(__pure.pathKey('/a//b/')).toBe('/a//b')
    expect(__pure.relativeWorkspacePath('/w/a', '/w')).toBe('a')
    expect(__pure.containsCwd('/w/a', '/w/ab')).toBe(false)
    expect(__pure.containsCwd('C:\\work', 'c:/work/sub')).toBe(true)
  })
  it('aggregates checkout epochs using timestamps, not cross-Agent sequences, and does not mutate source', () => {
    const data = snapshot(),
      before = JSON.stringify(data)
    const rows = __pure.aggregateRecentDirectories(data)
    expect(rows.length).toBe(2)
    expect(rows[0]!.path).toBe('/workspace/a')
    expect(rows.find((row) => row.path === '/workspace/b')!.markerAgents.length).toBe(2)
    expect(JSON.stringify(data)).toBe(before)
    expect(__pure.latestTaskDirectory(data)?.path).toBe('/workspace/a')
    expect(__pure.currentCwdTargets(data).get('seat')).toBe(JSON.stringify(['a', '/workspace/a']))
  })
  it('does not fabricate cwd ownership for ambiguous epochs or unresolved paths', () => {
    const data = snapshot()
    data.agents[1]!.directories = [{ ...data.agents[0]!.directories[0]!, id: 'other-epoch' }]
    expect(__pure.currentCwdTargets(data).has('seat')).toBe(false)
    const workspace = snapshot()
    workspace.agents[0]!.currentCwd = '/workspace'
    expect(__pure.currentCwdTargets(workspace).get('seat')).toBe('workspace')
  })
  it('orders markers by own activity and formats truthful role labels', () => {
    const data = snapshot()
    data.agents[0]!.lastActivityTime = 0
    data.agents[1]!.lastActivityTime = 90
    const markers = data.agents.map((agent) => ({
      sessionId: agent.sessionId,
      label: agent.label,
      relation: agent.relation,
    }))
    expect(__pure.orderAgentMarkers(markers.reverse(), data)[0]!.sessionId).toBe('seat')
    expect(__pure.agentActivityTime(data.agents[0])).toBe(0)
    const child = markers.find((marker) => marker.sessionId === 'child')!
    expect(__pure.agentMarkerLabel(child)).toBe('same-name')
    expect(__pure.agentMarkerLabel({ ...child, label: '' })).toContain('Teammate')
    expect(__pure.fittedMarkerCount([80, 90, 70], 247)).toBe(2)
  })
  it('requires safe code links and validated Git tracking counts', () => {
    expect(__pure.safeCodeLink('https://host.test/?folder=%2Fw')).toBe(true)
    expect(__pure.safeCodeLink('javascript:alert(1)')).toBe(false)
    expect(__pure.safeCodeLink('https://u:secret@host.test/')).toBe(false)
    expect(__pure.validTracking({ state: 'ahead', ahead: 1, behind: 0 })).toBe(true)
    expect(__pure.validTracking({ state: 'synced', ahead: 1, behind: 0 })).toBe(false)
    expect(__pure.validTracking({ state: 'unknown', ahead: 1 })).toBe(false)
  })
  it('keeps folder opening optional and never interprets browse roots as commands', () => {
    const openTab = vi.fn(),
      service = { features: ['targetedOpen', 'tabMeta'], openTab, getTab: () => true }
    expect(__pure.folderCapability(service)).toBe(true)
    expect(__pure.openFolder(service, 'seat', '/w/a')).toEqual({ ok: true })
    expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ path: '/w/a', meta: { dir: true } }), {
      sessionId: 'seat',
    })
    expect(__pure.openFolder(undefined, 'seat', '/w')).toMatchObject({ ok: false })
    expect(__pure.openFolder(service, 'seat', 'relative')).toMatchObject({ ok: false })
  })
  it('publishes/cleans menu surfaces and optional launcher observations', () => {
    const surface = __pure.createMenuSurfaceState(),
      listener = vi.fn(),
      release = surface.subscribe(listener)
    surface.open('seat', 'title')
    expect(surface.getSnapshot()).toMatchObject({ open: true, sessionId: 'seat' })
    surface.close()
    expect(surface.getSnapshot().open).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    release()
    surface.dispose()
    const state = __pure.createLauncherState(),
      next = vi.fn(),
      detach = state.subscribe(next)
    state.set({ terminalError: 'service' })
    expect(state.getSnapshot().terminalError).toBe('service')
    expect(next).toHaveBeenCalledTimes(1)
    detach()
    state.dispose()
  })
  it('keeps settings changes leaf-scoped and rejects undefined values before transmission', () => {
    expect(__pure.settingsOperations({ codePort: '9990' })).toEqual([
      { op: 'set', path: ['codeServer', 'port'], value: 9990 },
    ])
    expect(() => __pure.settingsOperations({ codePort: undefined } as never)).toThrow('invalid-setting')
    expect(
      __pure.connectionErrors({ ...__pure.settingsValues(undefined, undefined), codeOrigin: 'https://u:secret@host' }),
    ).toHaveProperty('codeOrigin')
    expect(__pure.menuLocations(undefined)).toEqual({ header: false, sessionMenu: false, composer: true })
    expect(__pure.shortcutActions(undefined)).toEqual({ terminal: true, codeServer: true })
  })
  it('reads bounded UTF-8 bodies and rejects oversized or malformed byte streams', async () => {
    expect(await __pure.readSnapshotBody({ ok: true, status: 200, text: async () => 'x' })).toBe('x')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff]))
        controller.close()
      },
    })
    await expect(__pure.readSnapshotBody({ ok: true, status: 200, text: async () => '', body })).rejects.toThrow()
  })
})

describe('typed source directory store ownership', () => {
  it('retains exactly one shared poll, sends only same-origin request facts and reuses an unchanged snapshot', async () => {
    vi.useFakeTimers()
    const value = snapshot(),
      fetch = vi
        .fn<DirectoryFetch>()
        .mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify(value) })
    const store = __pure.createDirectoryStore({ routeUrl: () => 'https://host.test/dev-kit/api/directories', fetch })
    const one = store.retain('seat'),
      two = store.retain('seat'),
      listener = vi.fn(),
      release = store.subscribe('seat', listener)
    await vi.waitFor(() => expect(store.getSnapshot('seat').status).toBe('ready'))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
    const first = store.getSnapshot('seat').snapshot
    store.refresh('seat')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(store.getSnapshot('seat').snapshot).toBe(first))
    expect(fetch.mock.calls[1]![0]).toContain('revision=one')
    one.dispose()
    two.dispose()
    release()
    store.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('contains HTTP errors, detects invalid wire data, and stops an owned late read', async () => {
    vi.useFakeTimers()
    const pending = Promise.withResolvers<Awaited<ReturnType<DirectoryFetch>>>()
    const fetch = vi.fn<DirectoryFetch>().mockReturnValue(pending.promise)
    const store = __pure.createDirectoryStore({ routeUrl: () => 'https://host.test/dev-kit/api/directories', fetch })
    const retained = store.retain('seat')
    retained.dispose()
    store.dispose()
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
    pending.resolve({ ok: true, status: 200, text: async () => JSON.stringify(snapshot()) })
    await pending.promise
    expect(store.size()).toBe(0)
    const invalid = __pure.createDirectoryStore({
      routeUrl: () => 'https://host.test/dev-kit/api/directories',
      fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    })
    const lease = invalid.retain('seat')
    await vi.waitFor(() => expect(invalid.getSnapshot('seat').status).toBe('invalid'))
    lease.dispose()
    invalid.dispose()
  })
})

describe('typed source quick-command library boundary', () => {
  it('rejects malformed command lists and keeps user text literal', () => {
    const command = {
      id: 'abcdefgh',
      kind: 'prompt' as const,
      title: 'title',
      body: '<script>text</script>',
      tags: ['tag'],
      uses: 0,
      createdAt: 0,
      updatedAt: 0,
    }
    expect(__quick.validCommandItem(command)).toBe(true)
    expect(__quick.readCommandLibrary({ commands: [command] })).toEqual([command])
    expect(__quick.readCommandLibrary({ commands: [{ ...command, tags: [1] }] })).toBeUndefined()
  })
  it('preserves a last good library on refresh failure and cleans observations', async () => {
    const command = {
      id: 'abcdefgh',
      kind: 'prompt' as const,
      title: 'title',
      body: 'body',
      tags: [],
      uses: 0,
      createdAt: 0,
      updatedAt: 0,
    }
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ commands: [command] }) })
      .mockRejectedValueOnce(new Error('private'))
    const library = __quick.createCommandLibrary(() => 'https://host.test/dev-kit/api/commands', fetch)
    const listener = vi.fn(),
      release = library.subscribe(listener)
    await library.refresh()
    expect(library.getSnapshot().commands).toEqual([command])
    await library.refresh()
    expect(library.getSnapshot().status).toBe('stale')
    expect(library.getSnapshot().commands).toEqual([command])
    release()
    library.dispose()
  })
})

describe('settings validation and status formatting branches', () => {
  const base = __pure.settingsValues(undefined, undefined)
  it.each([
    [{ codeOrigin: 'http://host.test/path' }, 'codeOrigin'],
    [{ codeOrigin: 'http://user:secret@host.test' }, 'codeOrigin'],
    [{ codeOrigin: 'http://host.test/?q=1' }, 'codeOrigin'],
    [{ codePort: '0' }, 'codePort'],
    [{ codePort: '70000' }, 'codePort'],
    [{ codePort: 'abc' }, 'codePort'],
    [{ codeBasePath: 'relative' }, 'codeBasePath'],
    [{ codeBasePath: '/tools/../x' }, 'codeBasePath'],
    [{ codeBasePath: '/tools/%2e/x' }, 'codeBasePath'],
  ])('flags %j on %s', (patch, key) => {
    expect(__pure.connectionErrors({ ...base, ...patch })).toHaveProperty(key)
  })
  it('accepts the documented connection shapes', () => {
    expect(__pure.connectionErrors(base)).toEqual({})
    expect(
      __pure.connectionErrors({ ...base, codeOrigin: 'https://host.test', codePort: '1', codeBasePath: '/' }),
    ).toEqual({})
    expect(__pure.connectionErrors({ ...base, codeBasePath: '/tools/code/' })).toEqual({})
  })
  it('renders every Git tracking state without inventing counts', () => {
    const t = (key: keyof typeof __pure.text.en) => __pure.text.en[key]
    for (const tracking of [
      { state: 'ahead' as const, ahead: 2, behind: 0 },
      { state: 'behind' as const, ahead: 0, behind: 3 },
      { state: 'diverged' as const, ahead: 1, behind: 1 },
      { state: 'synced' as const, ahead: 0, behind: 0 },
      { state: 'no-upstream' as const },
      { state: 'detached' as const },
      { state: 'unborn' as const },
      { state: 'unknown' as const },
    ]) {
      const title = __pure.gitStatusTitle({ state: 'clean', tracking, checkedAt: 1 }, t)
      expect(title.length).toBeGreaterThan(0)
      const indicators = __pure.gitIndicators({ state: 'dirty', tracking, checkedAt: 1 }, t)
      expect(indicators.length).toBeGreaterThanOrEqual(1)
    }
    expect(__pure.gitIndicators(undefined, t)).toEqual([])
    expect(__pure.gitIndicators({ state: 'non-git', checkedAt: 1 }, t)).toEqual([])
  })
  it('maps every action failure reason to a message and falls back safely', () => {
    const t = (key: keyof typeof __pure.text.en) => __pure.text.en[key]
    for (const reason of [
      'folder-unavailable',
      'popup-unconfirmed',
      'popup-blocked',
      'cross-site',
      'https-required',
      'sidebar-unavailable',
      'terminal-unavailable',
      'code-server-unavailable',
      'cancelled',
      'unsupported',
      'creation',
      'limit',
      'capacity',
      'service',
      'timeout',
      'directory',
      'input',
    ]) {
      const message = __pure.actionMessage(reason, t)
      expect(message.length).toBeGreaterThan(0)
      expect(message).not.toBe(reason)
    }
    expect(__pure.actionMessage(undefined, t)).toBe(t('actionFailed'))
    expect(__pure.actionMessage('unknown-reason', t)).toBe(t('actionFailed'))
  })
})
