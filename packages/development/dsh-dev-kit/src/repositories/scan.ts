/** Read-only, bounded repository discovery. Stops at checkout boundaries; no git/gwm process. */
import { open, opendir, realpath, stat, lstat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import {
  REPOSITORY_LIMITS,
  REPOSITORY_SCHEMA_VERSION,
  type CheckoutKind,
  type RepositoryCheckout,
  type RepositoryEntry,
  type RepositoryIndex,
} from './types.js'

const SKIPPED_NAMES = new Set(['node_modules', 'coverage', 'dist', 'lib', 'build', 'target', 'vendor'])
export interface RepositoryIdentity {
  id: string
  name: string
  owner: string | null
  host: string | null
}
export function parseGitFile(text: string): string | undefined {
  return /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim() || undefined
}
/** Branch ref, including an unborn named branch; null never proves detached HEAD. */
export function parseHead(text: string): string | null {
  return /^ref:\s*refs\/heads\/(.+)$/m.exec(text)?.[1]?.trim() || null
}
export function parseOrigin(config: string): string | null {
  const section = /\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/.exec(config)?.[1]
  return section ? (/^\s*url\s*=\s*(.+)$/m.exec(section)?.[1]?.trim() ?? null) : null
}
function splitOrigin(origin: string): { host: string | null; path: string } | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(origin) && !/^(?:[^@/]+@)?[^:/]+:/.test(origin))
    return { host: null, path: origin }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(origin)) {
    try {
      const url = new URL(origin)
      return { host: url.hostname || null, path: url.pathname }
    } catch {
      return undefined
    }
  }
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(origin)
  return scp?.[1] && scp[2] ? { host: scp[1], path: scp[2] } : undefined
}
/** Display identity only; independent clones can share owner/name. */
export function parseRepositoryIdentity(origin: string | null, fallbackName: string): RepositoryIdentity {
  const local = { id: fallbackName, name: fallbackName, owner: null, host: null }
  const split = origin ? splitOrigin(origin) : undefined
  if (!split) return local
  const segments = split.path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .split('/')
    .filter(Boolean)
  const name = segments[segments.length - 1]
  if (!name) return local
  const owner = split.host !== null && segments.length >= 2 ? (segments[segments.length - 2] ?? null) : null
  return { id: owner ? `${owner}/${name}` : name, name, owner, host: split.host }
}
interface FoundCheckout {
  path: string
  kind: CheckoutKind
  common: string
  branch: string | null
  origin: string | null
}
export interface ScanOptions {
  maxDepth?: number
  maxCheckouts?: number
  maxDirectories?: number
  maxEntries?: number
  maxMetadataFileBytes?: number
  maxMetadataTotalBytes?: number
  maxTimeMs?: number
  signal?: AbortSignal
}

