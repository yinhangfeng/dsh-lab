import type { AgentDirectories, Coverage, PathResolution } from '../types.js'
import type { ActivityFact, ActivityState } from './activity.js'
import { pathApi, validWriteTime } from './adapters.js'

export function coverage(state: ActivityState): Coverage {
  return {
    status: state.throughSeq < state.sourceThroughSeq || state.truncated ? 'partial' : 'complete',
    throughSeq: state.throughSeq,
    sourceThroughSeq: state.sourceThroughSeq,
    inheritedEventCount: state.inheritedEventCount,
    truncated: state.truncated,
    unknownExecutions: 0,
    unresolvedPaths: 0,
    notes: [],
  }
}
export interface PathResolver {
  resolve(use: { path: string; inputPath: string; evidence: import('../types.js').Evidence }): Promise<PathResolution>
  resolveFresh?(use: {
    path: string
    inputPath: string
    evidence: import('../types.js').Evidence
  }): Promise<PathResolution>
}
export function resolutionKey(fact: import('./activity.js').ActivityFact, path: string): string {
  return JSON.stringify([fact.key, path])
}
export async function enrichFacts(state: ActivityState, resolver: PathResolver): Promise<void> {
  const cache = (state.resolutions ??= {})
  // `Object.keys(cache).length` per path made a large index quadratic; track the size.
  let cached = Object.keys(cache).length
  for (const fact of [...(state.retainedFacts ?? []), ...state.facts]) {
    if (fact.status !== 'confirmed') continue
    for (const use of fact.paths) {
      if (use.identityOmitted) continue
      const key = resolutionKey(fact, use.path)
      if (cache[key]?.resolved || ((fact.supplemental || use.written) && cache[key])) continue
      try {
        const value = await (resolver.resolveFresh?.(use) ?? resolver.resolve(use))
        if (cached < 24_096) {
          cache[key] = value
          cached++
        } else state.truncated = true
      } catch {
        // Reads can retry. A failed write-time identity must not become a write
        // attributed to a replacement repository on some future metadata refresh.
        if (use.written && cached < 24_096) {
          cache[key] = { path: use.path, inputPath: use.inputPath, presence: 'unresolved', resolved: false }
          cached++
        }
      }
    }
  }
}

/** Facts in source order: retained first is irrelevant because the merge sorts. */
function orderedFacts(state: ActivityState): ActivityFact[] {
  return [...(state.retainedFacts ?? []), ...state.facts].sort(
    (a, b) => a.sourceSeq - b.sourceSeq || a.key.localeCompare(b.key),
  )
}

/** A path the build cannot identify: recorded as a fact, never attributed to a checkout. */
function unresolvedPath(use: { path: string; inputPath: string }): PathResolution {
  return { path: use.path, inputPath: use.inputPath, presence: 'unresolved', resolved: false }
}

/**
 * The spellings a view publishes for paths that are also identities.
 *
 * `workspaceRoot` and `currentCwd` arrive here already canonical when the Host knows the
 * realpath, because containment against checkout paths is an identity test: a workspace
 * spelled through a symlink and a checkout spelled by its target are the same directory,
 * and comparing their text hides the repository the Session is working in.
 */
export interface ViewRoots {
  workspaceRoot: string | null
  currentCwd: string | null
}

/**
 * Build the directory view.
 *
 * Synchronous and read-only: it never resolves a path, never writes `state.resolutions`
 * and never changes `truncated`. That is what lets the Host build straight from the live
 * state instead of cloning it first — there is no suspension point for another event to
 * change the state underneath the build. `pathsOf` supplies one decided resolution per
 * fact path; `status` is the coverage captured before any per-path resolution ran.
 */
