import { describe, expect, it } from 'vitest'
import { loadClient, snapshot } from './harness.ts'

describe('task-wide checkout MRU aggregation', () => {
  it('loads the package and shared exports with matching dictionaries', async () => {
    const { client, id } = await loadClient()
    expect(id).toBe('@vuact/dsh-dev-kit')
    expect(Object.keys(client.__pure.text.en).sort()).toEqual(Object.keys(client.__pure.text.zh).sort())
    expect(client.inject).toEqual([
      'slots',
      'locale',
      'layout',
      'configForms',
      'uiWorkspace',
      'uiSession',
      'sessions',
      'conversation',
      'contextMenus',
      'sidebarRight',
      'sidebarRightTabs',
      'webTerminals',
      'remote',
      'remote.terminal',
      'shortcuts',
    ])
    for (const key of [
      'HeaderDirectoryMenu',
      'useDirectorySnapshot',
      'acquireDirectoryStore',
      'aggregateRecentDirectories',
    ])
      expect(typeof client[key]).toBe('function')
    expect(client.__pure.createView).toBeUndefined()
  })
  it('deduplicates A→B→A into A/B, preserves source histories and merges Agent markers', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    const rows = client.aggregateRecentDirectories(data)
    expect(rows.map((item: any) => item.id)).toEqual(['a', 'b'])
    expect(rows[0].lastTime).toBe(200)
    expect(rows[1].markerAgents.map((item: any) => item.sessionId)).toEqual(['child', 'seat'])
    expect(data.agents[0]!.history.map((item) => item.directoryId)).toEqual(['a', 'b', 'a'])
    expect(data.agents[0]!.currentCwd).toBe('/workspace/a/src')
  })
  it('excludes only the task workspace root even when it is Git, not child startup checkout', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents[0]!.directories.push({ ...data.agents[0]!.directories[0]!, id: 'workspace-git', path: '/workspace/' })
    data.agents[0]!.history.push({
      ...data.agents[0]!.history[0]!,
      id: 'root-use',
      directoryIds: ['workspace-git'],
      lastTime: 500,
    })
    data.agents[1]!.startCwd = '/workspace/b'
    const rows = client.aggregateRecentDirectories(data)
    expect(rows.map((item: any) => item.path)).toEqual(['/workspace/a', '/workspace/b'])
    expect(rows.find((item: any) => item.id === 'b').markerAgents).toHaveLength(2)
  })
  it('sorts by max lastTime and stable ties, never cross-Agent seq or result array order', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents[0]!.history[2]!.sourceSeq = 99999
    data.agents[1]!.history[0]!.sourceSeq = 1
    data.agents[1]!.history[0]!.lastTime = 300
    const rows = client.aggregateRecentDirectories(data)
    expect(rows.map((item: any) => item.id)).toEqual(['b', 'a'])
    data.agents[0]!.history[2]!.lastTime = 300
    const tied = client.aggregateRecentDirectories(data)
    data.agents.reverse()
    expect(client.aggregateRecentDirectories(data)).toEqual(tied)
    expect(tied[0].newestSessionId).toBe('child')
  })
  it('uses additive directory timestamps when trimmed history no longer has its interval', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    Object.assign(data.agents[1]!.directories[0]!, { lastTime: 600 })
    data.agents[1]!.history = []
    expect(client.aggregateRecentDirectories(data)[0].id).toBe('b')
    expect(client.aggregateRecentDirectories(data)[0].lastTime).toBe(600)
  })
  it('keeps same branch/repo in separate worktrees and same-path repository epochs separate', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents[0]!.directories[1]!.repo = data.agents[0]!.directories[0]!.repo
    data.agents[0]!.directories[1]!.branch = data.agents[0]!.directories[0]!.branch
    data.agents[0]!.directories.push({
      ...data.agents[0]!.directories[0]!,
      id: 'new-identity',
      repositoryId: 'new-repo',
    })
    const rows = client.aggregateRecentDirectories(data)
    expect(rows).toHaveLength(3)
    expect(new Set(rows.map((item: any) => item.key)).size).toBe(3)
    expect(rows.filter((item: any) => item.path === '/workspace/a')).toHaveLength(2)
  })
  it('uses the same timestamp for simultaneous groups, marks opaque providers and disables removed roots', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    data.agents = [data.agents[0]!]
    data.agents[0]!.history = [{ ...data.agents[0]!.history[0]!, directoryIds: ['a', 'b'], lastTime: 100 }]
    data.agents[0]!.coverage.status = 'start-only'
    data.agents[0]!.directories[0]!.presence = 'removed'
    const rows = client.aggregateRecentDirectories(data)
    expect(rows.every((item: any) => item.lastTime === 100 && item.startOnly)).toBe(true)
    expect(client.__pure.canBrowse(rows.find((item: any) => item.id === 'a'))).toBe(false)
  })
  it('uses human Agent labels without duplicated session prefixes', async () => {
    const { client } = await loadClient(),
      label = client.__pure.agentMarkerLabel
    const t = (key: string) => client.__pure.text.zh[key]
    expect(label({ relation: 'seat', label: 'session-7238', sessionId: 'session-7238bdbf-f63c' }, t)).toBe('主 Agent')
    expect(label({ relation: 'teammate', label: 'frontend', sessionId: 'session-a1234567' }, t)).toBe('frontend')
    expect(label({ relation: 'subagent', label: 'session-a123', sessionId: 'session-a1234567' }, t)).toBe(
      '子 Agent · a123',
    )
    expect(label({ relation: 'teammate', label: '', sessionId: 'session-b4567890' }, t)).toBe('队友 · b456')
  })
  it('validates wire shape and budget without inferring or silently truncating', async () => {
    const { client } = await loadClient(),
      p = client.__pure,
      data = snapshot()
    expect(p.validSnapshot(data, 'seat')).toBe(true)
    expect(p.validSnapshot(data, 'foreign')).toBe(false)
    expect(p.validSnapshot({ ...data, schemaVersion: 2 }, 'seat')).toBe(false)
    const malformedTime = snapshot()
    Object.assign(malformedTime.agents[0]!.directories[0]!, { lastTime: 'not-a-time' })
    expect(p.validSnapshot(malformedTime, 'seat')).toBe(false)
    expect(p.validPath('/work/a?#name')).toBe(true)
    expect(p.validPath('C:\\work\\a')).toBe(true)
    expect(p.validPath('https://host')).toBe(false)
    expect(p.validPath('/work\nunsafe')).toBe(false)
    data.agents[0]!.history[0]!.directoryIds = ['missing']
    expect(p.validSnapshot(data, 'seat')).toBe(false)
    expect(p.validSnapshot({ ...snapshot(), agents: Array(129).fill(snapshot().agents[0]) }, 'seat')).toBe(false)
  })
})
