/**
 * Session documentation: one Markdown site per conversation, under
 * `.dsh/<rootSessionId>/docs/`.
 *
 * The plugin owns only the convention and the viewer. It never writes into a
 * user workspace: the docs tree is created by the Agent with its own file tools,
 * and this module only reads it. The convention reaches the Agent as a runtime
 * skill, registered in memory and hidden from the model catalog so it is used
 * when another skill cites it rather than advertised on its own.
 */
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import type { SkillRegistration as RegistrySkillEntry } from '@deepseek-ai/dsh-skill'

/** Directory under the workspace root that holds every conversation's private tree. */
export const SESSION_ROOT = '.dsh'
/** Per-conversation documentation directory, relative to the workspace root. */
export const DOCS_DIR = 'docs'
/** Runtime skill that states the convention. Namespaced to avoid collisions. */
export const SKILL_NAME = 'dsh-dev-kit-docs'

/** One document in the site. */
export interface DocEntry {
  /** Workspace-relative POSIX path, e.g. `docs/notes.md`. */
  path: string
  /** Display title: the document's first heading, else its file name. */
  title: string
}

/**
 * What the viewer needs for one Session.
 *
 * There is no privileged main document: the viewer lists every document and
 * opens one of them, so an empty `entries` is the only empty state.
 */
export interface DocsSite {
  /** Every readable document, sorted by path. */
  entries: DocEntry[]
}

/** Why a read was refused; the route maps these to status codes. */
export type DocsError = 'invalid-session' | 'unknown-session' | 'outside-workspace' | 'missing' | 'unreadable'

const SESSION_ID = /^[A-Za-z0-9_.:@-]{1,256}$/
/** Documents larger than this are refused rather than truncated silently. */
const MAX_DOC_BYTES = 512 * 1024
/** Bytes read to find a listing title; headings sit at the top of a document. */
const TITLE_BYTES = 8 * 1024
/** Bounded tree walk so a pathological directory cannot stall the Host. */
const MAX_ENTRIES = 200
const MAX_DEPTH = 4

/** Title from the first ATX heading, else the file name without extension. */
export function titleOf(content: string, path: string): string {
  for (const line of content.split('\n', 40)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1]!.slice(0, 120)
  }
  const name = path.split('/').pop() ?? path
  return name.replace(/\.md$/i, '')
}

/**
 * Compose the docs directory for one Session under a workspace root.
 *
 * The viewer and the write-side convention both use this, so the path an Agent
 * is told to write is the path the viewer looks in. It is not canonicalised: the
 * directory may not exist yet, and only `docsDirectory` decides whether a path
 * on disk is acceptable.
 * @param workspace - workspace root that holds the `.dsh` tree.
 * @param sessionId - the conversation's root Session.
 * @returns the absolute path, or `undefined` for a malformed Session id.
 */
export function docsPath(workspace: string, sessionId: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined
  return join(workspace, SESSION_ROOT, sessionId, DOCS_DIR)
}

/**
 * Resolve the docs directory for one Session, refusing anything that escapes
 * the workspace root. Session ids are validated before touching the filesystem,
 * and the canonical result must stay under the canonical workspace.
 */
export async function docsDirectory(workspace: string, sessionId: string): Promise<string | undefined> {
  let root: string
  try {
    root = await realpath(workspace)
  } catch {
    return undefined
  }
  const candidate = docsPath(root, sessionId)
  if (candidate === undefined) return undefined
  try {
    const canonical = await realpath(candidate)
    const rel = relative(root, canonical)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
    return canonical
  } catch {
    // A missing directory is a normal empty state, not an error.
    return undefined
  }
}

/** Reject any path that escapes the docs directory. */
export function resolveDocPath(docsDir: string, requestPath: string): string | undefined {
  const normalized = normalize(requestPath.replace(/\\/g, '/'))
  if (isAbsolute(normalized) || normalized.split('/').includes('..')) return undefined
  const target = resolve(docsDir, normalized)
  const rel = relative(docsDir, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  if (!rel.endsWith('.md')) return undefined
  return target
}

/** One Markdown file found under the docs directory. */
interface Collected {
  /** Path relative to the docs directory, POSIX separators. */
  path: string
  /** Byte size, so the listing skips what the reader would refuse anyway. */
  size: number
}

/** Collect Markdown files breadth-first, bounded by count and depth. */
async function collect(docsDir: string, dir = '', depth = 0, out: Collected[] = []): Promise<Collected[]> {
  if (depth > MAX_DEPTH || out.length >= MAX_ENTRIES) return out
  let items: string[]
  try {
    items = await readdir(join(docsDir, dir), { withFileTypes: true }).then((list) =>
      list.sort((a, b) => a.name.localeCompare(b.name)).map((entry) => entry.name),
    )
  } catch {
    return out
  }
  for (const name of items) {
    if (out.length >= MAX_ENTRIES) break
    if (name.startsWith('.')) continue
    const rel = dir ? `${dir}/${name}` : name
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(join(docsDir, rel))
    } catch {
      continue
    }
    if (info.isDirectory()) await collect(docsDir, rel, depth + 1, out)
    else if (info.isFile() && /\.md$/i.test(name)) out.push({ path: rel, size: info.size })
  }
  return out
}

