import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { ASSET_ROUTES, compareAssets, tarballManifest } = await import(
  new URL('../local-test-instance.mjs', import.meta.url).href
)

describe('preview verify helpers', () => {
  it('maps Dev Kit asset routes to the files they must match', () => {
    expect(ASSET_ROUTES['@vuact/dsh-dev-kit']).toEqual([
      ['/dev-kit/assets/terminal.js', 'lib/terminal-client.js'],
      ['/dev-kit/assets/code-server.js', 'lib/code-server-client.js'],
      ['/dev-kit/assets/outline.js', 'lib/outline-client.js'],
      ['/dev-kit/assets/session-docs.js', 'lib/session-docs-client.js'],
    ])
    expect(ASSET_ROUTES['@vuact/dsh-other']).toBeUndefined()
  })

  it('reads name and version from a tarball without unpacking it', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-verify-'))
    try {
      mkdirSync(join(root, 'package'))
      writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: '@vuact/x', version: '1.2.3' }))
      const tarball = join(root, 'x.tgz')
      const packed = spawnSync('tar', ['-czf', tarball, '-C', root, 'package'], { encoding: 'utf8' })
      expect(packed.status).toBe(0)
      expect(tarballManifest(tarball)).toEqual({ name: '@vuact/x', version: '1.2.3' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports match, mismatch, missing and unreachable instead of guessing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-assets-'))
    try {
      mkdirSync(join(root, 'lib'))
      writeFileSync(join(root, 'lib/a.js'), 'same')
      writeFileSync(join(root, 'lib/b.js'), 'expected')
      const results = await compareAssets({
        base: 'https://preview',
        routes: [
          ['/a', 'lib/a.js'],
          ['/b', 'lib/b.js'],
          ['/c', 'lib/missing.js'],
          ['/d', 'lib/a.js'],
        ],
        installedRoot: root,
        fetchBytes: async (url: string) => {
          if (url.endsWith('/a')) return Buffer.from('same')
          if (url.endsWith('/b')) return Buffer.from('different')
          if (url.endsWith('/c')) return Buffer.from('same')
          return undefined
        },
      })
      expect(results.map((result: { status: string }) => result.status)).toEqual([
        'match',
        'mismatch',
        'missing-installed',
        'unreachable',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
