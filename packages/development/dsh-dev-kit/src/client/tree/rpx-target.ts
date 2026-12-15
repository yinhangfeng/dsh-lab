/**
 * 选中的 RPX 项目（配置文件）——每个 Session 一份。
 *
 * 徽标点击要能把目标项目带进已经打开的侧栏 tab，而 `openTab` 对单实例 tab
 * 只会聚焦、不会改写 `path`；所以这里保存「下一次渲染用哪个项目」的意图，
 * tab 消费后仍保留为当前选择，并把最后选择记到 localStorage 供刷新恢复。
 */

import type { RpxDirectoryView } from './rpx-summary.ts'

export interface RpxShortcutRequest {
  readonly configPath: string
}

const STORAGE_PREFIX = 'dev-kit.rpx.project.'
// The composer and the already-mounted RPX tab run in separate client chunks.
// Keep live notification and selection together, not just the persisted path.
const projectScope = globalThis as typeof globalThis & {
  __devKitRpxProjects?: {
    listeners: Set<() => void>
    selected: Map<string, string>
    shortcuts?: Map<string, RpxShortcutRequest>
  }
}
const projects = (projectScope.__devKitRpxProjects ??= { listeners: new Set(), selected: new Map() })
const { listeners, selected } = projects
const shortcuts = (projects.shortcuts ??= new Map())

function publishSelection(): void {
  for (const listener of listeners) listener()
}

function storageKey(sessionId: string): string {
  return `${STORAGE_PREFIX}${sessionId}`
}

function readStored(sessionId: string): string | undefined {
  try {
    return globalThis.localStorage?.getItem(storageKey(sessionId)) ?? undefined
  } catch {
    return undefined
  }
}

function writeStored(sessionId: string, configPath: string): void {
  try {
    globalThis.localStorage?.setItem(storageKey(sessionId), configPath)
  } catch {
    /* private mode or a full quota: the in-memory selection still works */
  }
}

/** 当前项目：内存优先，其次上次保存的值；没有就是 undefined。 */
export function rpxSelectedProject(sessionId: string): string | undefined {
  return selected.get(sessionId) ?? readStored(sessionId)
}

function saveSelection(sessionId: string, configPath: string): void {
  selected.set(sessionId, configPath)
  writeStored(sessionId, configPath)
  publishSelection()
}

/** 选定项目并通知已挂载的 tab。 */
export function selectRpxProject(sessionId: string, configPath: string): void {
  shortcuts.delete(sessionId)
  saveSelection(sessionId, configPath)
}

/** A fresh identity forces a new read even when opening the same path again. */
export function requestRpxShortcut(sessionId: string, configPath: string): void {
  shortcuts.set(sessionId, { configPath })
  saveSelection(sessionId, configPath)
}

export function rpxPendingShortcut(sessionId: string): RpxShortcutRequest | undefined {
  return shortcuts.get(sessionId)
}

/** Strict selection belongs to the panel consuming this request, not to future ordinary opens. */
export function consumeRpxShortcut(sessionId: string, request: RpxShortcutRequest): void {
  if (shortcuts.get(sessionId) !== request) return
  shortcuts.delete(sessionId)
  publishSelection()
}

/**
 * The directories the last read listed.
 *
 * The row menu asks this while rendering (`when`), so it must be a synchronous read of
 * the last summary rather than a fresh request. Absolute paths are unique, so the
 * path index answers the menu without depending on the row carrying a Session id.
 */
interface DirectoryIndex {
  byPath: Map<string, RpxDirectoryView>
  bySession: Map<string, ReadonlyMap<string, RpxDirectoryView>>
}

/*
 * The tab body and the header menu ship as separate client chunks, so this module is
 * instantiated once per chunk. The index therefore lives on the global object: the tab
 * writes it when a summary arrives, and the row menu reads the same entries.
 */
const INDEX_KEY = '__devKitRpxDirectories'
function index(): DirectoryIndex {
  const holder = globalThis as unknown as Record<string, DirectoryIndex | undefined>
  const existing = holder[INDEX_KEY]
  if (existing !== undefined) return existing
  const created: DirectoryIndex = { byPath: new Map(), bySession: new Map() }
  holder[INDEX_KEY] = created
  return created
}

export function rememberRpxDirectories(sessionId: string, entries: Iterable<RpxDirectoryView>): void {
  const { byPath, bySession } = index()
  const own = new Map<string, RpxDirectoryView>()
  for (const entry of entries) {
    own.set(entry.path, entry)
    byPath.set(entry.path, entry)
  }
  bySession.set(sessionId, own)
}

/** The entry for one directory as this Session last saw it. */
export function rpxDirectoryOf(sessionId: string | undefined, path: string): RpxDirectoryView | undefined {
  if (sessionId === undefined) return undefined
  return index().bySession.get(sessionId)?.get(path)
}

/** Whether any read listed this directory; the row menu's cheap gate. */
export function rpxHasDirectory(path: string): boolean {
  return index().byPath.has(path)
}

export function subscribeRpxProject(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
