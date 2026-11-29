import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RpxConfigSchema, normalizeRpxConfig } from '../../src/rpx/config.ts'

const defaultDirectory = join(homedir(), '.stacks', 'rpx')
const invalidPaths = [
  'relative/rpx',
  '~/.stacks/rpx',
  ' ',
  ' /profile/rpx',
  '/profile/rpx\0',
  '/profile/rpx\n',
  '/profile/rpx\r',
  '/profile/rpx\t',
  '/profile/rpx\u007f',
  '/profile/rpx\u0085',
  '/profile/rpx\u009f',
  `/${'x'.repeat(4096)}`,
]

describe('RPX profile configuration', () => {
  it('keeps default enabled and resolves only a legitimate empty directory to the global default', () => {
    expect(RpxConfigSchema({})).toEqual({ enabled: true, stateDirectory: '' })
    for (const value of [undefined, {}, { stateDirectory: '' }, { enabled: true }])
      expect(normalizeRpxConfig(value)).toEqual({
        enabled: true,
        stateDirectory: defaultDirectory,
        notes: [],
      })
    expect(normalizeRpxConfig({ enabled: false })).toEqual({
      enabled: false,
      stateDirectory: defaultDirectory,
      notes: [],
    })
  })
  it('preserves an absolute per-profile directory exactly, including spaces and the boundary length', () => {
    for (const directory of ['/profile/rpx', '/profile name/rpx ', '/', `/${'x'.repeat(4095)}`]) {
      expect(RpxConfigSchema({ stateDirectory: directory }).stateDirectory).toBe(directory)
      expect(normalizeRpxConfig({ stateDirectory: directory })).toEqual({
        enabled: true,
        stateDirectory: directory,
        notes: [],
      })
      expect(normalizeRpxConfig({ enabled: false, stateDirectory: directory })).toEqual({
        enabled: false,
        stateDirectory: directory,
        notes: [],
      })
    }
  })
  it.each(invalidPaths)('rejects unsafe paths in the schema and never falls back from %j', (directory) => {
    expect(() => RpxConfigSchema({ stateDirectory: directory })).toThrow()
    const config = normalizeRpxConfig({ enabled: true, stateDirectory: directory })
    expect(config.enabled).toBe(false)
    expect(config.stateDirectory).toBe('')
    expect(config.stateDirectory).not.toBe(defaultDirectory)
    expect(config.notes.length).toBeGreaterThan(0)
  })
  it('reports stable, safe reasons without echoing invalid configuration', () => {
    expect(normalizeRpxConfig({ stateDirectory: 'relative' }).notes).toEqual(['state-directory-not-absolute'])
    expect(normalizeRpxConfig({ stateDirectory: '/profile/rpx\0' }).notes).toEqual([
      'state-directory-control-characters',
    ])
    expect(normalizeRpxConfig({ stateDirectory: `/${'x'.repeat(4096)}` }).notes).toEqual(['state-directory-too-long'])
  })
  it.each([null, false, 'profile', 1, []])('fails closed for a malformed config row %j', (config) => {
    expect(normalizeRpxConfig(config)).toEqual({
      enabled: false,
      stateDirectory: '',
      notes: ['config-invalid'],
    })
  })
  it.each([null, 1, false, [], {}])('fails closed for a non-string directory %j', (stateDirectory) => {
    expect(normalizeRpxConfig({ stateDirectory })).toEqual({
      enabled: false,
      stateDirectory: '',
      notes: ['state-directory-invalid'],
    })
  })
  it.each([null, 0, 1, 'false', [], {}])('fails closed for a non-boolean switch %j', (enabled) => {
    expect(normalizeRpxConfig({ enabled })).toEqual({
      enabled: false,
      stateDirectory: '',
      notes: ['enabled-invalid'],
    })
  })
  it.each([0, 1, 'false', [], {}])('rejects non-boolean switches at the schema boundary: %j', (enabled) => {
    expect(() => RpxConfigSchema({ enabled } as never)).toThrow()
  })
  it.each([1, false, [], {}])('rejects non-string directories at the schema boundary: %j', (stateDirectory) => {
    expect(() => RpxConfigSchema({ stateDirectory } as never)).toThrow()
  })
  it('retains schemastery nullable default sentinels without treating arbitrary text as absent', () => {
    // Host composition represents inherited defaults with null; this is a schema
    // convention, unlike unvalidated runtime input (which normalize fails closed).
    expect(RpxConfigSchema({ enabled: null, stateDirectory: null } as never)).toEqual({
      enabled: true,
      stateDirectory: '',
    })
  })
  it('does not silently re-enable an explicitly disabled invalid configuration', () => {
    expect(normalizeRpxConfig({ enabled: false, stateDirectory: 'relative' })).toEqual({
      enabled: false,
      stateDirectory: '',
      notes: ['state-directory-not-absolute'],
    })
  })
})
