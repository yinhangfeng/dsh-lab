import type { DirectorySnapshot, DirectorySummary, RecentDirectory } from '../../src/types.ts'

export function summary(
  revision = 'one',
  sessionId = 'seat',
  recent: RecentDirectory[] = [],
  currentCwd: string | null = '/workspace/a/src',
): DirectorySummary {
  return {
    schemaVersion: 1,
    sessionId,
    revision,
    state: 'ready',
    workspaceRoot: '/workspace',
    currentCwd,
    checkoutRoot: '/workspace/a',
    recent,
  }
}

/** Pure wire fixture shared by source DOM and supplemental artifact tests. */
export function snapshot(revision = 'one'): DirectorySnapshot {
  const coverage = {
    status: 'complete' as const,
    throughSeq: 5,
    sourceThroughSeq: 5,
    inheritedEventCount: 0,
    truncated: false,
    unknownExecutions: 0,
    unresolvedPaths: 0,
    notes: [],
  }
  const directories = ['a', 'b'].map((id, index) => ({
    id,
    repositoryId: 'repo',
    repo: 'project',
    branch: id,
    kind: index === 0 ? ('primary' as const) : ('worktree' as const),
    path: `/workspace/${id}`,
    presence: 'present' as const,
    firstSourceSeq: index,
    lastSourceSeq: 5,
    uses: 2,
  }))
  const history = ['a', 'b', 'a'].map((id, index) => ({
    id: `h${index}`,
    directoryIds: [id],
    directoryId: id,
    sourceSeq: index,
    lastSourceSeq: index,
    time: index * 100,
    lastTime: index * 100,
    evidence: ['file-path' as const],
    count: 1,
  }))
  return {
    schemaVersion: 1,
    sessionId: 'seat',
    workspaceRoot: '/workspace',
    revision,
    coverage,
    agents: [
      {
        sessionId: 'seat',
        label: 'same-name',
        relation: 'seat',
        coverage,
        directories,
        history,
        unresolvedPaths: [],
        latestDirectoryId: 'a',
        latestDirectoryIds: ['a'],
        currentCwd: '/workspace/a/src',
      },
      {
        sessionId: 'child',
        label: 'same-name',
        relation: 'teammate',
        coverage,
        directories: [directories[1]!],
        history: [history[1]!],
        unresolvedPaths: [],
        latestDirectoryId: 'b',
        latestDirectoryIds: ['b'],
        currentCwd: '/workspace/b',
      },
    ],
  }
}
