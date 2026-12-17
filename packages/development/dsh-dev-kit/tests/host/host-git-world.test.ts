import { describe, expect, it, vi } from 'vitest'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { hostGitWorld } from '../../src/directory-activity/git.js'

function fixture(
  options: { text?: string; exitCode?: number | null; failure?: Error; waits?: Array<boolean | Error> } = {},
) {
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => {
    const next = options.waits?.shift()
    if (next instanceof Error) throw next
    return next ?? true
  })
  const handle = {
    done: options.failure
      ? Promise.reject(options.failure)
      : Promise.resolve({ exitCode: options.exitCode ?? 0, signal: null }),
    collected: { stdout: { readFrom: () => ({ text: options.text ?? '', nextOffset: 0, lossy: false }) } },
    terminate,
    waitForExit,
  } as unknown as SubprocessHandle
  const spawn = vi.fn(() => handle)
  const subprocess = { resolveExecutable: async () => '/git', spawn } as unknown as SubprocessRuntime
  const fs = {
    resolve: async (path: string) => path,
    processPath: (path: string) => path,
    stat: async () => undefined,
  } as unknown as FileSystem
  const world = hostGitWorld(fs, subprocess, new AbortController().signal)
  return { world, spawn, terminate, waitForExit }
}

describe('host Git world process lifecycle', () => {
  it('does not terminate a Git process whose outcome already settled', async () => {
    const f = fixture({ text: 'main\n' })
    expect(await f.world.git('/repo', ['symbolic-ref', 'HEAD'])).toBe('main')
    expect(f.terminate).not.toHaveBeenCalled()
    expect(f.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('keeps a settled non-zero exit free of termination', async () => {
    const f = fixture({ exitCode: 128 })
    expect(await f.world.git('/repo', ['rev-parse'])).toBeUndefined()
    expect(f.terminate).not.toHaveBeenCalled()
  })

  it('terminates when the outcome rejects', async () => {
    const f = fixture({ failure: new Error('spawn failed') })
    await expect(f.world.git('/repo', ['rev-parse'])).rejects.toThrow('spawn failed')
    expect(f.terminate).toHaveBeenCalledTimes(1)
  })

  it('terminates and waits again when the process range stays occupied', async () => {
    const f = fixture({ text: 'main\n', waits: [false, true] })
    expect(await f.world.git('/repo', ['symbolic-ref', 'HEAD'])).toBe('main')
    expect(f.terminate).toHaveBeenCalledTimes(1)
    expect(f.waitForExit).toHaveBeenCalledTimes(2)
  })

  it('throws when the process range is still occupied after termination', async () => {
    const f = fixture({ text: 'main\n', waits: [false, false] })
    await expect(f.world.git('/repo', ['symbolic-ref', 'HEAD'])).rejects.toThrow(
      'Git range exit could not be confirmed',
    )
    expect(f.terminate).toHaveBeenCalledTimes(2)
  })

  it('terminates when the process range cannot be observed', async () => {
    const f = fixture({ text: 'main\n', waits: [new Error('cannot observe')] })
    await expect(f.world.git('/repo', ['symbolic-ref', 'HEAD'])).rejects.toThrow('cannot observe')
    expect(f.terminate).toHaveBeenCalledTimes(1)
  })
})
