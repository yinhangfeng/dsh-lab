/**
 * Directory MRU and marker model.
 *
 * Pure derivations over a published snapshot: no React, no DOM, no plugin context.
 * They live here so the plugin entry only wires behaviour together.
 */
import { validPath } from './directory-validation.ts'
import { fallbackText, type Translate } from './locale.ts'
import type { ClientAgent, ClientDirectory, ClientSnapshot, DirectoryRow, Marker } from './directory-types.ts'

export function canBrowse(directory: Pick<ClientDirectory, 'presence' | 'path'> | undefined) {
  return directory?.presence === 'present' && validPath(directory.path)
}

export function pathKey(path: unknown): string | undefined {
  if (!validPath(path)) return undefined
  // Identity is the Host's job. It publishes the realpath of the workspace root and every
  // checkout when it could resolve one, so an alias and its target normally arrive as one
  // string here — ignore only trailing separators, never case or symlink identity. A frame
  // built before the Host resolved a path still carries the spelling, which is why nothing
  // below may treat this key as proof that two spellings name different directories.
  if (/^[A-Za-z]:[\\/]$/.test(path) || /^\/+$/u.test(path)) return path
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
    ? path.replace(/[\\/]+$/, '')
    : path.replace(/\/+$/, '')
}

/**
 * `pathKey` plus the equivalence the platform itself grants: Windows compares case
 * insensitively and accepts either separator, POSIX compares literally. Every caller that
 * decides "same directory" goes through this so the reader cannot have two answers.
 */
export function pathIdentity(path: unknown): string | undefined {
  const key = pathKey(path)
  if (key === undefined) return undefined
  return /^[A-Za-z]:[\\/]/.test(key) || key.startsWith('\\\\') ? key.replace(/\\/g, '/').toLowerCase() : key
}

/** Display-only relative spelling; absolute operation paths remain untouched. */
export function relativeWorkspacePath(path: string, workspaceRoot: string | null | undefined): string {
  if (!validPath(path) || !validPath(workspaceRoot)) return path
  const parts = (value: string) => {
    const drive = /^([A-Za-z]):[\\/]/.exec(value)
    if (drive)
      return {
        root: drive[1]!.toLowerCase() + ':',
        segments: value
          .slice(3)
          .split(/[\\/]+/)
          .filter(Boolean),
        windows: true,
      }
    if (value.startsWith('\\\\')) {
      const segments = value
        .slice(2)
        .split(/[\\/]+/)
        .filter(Boolean)
      return {
        root: '\\\\' + segments.slice(0, 2).join('/').toLowerCase(),
        segments: segments.slice(2),
        windows: true,
      }
    }
    return { root: '/', segments: value.split('/').filter(Boolean), windows: false }
  }
  const target = parts(path),
    base = parts(workspaceRoot)
  if (target.root !== base.root || target.windows !== base.windows) return path
  const same = (a: string, b: string) => (base.windows ? a.toLowerCase() === b.toLowerCase() : a === b)
  let common = 0
  while (
    common < base.segments.length &&
    common < target.segments.length &&
    same(base.segments[common]!, target.segments[common]!)
  )
    common++
  return [...Array(base.segments.length - common).fill('..'), ...target.segments.slice(common)].join('/') || '.'
}

