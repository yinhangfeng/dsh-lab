import { mkdir, mkdtemp, rm, writeFile, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scanRepositories } from '../../src/repositories/scan.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(join(tmpdir(), 'dev-kit-metadata-'))) throw new Error('unexpected fixture path')
    await rm(root, { force: true, recursive: true })
  }
  vi.mocked(open).mockReset()
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementation(actual.open)
})
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dev-kit-metadata-'))
  roots.push(root)
  await mkdir(join(root, 'alpha/.git'), { recursive: true })
  await writeFile(join(root, 'alpha/.git/config'), '[remote "origin"]\nurl = git@example.com:owner/alpha.git\n')
  await writeFile(join(root, 'alpha/.git/HEAD'), 'ref: refs/heads/main\n')
  return root
}

describe('bounded metadata read completeness', () => {
  it('reads until EOF even when FileHandle.read returns short chunks', async () => {
    const root = await fixture()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let reads = 0
    vi.mocked(open).mockImplementationOnce(async (path, flags) => {
      const handle = await actual.open(path, flags)
      const read = handle.read.bind(handle)
      handle.read = ((buffer: Buffer, offset: number, length: number, position: number) => {
        reads += 1
        return read(buffer, offset, Math.min(length, 3), position)
      }) as typeof handle.read
      return handle
    })
    const index = await scanRepositories(root)
    expect(reads).toBeGreaterThan(2)
    expect(index.repos[0]?.id).toBe('owner/alpha')
    expect(index.notes).toEqual([])
  })

  it('does not label a linked worktree primary when commondir is invalid or exceeds its budget', async () => {
    const root = await fixture()
    await mkdir(join(root, 'alpha/.git/worktrees/a'), { recursive: true })
    await mkdir(join(root, 'linked'), { recursive: true })
    await writeFile(join(root, 'linked/.git'), 'gitdir: ../alpha/.git/worktrees/a\n')
    await writeFile(join(root, 'alpha/.git/worktrees/a/HEAD'), 'ref: refs/heads/feat/a\n')
    const common = join(root, 'alpha/.git/worktrees/a/commondir')
    await writeFile(common, Buffer.from([0xff, 0xff]))
    const invalid = await scanRepositories(root)
    expect(invalid.notes).toContain('unreadable-metadata')
    expect(invalid.repos.flatMap((repo) => repo.checkouts).map((row) => row.path)).not.toContain(join(root, 'linked'))
    await writeFile(common, 'x'.repeat(200))
    const bounded = await scanRepositories(root, { maxMetadataFileBytes: 128 })
    expect(bounded.notes).toContain('metadata-limit')
    expect(bounded.repos.flatMap((repo) => repo.checkouts).map((row) => row.path)).not.toContain(join(root, 'linked'))
  })
})
