import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const { acquireLock, describeLock, lockPath, readLock, refreshLock, releaseLock } = await import(
  new URL('../preview-lock.mjs', import.meta.url).href
)

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function directory() {
  const created = mkdtempSync(join(tmpdir(), 'dsh-preview-lock-'))
  directories.push(created)
  return created
}
const base = (overrides: Record<string, unknown> = {}) => ({
  profile: 'preview',
  worktree: '/work/a',
  reason: 'install + browser check',
  directory: overrides.directory,
  ...overrides,
})

describe('preview lease', () => {
  it('keeps the file outside the repository and refuses unsafe profile names', () => {
    expect(lockPath('preview', '/tmp')).toBe('/tmp/dsh-lab-preview-preview.lock')
    expect(() => lockPath('../evil', '/tmp')).toThrow('unsafe test profile name')
  })

  it('acquires, refreshes for the same worktree and releases', async () => {
    const directory = directoryPath()
    const first = await acquireLock(base({ directory }))
    expect(first.refreshed).toBe(false)
    const held = readLock(lockPath('preview', directory))
    expect(held.worktree).toBe('/work/a')
    expect(held.expiresAt).toBeGreaterThan(Date.now())

    const again = await acquireLock(base({ directory, reason: 'restart' }))
    expect(again.refreshed).toBe(true)
    expect(readLock(lockPath('preview', directory)).reason).toBe('restart')

    expect(releaseLock({ profile: 'preview', worktree: '/work/a', directory })).toBe(true)
    expect(readLock(lockPath('preview', directory))).toBeNull()
  })

  it('refuses another worktree and names the holder', async () => {
    const directory = directoryPath()
    await acquireLock(base({ directory }))
    await expect(acquireLock(base({ directory, worktree: '/work/b' }))).rejects.toThrow('/work/a')
    expect(() => refreshLock({ profile: 'preview', worktree: '/work/b', directory })).toThrow('held by /work/a')
    expect(() => releaseLock({ profile: 'preview', worktree: '/work/b', directory })).toThrow(
      "refusing to release another worktree's lease",
    )
  })

  it('reclaims an expired lease and reports it as expired', async () => {
    const directory = directoryPath()
    const past = Date.now() - 60_000
    await acquireLock(base({ directory, now: () => past, ttlMs: 1_000 }))
    expect(describeLock(readLock(lockPath('preview', directory)))).toContain('expired')
    const taken = await acquireLock(base({ directory, worktree: '/work/b' }))
    expect(taken.refreshed).toBe(false)
    expect(readLock(lockPath('preview', directory)).worktree).toBe('/work/b')
  })

  it('waits for a busy lease and gives up at the deadline', async () => {
    const directory = directoryPath()
    await acquireLock(base({ directory }))
    // Virtual clock: the wait budget is 20ms, and a real clock let a slow CI machine spend it on
    // file I/O before the first sleep, so the loop gave up without ever sleeping.
    let clock = 1_000
    let slept = 0
    await expect(
      acquireLock(
        base({
          directory,
          worktree: '/work/b',
          waitMs: 20,
          now: () => clock,
          sleep: async (ms: number) => {
            slept += ms
            clock += ms
          },
        }),
      ),
    ).rejects.toThrow('held by /work/a')
    expect(slept).toBeGreaterThan(0)
  })

  it('forces only with the explicit user-approved switch, recording the previous holder', async () => {
    const directory = directoryPath()
    await acquireLock(base({ directory }))
    await expect(acquireLock(base({ directory, worktree: '/work/b', force: true }))).rejects.toThrow(
      'DSH_PREVIEW_FORCE_LOCK=1',
    )
    const forced = await acquireLock(base({ directory, worktree: '/work/b', force: true, allowForce: true }))
    expect(forced.forcedFrom.worktree).toBe('/work/a')
    const value = JSON.parse(readFileSync(lockPath('preview', directory), 'utf8'))
    expect(value.forced).toBe(true)
    expect(value.forcedFrom.worktree).toBe('/work/a')
  })

  it('treats an unreadable lock file as stale instead of blocking forever', async () => {
    const directory = directoryPath()
    const path = lockPath('preview', directory)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path, 'not json')
    expect(describeLock(readLock(path))).toContain('unreadable')
    const taken = await acquireLock(base({ directory, worktree: '/work/b' }))
    expect(taken.refreshed).toBe(false)
  })
})

function directoryPath() {
  return directory()
}
