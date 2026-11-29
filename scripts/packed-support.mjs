import { spawnSync } from 'node:child_process'
import { copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export function runChecked(command, argv, options = {}) {
  const result = spawnSync(command, argv, { encoding: 'utf8', timeout: 120_000, maxBuffer: 8_388_608, ...options })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status}): ${result.stdout ?? ''}${result.stderr ?? ''}`)
  return result.stdout ?? ''
}

/** Unpack only regular package files/directories, with validated names before extraction. */
export async function unpackCandidate(tarball) {
  const absolute = resolve(tarball)
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'dsh-packed-check-'))
  const identity = await lstat(root)
  const dispose = async () => {
    const current = await lstat(root)
    if (
      !isAbsolute(root) ||
      dirname(root) !== parent ||
      current.isSymbolicLink() ||
      current.ino !== identity.ino ||
      current.dev !== identity.dev ||
      (await realpath(root)) !== root
    )
      throw new Error('Packed-check workspace identity changed')
    await rm(root, { recursive: true })
  }
  try {
    // Snapshot once inside the private owned root; all tar opens use these same bytes.
    const snapshot = join(root, 'candidate.tgz')
    await copyFile(absolute, snapshot)
    const names = runChecked('tar', ['-tzf', snapshot]).trim().split('\n')
    if (
      !names.length ||
      names.some(
        (name) =>
          !name.startsWith('package/') || name.split('/').includes('..') || name.includes('\\') || /[\r\0]/.test(name),
      )
    )
      throw new Error('Unsafe packed path')
    const types = runChecked('tar', ['-tvzf', snapshot]).trim().split('\n')
    if (types.some((line) => !['-', 'd'].includes(line[0])))
      throw new Error('Packed links and special files are not supported')
    runChecked('tar', ['-xzf', snapshot, '--no-same-owner', '-C', root])
    const directory = join(root, 'package')
    const entry = await lstat(directory)
    if (entry.isSymbolicLink() || !entry.isDirectory() || (await realpath(directory)) !== directory)
      throw new Error('Packed package root must be a real directory')
    return { root, directory, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
