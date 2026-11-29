/**
 * Frozen copy of `materializeHistory` exactly as it stood before the synchronous
 * refactor, kept only so the differential test can prove the new build produces the
 * same view. Do not edit to match new behaviour — that would defeat its purpose.
 * Source: `git show 1177b29:packages/development/dsh-dev-kit/src/directory-activity/history.ts`
 */
import type { AgentDirectories, Coverage, PathResolution } from '../../src/types.js'
import type { ActivityState } from '../../src/directory-activity/activity.js'
import { pathApi, validWriteTime } from '../../src/directory-activity/adapters.js'
import { coverage, enrichFacts, resolutionKey, type PathResolver } from '../../src/directory-activity/history.js'

/** Resolve concurrently within each fact, commit by source seq, never by result arrival. */
export async function materializeHistoryBaseline(
  state: ActivityState,
  resolver: PathResolver,
  maxIntervals = 10_000,
  previous?: AgentDirectories,
  options: { cachedOnly?: boolean } = {},
): Promise<AgentDirectories> {
  if (!options.cachedOnly) await enrichFacts(state, resolver)
  const view: AgentDirectories = {
    sessionId: state.sessionId,
    label: previous?.label ?? state.sessionId.slice(0, 12),
    relation: previous?.relation ?? 'seat',
    currentCwd: state.currentCwd,
    coverage: coverage(state),
    directories: [],
    history: [],
    unresolvedPaths: [],
    latestDirectoryIds: [],
    ...(previous?.writtenWorkspace === state.workspaceRoot && state.workspaceRoot
      ? {
          writtenWorkspace: state.workspaceRoot,
          ...(previous.writtenWorkspaceAt !== undefined ? { writtenWorkspaceAt: previous.writtenWorkspaceAt } : {}),
        }
      : {}),
  }
  const directoryMap = new Map<string, AgentDirectories['directories'][number]>()
  // Keep old identities/history when paths disappeared; enrichment failure must not erase knowledge.
  const knownPaths = new Map((previous?.directories ?? []).map((item) => [item.path, item]))
  // The lookups below run once per fact path, so they must not rescan the directory list.
  const knownById = new Map((previous?.directories ?? []).map((item) => [item.id, item]))
  /** Nearest already-known checkout ancestor, allocation-free. */
  const knownFor = (path: string): AgentDirectories['directories'][number] | undefined => {
    const api = pathApi(path)
    let current = path
    for (let depth = 0; depth < 64; depth++) {
      const hit = knownPaths.get(current)
      if (hit) return hit
      const parent = api.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
    return undefined
  }
  let dropped = false
  const retainedKeys = new Set((state.retainedFacts ?? []).map((fact) => fact.key))
  // Hoisted: counting the cache once per fact made this loop quadratic on a large index.
  const cache = (state.resolutions ??= {})
  let cached = Object.keys(cache).length
  for (const fact of [...(state.retainedFacts ?? []), ...state.facts].sort(
    (a, b) => a.sourceSeq - b.sourceSeq || a.key.localeCompare(b.key),
  )) {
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
    const resolved = await Promise.all(
      fact.paths.map(async (use) => {
        // A historical immutable execution path is enriched once per source index. New paths
        // always go through Git (no parent-prefix guess that can swallow a submodule).
        const key = resolutionKey(fact, use.path)
        const saved = cache[key]
        if (saved) return { ...saved, inputPath: use.inputPath }
        if (options.cachedOnly)
          return { path: use.path, inputPath: use.inputPath, presence: 'unresolved' as const, resolved: false }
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
    )
    const ids: string[] = []
    for (const [index, path] of resolved.entries()) {
      const written = fact.paths[index]?.written === true
      // The fixed workspace row owns only root files, never a nested checkout.
      if (written && state.workspaceRoot && path.resolved) {
        const api = pathApi(state.workspaceRoot),
          relative = api.relative(state.workspaceRoot, path.path)
        const inside =
          relative === '' || (relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative))
        if (inside && (!path.checkout || api.normalize(path.checkout.path) === api.normalize(state.workspaceRoot))) {
          view.writtenWorkspace = state.workspaceRoot
          const at = fact.paths[index]?.writtenAt
          if (validWriteTime(at)) view.writtenWorkspaceAt = Math.max(view.writtenWorkspaceAt ?? 0, at)
        }
      }
      let identity = path.checkout
      if (!identity) {
        const known = knownFor(path.path)
        if (known) identity = { ...known, presence: path.presence }
      }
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
      // A path inside a checkout may be a missing new file: do not mark the checkout removed.
      directory.presence = identity.presence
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
