import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DOCS_DIR,
  SESSION_ROOT,
  docsDirectory,
  docsPath,
  readDocument,
  readSite,
  resolveDocPath,
  titleOf,
} from '../../src/session-docs/site.js'

const roots: string[] = []
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-docs-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const SESSION = 'session-abc-123'

/** Create `<root>/.dsh/<session>/docs` and write the given files. */
async function seed(root: string, files: Record<string, string>, session = SESSION): Promise<string> {
  const dir = join(root, SESSION_ROOT, session, DOCS_DIR)
  await mkdir(dir, { recursive: true })
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return dir
}

describe('titleOf', () => {
  it('takes the first ATX heading', () => {
    expect(titleOf('# 开发信息\n\ntext', 'docs/notes.md')).toBe('开发信息')
  })
  it('falls back to the file name without extension', () => {
    expect(titleOf('no heading here', 'docs/design-notes.md')).toBe('design-notes')
  })
  it('trims a long heading', () => {
    expect(titleOf(`# ${'x'.repeat(200)}`, 'docs/a.md').length).toBe(120)
  })
})

describe('docsPath', () => {
  it('composes the same layout the viewer reads', async () => {
    const root = await workspace()
    expect(docsPath(root, SESSION)).toBe(join(root, SESSION_ROOT, SESSION, DOCS_DIR))
  })

  it('refuses a malformed session id before composing', () => {
    expect(docsPath('/workspace', '../etc')).toBeUndefined()
    expect(docsPath('/workspace', 'a/b')).toBeUndefined()
  })
})

describe('docsDirectory', () => {
  it('resolves the canonical docs directory', async () => {
    const root = await workspace()
    const dir = await seed(root, { 'notes.md': '# hi' })
    expect(await docsDirectory(root, SESSION)).toBe(dir)
  })

  it('returns undefined for a missing tree', async () => {
    const root = await workspace()
    expect(await docsDirectory(root, SESSION)).toBeUndefined()
  })

  it('rejects a session id with path traversal characters', async () => {
    const root = await workspace()
    expect(await docsDirectory(root, '../../etc')).toBeUndefined()
    expect(await docsDirectory(root, 'a/b')).toBeUndefined()
    expect(await docsDirectory(root, '')).toBeUndefined()
  })

  it('rejects a symlink that escapes the workspace', async () => {
    const root = await workspace()
    const outside = await workspace()
    await mkdir(join(root, SESSION_ROOT), { recursive: true })
    const { symlink } = await import('node:fs/promises')
    await symlink(outside, join(root, SESSION_ROOT, SESSION), 'dir').catch(() => undefined)
    expect(await docsDirectory(root, SESSION)).toBeUndefined()
  })
})

describe('resolveDocPath', () => {
  const dir = '/workspace/.dsh/session-x/docs'
  it('accepts a relative markdown path', () => {
    expect(resolveDocPath(dir, 'notes.md')).toBe(`${dir}/notes.md`)
    expect(resolveDocPath(dir, 'design/notes.md')).toBe(`${dir}/design/notes.md`)
  })
  it('rejects traversal, absolute paths and non-markdown', () => {
    expect(resolveDocPath(dir, '../secret.md')).toBeUndefined()
    expect(resolveDocPath(dir, 'a/../../secret.md')).toBeUndefined()
    expect(resolveDocPath(dir, '/etc/passwd.md')).toBeUndefined()
    expect(resolveDocPath(dir, 'notes.txt')).toBeUndefined()
    expect(resolveDocPath(dir, '')).toBeUndefined()
  })
  it('rejects a backslash traversal', () => {
    expect(resolveDocPath(dir, '..\\secret.md')).toBeUndefined()
  })
})

describe('readSite', () => {
  it('lists documents without requiring a main document', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 备注' })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries).toEqual([{ path: 'docs/notes.md', title: '备注' }])
  })

  it('sorts documents by path', async () => {
    const root = await workspace()
    await seed(root, { 'zzz.md': '# 尾', 'aaa.md': '# 头', 'mmm.md': '# 中' })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries.map((e) => e.path)).toEqual(['docs/aaa.md', 'docs/mmm.md', 'docs/zzz.md'])
  })

  it('walks subdirectories', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主', 'design/notes.md': '# 设计' })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries.map((e) => e.path)).toContain('docs/design/notes.md')
  })

  it('ignores dotfiles and non-markdown files', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主', '.hidden.md': '# 隐', 'data.json': '{}' })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries.map((e) => e.path)).toEqual(['docs/notes.md'])
  })

  it('takes the title from the document head', async () => {
    const root = await workspace()
    await seed(root, { 'long.md': `# 长文\n\n${'x'.repeat(200 * 1024)}` })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries).toEqual([{ path: 'docs/long.md', title: '长文' }])
  })

  it('omits a document the reader would refuse', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 备注', 'big.md': 'x'.repeat(513 * 1024) })
    const site = await readSite(root, SESSION)
    if (typeof site === 'string') throw new Error(site)
    expect(site.entries.map((e) => e.path)).toEqual(['docs/notes.md'])
  })

  it('returns an invalid-session reason for a bad id', async () => {
    const root = await workspace()
    expect(await readSite(root, '../x')).toBe('invalid-session')
  })

  it('isolates sessions in the same workspace', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# A' }, 'session-a')
    await seed(root, { 'notes.md': '# B' }, 'session-b')
    const a = await readSite(root, 'session-a')
    const b = await readSite(root, 'session-b')
    if (typeof a === 'string' || typeof b === 'string') throw new Error('unexpected')
    expect(a.entries).toEqual([{ path: 'docs/notes.md', title: 'A' }])
    expect(b.entries).toEqual([{ path: 'docs/notes.md', title: 'B' }])
  })

  it('reports an empty listing for a session with no directory', async () => {
    const root = await workspace()
    expect(await readSite(root, 'session-none')).toEqual({ entries: [] })
  })
})

describe('readDocument', () => {
  it('reads a document by workspace-relative path', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主', 'design/notes.md': '# 设计' })
    const result = await readDocument(root, SESSION, 'docs/design/notes.md')
    expect(result).toMatchObject({ content: expect.stringContaining('设计') })
    // The viewer resolves relative images from this absolute path.
    expect(result).toMatchObject({ path: expect.stringContaining('/docs/design/notes.md') })
  })

  it('accepts a path without the docs prefix', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 备注' })
    expect(await readDocument(root, SESSION, 'notes.md')).toMatchObject({
      content: expect.stringContaining('备注'),
    })
  })

  it('refuses traversal', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主' })
    expect(await readDocument(root, SESSION, '../outside.md')).toBe('outside-workspace')
  })

  it('reports missing for an unknown session', async () => {
    const root = await workspace()
    expect(await readDocument(root, 'session-none', 'notes.md')).toBe('missing')
  })

  it('reports unreadable for an absent file', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主' })
    expect(await readDocument(root, SESSION, 'docs/nope.md')).toBe('unreadable')
  })

  it('refuses a document above the size bound', async () => {
    const root = await workspace()
    await seed(root, { 'notes.md': '# 主', 'big.md': 'x'.repeat(513 * 1024) })
    expect(await readDocument(root, SESSION, 'docs/big.md')).toBe('unreadable')
  })
})
