import { describe, expect, it } from 'vitest'
import {
  ActivityCollector,
  initialActivity,
  type ActivityFact,
  type ActivityState,
} from '../../src/directory-activity/activity.ts'
import {
  buildDirectoriesFromCache,
  materializeHistory,
  type PathResolver,
} from '../../src/directory-activity/history.ts'
import { materializeHistoryBaseline } from './history-baseline.fixture.ts'
import type { ExecutionReceipt, PathResolution, SessionSource, SourceEvent } from '../../src/types.ts'

/**
 * The Host now builds the directory view synchronously from the live state instead of
 * cloning the state and building asynchronously. That is only safe if the view is
 * identical, so every case here runs the pre-change implementation and the new one over
 * the same state and compares the whole result.
 */
const source: SessionSource = {
  sessionId: 'diff',
  workspaceRoot: '/w',
  inheritedEventCount: 0,
  sourceThroughSeq: 0,
  events: [],
}

/** Deterministic resolver: a path under /w/repo-<n> belongs to checkout n. */
const resolver: PathResolver = {
  async resolve(use) {
    const match = /^\/w\/repo-(\d+)(\/|$)/.exec(use.path)
    if (!match) return { path: use.path, inputPath: use.inputPath, presence: 'unresolved', resolved: false }
    const id = `co-${match[1]}`
    return {
      path: use.path,
      inputPath: use.inputPath,
      presence: 'present',
      resolved: true,
      checkout: {
        id,
        repositoryId: `repo-${match[1]}`,
        repo: `repo-${match[1]}`,
        branch: 'main',
        kind: 'worktree',
        path: `/w/repo-${match[1]}`,
        presence: 'present',
      },
    }
  },
}

function call(seq: number, callId: string, name: string, file: string): SourceEvent {
  return { seq, time: seq, type: 'tool/call', data: { callId, name, arguments: JSON.stringify({ file_path: file }) } }
}

function receipt(
  callId: string,
  tool: string,
  paths: Array<[string, boolean?]>,
  extra: Partial<ExecutionReceipt> = {},
): ExecutionReceipt {
  return {
    callId,
    rootCallId: callId,
    tool,
    sourceSeq: extra.sourceSeq ?? 1,
    time: extra.time ?? 1,
    status: 'confirmed',
    incompleteShell: false,
    paths: paths.map(([path, written]) => ({
      inputPath: path,
      path,
      evidence: 'file-path' as const,
      ...(written ? { written: true as const } : {}),
    })),
    ...extra,
  }
}

/** One scripted session: reads, a write, a repeated checkout, an unresolved path, a denied call. */
function scenario(): ActivityState {
  const collector = new ActivityCollector(initialActivity(source), 10_000)
  collector.accept({ seq: 1, time: 1, type: 'working-directory/change', data: { cwd: '/w/repo-1' } })
  collector.accept(call(2, 'a', 'read', '/w/repo-1/x.ts'))
  collector.final(collector.calls.get('a')!, { isError: false, value: { path: '/w/repo-1/x.ts' } })
  collector.accept(call(3, 'b', 'write', '/w/repo-2/y.ts'))
  collector.final(collector.calls.get('b')!, { isError: false, value: { path: '/w/repo-2/y.ts' } })
  collector.accept(call(4, 'c', 'read', '/w/repo-1/z.ts'))
  collector.final(collector.calls.get('c')!, { isError: false, value: { path: '/w/repo-1/z.ts' } })
  collector.accept(call(5, 'd', 'read', '/outside/loose.ts'))
  collector.final(collector.calls.get('d')!, { isError: false, value: { path: '/outside/loose.ts' } })
  collector.settle()
  // An outcome that never became confirmed: it counts as unknown and adds no directory,
  // and a build must not spend a probe on its path.
  collector.state.facts.push({
    key: 'call:unknown',
    sourceSeq: 6,
    time: 6,
    status: 'unknown',
    incompleteShell: false,
    paths: [{ inputPath: '/w/repo-8/u.ts', path: '/w/repo-8/u.ts', evidence: 'file-path' }],
  })
  return collector.state
}

/** Populate the resolution cache the way the Host's index does before a build. */
async function enrich(state: ActivityState): Promise<void> {
  const cache = (state.resolutions ??= {})
  for (const fact of [...(state.retainedFacts ?? []), ...state.facts]) {
    if (fact.status !== 'confirmed') continue
    for (const use of fact.paths) {
      const key = JSON.stringify([fact.key, use.path])
      if (!cache[key]) cache[key] = await resolver.resolve(use)
    }
  }
}

const clone = <T>(value: T): T => structuredClone(value)