function buildView(
  state: ActivityState,
  maxIntervals: number,
  previous: AgentDirectories | undefined,
  status: Coverage,
  pathsOf: (fact: ActivityFact) => PathResolution[],
  roots: ViewRoots,
): AgentDirectories {
  const view: AgentDirectories = {
    sessionId: state.sessionId,
    label: previous?.label ?? state.sessionId.slice(0, 12),
    relation: previous?.relation ?? 'seat',
    currentCwd: roots.currentCwd,
    coverage: { ...status, notes: [...status.notes] },
    directories: [],
    history: [],
    unresolvedPaths: [],
    latestDirectoryIds: [],
    ...(previous?.writtenWorkspace === roots.workspaceRoot && roots.workspaceRoot
      ? {
          writtenWorkspace: roots.workspaceRoot,
          ...(previous.writtenWorkspaceAt !== undefined ? { writtenWorkspaceAt: previous.writtenWorkspaceAt } : {}),
        }
      : {}),
  }
  const directoryMap = new Map<string, AgentDirectories['directories'][number]>()
  // Historical roots survive below, independently of each new path's discovery.
  // A prefix cannot prove checkout membership: the path may be in a nested repository.
  const knownById = new Map((previous?.directories ?? []).map((item) => [item.id, item]))
  let dropped = false
  const retainedKeys = new Set((state.retainedFacts ?? []).map((fact) => fact.key))
  for (const fact of orderedFacts(state)) {
    if (fact.status === 'denied') continue
    if (fact.status !== 'confirmed') {
      view.coverage.unknownExecutions++
      continue
    }
    if (fact.incompleteShell) {
      view.coverage.unknownExecutions++
      if (!view.coverage.notes.includes('shell-internal-directories-unknown'))
        view.coverage.notes.push('shell-internal-directories-unknown')
    }
    const resolved = pathsOf(fact)
    const ids: string[] = []
    for (const [index, path] of resolved.entries()) {
      const written = fact.paths[index]?.written === true
      // The fixed workspace row owns only root files, never a nested checkout.
      if (written && roots.workspaceRoot && path.resolved) {
        const api = pathApi(roots.workspaceRoot),
          relative = api.relative(roots.workspaceRoot, path.path)
        const inside =
          relative === '' || (relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative))
        if (inside && (!path.checkout || api.normalize(path.checkout.path) === api.normalize(roots.workspaceRoot))) {
          view.writtenWorkspace = roots.workspaceRoot
          const at = fact.paths[index]?.writtenAt
          if (validWriteTime(at)) view.writtenWorkspaceAt = Math.max(view.writtenWorkspaceAt ?? 0, at)
        }
      }
      const identity = path.checkout
      if (!identity) {
        if (!path.resolved) {
          view.coverage.unresolvedPaths++
          if (view.unresolvedPaths.length < 256 && !view.unresolvedPaths.some((item) => item.path === path.path)) {
            view.unresolvedPaths.push({
              path: path.path,
              inputPath: path.inputPath,
              sourceSeq: fact.sourceSeq,
              presence: path.presence,
            })
          }
        }
        continue
      }
      const alreadyUsed = ids.includes(identity.id)
      if (!alreadyUsed) ids.push(identity.id)
      let directory = directoryMap.get(identity.id)
      if (!directory) {
        const old = knownById.get(identity.id)
        directory = {
          ...identity,
          // Cached fact presence is capture-time, not a newer observation of the root.
          presence: old?.presence ?? identity.presence,
          firstSourceSeq: Math.min(old?.firstSourceSeq ?? fact.sourceSeq, fact.sourceSeq),
          lastSourceSeq: fact.sourceSeq,
          lastTime: old?.lastTime ?? fact.lastTime ?? fact.time,
          uses: 0,
          ...(old?.written && old.repositoryId === identity.repositoryId && old.path === identity.path
            ? {
                written: true as const,
                ...(old.lastWrittenAt !== undefined ? { lastWrittenAt: old.lastWrittenAt } : {}),
              }
            : {}),
        }
        directoryMap.set(identity.id, directory)
        view.directories.push(directory)
      }
      // Unknown enrichment must not attribute a new write using a parent-prefix guess.
      if (written && path.checkout?.id === identity.id && path.resolved) {
        directory.written = true
        const at = fact.paths[index]?.writtenAt
        if (validWriteTime(at)) directory.lastWrittenAt = Math.max(directory.lastWrittenAt ?? 0, at)
      }
      if (alreadyUsed) continue
      directory.lastSourceSeq = Math.max(directory.lastSourceSeq, fact.lastSourceSeq ?? fact.sourceSeq)
      directory.lastTime = Math.max(directory.lastTime ?? 0, fact.lastTime ?? fact.time)
      directory.uses += fact.count ?? 1
      void index
    }
    if (!ids.length || retainedKeys.has(fact.key) || fact.count === 0 || fact.supplemental) continue
    const evidence = [...new Set(fact.paths.map((path) => path.evidence))]
    const last = view.history.at(-1)
    if (last && last.directoryIds.length === ids.length && last.directoryIds.every((id, i) => id === ids[i])) {
      last.lastSourceSeq = Math.max(last.lastSourceSeq, fact.lastSourceSeq ?? fact.sourceSeq)
      last.lastTime = Math.max(last.lastTime, fact.lastTime ?? fact.time)
      last.count += fact.count ?? 1
      last.evidence = [...new Set([...last.evidence, ...evidence])]
    } else {
      view.history.push({
        id: `${state.sessionId}:${fact.sourceSeq}`,
        directoryIds: ids,
        ...(ids.length === 1 ? { directoryId: ids[0]! } : {}),
        sourceSeq: fact.sourceSeq,
        lastSourceSeq: fact.lastSourceSeq ?? fact.sourceSeq,
        time: fact.time,
        lastTime: fact.lastTime ?? fact.time,
        evidence,
        count: fact.count ?? 1,
      })
      if (view.history.length > maxIntervals) {
        view.history.shift()
        dropped = true
      }
    }
    view.latestDirectoryIds = ids
  }
  // A fact cap can clip old intervals, but the independent checkout index remains visible.
  for (const old of previous?.directories ?? []) {
    if (!directoryMap.has(old.id)) view.directories.push(old)
  }
  view.directories.sort((a, b) => a.firstSourceSeq - b.firstSourceSeq)
  if (view.latestDirectoryIds.length === 1) view.latestDirectoryId = view.latestDirectoryIds[0]!
  view.coverage.truncated ||= dropped
  if (view.coverage.truncated) view.coverage.notes.push('history-truncated')
  if (view.coverage.unknownExecutions || view.coverage.unresolvedPaths || view.coverage.truncated)
    view.coverage.status = 'partial'
  return view
}

