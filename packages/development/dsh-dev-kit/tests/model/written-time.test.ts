import { describe, expect, it } from 'vitest'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.ts'
import { executionReceipt, type CallInput } from '../../src/directory-activity/adapters.ts'
import { enrichFacts, materializeHistory, type PathResolver } from '../../src/directory-activity/history.ts'

const source = (id = 'seat') => ({
  sessionId: id,
  workspaceRoot: '/w',
  inheritedEventCount: 0,
  sourceThroughSeq: -1,
  events: [],
})
const resolver: PathResolver = {
  resolve: async (use) => ({
    ...use,
    resolved: true,
    presence: 'present',
    checkout: {
      id: '/w/repo',
      repositoryId: 'git',
      repo: 'repo',
      branch: 'main',
      kind: 'primary',
      path: '/w/repo',
      presence: 'present',
    },
  }),
}
const call = (id: string, time: number, seq = 0): CallInput => ({
  callId: id,
  rootCallId: id,
  name: 'edit',
  args: { file_path: '/w/repo/file' },
  cwd: '/w',
  sourceSeq: seq,
  time,
})
const mutation = { isError: false, value: { path: '/w/repo/file', before: 'old', after: 'new' } }
function start(collector: ActivityCollector, id = 'a', seq = 0, time = 10) {
  collector.accept({
    seq,
    time,
    type: 'tool/call',
    data: { callId: id, name: 'edit', arguments: '{"file_path":"/w/repo/file"}' },
  })
  return collector.calls.get(id)!
}
function end(collector: ActivityCollector, id = 'a', seq = 1, time = 2000) {
  collector.accept({
    seq,
    time,
    type: 'tool/result',
    data: { message: { toolCallId: id }, meta: { path: '/w/repo/file' } },
  })
}

describe('paired committed write result time', () => {
  it('uses result append time after the canonical observer, not call start or observation wall-clock', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const c = start(collector)
    collector.final(c, mutation)
    expect(collector.state.receipts[0]?.paths[0]?.writtenAt).toBeUndefined()
    end(collector, 'a', 1, 1234567890000)
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories[0]?.lastWrittenAt).toBe(1234567890000)
    expect(view.directories[0]?.lastTime).toBe(10)
  })
  it('preserves a durable result timestamp until later canonical proof supplies the missing write bit', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const c = start(collector)
    end(collector)
    collector.final(c, mutation)
    expect((await materializeHistory(collector.state, resolver)).directories[0]?.lastWrittenAt).toBe(2000)
  })
  it('keeps the greatest confirmed write epoch across compaction, later reads, and wall-clock rollback', async () => {
    const collector = new ActivityCollector(initialActivity(source()), 2)
    const a = start(collector)
    collector.final(a, mutation)
    end(collector, 'a', 1, 5000)
    await enrichFacts(collector.state, resolver)
    collector.compact()
    const b = start(collector, 'b', 2, 6000)
    collector.final(b, mutation)
    end(collector, 'b', 3, 4000)
    await enrichFacts(collector.state, resolver)
    collector.compact()
    const c = { ...call('read', 10000, 4), name: 'read' }
    collector.acceptReceipt(
      executionReceipt(c, { isError: false, value: { path: '/w/repo/file' }, completedTime: 11000 }),
    )
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories[0]?.lastWrittenAt).toBe(5000)
    expect(view.directories[0]?.lastTime).toBe(10000)
    expect((await materializeHistory(structuredClone(collector.state), resolver)).directories[0]?.lastWrittenAt).toBe(
      5000,
    )
  })
  it('never borrows access time for old writes with missing completion metadata', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt(executionReceipt(call('old', 9000), mutation))
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories[0]?.written).toBe(true)
    expect(view.directories[0]?.lastWrittenAt).toBeUndefined()
    collector.state.facts = []
    expect((await materializeHistory(collector.state, resolver, 1, view)).directories[0]?.lastWrittenAt).toBeUndefined()
  })
  it('stamps a late canonical upgrade without replaying activity or losing its frozen identity', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (let index = 0; index < 2; index++) {
      start(collector, String(index), index * 2, index + 10)
      end(collector, String(index), index * 2 + 1, index + 2000)
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    collector.final(call('1', 11, 2), mutation)
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories[0]?.lastWrittenAt).toBe(2001)
    expect(view.directories[0]?.uses).toBe(2)
    expect(view.history[0]?.lastTime).toBe(11)
  })
  it('isolates Agents and workspace roots while preserving a root write timestamp', async () => {
    const a = new ActivityCollector(initialActivity(source('a'))),
      b = new ActivityCollector(initialActivity(source('b')))
    a.acceptReceipt(
      executionReceipt(
        { ...call('root', 10), args: { file_path: '/w/config' } },
        { isError: false, value: { path: '/w/config', before: 'old', after: 'new' }, completedTime: 999 },
      ),
    )
    const nonGit: PathResolver = { resolve: async (use) => ({ ...use, resolved: true, presence: 'present' }) }
    const va = await materializeHistory(a.state, nonGit),
      vb = await materializeHistory(b.state, nonGit)
    expect(va.writtenWorkspace).toBe('/w')
    expect(va.writtenWorkspaceAt).toBe(999)
    expect(vb.writtenWorkspaceAt).toBeUndefined()
    a.state.facts = []
    expect((await materializeHistory(a.state, nonGit, 1, va)).writtenWorkspaceAt).toBe(999)
  })
  it.each([-1, NaN, Infinity, 9e15])('does not retain invalid result times %s', (completedTime) => {
    const receipt = executionReceipt(call('a', 10), { ...mutation, completedTime })
    expect(receipt.completedTime).toBeUndefined()
    expect(receipt.paths[0]?.writtenAt).toBeUndefined()
  })
})
