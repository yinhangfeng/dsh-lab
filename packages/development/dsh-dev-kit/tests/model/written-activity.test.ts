import { describe, expect, it } from 'vitest'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.js'
import { executionReceipt, type CallInput, type FinalOutcome } from '../../src/directory-activity/adapters.js'
import { enrichFacts, materializeHistory, type PathResolver } from '../../src/directory-activity/history.js'

const source = (sessionId = 'seat', inheritedEventCount = 0) => ({
  sessionId,
  inheritedEventCount,
  workspaceRoot: '/workspace',
  sourceThroughSeq: -1,
  events: [],
})
const call = (name = 'edit', sourceSeq = 1): CallInput => ({
  callId: String(sourceSeq),
  rootCallId: String(sourceSeq),
  name,
  args: { file_path: '/workspace/a/file' },
  cwd: '/workspace',
  sourceSeq,
  time: sourceSeq,
})
const receipt = (path: string, seq: number, written = false) =>
  executionReceipt(
    { ...call(written ? 'write' : 'read', seq), args: { file_path: path } },
    { isError: false, value: { path, before: null, after: 'private body', operation: 'create' } },
  )
const resolver: PathResolver = {
  resolve: async (use) => {
    const root = use.path.startsWith('/workspace/a/sub/')
      ? '/workspace/a/sub'
      : use.path.split('/').slice(0, 3).join('/')
    return {
      ...use,
      presence: 'present',
      resolved: true,
      checkout: {
        id: root,
        repositoryId: root + '/.git',
        repo: root,
        branch: 'main',
        kind: root.endsWith('/sub') ? 'submodule' : 'primary',
        path: root,
        presence: 'present',
      },
    }
  },
}

