import { describe, expect, it, vi } from 'vitest'
import { bundleText, elements, hookDriver, loadClient, snapshot, renderOpenDirectoryMenu } from './harness.ts'

describe('bounded priority Agent tags', () => {
  it('puts main first then children by latest own activity, independent of UUID/input/checkout use order', async () => {
    const { client } = await loadClient(),
      data = snapshot(),
      child = data.agents[1]!
    data.agents = [
      { ...child, sessionId: 'z-new', lastActivityTime: 900 },
      { ...child, sessionId: 'a-old', lastActivityTime: 100 },
      { ...data.agents[0]!, lastActivityTime: 0 },
      { ...child, sessionId: 'm-mid', lastActivityTime: 500 },
    ]
    const input = data.agents.map(({ sessionId }) => ({ sessionId })),
      before = [...input]
    expect(client.__pure.orderAgentMarkers(input, data).map((a: any) => a.sessionId)).toEqual([
      'seat',
      'z-new',
      'm-mid',
      'a-old',
    ])
    expect(input).toEqual(before)
    data.agents.reverse()
    expect(client.__pure.orderAgentMarkers(input, data).map((a: any) => a.sessionId)).toEqual([
      'seat',
      'z-new',
      'm-mid',
      'a-old',
    ])
  })
  it('falls back to known history for old snapshots, ties deterministically and never uses source seq across Agents', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    expect(client.__pure.agentActivityTime(data.agents[0])).toBe(200)
    data.agents[1]!.directories[0]!.lastTime = 600
    expect(client.__pure.agentActivityTime(data.agents[1])).toBe(600)
    expect(client.__pure.agentActivityTime({ lastActivityTime: 0, directories: [{ lastTime: 999 }] })).toBe(0)
    expect(client.__pure.agentActivityTime({})).toBe(0)
    const rows = [{ sessionId: 'z' }, { sessionId: 'a' }]
    expect(client.__pure.orderAgentMarkers(rows, data).map((a: any) => a.sessionId)).toEqual(['a', 'z'])
  })
  it.each([
    [[], 100, 0],
    [[80, 90, 70], 250, 3],
    [[80, 90, 70], 247, 2],
    [[80, 90, 70], 80, 1],
    [[80, 90, 70], 79, 0],
    [[80, 900, 30], 150, 1],
  ])('shows only a complete ordered prefix %j in %s px', async (widths, budget, count) => {
    const { client } = await loadClient()
    expect(client.__pure.fittedMarkerCount(widths, budget)).toBe(count)
  })
  it('hides full overflow tags and remeasures all candidates when more space becomes available', async () => {
    const { client, window } = await loadClient()
    ;(window as any).getComputedStyle = () => ({ columnGap: '4px' })
    const items = [80, 90, 70].map((width) => ({
      hidden: false,
      getBoundingClientRect: () => ({ width }),
      removeAttribute: vi.fn(),
      setAttribute: vi.fn(),
    }))
    let budget = 170
    const group = {
      children: items,
      style: { width: '' },
      dataset: {} as any,
      getBoundingClientRect: () => ({ width: budget }),
    }
    const root = { querySelectorAll: () => [group] }
    client.__pure.fitAgentMarkers(root)
    expect(items.map((i) => i.hidden)).toEqual([false, true, true])
    expect(group.style.width).toBe('80px')
    expect(items[1]!.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true')
    budget = 248
    client.__pure.fitAgentMarkers(root)
    expect(items.map((i) => i.hidden)).toEqual([false, false, false])
    expect(group.style.width).toBe('248px')
  })
  it('uses the full remaining parent width after unpressured path/title and Git siblings, not a 60% cap', async () => {
    const { client, window } = await loadClient()
    ;(window as any).getComputedStyle = () => ({ columnGap: '4px', paddingLeft: '0px', paddingRight: '0px' })
    const items = [80, 90, 70].map((width) => ({
      hidden: false,
      getBoundingClientRect: () => ({ width }),
      removeAttribute() {},
      setAttribute() {},
    }))
    const group: any = { children: items, style: {}, dataset: {} }
    const sibling = { getBoundingClientRect: () => ({ width: 40 }) }
    group.parentElement = { children: [sibling, group], getBoundingClientRect: () => ({ width: 294 }) }
    client.__pure.fitAgentMarkers({ querySelectorAll: () => [group] })
    expect(items.map((i) => i.hidden)).toEqual([false, false, false])
    expect(group.style.width).toBe('248px')
  })
  it('uses the same sorted fit group for workspace and ordinary rows, keeping title unshrinkable', async () => {
    const driver = hookDriver(),
      { client } = await loadClient(driver.react),
      data = snapshot(),
      child = data.agents[1]!
    data.agents = [
      data.agents[0]!,
      { ...child, sessionId: 'a-old', directories: data.agents[0]!.directories, lastActivityTime: 100 },
      { ...child, sessionId: 'z-new', directories: data.agents[0]!.directories, lastActivityTime: 900 },
    ]
    data.agents.forEach((agent) => {
      agent.currentCwd = '/workspace'
    })
    const store = {
      getSnapshot: () => ({ status: 'ready', snapshot: data }),
      subscribe: () => () => {},
      retain: () => ({ dispose() {} }),
      refresh() {},
    }
    const tree = renderOpenDirectoryMenu(driver, client, {
      ctx: { get: () => undefined },
      store,
      launcherState: client.__pure.createLauncherState(),
      sessionId: 'seat',
      surface: 'dialog',
    })
    const groups = elements(tree).filter((e) => e.props['data-agent-markers'])
    expect(groups.length).toBeGreaterThan(1)
    for (const group of groups)
      expect(
        elements(group)
          .filter((e) => e.props['data-agent-id'])
          .map((e) => e.props['data-agent-id']),
      ).toEqual(['seat', 'z-new', 'a-old'])
    expect(bundleText).toContain('white-space:nowrap')
    expect(bundleText).toContain('[hidden]{display:none}')
    driver.dispose()
  })
  it('rejects malformed activity times but accepts additive old/new wire payloads', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    expect(client.__pure.validSnapshot(data, 'seat')).toBe(true)
    for (const time of [-1, NaN, Infinity, '900']) {
      ;(data.agents[0] as any).lastActivityTime = time
      expect(client.__pure.validSnapshot(data, 'seat')).toBe(false)
    }
    data.agents[0]!.lastActivityTime = 0
    expect(client.__pure.validSnapshot(data, 'seat')).toBe(true)
  })
})