/**
 * Build the view from paths that are already decided.
 *
 * This is the production path: the Host resolves paths ahead of time through the
 * directory index, so a build only has to read the cache. Because it never awaits,
 * it can run directly on the live state — the clone and the two-pass staleness retry
 * the async version needed are both unnecessary here.
 */
export function buildDirectoriesFromCache(
  state: ActivityState,
  maxIntervals = 10_000,
  previous?: AgentDirectories,
  roots: Partial<ViewRoots> = {},
): AgentDirectories {
  const cache = (state.resolutions ??= {})
  return buildView(
    state,
    maxIntervals,
    previous,
    coverage(state),
    (fact) =>
      fact.paths.map((use) => {
        // A path with no cached identity stays unknown; a build must not start a probe.
        const saved = use.identityOmitted ? undefined : cache[resolutionKey(fact, use.path)]
        return saved ? { ...saved, inputPath: use.inputPath } : unresolvedPath(use)
      }),
    {
      workspaceRoot: roots.workspaceRoot === undefined ? state.workspaceRoot : roots.workspaceRoot,
      currentCwd: roots.currentCwd === undefined ? state.currentCwd : roots.currentCwd,
    },
  )
}

/**
 * Resolve every confirmed fact path, committing by source seq rather than by arrival.
 * @returns the decided resolution per fact, including values the cache could not hold.
 */
async function resolveAll(state: ActivityState, resolver: PathResolver): Promise<Map<string, PathResolution[]>> {
  const cache = (state.resolutions ??= {})
  // Counting the cache once per path made a large index quadratic; track the size.
  let cached = Object.keys(cache).length
  const decided = new Map<string, PathResolution[]>()
  for (const fact of orderedFacts(state)) {
    // Denied and unknown facts contribute no directory, so their paths are not probed.
    if (fact.status !== 'confirmed') continue
    decided.set(
      fact.key,
      await Promise.all(
        fact.paths.map(async (use) => {
          // A historical immutable execution path is enriched once per source index. New paths
          // always go through Git (no parent-prefix guess that can swallow a submodule).
          const key = resolutionKey(fact, use.path)
          if (use.identityOmitted)
            return { path: use.path, inputPath: use.inputPath, presence: 'unresolved' as const, resolved: false }
          const saved = cache[key]
          if (saved) return { ...saved, inputPath: use.inputPath }
          try {
            const value = await (resolver.resolveFresh?.(use) ?? resolver.resolve(use))
            if (cached < 24_096) {
              cache[key] = value
              cached++
            } else state.truncated = true
            return value
          } catch {
            return { path: use.path, inputPath: use.inputPath, presence: 'inaccessible' as const, resolved: false }
          }
        }),
      ),
    )
  }
  return decided
}

/**
 * Resolve concurrently within each fact, commit by source seq, never by result arrival.
 *
 * The Host uses {@link buildDirectoriesFromCache}; this entry point remains for callers
 * that need the build itself to enrich paths it has not seen.
 */
export async function materializeHistory(
  state: ActivityState,
  resolver: PathResolver,
  maxIntervals = 10_000,
  previous?: AgentDirectories,
  options: { cachedOnly?: boolean; roots?: Partial<ViewRoots> } = {},
): Promise<AgentDirectories> {
  if (options.cachedOnly) return buildDirectoriesFromCache(state, maxIntervals, previous, options.roots)
  await enrichFacts(state, resolver)
  // Capture coverage before per-path resolution: a build reports the truncation it
  // started with, exactly as it did when resolution happened inside the loop.
  const status = coverage(state)
  const decided = await resolveAll(state, resolver)
  return buildView(
    state,
    maxIntervals,
    previous,
    status,
    (fact) => decided.get(fact.key) ?? fact.paths.map(unresolvedPath),
    {
      workspaceRoot: options.roots?.workspaceRoot === undefined ? state.workspaceRoot : options.roots.workspaceRoot,
      currentCwd: options.roots?.currentCwd === undefined ? state.currentCwd : options.roots.currentCwd,
    },
  )
}
