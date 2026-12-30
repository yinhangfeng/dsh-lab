import { spawnSync } from 'node:child_process'
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// Runtime import deliberately tests the standalone JS entry without requiring
// a declaration file outside this task's two-file write scope.
const moduleUrl = new URL('../verify-dev-kit-host.mjs', import.meta.url).href
const { parseArguments, validateHostManifest, validateCandidateManifest } = (await import(moduleUrl)) as {
  parseArguments(argv: string[]): { tarball: string; installDirectory: string }
  validateHostManifest(manifest: unknown): string
  validateCandidateManifest(manifest: unknown, host: unknown, peers: Record<string, unknown>): void
}
// The qualified Host list lives in `host-compat.json`; the verifier and the packaging gates read
// it through this module, so the test reads the same record instead of keeping a second copy.
const supportedUrl = new URL('../host-compat-supported.mjs', import.meta.url).href
const { HOST_VERSIONS } = (await import(supportedUrl)) as { HOST_VERSIONS: readonly string[] }
const versions = [...HOST_VERSIONS]
const union = versions.join(' || ')
const peerNames = [
  '@deepseek-ai/cordis',
  ...[
    'agent',
    'session',
    'tools',
    'working-directory',
    'subprocess',
    'fs',
    'session-persistence',
    'host-webserver',
    'storage',
    'session-query',
    'client-connection',
    'util-time',
  ].map((name) => '@deepseek-ai/dsh-' + name),
]
function fixture(version = versions[0]!) {
  return {
    host: { name: '@deepseek-ai/dsh', version },
    candidate: {
      name: '@vuact/dsh-dev-kit',
      version: '0.1.16',
      engines: { dsh: union },
      peerDependencies: Object.fromEntries(
        peerNames.map((name) => [name, name === '@deepseek-ai/cordis' ? '~4.1.0' : union]),
      ),
      dependencies: { '@deepseek-ai/schemastery': '~3.19.0' } as Record<string, string>,
    },
    peers: Object.fromEntries(
      peerNames.map((name) => [name, { name, version: name === '@deepseek-ai/cordis' ? '4.1.0' : version }]),
    ),
  }
}
const scratch: { root: string; ino: number; dev: number }[] = []
afterEach(async () => {
  for (const { root, ino, dev } of scratch.splice(0)) {
    const stat = await lstat(root)
    if (
      !isAbsolute(root) ||
      dirname(root) !== (await realpath(tmpdir())) ||
      !root.includes('dsh-dev-kit-host-test-') ||
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.ino !== ino ||
      stat.dev !== dev ||
      (await realpath(root)) !== root
    ) {
      throw new Error('Unsafe Host verifier fixture cleanup')
    }
    await rm(root, { recursive: true })
  }
})

describe('standalone DevKit Host argument and compatibility refusal', () => {
  it('requires an explicitly selected absolute installation and exactly two arguments', () => {
    expect(parseArguments(['candidate.tgz', '/host/install']).installDirectory).toBe('/host/install')
    expect(isAbsolute(parseArguments(['candidate.tgz', '/host/install']).tarball)).toBe(true)
    for (const argv of [
      [],
      ['candidate.tgz'],
      ['candidate.tgz', 'relative/install'],
      ['candidate.tgz', '/host', 'extra'],
      ['--help', '/host'],
      ['candidate.tgz', '/host', '--exempt'],
      ['', '/host'],
    ]) {
      expect(() => parseArguments(argv)).toThrow()
    }
  })
  it.each(versions)('accepts exact selected Host %s and union candidate', (version) => {
    const f = fixture(version)
    expect(validateHostManifest(f.host)).toBe(version)
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).not.toThrow()
  })
  it('accepts a candidate declaring a semver range that admits the selected Host', () => {
    const f = fixture()
    f.candidate.engines.dsh = '>=0.4.0-rc.1 <0.5.0-0'
    for (const name of peerNames) {
      if (name !== '@deepseek-ai/cordis') f.candidate.peerDependencies[name] = '>=0.4.0-rc.1 <0.5.0-0'
    }
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).not.toThrow()
  })
  it.each(['9.9.9', '0.3.0-alpha.1', '0.3.0', '^0.3.0-rc.1', 'v0.3.0-rc.1', undefined])(
    'rejects unqualified/nonexact Host %s',
    (version) => {
      expect(() => validateHostManifest({ name: '@deepseek-ai/dsh', version })).toThrow('exact')
    },
  )
  it('refuses a package masquerading as the selected Host', () => {
    expect(() => validateHostManifest({ name: 'fake-dsh', version: versions[0] })).toThrow('exact')
  })
  it.each(['0.2.2-rc.5', '>=0.5.0', '^0.3.0', '*', 'not-semver', ''])(
    'rejects engines.dsh that excludes the selected Host: %s',
    (range) => {
      const f = fixture()
      f.candidate.engines.dsh = range
      expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('engines.dsh')
    },
  )
  it.each(peerNames.filter((name) => name !== '@deepseek-ai/cordis'))(
    'rejects each incompatible DSH peer independently: %s',
    (name) => {
      const f = fixture()
      f.candidate.peerDependencies[name] = '0.2.2-rc.5'
      expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('version')
    },
  )
  it('rejects mixed-install DSH peer even when a broad range would admit it', () => {
    const f = fixture()
    // The range has to admit a version other than the Host's for this case to mean anything;
    // the exact-version ranges the packages declare cannot express that.
    f.candidate.peerDependencies['@deepseek-ai/dsh-session'] = '>=0.3.0-alpha.1 <0.4.0'
    f.peers['@deepseek-ai/dsh-session']!.version = '0.3.0-alpha.1'
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('exactly match Host')
  })
  it('checks Cordis semver separately from the DSH service version', () => {
    const f = fixture()
    f.peers['@deepseek-ai/cordis']!.version = '4.2.0'
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('version')
  })
  it('rejects missing peers, bundled services, invalid dependency names and unknown candidates', () => {
    let f = fixture()
    delete f.candidate.peerDependencies['@deepseek-ai/dsh-session']
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('missing')
    f = fixture()
    f.candidate.dependencies['@deepseek-ai/dsh-session'] = union
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('dependency')
    f = fixture()
    f.candidate.dependencies['../../escape'] = '1.0.0'
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('name')
    f = fixture()
    f.candidate.name = '@vuact/not-dev-kit'
    expect(() => validateCandidateManifest(f.candidate, f.host, f.peers)).toThrow('candidate')
  })
  it('CLI fails closed on wrong Host before opening a nonexistent tarball or runtime', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-dev-kit-host-test-'))
    const identity = await lstat(root)
    scratch.push({ root, ino: identity.ino, dev: identity.dev })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.2' }))
    const result = spawnSync(process.execPath, [fileURLToPath(moduleUrl), join(root, 'absent.tgz'), root], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('only exact installed DSH')
    expect(result.stderr).not.toContain('ENOENT')
    expect(result.stdout).not.toContain('PASS')
  })
})
