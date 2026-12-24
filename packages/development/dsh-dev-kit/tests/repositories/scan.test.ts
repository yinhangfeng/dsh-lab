import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseGitFile,
  parseHead,
  parseOrigin,
  parseRepositoryIdentity,
  scanRepositories,
} from '../../src/repositories/scan.js'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dev-kit-repositories-'))
  roots.push(root)
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, body)
  }
  // The index reports physical paths, so the fixture hands out the physical root too: a
  // platform whose temp directory is itself a link (macOS) would otherwise compare a
  // spelling against a realpath.
  return realpath(root)
}

async function write(path: string, body: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, body)
}

const CONFIG = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@git.example.com:acme/alpha.git\n'

describe('git metadata parsing', () => {
  it('reads a worktree pointer and ignores a malformed one', () => {
    expect(parseGitFile('gitdir: /repo/.git/worktrees/feat\n')).toBe('/repo/.git/worktrees/feat')
    expect(parseGitFile('not a pointer')).toBeUndefined()
  })

  it('reads a branch and answers null for a detached head', () => {
    expect(parseHead('ref: refs/heads/feat/dev-kit-common\n')).toBe('feat/dev-kit-common')
    expect(parseHead('5f2c1a9b\n')).toBeNull()
  })

  it('takes only the origin url', () => {
    expect(parseOrigin(CONFIG)).toBe('git@git.example.com:acme/alpha.git')
    expect(parseOrigin('[remote "upstream"]\n\turl = git@git.example.com:other/beta.git\n')).toBeNull()
  })

  it.each([
    ['git@git.example.com:acme/alpha.git', 'acme/alpha', 'alpha', 'acme', 'git.example.com'],
    [
      'https://github.com/deepseek-ai/deepseek-harness',
      'deepseek-ai/deepseek-harness',
      'deepseek-harness',
      'deepseek-ai',
      'github.com',
    ],
    ['ssh://git@git.example.com/acme/dsh-lab.git', 'acme/dsh-lab', 'dsh-lab', 'acme', 'git.example.com'],
    ['/local/only/name.git', 'name', 'name', null, null],
  ])('names %s as %s', (origin, id, name, owner, host) => {
    expect(parseRepositoryIdentity(origin, 'fallback')).toEqual({ id, name, owner, host })
  })

  it('falls back to the directory name without inventing an owner', () => {
    expect(parseRepositoryIdentity(null, 'standalone')).toEqual({
      id: 'standalone',
      name: 'standalone',
      owner: null,
      host: null,
    })
  })
})

