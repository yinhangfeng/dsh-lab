import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { generationOfVersion, hostGeneration } from '../src/host-generation.js'

/** Only the two members the detector reads; a real Host supplies the rest. */
function fakeContext(version: string | undefined, baseUrl?: string): Context {
  return {
    baseUrl,
    get: (name: string) =>
      name === 'pluginPackages' && version !== undefined ? { packageOf: () => ({ version }) } : undefined,
  } as unknown as Context
}

async function directoryWithWorkflowEngine(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'preset-host-generation-'))
  const packageRoot = join(root, 'node_modules', '@deepseek-ai', 'dsh-workflow-ptc')
  await mkdir(packageRoot, { recursive: true })
  await writeFile(
    join(packageRoot, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-workflow-ptc', version: '0.3.0-rc.5', main: 'index.js' }),
  )
  await writeFile(join(packageRoot, 'index.js'), 'export {}\n')
  return root
}

describe('Host generation detection', () => {
  it('reads the release line, not the prerelease tag', () => {
    expect(generationOfVersion('0.3.0-rc.5')).toBe('0.3')
    expect(generationOfVersion('0.4.0-rc.1')).toBe('0.4')
    expect(generationOfVersion('0.4.0-alpha.3')).toBe('0.4')
    expect(generationOfVersion('1.0.0')).toBe('0.4')
    expect(generationOfVersion('not-a-version')).toBeUndefined()
  })
  it('asks the Host for the package inventory first', () => {
    expect(hostGeneration(fakeContext('0.4.0-rc.1'))).toBe('0.4')
    expect(hostGeneration(fakeContext('0.3.0-rc.5'))).toBe('0.3')
  })
  it('falls back to whether the retired workflow engine still resolves', async () => {
    const withEngine = await directoryWithWorkflowEngine()
    // No version reported: the composition is decided by the retired package's presence.
    expect(hostGeneration(fakeContext(undefined, pathToFileURL(`${withEngine}/`).href))).toBe('0.3')
    const bare = await mkdtemp(join(tmpdir(), 'preset-host-bare-'))
    expect(hostGeneration(fakeContext(undefined, pathToFileURL(`${bare}/`).href))).toBe('0.4')
  })
})