export async function scanRepositories(root: string, options: ScanOptions = {}): Promise<RepositoryIndex> {
  const requested = resolve(root)
  // Everything downstream compares these paths against the directory layer's realpaths, so
  // the walk starts at the physical root: a Session opened through a symlink would otherwise
  // index the operator's spelling, which no published checkout can ever equal.
  const base = await realpath(requested).catch(() => requested)
  const maxDepth = options.maxDepth ?? REPOSITORY_LIMITS.depth
  const maxCheckouts = options.maxCheckouts ?? REPOSITORY_LIMITS.checkouts
  const maxDirectories = options.maxDirectories ?? REPOSITORY_LIMITS.directories
  const maxEntries = options.maxEntries ?? REPOSITORY_LIMITS.entries
  const fileBytes = options.maxMetadataFileBytes ?? REPOSITORY_LIMITS.metadataFileBytes
  const totalBytes = options.maxMetadataTotalBytes ?? REPOSITORY_LIMITS.metadataTotalBytes
  const deadline = performance.now() + (options.maxTimeMs ?? REPOSITORY_LIMITS.timeMs)
  const notes = new Set<string>()
  const note = (reason: string): void => {
    if (notes.size < REPOSITORY_LIMITS.notes) notes.add(reason)
  }
  const found: FoundCheckout[] = []
  let directories = 0,
    entries = 0,
    metadataBytes = 0
  const active = (): boolean => {
    options.signal?.throwIfAborted()
    if (performance.now() >= deadline) {
      note('time-limit')
      return false
    }
    return true
  }
  const failedMetadata = new Set<string>()
  const failedRead = (path: string, reason: string): undefined => {
    note(reason)
    failedMetadata.add(path)
    return undefined
  }
  const readText = async (path: string): Promise<string | undefined> => {
    if (!active()) return failedRead(path, 'time-limit')
    if (metadataBytes >= totalBytes) return failedRead(path, 'metadata-limit')
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      if (!(await lstat(path)).isFile()) return failedRead(path, 'unreadable-metadata')
      handle = await open(path, 'r')
      const before = await handle.stat()
      const limit = Math.min(fileBytes, totalBytes - metadataBytes)
      if (before.size > limit) return failedRead(path, 'metadata-limit')
      const buffer = Buffer.alloc(limit + 1)
      let offset = 0
      for (;;) {
        if (!active()) return failedRead(path, 'time-limit')
        const result = await handle.read(buffer, offset, buffer.length - offset, offset)
        metadataBytes += result.bytesRead
        if (!result.bytesRead) break
        offset += result.bytesRead
        if (offset > limit) return failedRead(path, 'metadata-limit')
      }
      const after = await handle.stat()
      if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
        return failedRead(path, 'metadata-changed')
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return failedRead(path, 'unreadable-metadata')
      return undefined
    } finally {
      await handle?.close()
    }
  }
  const configs = new Map<string, string | null>()
  const readCheckout = async (path: string): Promise<FoundCheckout | undefined> => {
    if (!active()) return undefined
    const dotGit = join(path, '.git')
    let entry: Awaited<ReturnType<typeof stat>>
    try {
      entry = await stat(dotGit)
    } catch {
      return undefined
    }
    let gitDir = dotGit
    let common: string
    let kind: CheckoutKind = 'primary'
    if (entry.isFile()) {
      const pointer = parseGitFile((await readText(dotGit)) ?? '')
      if (!pointer) {
        note('invalid-git-pointer')
        return undefined
      }
      gitDir = resolve(path, pointer)
      // commondir is Git's authoritative worktree link, not a directory-name heuristic.
      const commonFile = join(gitDir, 'commondir')
      const commonPointer = await readText(commonFile)
      if (failedMetadata.has(commonFile)) return undefined
      kind = commonPointer?.trim() ? 'worktree' : /[\\/]modules[\\/]/.test(gitDir) ? 'submodule' : 'primary'
      const commonPath = commonPointer?.trim() ? resolve(gitDir, commonPointer.trim()) : gitDir
      try {
        gitDir = await realpath(gitDir)
        common = await realpath(commonPath)
      } catch {
        note('unreadable-metadata')
        return undefined
      }
    } else if (entry.isDirectory()) {
      try {
        gitDir = await realpath(gitDir)
        common = gitDir
      } catch {
        note('unreadable-metadata')
        return undefined
      }
    } else return undefined
    if (!configs.has(common)) configs.set(common, parseOrigin((await readText(join(common, 'config'))) ?? ''))
    return {
      // A checkout reached through a link keeps its physical path too; `git` reports the
      // physical toplevel, so the only path the reader can match is that one.
      path: await realpath(path).catch(() => path),
      kind,
      common,
      branch: parseHead((await readText(join(gitDir, 'HEAD'))) ?? ''),
      origin: configs.get(common) ?? null,
    }
  }
  // Exclude the workspace's own repository, including any of its linked checkouts.
  const excludedCommon = (await readCheckout(base))?.common
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (!active()) return
    if (depth > maxDepth) {
      note('depth-limit')
      return
    }
    if (directories >= maxDirectories) {
      note('directory-limit')
      return
    }
    directories += 1
    let listing: Awaited<ReturnType<typeof opendir>>
    try {
      listing = await opendir(dir)
    } catch (error) {
      if (dir === base) throw error
      note('unreadable-directory')
      return
    }
    for await (const entry of listing) {
      if (!active()) return
      if (entries >= maxEntries) {
        note('entry-limit')
        return
      }
      entries += 1
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIPPED_NAMES.has(entry.name)) continue
      if (found.length >= maxCheckouts) {
        note('checkout-limit')
        return
      }
      const path = join(dir, entry.name)
      const checkout = await readCheckout(path)
      if (checkout) {
        if (checkout.common !== excludedCommon) found.push(checkout)
      } else await walk(path, depth + 1)
      if (directories >= maxDirectories) {
        note('directory-limit')
        return
      }
      if (entries >= maxEntries) {
        note('entry-limit')
        return
      }
    }
  }
  await walk(base, 1)
  options.signal?.throwIfAborted()
  const grouped = new Map<string, FoundCheckout[]>()
  for (const checkout of found) {
    const bucket = grouped.get(checkout.common)
    if (bucket) bucket.push(checkout)
    else grouped.set(checkout.common, [checkout])
  }
  const repos: RepositoryEntry[] = []
  for (const checkouts of grouped.values()) {
    const primary = checkouts.find((checkout) => checkout.kind === 'primary')?.path ?? null
    const identity = parseRepositoryIdentity(
      checkouts.find((checkout) => checkout.origin)?.origin ?? null,
      basename(primary ?? checkouts[0]!.path),
    )
    const ordered: RepositoryCheckout[] = [...checkouts]
      .sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'primary' ? -1 : right.kind === 'primary' ? 1 : 0
        return (left.branch ?? '').localeCompare(right.branch ?? '') || left.path.localeCompare(right.path)
      })
      .map(({ path, kind, branch }) => ({ path, kind, branch }))
    // Raw remotes can contain credentials. Only display identity reaches the browser.
    repos.push({ ...identity, origin: null, primary, checkouts: ordered })
  }
  repos.sort(
    (left, right) => left.id.localeCompare(right.id) || (left.primary ?? '').localeCompare(right.primary ?? ''),
  )
  return { schemaVersion: REPOSITORY_SCHEMA_VERSION, root: base, scannedAt: Date.now(), repos, notes: [...notes] }
}