describe('positive Agent directory mutation evidence', () => {
  it.each([
    ['write', { path: '/workspace/a/file', operation: 'create', before: null, after: '' }],
    ['write', { path: '/workspace/a/file', operation: 'update', before: 'a', after: 'b' }],
    ['edit', { path: '/workspace/a/file', before: 'a', after: 'b' }],
  ])('reduces a canonical %s actual change to a content-free positive bit', (name, value) => {
    const result = executionReceipt(call(name), { isError: false, value })
    expect(result.paths[0]?.written).toBe(true)
    expect(JSON.stringify(result)).not.toContain('before')
    expect(JSON.stringify(result)).not.toContain('after')
  })
  it.each([
    ['read', { value: { path: '/workspace/a/file', before: 'a', after: 'b' } }],
    ['edit', { value: { path: '/workspace/a/file', before: 'same', after: 'same' } }],
    ['write', { value: { path: '/workspace/a/file', operation: 'update', before: null, after: 'unknown basis' } }],
    ['edit', { value: { path: '/workspace/a/file' } }],
    [
      'edit',
      { isError: true, errorCode: 'PERMISSION_DENIED', value: { path: '/workspace/a/file', before: 'a', after: 'b' } },
    ],
    [
      'bash',
      {
        value: { kind: 'foreground', cwd: '/workspace/a', exitCode: 0 },
        meta: { path: '/workspace/a/file', diffs: [{ path: '/workspace/a/file', oldText: 'a', newText: 'b' }] },
      },
    ],
  ])('does not call %s reads, no-ops, unknown bases, denied or Shell success written', (name, outcome) => {
    expect(executionReceipt(call(name), { isError: false, ...outcome }).paths.every((path) => !path.written)).toBe(true)
  })
  it('recovers positive write/edit proof only from result-owned durable metadata', () => {
    for (const [name, meta] of [
      ['write', { operation: 'create', path: '/workspace/a/file', diffs: [] }],
      ['edit', { path: '/workspace/a/file', diffs: [{ path: '/workspace/a/file', oldText: 'old', newText: 'new' }] }],
    ] as const)
      expect(executionReceipt(call(name), { isError: false, meta }).paths[0]?.written).toBe(true)
    expect(
      executionReceipt(call(), {
        isError: false,
        meta: { path: '/workspace/a/file', diffs: [{ path: '/wrong', oldText: 'old', newText: 'new' }] },
      }).paths[0]?.written,
    ).toBeUndefined()
  })
  it('uses actual patch effects across partial failure, both move ends, deletion and no-op', () => {
    const outcome: FinalOutcome = {
      isError: false,
      value: {
        phase: 'commit',
        operations: [
          {
            kind: 'update',
            status: 'completed',
            changes: [{ path: '/workspace/a/file', before: 'same', after: 'same' }],
          },
          { kind: 'move', status: 'failed', changes: [{ path: '/workspace/b/dest', before: null, after: 'moved' }] },
          {
            kind: 'delete',
            status: 'completed',
            changes: [{ path: '/workspace/a/deleted', before: null, after: null }],
          },
          {
            kind: 'move',
            status: 'completed',
            changes: [
              { path: '/workspace/a/src', before: 'moved', after: null },
              { path: '/workspace/b/dest', before: null, after: 'moved' },
            ],
          },
          { kind: 'update', status: 'skipped', path: '/never' },
        ],
      },
    }
    const result = executionReceipt(call('apply_patch'), outcome)
    expect(result.paths.filter((path) => path.written).map((path) => path.path)).toEqual([
      '/workspace/b/dest',
      '/workspace/a/deleted',
      '/workspace/a/src',
    ])
    expect(result.paths[0]?.written).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('moved')
    expect(
      executionReceipt(call('apply_patch'), {
        isError: false,
        meta: { stopped: true, diffs: [{ path: '/workspace/a/file', oldText: 'old', newText: 'new' }] },
      }).paths[0]?.written,
    ).toBe(true)
  })
  it('assigns a write to the exact Agent and checkout, including the second path within one fact', async () => {
    const a = new ActivityCollector(initialActivity(source('a'))),
      b = new ActivityCollector(initialActivity(source('b')))
    const r = receipt('/workspace/a/first', 1)
    r.paths.push({
      path: '/workspace/a/second',
      inputPath: '/workspace/a/second',
      evidence: 'file-path',
      written: true,
    })
    a.acceptReceipt(r)
    a.acceptReceipt(receipt('/workspace/a/sub/file', 2, true))
    b.acceptReceipt(receipt('/workspace/a/second', 1))
    const va = await materializeHistory(a.state, resolver),
      vb = await materializeHistory(b.state, resolver)
    expect(va.directories.map((directory) => [directory.path, directory.written])).toEqual([
      ['/workspace/a', true],
      ['/workspace/a/sub', true],
    ])
    expect(vb.directories[0]?.written).toBeUndefined()
    expect(va.writtenWorkspace).toBeUndefined()
  })
  it('never guesses write attribution from an unresolved path or an old parent-prefix identity', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt(receipt('/workspace/a/read', 1))
    const previous = await materializeHistory(collector.state, resolver)
    collector.acceptReceipt(receipt('/workspace/a/sub/new', 2, true))
    const view = await materializeHistory(
      collector.state,
      { resolve: async (use) => ({ ...use, resolved: false, presence: 'inaccessible' }) },
      100,
      previous,
    )
    expect(view.directories[0]?.written).toBeUndefined()
  })
  it('does not retry an unresolved historical write under a replacement checkout', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt(receipt('/workspace/a/file', 1, true))
    await enrichFacts(collector.state, {
      resolve: async () => {
        throw new Error('not observable')
      },
    })
    const later = await materializeHistory(collector.state, resolver)
    expect(later.directories.some((directory) => directory.written)).toBe(false)
    expect(later.unresolvedPaths[0]?.path).toBe('/workspace/a/file')
  })
  it('keeps past writes after compression, later reads/revert and recent interval clipping', async () => {
    const collector = new ActivityCollector(initialActivity(source()), 3)
    collector.acceptReceipt(receipt('/workspace/a/read', 1))
    await enrichFacts(collector.state, resolver)
    collector.acceptReceipt(receipt('/workspace/a/write', 2, true))
    await enrichFacts(collector.state, resolver)
    collector.compact()
    expect(collector.state.facts).toHaveLength(1)
    expect(collector.state.facts[0]?.paths[0]?.written).toBe(true)
    for (let seq = 3; seq < 12; seq++) {
      collector.acceptReceipt(receipt('/workspace/' + (seq % 2 ? 'b' : 'a') + '/read', seq))
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    const view = await materializeHistory(collector.state, resolver, 1)
    expect(view.directories.find((directory) => directory.path === '/workspace/a')?.written).toBe(true)
    expect(view.directories.find((directory) => directory.path === '/workspace/b')?.written).toBeUndefined()
    const restored = new ActivityCollector(structuredClone(collector.state), 3)
    expect(
      (await materializeHistory(restored.state, resolver)).directories.find(
        (directory) => directory.path === '/workspace/a',
      )?.written,
    ).toBe(true)
    expect(JSON.stringify(restored.state)).not.toContain('private body')
  })
  it('merges a later dropped write into a retained earlier read witness', async () => {
    const collector = new ActivityCollector(initialActivity(source()), 1)
    for (const [seq, path, written] of [
      [1, '/workspace/a/read', false],
      [2, '/workspace/b/read', false],
      [3, '/workspace/a/write', true],
      [4, '/workspace/c/read', false],
      [5, '/workspace/b/read', false],
    ] as const) {
      collector.acceptReceipt(receipt(path, seq, written))
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    expect(
      (await materializeHistory(collector.state, resolver)).directories.find(
        (directory) => directory.path === '/workspace/a',
      )?.written,
    ).toBe(true)
  })
  it('allows late canonical write proof after a content-free receipt was compacted without counting activity twice', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt(receipt('/workspace/a/read', 1))
    collector.acceptReceipt(executionReceipt(call('edit', 2), { isError: false, meta: { path: '/workspace/a/file' } }))
    await enrichFacts(collector.state, resolver)
    collector.compact()
    collector.acceptReceipt(
      executionReceipt(call('edit', 2), {
        isError: false,
        value: { path: '/workspace/a/file', before: 'a', after: 'b' },
      }),
    )
    collector.acceptReceipt(executionReceipt(call('edit', 2), { isError: false }))
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories[0]?.written).toBe(true)
    expect(view.directories[0]?.uses).toBe(2)
  })
  it('adds the missing creation in a durable mixed patch after canonical settlement', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const c = call('apply_patch', 2)
    collector.acceptReceipt(
      executionReceipt(c, {
        isError: false,
        meta: { stopped: false, diffs: [{ path: '/workspace/a/old', oldText: 'x', newText: 'y' }] },
      }),
    )
    collector.acceptReceipt(
      executionReceipt(c, {
        isError: false,
        value: {
          phase: 'commit',
          operations: [
            { status: 'completed', changes: [{ path: '/workspace/a/old', before: 'x', after: 'y' }] },
            { kind: 'add', status: 'completed', changes: [{ path: '/workspace/b/new', before: null, after: 'new' }] },
          ],
        },
      }),
    )
    const view = await materializeHistory(collector.state, resolver)
    expect(view.directories.map((directory) => [directory.path, directory.written, directory.uses])).toEqual([
      ['/workspace/a', true, 1],
      ['/workspace/b', true, 1],
    ])
  })
  it('does not append a late creation to a ten-call compressed carrier', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const c = call('apply_patch', 1)
    collector.acceptReceipt(
      executionReceipt(c, {
        isError: false,
        meta: { stopped: false, diffs: [{ path: '/workspace/a/old', oldText: 'x', newText: 'y' }] },
      }),
    )
    await enrichFacts(collector.state, resolver)
    for (let seq = 2; seq <= 10; seq++) {
      collector.acceptReceipt(receipt('/workspace/a/read', seq))
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    collector.acceptReceipt(
      executionReceipt(c, {
        isError: false,
        value: {
          phase: 'commit',
          operations: [
            { status: 'completed', changes: [{ path: '/workspace/a/old', before: 'x', after: 'y' }] },
            { kind: 'add', status: 'completed', changes: [{ path: '/workspace/b/new', before: null, after: 'new' }] },
          ],
        },
      }),
    )
    const view = await materializeHistory(collector.state, resolver)
    // Compaction discarded the original missing path identity. Keep it unresolved,
    // not written in a checkout which may have replaced that historical directory.
    expect(view.directories.some((directory) => directory.path === '/workspace/b')).toBe(false)
    expect(view.unresolvedPaths.some((path) => path.path === '/workspace/b/new')).toBe(true)
    expect(view.latestDirectoryIds).toEqual(['/workspace/a'])
    expect(view.history[0]?.directoryIds).toEqual(['/workspace/a'])
    expect(collector.state.receipts.find((item) => item.callId === '2')?.paths[0]?.written).toBeUndefined()
  })
  it('late evidence inherits its original checkout epoch and cannot lower the latest history watermark', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (let seq = 1; seq <= 10; seq++) {
      collector.acceptReceipt(
        executionReceipt(call('edit', seq), { isError: false, meta: { path: '/workspace/a/file' } }),
      )
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    collector.acceptReceipt(
      executionReceipt(call('edit', 8), {
        isError: false,
        value: { path: '/workspace/a/file', before: 'a', after: 'b' },
      }),
    )
    const replacement: PathResolver = {
      resolve: async (use) => ({
        ...(await resolver.resolve(use)),
        checkout: {
          id: 'replacement',
          repositoryId: 'new',
          repo: 'new',
          branch: 'main',
          kind: 'primary',
          path: '/workspace/a',
          presence: 'present',
        },
      }),
    }
    const view = await materializeHistory(collector.state, replacement)
    expect(view.directories[0]?.id).toBe('/workspace/a')
    expect(view.directories[0]?.written).toBe(true)
    expect(view.directories[0]?.uses).toBe(10)
    expect(view.history[0]?.lastSourceSeq).toBe(10)
    expect(view.history[0]?.lastTime).toBe(10)
  })
  it('never absorbs a later real activity into a zero-count write overlay', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (const seq of [1, 8]) {
      const r = { ...receipt('/workspace/a/file', seq), tool: 'apply_patch' }
      r.paths.push({ path: '/workspace/b/file', inputPath: '/workspace/b/file', evidence: 'file-path' })
      collector.acceptReceipt(r)
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    collector.acceptReceipt(receipt('/workspace/a/file', 9))
    await enrichFacts(collector.state, resolver)
    const canonical = { ...receipt('/workspace/a/file', 8, true), tool: 'apply_patch' }
    collector.acceptReceipt(canonical)
    const view = await materializeHistory(collector.state, resolver)
    expect(view.history.map((interval) => [interval.sourceSeq, interval.lastSourceSeq])).toEqual([
      [1, 8],
      [9, 9],
    ])
    expect(view.directories.find((directory) => directory.path === '/workspace/a')?.uses).toBe(3)
  })
  it('marks workspace-root files only, not a child checkout, and preserves root evidence', async () => {
    const rootResolver: PathResolver = { resolve: async (use) => ({ ...use, resolved: true, presence: 'present' }) }
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt(receipt('/workspace/config', 1, true))
    const first = await materializeHistory(collector.state, rootResolver)
    expect(first.writtenWorkspace).toBe('/workspace')
    collector.state.facts = []
    expect((await materializeHistory(collector.state, rootResolver, 10, first)).writtenWorkspace).toBe('/workspace')
    const child = new ActivityCollector(initialActivity(source()))
    child.acceptReceipt(receipt('/workspace/a/config', 1, true))
    expect((await materializeHistory(child.state, resolver)).writtenWorkspace).toBeUndefined()
  })
  it('ignores inherited write tool events and never retroactively guesses old path-only writes', async () => {
    const collector = new ActivityCollector(initialActivity(source('seat', 2)))
    collector.accept({
      seq: 0,
      time: 0,
      type: 'tool/call',
      data: { callId: 'p', name: 'write', arguments: '{"file_path":"/workspace/a/file"}' },
    })
    collector.accept({
      seq: 1,
      time: 1,
      type: 'tool/result',
      data: { message: { toolCallId: 'p' }, meta: { operation: 'create', path: '/workspace/a/file' } },
    })
    collector.acceptReceipt(executionReceipt(call('edit', 3), { isError: false, meta: { path: '/workspace/a/file' } }))
    expect(
      (await materializeHistory(collector.state, resolver)).directories.every((directory) => !directory.written),
    ).toBe(true)
  })
})
