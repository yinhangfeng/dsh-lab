import { describe, expect, it } from 'vitest'
import { initialActivity, type ActivityFact } from '../../src/directory-activity/activity.ts'
import { buildDirectoriesFromCache, resolutionKey } from '../../src/directory-activity/history.ts'
import type { CheckoutIdentity, PathResolution } from '../../src/types.ts'

const checkout: CheckoutIdentity = {
  id: 'checkout-a',
  repositoryId: 'repo-a',
  repo: 'a',
  path: '/workspace/a',
  branch: 'main',
  kind: 'worktree',
  presence: 'present',
}
function fact(seq: number, path: string, written = false): ActivityFact {
  return {
    key: `fact:${seq}`,
    sourceSeq: seq,
    time: seq,
    status: 'confirmed',
    incompleteShell: false,
    paths: [{ path, inputPath: path, evidence: 'file-path', ...(written ? { written: true, writtenAt: seq } : {}) }],
  }
}
function setup() {
  const state = initialActivity({
    sessionId: 's',
    workspaceRoot: '/workspace',
    inheritedEventCount: 0,
    sourceThroughSeq: 1,
    events: [],
  })
  const first = fact(1, '/workspace/a/old.ts', true)
  state.facts.push(first)
  state.resolutions = {
    [resolutionKey(first, first.paths[0]!.path)]: {
      path: first.paths[0]!.path,
      inputPath: first.paths[0]!.path,
      resolved: true,
      presence: 'present',
      checkout,
    },
  }
  return { state, previous: buildDirectoriesFromCache(state) }
}

describe('historical checkout knowledge is independent of new path discovery', () => {
  it.each(['cache-miss', 'unresolved', 'inaccessible', 'removed'] as const)(
    'keeps known root and original history under %s descendant resolution, then accepts enrichment',
    (presence) => {
      const { state, previous } = setup()
      const next = fact(2, '/workspace/a/nested/new.ts', true)
      state.facts.push(next)
      if (presence !== 'cache-miss')
        state.resolutions![resolutionKey(next, next.paths[0]!.path)] = {
          path: next.paths[0]!.path,
          inputPath: next.paths[0]!.path,
          presence,
          resolved: false,
        }
      const view = buildDirectoriesFromCache(state, 10000, previous)
      expect(view.directories).toHaveLength(1)
      expect(view.directories[0]).toMatchObject({ ...checkout, written: true, lastWrittenAt: 1 })
      expect(view.history[0]).toMatchObject({ sourceSeq: 1, lastSourceSeq: 1, directoryIds: [checkout.id] })
      expect(view.latestDirectoryId).toBe(checkout.id)
      expect(view.unresolvedPaths).toEqual([
        expect.objectContaining({
          path: next.paths[0]!.path,
          presence: presence === 'cache-miss' ? 'unresolved' : presence,
        }),
      ])
      state.resolutions![resolutionKey(next, next.paths[0]!.path)] = {
        path: next.paths[0]!.path,
        inputPath: next.paths[0]!.path,
        presence: 'present',
        resolved: true,
        checkout,
      }
      const enriched = buildDirectoriesFromCache(state, 10000, view)
      expect(enriched.directories[0]).toMatchObject({ presence: 'present', lastWrittenAt: 2 })
      expect(enriched.unresolvedPaths).toEqual([])
    },
  )

  it('does not give a new write authority to an ambiguous nested checkout or invent a never-known root', () => {
    const { state, previous } = setup()
    delete previous.directories[0]!.written
    delete previous.directories[0]!.lastWrittenAt
    delete state.facts[0]!.paths[0]!.written
    state.facts.push(fact(2, '/workspace/a/nested/new.ts', true), fact(3, '/workspace/new/new.ts', true))
    const view = buildDirectoriesFromCache(state, 10000, previous)
    expect(view.directories.map((row) => row.id)).toEqual([checkout.id])
    expect(view.directories[0]!.written).toBeUndefined()
    expect(view.writtenWorkspace).toBeUndefined()
    expect(view.unresolvedPaths.map((row) => row.path)).toEqual(['/workspace/a/nested/new.ts', '/workspace/new/new.ts'])
    expect(buildDirectoriesFromCache(state).unresolvedPaths.map((row) => row.path)).toContain('/workspace/new/new.ts')
  })

  it('does not let immutable descendant facts overwrite a later root removal observation, including rehydration', () => {
    const { state, previous } = setup()
    previous.directories[0]!.presence = 'removed'
    const restored = structuredClone({ state, view: previous })
    restored.state.facts.push(fact(2, '/workspace/a/missing.ts'))
    const next = buildDirectoriesFromCache(restored.state, 10000, restored.view)
    expect(next.directories[0]).toMatchObject({ id: checkout.id, presence: 'removed', written: true })
    expect(next.latestDirectoryId).toBe(checkout.id)
    expect(next.history).toHaveLength(1)
    // Existing independent index retention survives ordinary fact clipping.
    restored.state.facts = []
    expect(buildDirectoriesFromCache(restored.state, 10000, next).directories).toEqual(next.directories)
  })

  it('uses the checkout root presence, not a missing file presence, on first identification', () => {
    const { state } = setup()
    const cached = Object.values(state.resolutions!)[0] as PathResolution
    cached.presence = 'removed'
    expect(buildDirectoriesFromCache(state).directories[0]!.presence).toBe('present')
  })
})
