import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DESKTOP_RELAUNCH_SCRIPT, type DesktopRelaunchParams } from '../../src/maintenance/desktop-relaunch.js'

const directories: string[] = []
const children = new Set<ChildProcess>()

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    child.once('close', () => resolve())
  })
}

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await Promise.all([...children].map(waitExit))
  children.clear()
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  children.add(child)
  return child
}

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-desktop-relaunch-'))
  directories.push(directory)
  return directory
}

/** A stand-in for `/usr/bin/open` that records the arguments it received. */
async function fakeOpen(directory: string, status = 0): Promise<string> {
  const script = join(directory, `fake-open-${status}.sh`)
  await writeFile(
    script,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(directory, `opened-${status}.txt`)}"\nexit ${status}\n`,
    'utf8',
  )
  await chmod(script, 0o755)
  return script
}

function parentExecutable(pid: number): string {
  return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).trim()
}

function runHelper(params: DesktopRelaunchParams): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', DESKTOP_RELAUNCH_SCRIPT, JSON.stringify(params)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stderr }))
  })
}

/**
 * Exercise the real detached helper against disposable sleeper processes. Nothing here touches
 * the running Desktop app: the "parent" and "host" are local Node children and the relaunch
 * command is a fake `open` that only records its arguments.
 */
describe('Desktop relaunch helper', () => {
  it('terminates the owning parent, waits out the Host and asks macOS to open the same bundle', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const opened = join(directory, 'opened-0.txt')
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid: parent.pid!,
      hostPid: host.pid!,
      parentExecutable: parentExecutable(parent.pid!),
      appBundle: '/Applications/Acme Test.app',
      delayMs: 10,
      logFile: log,
      openExecutable: await fakeOpen(directory),
      parentExitTimeoutMs: 1_500,
      hostExitTimeoutMs: 250,
      settleMs: 10,
      attempts: 2,
      launchVerifyMs: 0,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    await Promise.all([waitExit(parent), waitExit(host)])
    await expect(readFile(opened, 'utf8')).resolves.toBe('-n\n-a\n/Applications/Acme Test.app\n')
    const text = await readFile(log, 'utf8')
    expect(text).toContain(`sent SIGTERM to parent ${String(parent.pid)}`)
    expect(text).toContain(`sent SIGTERM to host ${String(host.pid)}`)
    expect(text).toContain('relaunch requested attempt=1')
  })

  it('never signals a PID whose executable does not match the planned parent', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid: parent.pid!,
      hostPid: host.pid!,
      parentExecutable: '/Applications/Acme.app/Contents/MacOS/Acme',
      appBundle: '/Applications/Acme.app',
      delayMs: 10,
      logFile: log,
      openExecutable: await fakeOpen(directory),
      parentExitTimeoutMs: 300,
      hostExitTimeoutMs: 200,
      settleMs: 10,
      attempts: 1,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    expect(parent.exitCode).toBeNull()
    expect(host.exitCode).toBeNull()
    await expect(readFile(join(directory, 'opened-0.txt'), 'utf8')).rejects.toThrow()
    await expect(readFile(log, 'utf8')).resolves.toContain('parent identity mismatch')
  })

  it('does not relaunch an app whose parent already exited', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const parentPid = parent.pid!
    const expected = parentExecutable(parentPid)
    parent.kill('SIGKILL')
    await waitExit(parent)
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid,
      hostPid: host.pid!,
      parentExecutable: expected,
      appBundle: '/Applications/Acme.app',
      delayMs: 10,
      logFile: log,
      openExecutable: await fakeOpen(directory),
      parentExitTimeoutMs: 300,
      hostExitTimeoutMs: 200,
      settleMs: 10,
      attempts: 1,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    expect(host.exitCode).toBeNull()
    await expect(readFile(join(directory, 'opened-0.txt'), 'utf8')).rejects.toThrow()
    await expect(readFile(log, 'utf8')).resolves.toContain('parent already gone; not relaunching')
  })

  it('logs a failed open after its bounded retries instead of claiming success', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid: parent.pid!,
      hostPid: host.pid!,
      parentExecutable: parentExecutable(parent.pid!),
      appBundle: '/Applications/Acme.app',
      delayMs: 10,
      logFile: log,
      openExecutable: await fakeOpen(directory, 1),
      parentExitTimeoutMs: 1_500,
      hostExitTimeoutMs: 250,
      settleMs: 10,
      attempts: 2,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    await Promise.all([waitExit(parent), waitExit(host)])
    const text = await readFile(log, 'utf8')
    expect(text).toContain('relaunch attempt 1 failed: exit 1')
    expect(text).toContain('relaunch attempt 2 failed: exit 1')
    expect(text).toContain('relaunch failed')
    expect(text).not.toContain('relaunch requested')
  })

  it('forces a fresh instance and confirms the relaunched main process', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const expected = '/Applications/Acme.app/Contents/MacOS/Acme'
    const opened = join(directory, 'opened-confirm.txt')
    const launched = join(directory, 'launched.marker')
    const openScript = join(directory, 'fake-open-confirm.sh')
    await writeFile(openScript, `#!/bin/sh\nprintf '%s\\n' "$@" > "${opened}"\ntouch "${launched}"\nexit 0\n`, 'utf8')
    await chmod(openScript, 0o755)
    const psScript = join(directory, 'fake-ps.sh')
    await writeFile(
      psScript,
      `#!/bin/sh\nif [ "$1" = "-p" ]; then printf '%s\\n' '${expected}'; exit 0; fi\nif [ "$1" = "-axo" ]; then if [ -f '${launched}' ]; then printf '424242 %s\\n' '${expected}'; fi; exit 0; fi\nexit 1\n`,
      'utf8',
    )
    await chmod(psScript, 0o755)
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid: parent.pid!,
      hostPid: host.pid!,
      parentExecutable: expected,
      appBundle: '/Applications/Acme.app',
      delayMs: 10,
      logFile: log,
      openExecutable: openScript,
      psExecutable: psScript,
      parentExitTimeoutMs: 1_500,
      hostExitTimeoutMs: 250,
      settleMs: 10,
      attempts: 2,
      launchVerifyMs: 1_500,
      retryDelayMs: 10,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    await Promise.all([waitExit(parent), waitExit(host)])
    await expect(readFile(opened, 'utf8')).resolves.toBe('-n\n-a\n/Applications/Acme.app\n')
    const text = await readFile(log, 'utf8')
    expect(text).toContain(`sent SIGTERM to parent ${String(parent.pid)}`)
    expect(text).toContain('relaunch confirmed attempt=1 pid=424242')
  })

  it('does not claim success when open exits 0 but no fresh app process appears', async () => {
    const directory = await tempDirectory()
    const parent = sleeper()
    const host = sleeper()
    const expected = '/Applications/Acme.app/Contents/MacOS/Acme'
    const psScript = join(directory, 'fake-ps.sh')
    await writeFile(
      psScript,
      `#!/bin/sh\nif [ "$1" = "-p" ]; then printf '%s\\n' '${expected}'; exit 0; fi\nif [ "$1" = "-axo" ]; then exit 0; fi\nexit 1\n`,
      'utf8',
    )
    await chmod(psScript, 0o755)
    const log = join(directory, 'desktop-relaunch.log')
    const result = await runHelper({
      parentPid: parent.pid!,
      hostPid: host.pid!,
      parentExecutable: expected,
      appBundle: '/Applications/Acme.app',
      delayMs: 10,
      logFile: log,
      openExecutable: await fakeOpen(directory),
      psExecutable: psScript,
      parentExitTimeoutMs: 1_500,
      hostExitTimeoutMs: 250,
      settleMs: 10,
      attempts: 2,
      launchVerifyMs: 250,
      retryDelayMs: 10,
    })
    expect(result).toEqual({ code: 0, stderr: '' })
    await Promise.all([waitExit(parent), waitExit(host)])
    await expect(readFile(join(directory, 'opened-0.txt'), 'utf8')).resolves.toBe('-n\n-a\n/Applications/Acme.app\n')
    const text = await readFile(log, 'utf8')
    expect(text).toContain(`relaunch unconfirmed attempt=1: no ${expected} process`)
    expect(text).toContain(`relaunch unconfirmed attempt=2: no ${expected} process`)
    expect(text).toContain('relaunch failed')
    expect(text).not.toContain('relaunch confirmed')
    expect(text).not.toContain('relaunch requested')
  })
})