describe('repository scan', () => {
  it('groups every worktree under the repository that owns it', async () => {
    const root = await fixture({
      'alpha/.git/config': CONFIG,
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
      'alpha/.git/worktrees/feat/HEAD': 'ref: refs/heads/feat/x\n',
      'alpha/.git/worktrees/feat/commondir': '../..\n',
      'plain/readme.md': 'no checkout here\n',
    })
    // Git writes an absolute pointer; a relative one would resolve against the
    // checkout itself and name a different directory.
    await write(join(root, 'alpha@feat/.git'), `gitdir: ${join(root, 'alpha/.git/worktrees/feat')}\n`)
    const index = await scanRepositories(root)
    expect(index.root).toBe(root)
    expect(index.repos).toHaveLength(1)
    const [alpha] = index.repos
    expect(alpha?.id).toBe('acme/alpha')
    expect(alpha?.primary).toBe(join(root, 'alpha'))
    expect(alpha?.checkouts).toEqual([
      { path: join(root, 'alpha'), kind: 'primary', branch: 'main' },
      { path: join(root, 'alpha@feat'), kind: 'worktree', branch: 'feat/x' },
    ])
  })

  it('leaves the scanned root out even when it is itself a checkout', async () => {
    const root = await fixture({
      '.git/config': '[remote "origin"]\n\turl = git@git.example.com:acme/workspace.git\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      'nested/.git/config': CONFIG,
      'nested/.git/HEAD': 'ref: refs/heads/dev\n',
    })
    const index = await scanRepositories(root)
    // The workspace container is where every other row lives, so offering it as a
    // reference target would only point the reader at the container itself.
    expect(index.repos.map((repo) => repo.id)).toEqual(['acme/alpha'])
    expect(index.root).toBe(root)
  })

  it('finds owner/repository layouts below the root', async () => {
    const root = await fixture({
      'owner/beta/.git/config': '[remote "origin"]\n\turl = https://github.com/owner/beta\n',
      'owner/beta/.git/HEAD': 'ref: refs/heads/main\n',
    })
    const index = await scanRepositories(root)
    expect(index.repos.map((repo) => repo.id)).toEqual(['owner/beta'])
  })

  it('never descends into a checkout', async () => {
    const root = await fixture({
      'alpha/.git/config': CONFIG,
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
      // A repository inside a checkout is out of scope on purpose: reaching it costs
      // seconds, and the workspace layout keeps repositories as siblings.
      'alpha/inner/.git/config': CONFIG,
      'alpha/inner/.git/HEAD': 'ref: refs/heads/main\n',
    })
    const index = await scanRepositories(root)
    expect(index.repos).toHaveLength(1)
  })

  it('reports the depth limit instead of silently missing a deeper checkout', async () => {
    const root = await fixture({
      'alpha/.git/config': CONFIG,
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
      'group/beta/.git/config': CONFIG,
      'group/beta/.git/HEAD': 'ref: refs/heads/main\n',
    })
    expect((await scanRepositories(root)).repos).toHaveLength(2)
    const shallow = await scanRepositories(root, { maxDepth: 1 })
    expect(shallow.repos).toHaveLength(1)
    expect(shallow.notes).toContain('depth-limit')
  })

  it('stops at the checkout ceiling instead of walking the whole tree', async () => {
    const files: Record<string, string> = {}
    for (const name of ['a', 'b', 'c']) {
      files[`${name}/.git/config`] = CONFIG
      files[`${name}/.git/HEAD`] = 'ref: refs/heads/main\n'
    }
    const root = await fixture(files)
    const index = await scanRepositories(root, { maxCheckouts: 2 })
    expect(index.repos).toHaveLength(2)
    expect(index.notes).toContain('checkout-limit')
  })

  it('caps a tree with no repositories by directory and entry budgets', async () => {
    const root = await fixture({ 'a/f.txt': 'a', 'b/f.txt': 'b', 'c/f.txt': 'c' })
    expect((await scanRepositories(root, { maxDirectories: 2 })).notes).toContain('directory-limit')
    expect((await scanRepositories(root, { maxEntries: 2 })).notes).toContain('entry-limit')
    expect((await scanRepositories(root, { maxTimeMs: 0 })).notes).toContain('time-limit')
  })

  it('bounds Git metadata bytes and omits remote credentials from the wire', async () => {
    const root = await fixture({
      'alpha/.git/config': '[remote "origin"]\nurl = https://user:SECRET@example.com/owner/alpha.git\n',
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
    })
    const complete = await scanRepositories(root)
    expect(complete.repos[0]?.id).toBe('owner/alpha')
    expect(JSON.stringify(complete)).not.toContain('SECRET')
    expect(complete.repos[0]?.origin).toBeNull()
    expect((await scanRepositories(root, { maxMetadataFileBytes: 16 })).notes).toContain('metadata-limit')
    expect((await scanRepositories(root, { maxMetadataTotalBytes: 16 })).notes).toContain('metadata-limit')
  })

  it('uses commondir instead of worktree administrative directory names', async () => {
    const root = await fixture({
      'alpha/.git/config': CONFIG,
      'alpha/.git/HEAD': 'ref: refs/heads/main\n',
      'meta/custom/HEAD': 'ref: refs/heads/feat/custom\n',
      'meta/custom/commondir': '../../alpha/.git\n',
      'linked/.git': 'gitdir: ../meta/custom\n',
    })
    const index = await scanRepositories(root)
    expect(index.repos).toHaveLength(1)
    expect(index.repos[0]?.checkouts).toContainEqual({
      path: join(root, 'linked'),
      kind: 'worktree',
      branch: 'feat/custom',
    })
  })

  it('refuses an unreadable scan root rather than presenting an empty workspace', async () => {
    const root = await fixture({ 'plain/file': 'x' })
    await expect(scanRepositories(join(root, 'missing'))).rejects.toThrow()
    const controller = new AbortController()
    controller.abort()
    await expect(scanRepositories(root, { signal: controller.signal })).rejects.toThrow()
  })

  it('answers an empty index for a root with no checkout at all', async () => {
    const root = await fixture({ 'plain/readme.md': 'x\n' })
    const index = await scanRepositories(root)
    expect(index).toMatchObject({ schemaVersion: 1, root, repos: [], notes: [] })
  })

  it('indexes the physical path when the workspace was opened through a link', async () => {
    const root = await fixture({
      'work/alpha/.git/config': CONFIG,
      'work/alpha/.git/HEAD': 'ref: refs/heads/main\n',
    })
    const alias = join(root, 'alias')
    await symlink(join(root, 'work'), alias, 'dir')
    const index = await scanRepositories(alias)
    // `git` reports the physical toplevel for a checkout reached through a link, so an index
    // that kept the operator's spelling could never equal a published checkout path.
    expect(index.root).toBe(join(root, 'work'))
    expect(index.repos.map((repo) => repo.id)).toEqual(['acme/alpha'])
    expect(index.repos[0]?.checkouts[0]?.path).toBe(join(root, 'work', 'alpha'))
  })
})
