/**
 * Operating-system probes for the restart ladder.
 *
 * All of it is read-only except the three execution primitives at the bottom, which the
 * service reaches through an injected runtime so tests never spawn, exit or exec.
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { classifyTopology, type LaunchTopology } from './topology.js'

/** `/proc/self/cgroup` content; empty when the platform has no such file. */
export async function readCgroup(pid = process.pid): Promise<string> {
  try {
    return await readFile(`/proc/${pid}/cgroup`, 'utf8')
  } catch {
    return ''
  }
}

/** `/proc/<ppid>/comm`, trimmed; empty when unreadable. */
export async function readParentComm(ppid = process.ppid): Promise<string> {
  try {
    return (await readFile(`/proc/${ppid}/comm`, 'utf8')).trim()
  } catch {
    return ''
  }
}

async function containerMarker(): Promise<boolean> {
  try {
    await readFile('/.dockerenv')
    return true
  } catch {
    return false
  }
}

/** Gather the facts the classifier needs from this process. */
export async function gatherTopology(env: NodeJS.ProcessEnv = process.env, pid = process.pid): Promise<LaunchTopology> {
  const [cgroup, parentComm, containerized] = await Promise.all([readCgroup(pid), readParentComm(), containerMarker()])
  return classifyTopology({ cgroup, env, parentComm, pid, containerized })
}

function run(command: string, args: readonly string[], timeoutMs: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (code: number | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    const child = spawn(command, [...args], { stdio: 'ignore' })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(undefined)
    }, timeoutMs)
    child.on('error', () => {
      finish(undefined)
    })
    child.on('close', (code) => {
      finish(code ?? undefined)
    })
  })
}

/**
 * Ask the service managers which one knows the unit.
 * @param unit - unit name taken from this process's own cgroup.
 * @returns the manager that can restart it, or undefined when neither can.
 */
export async function probeSystemdScope(unit: string): Promise<'user' | 'system' | undefined> {
  if ((await run('systemctl', ['--user', 'cat', unit], 3_000)) === 0) return 'user'
  if ((await run('systemctl', ['cat', unit], 3_000)) === 0) return 'system'
  return undefined
}

/**
 * Loopback health probe: a TCP connection proves the new process is accepting connections.
 *
 * An HTTP probe cannot answer this on a self-signed TLS Host — `fetch` rejects the certificate
 * and the check would report failure while the Host is serving perfectly well. The port being
 * open is the fact that matters after a restart; the protocol on top of it is not.
 * @param origin - the Host origin; only its port is used.
 * @returns a detail string for the journal, or undefined when nothing accepts a connection.
 */
export async function probeListening(origin: string): Promise<string | undefined> {
  let port: number
  let host: string
  try {
    const url = new URL(origin)
    port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
    // The Host may bind one concrete interface, so probe that address rather than loopback.
    host = url.hostname === '' || url.hostname === '0.0.0.0' || url.hostname === '::' ? '127.0.0.1' : url.hostname
  } catch {
    return undefined
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return new Promise((resolve) => {
    const socket = connect({ port, host })
    const finish = (value: string | undefined): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(2_000, () => {
      finish(undefined)
    })
    socket.once('connect', () => {
      finish(`tcp :${port} accepting`)
    })
    socket.once('error', () => {
      finish(undefined)
    })
  })
}

/**
 * Start a fully detached helper; the caller never waits for it.
 *
 * A missing executable arrives asynchronously as an `'error'` event, and an unhandled
 * one ends the Host. The listener turns that into a reported failure instead.
 * @returns whether the helper could be started synchronously.
 */
export function spawnDetached(argv: readonly string[], onError?: (error: Error) => void): boolean {
  const [command, ...args] = argv
  if (command === undefined) return false
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', (error: Error) => onError?.(error))
    child.unref()
    return true
  } catch (error) {
    onError?.(error as Error)
    return false
  }
}

/** Replace this image in place; PID, parent and cgroup are preserved. */
export function execveSelf(execPath: string, argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  const execve = process.execve
  if (execve === undefined) return false
  execve(execPath, [...argv], env)
  return true
}
