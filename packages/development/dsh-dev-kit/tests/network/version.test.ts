import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { NETWORK_PLUGIN_VERSION, readPluginVersion } from '../../src/network/version.js'

describe('network plugin version', () => {
  it('reads the package manifest version when running from source', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
    expect(NETWORK_PLUGIN_VERSION).toBe(manifest.version)
    expect(NETWORK_PLUGIN_VERSION).not.toBe('unknown')
  })

  it('prefers the bundled define and trims it', () => {
    expect(readPluginVersion(' 0.4.4-alpha.16 ', () => '{"version":"9.9.9"}')).toBe('0.4.4-alpha.16')
  })

  it('falls through a blank define to the manifest and skips empty versions', () => {
    const reads: string[] = []
    const version = readPluginVersion('   ', (relative) => {
      reads.push(relative)
      return relative === '../../package.json' ? '{"version":"  "}' : '{"version":" 1.2.3 "}'
    })
    expect(version).toBe('1.2.3')
    // ../../package.json parsed but had no usable version, so the next layout is tried.
    expect(reads).toEqual(['../../package.json', '../package.json'])
  })

  it('tries the next layout when the first manifest is unreadable', () => {
    const version = readPluginVersion(null, (relative) => {
      if (relative === '../../package.json') throw new Error('ENOENT')
      return '{"version":"0.3.12"}'
    })
    expect(version).toBe('0.3.12')
  })

  it('reports unknown when neither define nor manifest carries a version', () => {
    expect(
      readPluginVersion(null, () => {
        throw new Error('ENOENT')
      }),
    ).toBe('unknown')
    expect(readPluginVersion('', () => '{"name":"@vuact/dsh-dev-kit"}')).toBe('unknown')
    expect(readPluginVersion(null, () => 'not-json')).toBe('unknown')
  })
  it('falls back to the real manifest reader when no reader is injected', () => {
    const version = readPluginVersion(null)
    expect(version).toMatch(/^\d+\.\d+\.\d+/)
  })
})
