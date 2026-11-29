import { describe, expect, it, vi } from 'vitest'
import { bundleText, contents, elements, hookDriver, loadClient, snapshot } from './harness.ts'

describe('latest task activity and current-cwd markers', () => {
  it('takes the latest timestamp across task Agents independently of committed cwd and input order', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    data.agents[1]!.directories = [{ ...data.agents[1]!.directories[0]!, lastTime: 900 }]
    expect(p.latestTaskDirectory(data)).toMatchObject({
      path: '/workspace/b',
      time: 900,
      agent: { sessionId: 'child' },
    })
    expect(p.currentCwdTargets(data).get('seat')).toBe(p.checkoutKey(data.agents[0]!.directories[0]))
    const latest = p.latestTaskDirectory(data)
    data.agents.reverse()
    expect(p.latestTaskDirectory(data)).toEqual(latest)
  })
  it('includes recorded workspace use in the summary without inserting it into MRU, and counts simultaneous paths', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    data.agents[0]!.directories.push({
      ...data.agents[0]!.directories[0]!,
      id: 'workspace',
      path: '/workspace',
      lastTime: 800,
    })
    data.agents[0]!.directories[0]!.lastTime = 800
    expect(p.latestTaskDirectory(data)).toMatchObject({ time: 800, additional: 1 })
    expect(client.aggregateRecentDirectories(data).some((row: any) => row.path === '/workspace')).toBe(false)
    data.agents[0]!.directories[0]!.lastTime = 700
    expect(p.latestTaskDirectory(data).path).toBe('/workspace')
  })
  it('does not manufacture a recent time or opaque external cwd', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    data.agents.forEach((agent) => {
      agent.history = []
      agent.directories.forEach((d) => {
        d.lastTime = 0
      })
    })
    expect(p.latestTaskDirectory(data)).toBeUndefined()
    data.agents[1]!.currentCwd = null
    expect(p.currentCwdTargets(data).has('child')).toBe(false)
    data.agents[1]!.currentCwd = '/workspace/b'
    data.agents[1]!.coverage = { ...data.agents[1]!.coverage, status: 'start-only' }
    expect(p.currentCwdTargets(data).has('child')).toBe(false)
  })
  it('matches longest checkout boundary, including nested submodules and multiple Agent users', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    const sub = {
      ...data.agents[0]!.directories[0]!,
      id: 'sub',
      path: '/workspace/a/vendor/sub',
      kind: 'submodule' as const,
    }
    data.agents[0]!.directories.push(sub)
    data.agents[0]!.currentCwd = '/workspace/a/vendor/sub/src'
    data.agents[1]!.currentCwd = '/workspace/a/vendor/sub'
    expect([...p.currentCwdTargets(data).values()]).toEqual([p.checkoutKey(sub), p.checkoutKey(sub)])
    data.agents[0]!.currentCwd = '/workspace/ab'
    expect(p.currentCwdTargets(data).get('seat')).toBe('workspace')
    expect(p.containsCwd('/workspace/a', '/workspace/ab')).toBe(false)
    expect(p.containsCwd('/workspace/a', '/workspace/a\\src')).toBe(false)
    expect(p.containsCwd('C:\\work\\repo', 'C:/work/repo/src')).toBe(true)
  })
  it('keeps the newest activity even when that checkout is no longer accessible', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents[0]!.directories[0]!.presence = 'removed'
    expect(client.__pure.latestTaskDirectory(data)).toMatchObject({ path: '/workspace/a', time: 200 })
  })
  it('does not mark unresolved cwd as a confirmed workspace location', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents[0]!.currentCwd = '/workspace/unknown/src'
    data.agents[0]!.unresolvedPaths = [
      { path: '/workspace/unknown', inputPath: '/workspace/unknown', sourceSeq: 9, presence: 'inaccessible' },
    ]
    expect(client.__pure.currentCwdTargets(data).has('seat')).toBe(false)
    expect(client.__pure.containsCwd('C:\\Work\\Repo', 'c:/work/repo/src')).toBe(true)
    expect(client.__pure.containsCwd('\\\\Server\\Share\\Repo', '\\\\server\\share\\repo\\src')).toBe(true)
  })
  it('does not assign cwd to ambiguous repository epochs or a removed checkout', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      p = client.__pure
    const old = data.agents[0]!.directories[0]!
    data.agents[0]!.directories.push({ ...old, id: 'replacement' })
    expect(p.currentCwdTargets(data).has('seat')).toBe(false)
    data.agents[0]!.directories.pop()
    old.presence = 'removed'
    expect(p.currentCwdTargets(data).has('seat')).toBe(false)
  })
  it('renders the desktop summary and per-Agent cwd tags without changing sort order or menu actions', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot()
    const store = {
      getSnapshot: () => ({ status: 'ready', snapshot: data }),
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      refresh: vi.fn(),
    }
    const launcherState = client.__pure.createLauncherState()
    const props = { ctx: { get: () => undefined }, store, launcherState, sessionId: 'seat', visible: true }
    let tree = driver.render(client.HeaderDirectoryMenu, props)
    const summary = elements(tree).find((item) => item.props['data-dev-kit'] === 'header-summary')!
    // The header shows only the checkout root name, never an inner path.
    expect(contents(summary).trim()).toBe('a')
    expect(summary.props.title).toContain('Main Agent · Current cwd: /workspace/a/src')
    expect(bundleText).toContain('@media (width<=767px)')
    expect(bundleText).toContain('display:none')
    elements(tree)
      .find((item) => item.type === 'Button')!
      .props.onClick()
    tree = driver.render(client.HeaderDirectoryMenu, props)
    const markers = elements(tree).filter((item) => item.props['data-current-cwd'])
    expect(markers).toHaveLength(2)
    expect(markers.some((item) => item.props.title.includes('/workspace/a/src'))).toBe(true)
    expect(markers.every((item) => contents(item).includes('cwd'))).toBe(true)
    expect(client.aggregateRecentDirectories(data).map((row: any) => row.id)).toEqual(['a', 'b'])
    driver.dispose()
  })
})
