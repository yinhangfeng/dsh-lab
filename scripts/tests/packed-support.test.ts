import { copyFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { unpackCandidate } from '../packed-support.mjs'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

const scratch: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of scratch.splice(0)) {
    if (
      !isAbsolute(root) ||
      dirname(root) !== (await realpath(tmpdir())) ||
      !(await lstat(root)).isDirectory() ||
      !root.includes('dsh-archive-test-')
    )
      throw new Error('Unsafe archive fixture cleanup')
    await rm(root, { recursive: true })
  }
})

describe('checked archive ownership', () => {
  it('extracts the same archive bytes it validated even if the caller pathname changes', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-archive-test-'))
    scratch.push(root)
    const packageDir = join(root, 'package')
    await mkdir(packageDir)
    const original = join(root, 'candidate.tgz'),
      replacement = join(root, 'replacement.tgz')
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    await writeFile(join(packageDir, 'marker'), 'validated')
    expect(actual.spawnSync('tar', ['-czf', original, '-C', root, 'package']).status).toBe(0)
    await writeFile(join(packageDir, 'marker'), 'not validated')
    expect(actual.spawnSync('tar', ['-czf', replacement, '-C', root, 'package']).status).toBe(0)
    let replaced = false
    vi.mocked(spawnSync).mockImplementation(((command: string, args: string[], options: object) => {
      const result = actual.spawnSync(command, args, options)
      if (!replaced && args.includes('-tzf')) {
        // Both explicit paths are archives created in this test's private fixture.
        copyFileSync(replacement, original)
        replaced = true
      }
      return result
    }) as typeof spawnSync)
    const unpacked = await unpackCandidate(original)
    try {
      expect(replaced).toBe(true)
      expect(await readFile(join(unpacked.directory, 'marker'), 'utf8')).toBe('validated')
    } finally {
      await unpacked.dispose()
    }
  })
})
