import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/** `$DSH_HOME/dev-kit/bin`, the only directory this plugin puts on PATH. */
export function gwmBinDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dev-kit', 'bin')
}

function quote(value: string): string {
  return `"${value.replace(/[\\"$`]/g, '\\$&')}"`
}

/**
 * Write the `gwm` shim and return its path. The shim pins the Node executable
 * that runs this Host and the packaged CLI, so it never depends on PATH order
 * or on the CLI file's own executable bit.
 */
export function writeGwmShim(directory: string, node: string, cli: string): string {
  mkdirSync(directory, { recursive: true })
  const target = join(directory, 'gwm')
  const body = `#!/bin/sh\nexec ${quote(node)} ${quote(cli)} "$@"\n`
  const current = existsSync(target) ? readFileSync(target, 'utf8') : undefined
  if (current !== body) {
    writeFileSync(target, body, { mode: 0o755 })
    chmodSync(target, 0o755)
  }
  return target
}

/**
 * Remove the shim so a disabled integration stops resolving `gwm` without
 * touching the PATH entry that the plugin owns.
 */
export function removeGwmShim(directory: string): void {
  rmSync(join(directory, 'gwm'), { force: true })
}

/**
 * Prepend one PATH entry and return the disposer that removes exactly that
 * entry. Re-applying while the entry is present is a no-op, so a reload never
 * duplicates it; the disposer restores the previous order instead of clearing
 * PATH.
 */
export function prependPathEntry(entry: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const current = env.PATH ?? ''
  if (current.split(delimiter).includes(entry)) return () => {}
  env.PATH = current === '' ? entry : `${entry}${delimiter}${current}`
  let done = false
  return () => {
    if (done) return
    done = true
    const items = (env.PATH ?? '').split(delimiter)
    const index = items.indexOf(entry)
    if (index === -1) return
    items.splice(index, 1)
    env.PATH = items.join(delimiter)
  }
}