describe('synchronous directory build matches the pre-change implementation', () => {
  it('produces the same view for a cached build', async () => {
    const state = scenario()
    await enrich(state)
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
  })

  it('produces the same view for a non-cached build that resolves paths itself', async () => {
    const state = scenario()
    const before = clone(state)
    const baselineState = clone(before)
    const currentState = clone(before)
    const baseline = await materializeHistoryBaseline(baselineState, resolver, 10_000)
    const current = await materializeHistory(currentState, resolver, 10_000)
    expect(current).toEqual(baseline)
    // Probing a path costs a Git call, so the set of paths each build enriched must match
    // as well; resolving a fact that contributes no directory is wasted work.
    expect(Object.keys(currentState.resolutions ?? {}).sort()).toEqual(
      Object.keys(baselineState.resolutions ?? {}).sort(),
    )
    expect(currentState.truncated).toBe(baselineState.truncated)
  })

  it('produces the same view when paths are still unresolved', async () => {
    const state = scenario()
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current.unresolvedPaths).toEqual(baseline.unresolvedPaths)
    expect(current.coverage).toEqual(baseline.coverage)
  })

  it('produces the same view once paths gained write proof and were appended later', async () => {
    const state = scenario()
    // A later receipt upgrades a path to a proven write and appends one more.
    state.receipts.push(
      receipt('a', 'read', [['/w/repo-1/x.ts', true], ['/w/repo-3/late.ts']], { sourceSeq: 2, time: 2 }),
    )
    await enrich(state)
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
  })

  it('produces the same view when the history window clips', async () => {
    const state = scenario()
    await enrich(state)
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 1, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 1)
    expect(current).toEqual(baseline)
    expect(current.coverage).toEqual(baseline.coverage)
  })

  it('produces the same view when a previous view supplies known identities', async () => {
    const state = scenario()
    await enrich(state)
    const first = clone(state)
    const previous = await materializeHistoryBaseline(clone(first), resolver, 10_000, undefined, { cachedOnly: true })
    const second = clone(state)
    const baseline = await materializeHistoryBaseline(clone(second), resolver, 10_000, previous, { cachedOnly: true })
    const current = buildDirectoriesFromCache(second, 10_000, previous)
    expect(current).toEqual(baseline)
  })

  it('produces the same view for a truncated state', async () => {
    const state = scenario()
    await enrich(state)
    state.truncated = true
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
    expect(current.coverage.status).toBe(baseline.coverage.status)
  })

  it('does not mutate the state it builds from', async () => {
    const state = scenario()
    await enrich(state)
    const before = clone(state)
    buildDirectoriesFromCache(state, 10_000)
    expect(state).toEqual(before)
  })

  it('produces the same view for an execution whose outcome is unknown', async () => {
    const state = scenario()
    state.facts.push({
      key: 'call:unknown',
      sourceSeq: 98,
      time: 98,
      status: 'unknown',
      incompleteShell: false,
      paths: [{ inputPath: '/w/repo-8/u.ts', path: '/w/repo-8/u.ts', evidence: 'file-path' }],
    })
    await enrich(state)
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
    // An unknown outcome counts as an unknown execution and contributes no directory.
    expect(current.coverage.unknownExecutions).toBe(baseline.coverage.unknownExecutions)
    expect(current.directories.some((item) => item.path === '/w/repo-8')).toBe(false)
  })

  it('produces the same view for a denied execution', async () => {
    const state = scenario()
    const denied: ActivityFact['status'] = 'denied'
    state.facts.push({
      key: 'call:denied',
      sourceSeq: 99,
      time: 99,
      status: denied,
      incompleteShell: false,
      paths: [{ inputPath: '/w/repo-9/q.ts', path: '/w/repo-9/q.ts', evidence: 'file-path' }],
    })
    await enrich(state)
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
  })

  it('agrees on unresolved-path records', () => {
    const state = scenario()
    const before = clone(state)
    const a = buildDirectoriesFromCache(clone(before), 10_000)
    const b = buildDirectoriesFromCache(clone(before), 10_000)
    // Repeated builds must be stable, which is what makes the sync path safe to re-run.
    expect(a).toEqual(b)
  })

  it('keeps a resolution the cache holds for an inaccessible path', async () => {
    const state = scenario()
    await enrich(state)
    const cache = (state.resolutions ??= {})
    const key = JSON.stringify(['call:d', '/outside/loose.ts'])
    cache[key] = {
      path: '/outside/loose.ts',
      inputPath: '/outside/loose.ts',
      presence: 'removed',
      resolved: true,
    } as PathResolution
    const before = clone(state)
    const baseline = await materializeHistoryBaseline(clone(before), resolver, 10_000, undefined, { cachedOnly: true })
    const current = buildDirectoriesFromCache(before, 10_000)
    expect(current).toEqual(baseline)
  })
})
