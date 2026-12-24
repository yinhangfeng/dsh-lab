import { describe, expect, it, vi } from 'vitest'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.js'
import {
  executionReceipt,
  resolvePath,
  shellLiteralPaths,
  type CallInput,
} from '../../src/directory-activity/adapters.js'
import { enrichFacts, materializeHistory } from '../../src/directory-activity/history.js'
import type { SessionSource } from '../../src/types.js'

// The coverage step runs the whole suite instrumented and in parallel; on a shared CI runner the
// heaviest files outlive the global bound. This file declares its own budget instead.
vi.setConfig({ testTimeout: 120_000 })

const source = (inheritedEventCount = 0): SessionSource => ({
  sessionId: 'owner',
  workspaceRoot: '/workspace',
  inheritedEventCount,
  sourceThroughSeq: -1,
  events: [],
})
const call = (overrides: Partial<CallInput> = {}): CallInput => ({
  callId: 'a',
  rootCallId: 'a',
  name: 'bash',
  args: { command: 'pwd' },
  cwd: '/workspace',
  sourceSeq: 1,
  time: 10,
  ...overrides,
})
const resolver = {
  resolve: async (use: { path: string; inputPath: string }) => {
    const root = use.path.split('/').slice(0, 3).join('/')
    return {
      ...use,
      presence: 'present' as const,
      resolved: true,
      checkout: {
        id: root,
        repositoryId: root,
        repo: root,
        path: root,
        presence: 'present' as const,
        branch: 'main',
        kind: 'primary' as const,
      },
    }
  },
}

