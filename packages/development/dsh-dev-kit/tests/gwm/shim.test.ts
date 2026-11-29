import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { gwmBinDirectory, prependPathEntry, writeGwmShim } from '../../src/gwm/shim.js'

const roots: string[] = []
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-kit-gwm-shim-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('gwm shim directory', () => {
  it('derives the owned directory from DSH_HOME', () => {
    expect(gwmBinDirectory({ DSH_HOME: '/tmp/example-home' })).toBe('/tmp/example-home/dev-kit/bin')
    expect(gwmBinDirectory({ DSH_HOME: '' })).toMatch(/\/\.dsh\/dev-kit\/bin$/)
  })
})

describe('writeGwmShim', () => {
  it('writes an executable shim pinning node and the packaged CLI', () => {
    const directory = join(makeRoot(), 'bin')
    const target = writeGwmShim(directory, '/usr/bin/node', '/opt/gwm/dist/cli.js')
    const body = readFileSync(target, 'utf8')
    expect(body).toBe('#!/bin/sh\nexec "/usr/bin/node" "/opt/gwm/dist/cli.js" "$@"\n')
    expect(statSync(target).mode & 0o777).toBe(0o755)
  })

  it('rewrites when the pinned target changes and is idempotent otherwise', () => {
    const directory = join(makeRoot(), 'bin')
    const first = writeGwmShim(directory, '/usr/bin/node', '/a/cli.js')
    const stamp = statSync(first).mtimeMs
    writeGwmShim(directory, '/usr/bin/node', '/a/cli.js')
    expect(statSync(first).mtimeMs).toBe(stamp)
    writeGwmShim(directory, '/usr/bin/node', '/b/cli.js')
    expect(readFileSync(first, 'utf8')).toContain('/b/cli.js')
  })
})

describe('prependPathEntry', () => {
  it('prepends once and restores the previous PATH on dispose', () => {
    const env: NodeJS.ProcessEnv = { PATH: ['/usr/bin', '/bin'].join(delimiter) }
    const dispose = prependPathEntry('/owned/bin', env)
    expect(env.PATH).toBe(['/owned/bin', '/usr/bin', '/bin'].join(delimiter))
    dispose()
    expect(env.PATH).toBe(['/usr/bin', '/bin'].join(delimiter))
    dispose()
    expect(env.PATH).toBe(['/usr/bin', '/bin'].join(delimiter))
  })

  it('does not duplicate an entry that is already present', () => {
    const env: NodeJS.ProcessEnv = { PATH: ['/owned/bin', '/usr/bin'].join(delimiter) }
    const dispose = prependPathEntry('/owned/bin', env)
    expect(env.PATH).toBe(['/owned/bin', '/usr/bin'].join(delimiter))
    dispose()
    expect(env.PATH).toBe(['/owned/bin', '/usr/bin'].join(delimiter))
  })

  it('handles an empty PATH', () => {
    const env: NodeJS.ProcessEnv = {}
    const dispose = prependPathEntry('/owned/bin', env)
    expect(env.PATH).toBe('/owned/bin')
    dispose()
    expect(env.PATH).toBe('')
  })
})