/** Read one document, refusing oversize files instead of truncating them. */
async function readDoc(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_DOC_BYTES) return undefined
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Read only the head of a document, which is where its title lives.
 *
 * The listing needs one title per file; reading whole bodies for it would make
 * a large docs tree a large amount of per-request IO on the shared event loop.
 */
async function readHead(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(TITLE_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, TITLE_BYTES, 0)
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Build the site for one Session.
 * @param workspace - workspace root that owns the `.dsh` tree.
 * @param sessionId - Session whose `docs/` directory is read.
 */
export async function readSite(workspace: string, sessionId: string): Promise<DocsSite | DocsError> {
  if (!SESSION_ID.test(sessionId)) return 'invalid-session'
  const docsDir = await docsDirectory(workspace, sessionId)
  if (!docsDir) return { entries: [] }

  const entries: DocEntry[] = []
  for (const file of await collect(docsDir)) {
    // The reader would refuse an oversize file, so the listing does not offer it.
    if (file.size > MAX_DOC_BYTES) continue
    const head = await readHead(join(docsDir, file.path))
    if (head === undefined) continue
    entries.push({ path: `${DOCS_DIR}/${file.path}`, title: titleOf(head, file.path) })
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return { entries }
}

/**
 * Read one document by workspace-relative path.
 * @returns the content plus its absolute host path — the viewer needs that path
 * to resolve relative image destinations beside the document — or a reason when
 * it cannot be served.
 */
export async function readDocument(
  workspace: string,
  sessionId: string,
  requestPath: string,
): Promise<{ content: string; path: string } | DocsError> {
  const docsDir = await docsDirectory(workspace, sessionId)
  if (!docsDir) return 'missing'
  const target = resolveDocPath(docsDir, requestPath.replace(/^docs\//, ''))
  if (!target) return 'outside-workspace'
  const content = await readDoc(target)
  return content === undefined ? 'unreadable' : { content, path: target }
}

/**
 * Skill body stating the convention. Deliberately neutral: it describes the
 * layout and nothing about when to write, so an Agent that never consults it
 * will not start filing notes unprompted.
 */
export const SKILL_BODY = `# 会话文档目录

一个会话连同它的子代理、侧栏对话共用一份文档目录，位置是工作区里的：

    .dsh/<根会话 ID>/docs/

绝对路径由环境变量 \`DSH_DEV_KIT_DOCS_DIR\` 给出（\`echo $DSH_DEV_KIT_DOCS_DIR\`）。
子代理与侧栏对话拿到的是同一个路径，不要按自己的会话 ID 另建目录。

约定：

- 写入前先建目录；目录由会话自行创建与维护，不属于版本控制内容。
- 目录下每个 \`*.md\` 都是一篇文档，可放在子目录里。
- 没有主文档概念：查看器把目录下的文档列成清单，默认打开排在最前的一篇。
- 文档标题取正文第一个 Markdown 标题，没有标题时用文件名。
- 单篇文档不超过 512 KiB，目录层级不超过 4 层。
`

/** Registration result, so a name collision is reported rather than assumed. */
export interface SkillRegistration {
  registered: boolean
  /** Present when the registry declined the name or could not be used. */
  reason?: string
  /** Releases the registration so a settings toggle can re-apply it live. */
  dispose?: () => void
}

/**
 * The registry's own runtime-skill entry shape, aliased past this module's
 * `SkillRegistration` result type above, which answers a different question.
 */
type RuntimeSkill = RegistrySkillEntry

/** Structural slice of `ctx.skills` this module needs. */
export interface SkillRegistryLike {
  register: (skill: RuntimeSkill) => () => void
}

/**
 * The entry the registry stores and later hands back from `get()`.
 *
 * Every `SkillRegistration` field is required by the registry's load-time
 * validation, so the entry is typed rather than cast: an omitted `source` still
 * registers, then throws `loaded skill "<name>" source must be a string` on the
 * first invocation instead of at registration time.
 */
const SKILL_ENTRY: RuntimeSkill = {
  name: SKILL_NAME,
  description: '会话文档目录规范：路径布局与共享目录约定。',
  content: SKILL_BODY,
  source: 'runtime',
  invocation: { modelInvocable: false, userInvocable: true },
}

/**
 * Register the convention as a runtime skill, hidden from the model catalog.
 *
 * A colliding name is not an error the Host can observe directly: the registry
 * answers with a no-op disposer. The caller therefore verifies the outcome by
 * reading the catalog back, so "registered" always means observable.
 * @param skills - the `ctx.skills` registry.
 * @param enabled - configuration switch; when false nothing is registered.
 * @returns whether the skill is now discoverable, plus a reason when it is not.
 */
export function registerDocsSkill(skills: SkillRegistryLike | undefined, enabled: boolean): SkillRegistration {
  if (!enabled) return { registered: false, reason: 'disabled' }
  if (!skills || typeof skills.register !== 'function') return { registered: false, reason: 'unavailable' }
  try {
    const dispose = skills.register(SKILL_ENTRY)
    return { registered: true, ...(typeof dispose === 'function' ? { dispose } : {}) }
  } catch (error) {
    return { registered: false, reason: error instanceof Error ? error.message : 'failed' }
  }
}

/** POSIX-normalize a relative path for comparisons in tests and callers. */
export function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}