export function agentMarkerLabel(marker: Marker, t: Translate = fallbackText): string {
  if (marker.relation === 'seat') return t('mainAgent')
  const id = marker.sessionId,
    label = marker.label?.trim()
  const isFallback =
    !label ||
    label === id ||
    label === id.slice(0, 12) ||
    label === id.slice(0, 8) ||
    /^session-[a-f0-9-]+$/i.test(label)
  if (!isFallback) return label
  const unique = id.replace(/^session-/, '').slice(0, 4)
  return `${t(marker.relation === 'teammate' ? 'teammate' : 'subAgent')} · ${unique}`
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function agentActivityTime(agent: ClientAgent | undefined): number {
  if (
    agent &&
    typeof agent.lastActivityTime === 'number' &&
    Number.isFinite(agent.lastActivityTime) &&
    agent.lastActivityTime >= 0
  )
    return agent.lastActivityTime
  let time = 0
  for (const entry of [...(agent?.directories ?? []), ...(agent?.history ?? [])]) {
    const value = Number.isFinite(entry.lastTime) ? entry.lastTime : 'time' in entry ? entry.time : undefined
    if (typeof value === 'number' && Number.isFinite(value)) time = Math.max(time, value)
  }
  return time
}

export function orderAgentMarkers(markers: readonly Marker[], snapshot: ClientSnapshot | undefined): Marker[] {
  const agents = new Map((snapshot?.agents ?? []).map((agent) => [agent.sessionId, agent]))
  return [...markers].sort(
    (a, b) =>
      Number(b.sessionId === snapshot?.sessionId) - Number(a.sessionId === snapshot?.sessionId) ||
      agentActivityTime(agents.get(b.sessionId)) - agentActivityTime(agents.get(a.sessionId)) ||
      compareText(a.sessionId, b.sessionId),
  )
}

export function fittedMarkerCount(widths: readonly number[], budget: number, gap = 4): number {
  let used = 0,
    count = 0
  for (const width of widths) {
    if (!Number.isFinite(width) || width < 0 || used + width + (count ? gap : 0) > budget) break
    used += width + (count ? gap : 0)
    count++
  }
  return count
}

export function checkoutKey(directory: Pick<ClientDirectory, 'id' | 'path'>): string {
  return JSON.stringify([directory.id, pathKey(directory.path)])
}

/**
 * Preserve source histories. Presentation MRU uses timestamps, never cross-Agent source seqs.
 *
 * `workspaceOnly` (the default) drops checkouts outside the workspace root, which a
 * Session reaches whenever it reads or runs something in another repository. Callers
 * that resolve one known path rather than listing candidates pass `false`, because
 * filtering there would answer "not found" for a checkout that plainly exists.
 *
 * Containment is checked in both directions. History records the *checkout root*, so a
 * workspace that is itself a subdirectory of a repository (a monorepo package, a
 * scratch dir under a checkout) records an ancestor of the workspace. Testing only
 * "inside the workspace" dropped that row and left the tree empty for exactly the
 * Session that had worked in it.
 */
export function aggregateRecentDirectories(
  snapshot: ClientSnapshot | undefined,
  options: { workspaceOnly?: boolean } = {},
): DirectoryRow[] {
  if (!snapshot) return []
  const workspaceOnly = options.workspaceOnly ?? true
  const rows = new Map<string, DirectoryRow>()
  const workspace = pathKey(snapshot.workspaceRoot)
  for (const agent of snapshot.agents) {
    const times = new Map<string, number>()
    for (const interval of agent.history) {
      const time = Number.isFinite(interval.lastTime) ? interval.lastTime : interval.time
      for (const id of interval.directoryIds) times.set(id, Math.max(times.get(id) ?? -Infinity, time))
    }
    for (const directory of agent.directories) {
      const directoryKey = pathKey(directory.path)
      if (directoryKey === workspace) continue
      // An unknown root cannot prove containment, so it filters nothing. An ancestor of
      // the workspace is the checkout this Session actually worked in, not a stranger.
      if (
        workspaceOnly &&
        workspace &&
        directoryKey &&
        !containsCwd(workspace, directoryKey) &&
        !containsCwd(directoryKey, workspace)
      )
        continue
      const key = checkoutKey(directory),
        lastTime = Math.max(
          times.get(directory.id) ?? 0,
          typeof directory.lastTime === 'number' && Number.isFinite(directory.lastTime) ? directory.lastTime : 0,
        )
      const marker = {
        sessionId: agent.sessionId,
        label: agent.label || agent.sessionId.slice(0, 8),
        relation: agent.relation,
        startOnly: agent.coverage.status === 'start-only',
      }
      let row = rows.get(key)
      if (!row) {
        row = { ...directory, key, lastTime, newestSessionId: agent.sessionId, markerAgents: [] }
        rows.set(key, row)
      } else if (
        lastTime > row.lastTime ||
        (lastTime === row.lastTime && compareText(agent.sessionId, row.newestSessionId) < 0)
      ) {
        Object.assign(row, directory, { lastTime, newestSessionId: agent.sessionId })
      }
      row.markerAgents.push(marker)
    }
  }
  const result = [...rows.values()]
  for (const row of result) {
    row.markerAgents.sort((a, b) => compareText(a.sessionId, b.sessionId))
    row.startOnly = row.markerAgents.every((marker) => marker.startOnly)
  }
  return result.sort(
    (a, b) => b.lastTime - a.lastTime || compareText(a.newestSessionId, b.newestSessionId) || compareText(a.key, b.key),
  )
}

/** Display a last confirmed activity, not the Agent's live shell cwd. */
export function latestTaskDirectory(snapshot: ClientSnapshot | undefined) {
  const rows = aggregateRecentDirectories(snapshot ? { ...snapshot, workspaceRoot: null } : undefined).filter(
    (row) => Number.isFinite(row.lastTime) && row.lastTime > 0,
  )
  if (!rows.length || !snapshot) return undefined
  const row = rows[0]!,
    agent = snapshot.agents.find((item) => item.sessionId === row.newestSessionId)
  return {
    path: row.path,
    agent,
    time: row.lastTime,
    additional:
      new Set(rows.filter((item) => item.lastTime === row.lastTime).map((item) => pathKey(item.path))).size - 1,
  }
}

/** Canonical path containment with a separator boundary; POSIX backslashes are literal. */
export function containsCwd(root: unknown, cwd: unknown): boolean {
  const left = pathIdentity(root),
    right = pathIdentity(cwd)
  if (left === undefined || right === undefined) return false
  return right === left || right.startsWith(left.endsWith('/') ? left : left + '/')
}

/** Ambiguous same-path repository epochs are not a current-cwd identity proof. */
export function currentCwdTargets(snapshot: ClientSnapshot | undefined): Map<string, string> {
  const targets = new Map<string, string>()
  if (!snapshot) return targets
  const known = new Map<string, ClientDirectory>()
  for (const agent of snapshot.agents)
    for (const directory of agent.directories) {
      if (validPath(directory.path)) known.set(checkoutKey(directory), directory)
    }
  for (const agent of snapshot.agents) {
    if (!validPath(agent.currentCwd) || agent.coverage.status === 'start-only') continue
    const candidates = [...known.values()].filter((directory) => containsCwd(directory.path, agent.currentCwd))
    const longest = Math.max(0, ...candidates.map((directory) => pathKey(directory.path)!.length))
    const closest = candidates.filter((directory) => pathKey(directory.path)!.length === longest)
    const present = closest.filter((directory) => directory.presence === 'present')
    if (closest.length === 1 && present.length === 1) {
      const directory = present[0]!
      targets.set(
        agent.sessionId,
        pathKey(directory.path) === pathKey(snapshot.workspaceRoot) ? 'workspace' : checkoutKey(directory),
      )
    } else if (
      !closest.length &&
      containsCwd(snapshot.workspaceRoot, agent.currentCwd) &&
      !agent.unresolvedPaths.some(
        (item) => containsCwd(item.path, agent.currentCwd) || containsCwd(agent.currentCwd, item.path),
      )
    ) {
      targets.set(agent.sessionId, 'workspace')
    }
  }
  return targets
}
