import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { NETWORK_PLUGIN_VERSION } from '../../src/network/version.js'

describe('network plugin version', () => {
  it('reads the package manifest version when running from source', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
    expect(NETWORK_PLUGIN_VERSION).toBe(manifest.version)
    expect(NETWORK_PLUGIN_VERSION).not.toBe('unknown')
  })
})
