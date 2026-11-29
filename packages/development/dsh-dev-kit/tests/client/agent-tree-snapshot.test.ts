import { expect, it } from 'vitest'
import { treeSnapshotData } from '../../src/client/tree/snapshot.ts'
import { snapshot } from './snapshot-fixture.ts'
it('keeps aggregate MRU distinct from workspace/cwd/pins and retains the removed first target instead of marking a runner-up', () => {
  const data = snapshot()
  data.agents[0]!.directories[0]!.lastTime = 1000
  data.agents[0]!.directories[1]!.lastTime = 2000
  const root = { ...data.agents[0]!.directories[0]!, id: 'root', path: '/workspace', lastTime: 99999 }
  data.agents[0]!.directories.push(root)
  let result = treeSnapshotData('seat', data, 'ready')
  expect(result.recentPath).toBe('/workspace/b')
  expect(result.checkouts.map((row) => row.path)).not.toContain('/workspace')
  expect(result.workspaceMeta).toMatchObject({ path: '/workspace', branch: 'a' })
  for (const agent of data.agents)
    for (const directory of agent.directories) if (directory.path === '/workspace/b') directory.presence = 'removed'
  result = treeSnapshotData('seat', data, 'ready')
  expect(result.recentPath).toBe('/workspace/b')
  expect(result.checkouts.map((row) => row.path)).toEqual(['/workspace/b', '/workspace/a'])
})
it('fails closed on a changed scope and keeps workspace filtering and Git switch semantics', () => {
  const data = snapshot()
  expect(treeSnapshotData('other', data, 'ready')).toMatchObject({
    status: 'loading',
    checkouts: [],
    workspaceRoot: null,
  })
  data.agents[0]!.directories.push({ ...data.agents[0]!.directories[0]!, id: 'out', path: '/outside', lastTime: 1000 })
  expect(treeSnapshotData('seat', data, 'ready').recentPath).not.toBe('/outside')
  expect(treeSnapshotData('seat', data, 'ready', { workspaceOnly: false, gitStatus: false })).toMatchObject({
    recentPath: '/outside',
  })
  expect(treeSnapshotData('seat', undefined, 'failed')).toMatchObject({ status: 'failed', checkouts: [] })
})

it.each(['unresolved', 'inaccessible', 'removed'] as const)(
  'retains historical filter membership and exact newest target under %s metadata',
  (presence) => {
    const data = snapshot()
    const initial = treeSnapshotData('seat', data, 'ready')
    for (const agent of data.agents) for (const row of agent.directories) row.presence = presence
    const next = treeSnapshotData('seat', data, 'ready')
    expect(next.checkouts.map((row) => row.path)).toEqual(initial.checkouts.map((row) => row.path))
    expect(next.recentPath).toBe(initial.recentPath)
  },
)
it.each(['present', 'inaccessible', 'unresolved'] as const)(
  'keeps workspace-only history browsable with partial coverage and %s root metadata',
  (presence) => {
    const data = snapshot()
    const agent = data.agents[0]!
    const root = {
      ...agent.directories[0]!,
      id: 'root',
      path: '/workspace',
      repo: 'my-workdir',
      branch: 'main',
      presence,
      uses: 134,
    }
    agent.directories = [root]
    agent.history = [{ ...agent.history[0]!, directoryIds: [root.id], directoryId: root.id }]
    data.agents = [agent]
    data.coverage = {
      ...data.coverage,
      status: 'partial',
      unknownExecutions: 122,
      unresolvedPaths: 4,
      notes: ['shell-internal-directories-unknown'],
    }
    const result = treeSnapshotData('seat', data, 'ready')
    expect(result).toMatchObject({ status: 'ready', workspaceRoot: '/workspace', checkouts: [] })
    expect(result.recentPath).toBeUndefined()
    if (presence === 'present') expect(result.workspaceMeta).toMatchObject({ repo: 'my-workdir', branch: 'main' })
  },
)
it('does not interpret a partial empty ownership index as a never-used session', () => {
  const data = snapshot()
  data.agents = []
  data.coverage.status = 'partial'
  expect(treeSnapshotData('seat', data, 'ready')).toMatchObject({ status: 'loading', checkouts: [] })
  data.coverage.status = 'complete'
  expect(treeSnapshotData('seat', data, 'ready').status).toBe('ready')
})
it('carries agent ownership decorations unless the marker switch is off', () => {
  const data = snapshot()
  const decorated = treeSnapshotData('seat', data, 'ready')
  expect(decorated.checkouts[0]?.agents?.length).toBeGreaterThan(0)
  expect(decorated.checkouts[0]?.agents?.[0]).toMatchObject({
    sessionId: expect.any(String),
    label: expect.any(String),
  })
  const plain = treeSnapshotData('seat', data, 'ready', { agentMarkers: false })
  expect(plain.checkouts[0]?.agents).toBeUndefined()
})

it('omits agent chips when only the seat agent ran', () => {
  const data = snapshot()
  data.agents = [data.agents[0]!]
  const result = treeSnapshotData('seat', data, 'ready')
  expect(result.checkouts.length).toBeGreaterThan(0)
  expect(result.checkouts.every((row) => row.agents === undefined)).toBe(true)
})
