import { describe, expect, it, vi } from 'vitest'
import { elements, hookDriver, loadClient, snapshot } from './harness.ts'

/** A live form stub: `set` swaps the value and notifies, exactly like the Host ConfigForm. */
function formWith(value: Record<string, unknown>) {
  let current = { status: 'ready', writable: true, revision: 3, value }
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    mutate: vi.fn(async () => true),
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
    replace(next: Record<string, unknown>) {
      current = { ...current, value: { ...current.value, ...next }, revision: current.revision + 1 }
      for (const listener of listeners) listener()
    },
    get value() {
      return current.value
    },
  }
}

async function menu(value: Record<string, unknown>) {
  const driver = hookDriver(),
    { client } = await loadClient(driver.react),
    data = snapshot(),
    form = formWith(value)
  const store = {
    getSnapshot: () => ({ status: 'ready', snapshot: data }),
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh: vi.fn(),
  }
  // Dirty checkout plus two Agents: both badge families have something to draw.
  data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1, tracking: { state: 'synced' } } } as never
  const launcherState = client.__pure.createLauncherState()
  const props = {
    ctx: { get: () => undefined },
    store,
    launcherState,
    form,
    t: (key: string) => client.__pure.text.en[key] ?? key,
    sessionId: 'seat',
    visible: true,
  }
  const render = () => driver.render(client.HeaderDirectoryMenu, props)
  elements(render())
    .find((e) => e.type === 'Button')!
    .props.onClick()
  return { driver, client, data, form, render }
}

describe('one switch per feature module', () => {
  it('treats the directory module switch as a master gate over both seats', async () => {
    const { client } = await loadClient()
    const locations = client.__pure.menuLocations
    expect(locations({ menuInHeader: true, menuInSessionMenu: true })).toEqual({
      header: true,
      sessionMenu: true,
      composer: true,
    })
    // Positions stay saved; the module switch decides whether either seat renders.
    expect(locations({ directoryMenu: false, menuInHeader: true, menuInSessionMenu: true })).toEqual({
      header: false,
      sessionMenu: false,
      composer: false,
    })
    expect(locations({ directoryMenu: true, menuInHeader: false, menuInSessionMenu: true })).toEqual({
      header: false,
      sessionMenu: true,
      composer: true,
    })
  })
  it('hides Git and Agent row badges without dropping the rows or their actions', async () => {
    const on = await menu({ gitStatus: true, agentMarkers: true })
    expect(elements(on.render()).some((e) => e.props['data-git-state'] !== undefined)).toBe(true)
    expect(elements(on.render()).some((e) => e.props['data-agent-markers'])).toBe(true)
    on.driver.dispose()

    const off = await menu({ gitStatus: false, agentMarkers: false })
    const tree = off.render()
    expect(elements(tree).some((e) => e.props['data-git-state'] !== undefined)).toBe(false)
    expect(elements(tree).some((e) => e.props['data-agent-markers'])).toBe(false)
    // The menu itself keeps working: rows, folder actions and shortcuts remain.
    expect(elements(tree).filter((e) => e.props['data-directory-path']).length).toBeGreaterThan(0)
    expect(elements(tree).some((e) => e.props['aria-label']?.startsWith('Terminal:'))).toBe(true)
    off.driver.dispose()
  })
  it('follows a live switch change without a re-render of the Host', async () => {
    const f = await menu({ gitStatus: true })
    expect(elements(f.render()).some((e) => e.props['data-git-state'] !== undefined)).toBe(true)
    f.form.replace({ gitStatus: false })
    expect(elements(f.render()).some((e) => e.props['data-git-state'] !== undefined)).toBe(false)
    f.driver.dispose()
  })
})
