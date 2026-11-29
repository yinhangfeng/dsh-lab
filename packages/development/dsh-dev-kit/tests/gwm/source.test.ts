import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { findGwmOnPath, resolveBuiltinGwm } from '../../src/gwm/source.js'

const roots: string[] = []
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-kit-gwm-source-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writePackage(root: string, options: { cli?: boolean; skill?: boolean; version?: string } = {}): string {
  const directory = join(root, 'node_modules', '@vuact', 'gwm')
  mkdirSync(join(directory, 'dist'), { recursive: true })
  mkdirSync(join(directory, 'skill'), { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ name: '@vuact/gwm', version: options.version ?? '9.9.9' }),
  )
  if (options.cli !== false) writeFileSync(join(directory, 'dist', 'cli.js'), '#!/usr/bin/env node\n')
  if (options.skill !== false) writeFileSync(join(directory, 'skill', 'SKILL.md'), '# gwm\n')
  writeFileSync(join(root, 'entry.js'), '')
  return pathToFileURL(join(root, 'entry.js')).href
}

function writeExecutable(directory: string, name: string): string {
  mkdirSync(directory, { recursive: true })
  const target = join(directory, name)
  writeFileSync(target, '#!/bin/sh\nexit 0\n')
  chmodSync(target, 0o755)
  return target
}

describe('resolveBuiltinGwm', () => {
  it('resolves the packaged CLI, skill and version', () => {
    const entry = writePackage(makeRoot(), { version: '0.0.23' })
    const builtin = resolveBuiltinGwm({ requireFrom: entry })
    expect(builtin.available).toBe(true)
    expect(builtin.version).toBe('0.0.23')
    expect(builtin.cli?.endsWith('/dist/cli.js')).toBe(true)
    expect(builtin.skillDir?.endsWith('/skill')).toBe(true)
  })

  it('reports a missing package instead of falling back', () => {
    const builtin = resolveBuiltinGwm({
      resolve: () => {
        throw new Error('MODULE_NOT_FOUND')
      },
    })
    expect(builtin).toEqual({ available: false, reason: 'package-missing' })
  })

  it('reports a package without CLI or skill as unavailable', () => {
    expect(resolveBuiltinGwm({ requireFrom: writePackage(makeRoot(), { cli: false }) })).toEqual({
      available: false,
      reason: 'cli-missing',
    })
    expect(resolveBuiltinGwm({ requireFrom: writePackage(makeRoot(), { skill: false }) })).toEqual({
      available: false,
      reason: 'skill-missing',
    })
  })
})

describe('findGwmOnPath', () => {
  it('skips the excluded shim directory and returns the global install', () => {
    const root = makeRoot()
    const shim = writeExecutable(join(root, 'shim'), 'gwm')
    const global = writeExecutable(join(root, 'global'), 'gwm')
    const pathValue = [join(root, 'shim'), join(root, 'global')].join(delimiter)
    expect(findGwmOnPath(pathValue, [join(root, 'shim')])).toBe(global)
    expect(findGwmOnPath(pathValue, [join(root, 'shim'), join(root, 'global')])).toBeUndefined()
    expect(findGwmOnPath(undefined, [])).toBeUndefined()
    expect(findGwmOnPath('', [])).toBeUndefined()
    expect(shim.endsWith('/gwm')).toBe(true)
  })

  it('ignores entries without an executable gwm', () => {
    const root = makeRoot()
    mkdirSync(join(root, 'empty'))
    expect(findGwmOnPath(join(root, 'empty'), [])).toBeUndefined()
  })
})