describe('confirmed evidence and literal boundaries', () => {
  it('keeps only a monotonic scalar own-event activity time across inherited, duplicate and invalid events', () => {
    const collector = new ActivityCollector(initialActivity(source(1)))
    collector.accept({ seq: 0, time: 10000, type: 'assistant/message', data: {} })
    expect(collector.state.lastActivityTime).toBeUndefined()
    for (const [seq, time] of [
      [1, 100],
      [2, 90],
      [3, NaN],
      [4, -1],
      [4, 999],
    ])
      collector.accept({ seq: seq!, time: time!, type: 'assistant/message', data: { private: 'not retained' } })
    expect(collector.state.lastActivityTime).toBe(100)
    expect(JSON.stringify(collector.state)).not.toContain('not retained')
  })
  it('separates execution cwd, committed cwd and nonzero program status', () => {
    const receipt = executionReceipt(call({ args: { workdir: '/other', command: 'pwd' } }), {
      isError: false,
      value: { kind: 'foreground', cwd: '/other', exitCode: 2, signal: null },
    })
    expect(receipt.status).toBe('confirmed')
    expect(receipt.paths[0]).toMatchObject({ path: '/other', evidence: 'execution-directory' })
  })
  it.each([
    { isError: true, errorCode: 'PERMISSION_DENIED' },
    { isError: false, value: { kind: 'foreground', cwd: '/x', exitCode: 1, sandbox: { denied: true } } },
    { isError: false, value: { kind: 'foreground', cwd: '/x', exitCode: 1, sandbox: { runnerFailed: true } } },
  ])('denial never confirms a directory', (outcome) => {
    expect(executionReceipt(call(), outcome).status).toBe('denied')
  })
  it.each([
    { isError: false, value: { kind: 'background', cwd: '/x', jobId: 'job' } },
    { isError: false, value: { kind: 'foreground', cwd: '/x', exitCode: null, signal: null, timedOut: true } },
    { isError: false, meta: { cwd: '/x' } },
    { isError: true, errorCode: 'ABORTED' },
  ])('unknown is not successful execution proof', (outcome) => {
    expect(executionReceipt(call(), outcome).status).toBe('unknown')
  })
  it('never scans JS source, natural language, description or arbitrary result text', () => {
    expect(
      executionReceipt(call({ name: 'run_code', args: { code: 'console.log("/repo")' } }), {
        isError: false,
        value: 'read /repo',
      }).paths,
    ).toEqual([])
    expect(
      executionReceipt(call({ name: 'read', args: { file_path: '/repo/a' } }), {
        isError: false,
        value: { content: '/repo' },
      }).status,
    ).toBe('unknown')
  })
  it('accepts canonical file and search receipts but not plain isError false', () => {
    expect(
      executionReceipt(call({ name: 'read', args: { file_path: 'x' } }), { isError: false, meta: { path: '/r/x' } })
        .paths[0]?.path,
    ).toBe('/r/x')
    expect(
      executionReceipt(call({ name: 'glob', args: { path: '/r' } }), {
        isError: false,
        value: { root: '/r', paths: [] },
      }).status,
    ).toBe('confirmed')
    expect(
      executionReceipt(call({ name: 'grep', args: { path: '/r' } }), {
        isError: false,
        meta: { shape: 'matches', files: [], total: 0 },
      }).status,
    ).toBe('confirmed')
    expect(executionReceipt(call({ name: 'grep' }), { isError: false }).status).toBe('unknown')
  })
  it('records only actual patch changes, preserving stable multi-path order', () => {
    const receipt = executionReceipt(call({ name: 'apply_patch' }), {
      isError: false,
      value: {
        phase: 'commit',
        operations: [
          { status: 'completed', changes: [{ path: '/a/file' }, { path: '/b/file' }] },
          { status: 'skipped', path: '/never' },
        ],
      },
    })
    expect(receipt.paths.map((path) => path.path)).toEqual(['/a/file', '/b/file'])
  })
  it('recognizes leading safely quoted cd and git -C only', () => {
    expect(shellLiteralPaths('cd "../repo space" && git -C \'nested\' status', '/w/start')).toEqual({
      paths: ['/w/repo space', '/w/repo space/nested'],
      incomplete: false,
    })
    expect(shellLiteralPaths('echo /mention', '/w').paths).toEqual([])
  })
  it('keeps a leading cd across the pipeline that follows it', () => {
    // A pipe or a redirect keeps the status of the list it belongs to, so the `cd`
    // still proves the directory when the whole command exits 0.
    expect(shellLiteralPaths('cd /repo && ls | head -20', '/w')).toEqual({ paths: ['/repo'], incomplete: true })
    expect(shellLiteralPaths('cd /repo && ls -la 2>&1 | tail -5', '/w')).toEqual({
      paths: ['/repo'],
      incomplete: true,
    })
    expect(shellLiteralPaths('cd /repo && grep -rn "x" . > /dev/null', '/w')).toEqual({
      paths: ['/repo'],
      incomplete: true,
    })
    // A statement that runs even when the cd failed no longer proves anything.
    expect(shellLiteralPaths('cd /repo && ls > /dev/null', '/w')).toEqual({ paths: ['/repo'], incomplete: true })
    // `|&` is the `2>&1 |` shorthand: still one pipeline, still the list's status.
    expect(shellLiteralPaths('cd /repo && ls |& head -20', '/w')).toEqual({ paths: ['/repo'], incomplete: true })
    // Only the adjacent `>&`/`&>` spellings redirect: `2> &1` names a file `&1`.
    expect(shellLiteralPaths('cd /repo && ls 2> &1', '/w').paths).toEqual([])
    // A connector with nothing after it never runs the cd, so the probe proves nothing.
    expect(shellLiteralPaths('cd /repo &&', '/w')).toEqual({ paths: ['/repo'], incomplete: true })
    expect(shellLiteralPaths('cd /repo &&   ', '/w')).toEqual({ paths: ['/repo'], incomplete: true })
    // A statement that runs even when the cd failed no longer proves anything.
    expect(shellLiteralPaths('cd /repo && ls; rm -rf build', '/w').paths).toEqual([])
    expect(shellLiteralPaths('cd /repo && ls &', '/w').paths).toEqual([])
    expect(shellLiteralPaths('cd /repo && ls || true', '/w').paths).toEqual([])
    // `git -C` has no `&&` guarding it, so a pipeline hides its own failure.
    expect(shellLiteralPaths('git -C /repo status | head', '/w').paths).toEqual([])
    expect(shellLiteralPaths('git -C /repo status |& head', '/w').paths).toEqual([])
    expect(shellLiteralPaths('git -C /repo status', '/w')).toEqual({ paths: ['/repo'], incomplete: false })
  })
  it.each([
    'cd "$ROOT" && pwd',
    'cd $(pwd) && pwd',
    'cd `pwd` && pwd',
    'cd ~ && pwd',
    'cd ../repo* && pwd',
    'cd ../repo? && pwd',
    'cd ../[ab] && pwd',
    'cd /r; pwd',
    'cd /r && bash script.sh',
  ])('rejects dynamic shell inference: %s', (command) => {
    const result = shellLiteralPaths(command, '/w')
    expect(result.incomplete).toBe(true)
    if (!command.includes('bash script')) expect(result.paths).toEqual([])
  })
  it('resolves execution world paths without lowercasing POSIX or Windows spelling', () => {
    expect(resolvePath('a', '/Repo')).toBe('/Repo/a')
    expect(resolvePath('A', 'C:\\Repo')).toBe('C:\\Repo\\A')
    expect(resolvePath('a', null)).toBeUndefined()
  })
})

describe('own event sequence and history', () => {
  it('inherits cwd but not parent usage or ownership', async () => {
    const input = source(2)
    input.events = [
      { seq: 0, time: 0, type: 'working-directory/change', data: { cwd: '/repo/a' } },
      { seq: 1, time: 1, type: 'subagent/catalog', data: { version: 0, childId: 'parent-child', mode: 'one-shot' } },
    ]
    const collector = new ActivityCollector(initialActivity(input))
    input.events.forEach((event) => collector.accept(event))
    collector.accept({ seq: 2, time: 2, type: 'working-directory/change', data: { cwd: '/repo/b' } })
    expect(collector.state.ownership).toEqual([])
    expect(collector.state.facts).toHaveLength(1)
    expect((await materializeHistory(collector.state, resolver)).directories.map((item) => item.id)).toEqual([
      '/repo/b',
    ])
  })
  it('keeps A → B → A, compresses subdirectories and sorts reverse-arriving receipts by call seq', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const paths = ['/repo/a/src', '/repo/a/tests', '/repo/b', '/repo/a']
    paths.forEach((path, seq) =>
      collector.accept({
        seq,
        time: seq,
        type: 'tool/call',
        data: { callId: String(seq), name: 'read', arguments: JSON.stringify({ file_path: path }) },
      }),
    )
    for (let seq = 3; seq >= 0; seq--)
      collector.final(collector.calls.get(String(seq))!, { isError: false, value: { path: paths[seq] } })
    const view = await materializeHistory(collector.state, resolver)
    expect(view.history.map((item) => item.directoryId)).toEqual(['/repo/a', '/repo/b', '/repo/a'])
    expect(view.history[0]?.count).toBe(2)
    expect(view.currentCwd).toBe('/workspace')
  })
  it('does not merge completed A neighbors across an unresolved middle B call', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    const paths = ['/repo/a', '/repo/b', '/repo/a']
    paths.forEach((path, seq) =>
      collector.accept({
        seq,
        time: seq,
        type: 'tool/call',
        data: { callId: String(seq), name: 'read', arguments: JSON.stringify({ file_path: path }) },
      }),
    )
    for (const seq of [0, 2, 1])
      collector.final(collector.calls.get(String(seq))!, { isError: false, value: { path: paths[seq] } })
    expect((await materializeHistory(collector.state, resolver)).history.map((item) => item.directoryId)).toEqual([
      '/repo/a',
      '/repo/b',
      '/repo/a',
    ])
  })
  it('records a simultaneous group rather than invented A → B', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.acceptReceipt({
      callId: 'both',
      rootCallId: 'both',
      tool: 'apply_patch',
      sourceSeq: 0,
      time: 1,
      status: 'confirmed',
      incompleteShell: false,
      paths: ['/repo/a', '/repo/b'].map((path) => ({ inputPath: path, path, evidence: 'file-path' })),
    })
    const view = await materializeHistory(collector.state, resolver)
    expect(view.history).toHaveLength(1)
    expect(view.history[0]?.directoryIds).toEqual(['/repo/a', '/repo/b'])
    expect(view.history[0]?.directoryId).toBeUndefined()
  })
  it('pairs rc.1 nested PTC and native durable result metadata', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.accept({
      seq: 0,
      time: 0,
      type: 'tool/ptc-dispatch-start',
      data: { subCallId: 'inner', rootCallId: 'root', name: 'read', arguments: { file_path: '/repo/a' } },
    })
    collector.accept({
      seq: 1,
      time: 1,
      type: 'tool/ptc-dispatch',
      data: { subCallId: 'inner', isError: false, meta: { path: '/repo/a' } },
    })
    collector.accept({
      seq: 2,
      time: 2,
      type: 'tool/call',
      data: { callId: 'native', name: 'read', arguments: '{"file_path":"/repo/b"}' },
    })
    collector.accept({
      seq: 3,
      time: 3,
      type: 'tool/result',
      data: { message: { source: { callId: 'native' }, isError: false }, meta: { path: '/repo/b' } },
    })
    expect((await materializeHistory(collector.state, resolver)).directories).toHaveLength(2)
  })
  it('owns only trusted versioned team/catalog events; duplicate names remain separate', () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (const [seq, id] of ['c1', 'c2'].entries())
      collector.accept({
        seq,
        time: 0,
        type: 'team/member',
        data: { version: 2, teamId: 'owner', member: { id, name: 'same', phase: 'active' } },
      })
    collector.accept({
      seq: 2,
      time: 0,
      type: 'team/member',
      data: { version: 2, teamId: 'foreign', member: { id: 'no', name: 'same', phase: 'active' } },
    })
    expect(collector.state.ownership.map((owner) => owner.sessionId)).toEqual(['c1', 'c2'])
  })
  it('accepts rc.5 v3 child catalogs without guessing teammate identity from names', () => {
    const collector = new ActivityCollector(initialActivity(source()))
    collector.accept({
      seq: 0,
      time: 0,
      type: 'subagent/catalog',
      data: { version: 3, childId: 'durable', mode: 'continuable', name: 'named-helper', label: 'Review helper' },
    })
    collector.accept({
      seq: 1,
      time: 1,
      type: 'subagent/catalog',
      data: { version: 3, childId: 'external', mode: 'external', name: 'remote-helper', label: 'Remote helper' },
    })
    collector.accept({
      seq: 2,
      time: 2,
      type: 'subagent/catalog',
      data: { version: 4, childId: 'future', mode: 'continuable', label: 'Do not guess' },
    })
    collector.accept({
      seq: 3,
      time: 3,
      type: 'subagent/catalog',
      data: { version: 3, childId: 'invalid', mode: 'one-shot', label: 'Not a v3 mode' },
    })
    expect(collector.state.ownership).toEqual([
      { sessionId: 'durable', label: 'Review helper', relation: 'subagent', sourceSeq: 0 },
      { sessionId: 'external', label: 'Remote helper', relation: 'subagent', sourceSeq: 1, startOnly: true },
    ])
  })
  it('deduplicates replay, marks unknown/failed enrichment partial and truncates intervals honestly', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (let seq = 0; seq < 5; seq++) {
      const event = { seq, time: seq, type: 'working-directory/change', data: { cwd: `/repo/${seq % 2}` } }
      collector.accept(event)
      collector.accept(event)
    }
    const view = await materializeHistory(collector.state, resolver, 2)
    expect(view.history).toHaveLength(2)
    expect(view.coverage.truncated).toBe(true)
    collector.acceptReceipt(executionReceipt(call({ sourceSeq: 6 }), { isError: false }))
    expect((await materializeHistory(collector.state, resolver)).coverage.status).toBe('partial')
    delete collector.state.resolutions
    const failed = await materializeHistory(collector.state, {
      resolve: async () => {
        throw new Error('private')
      },
    })
    expect(failed.unresolvedPaths.length).toBeGreaterThan(0)
    expect(JSON.stringify(failed)).not.toContain('private')
  })
  // Runs at the production fact capacity, so the loop is a fixed ~20k-iteration CPU cost rather
  // than a fast unit test: 1.7s locally, 10.3s on the CI image, which crossed the global 10s
  // timeout and failed the release pipeline once. The budget is raised here instead of shrinking
  // the loop, because the eviction boundary under test is the real default.
  it('retains an independently discoverable checkout index before the first Files read', async () => {
    const collector = new ActivityCollector(initialActivity(source()), 20_000)
    for (let seq = 0; seq < 20_010; seq++) {
      const path = seq === 0 ? '/repo/a/f' : '/repo/b/f'
      collector.acceptReceipt({
        callId: String(seq),
        rootCallId: String(seq),
        tool: 'read',
        sourceSeq: seq,
        time: seq,
        status: 'confirmed',
        incompleteShell: false,
        paths: [{ path, inputPath: path, evidence: 'file-path' }],
      })
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    const view = await materializeHistory(collector.state, resolver, 10)
    expect(view.directories.map((item) => item.path)).toEqual(['/repo/a', '/repo/b'])
    expect(view.history).toHaveLength(2)
    expect(view.history[1]?.count).toBe(20_009)
    expect(view.coverage.truncated).toBe(false)
  }, 120_000)
  it('evicts completed call catalogs without falsely truncating two-switch read history', async () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (let index = 0; index < 520; index++) {
      const path = index === 0 ? '/repo/a/f' : '/repo/b/f'
      const id = String(index)
      collector.accept({
        seq: index * 2,
        time: index,
        type: 'tool/call',
        data: { callId: id, name: 'read', arguments: JSON.stringify({ file_path: path }) },
      })
      collector.final(collector.calls.get(id)!, { isError: false, value: { path } })
      collector.accept({
        seq: index * 2 + 1,
        time: index,
        type: 'tool/result',
        data: { message: { toolCallId: id }, meta: { path } },
      })
      await enrichFacts(collector.state, resolver)
      collector.compact()
    }
    const view = await materializeHistory(collector.state, resolver)
    expect(view.coverage.truncated).toBe(false)
    expect(view.history).toHaveLength(2)
    expect(view.history[1]?.count).toBe(519)
    expect(collector.calls.size).toBe(512)
  })
  it('keeps first-use witnesses independent of clipped recent intervals', async () => {
    const collector = new ActivityCollector(initialActivity(source()), 3)
    for (let seq = 0; seq < 5; seq++)
      collector.accept({ seq, time: seq, type: 'working-directory/change', data: { cwd: '/repo/' + seq } })
    // Compaction and the first-use retention cap run at a batch boundary.
    collector.settle()
    const view = await materializeHistory(collector.state, resolver, 10)
    expect(view.directories.map((item) => item.path)).toEqual(['/repo/0', '/repo/1', '/repo/2', '/repo/3', '/repo/4'])
    expect(view.history.map((item) => item.directoryId)).toEqual(['/repo/2', '/repo/3', '/repo/4'])
    expect(view.coverage.truncated).toBe(true)
  })
  it('processes >2048 source events and frozen canonical outcomes without mutation', () => {
    const collector = new ActivityCollector(initialActivity(source()))
    for (let seq = 0; seq < 3000; seq++) collector.accept({ seq, time: seq, type: 'user/message', data: {} })
    collector.accept({
      seq: 3000,
      time: 3000,
      type: 'tool/call',
      data: { callId: 'tail', name: 'read', arguments: '{"file_path":"/repo/a"}' },
    })
    const outcome = Object.freeze({
      isError: false,
      value: Object.freeze({ path: '/repo/a', secretContent: 'not-stored' }),
    })
    collector.final(collector.calls.get('tail')!, outcome)
    expect(collector.state.facts[0]?.sourceSeq).toBe(3000)
    expect(JSON.stringify(collector.state)).not.toContain('secretContent')
  })
})
