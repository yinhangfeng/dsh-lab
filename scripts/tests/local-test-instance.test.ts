import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// Runtime import intentionally uses a URL: the script is executable JS, with no
// generated declaration file or side-effectful CLI invocation in the test suite.
const helpers = await import(new URL('../local-test-instance.mjs', import.meta.url).href)
const {
  resolveRuntime,
  resolveConfig,
  resolvePublicUrl,
  hostStartArgs,
  launchPlan,
  unitName,
  assertTlsFiles,
  assertSafeHomePaths,
  canonicalPath,
  parseListeners,
  readFlag,
  assessOwnership,
  extractLaunchUrl,
  isCurrentLaunchLog,
  statusLines,
  assertPluginCompatibility,
  pluginInstallArgs,
} = helpers
const config = resolveConfig({})
const listener = [{ address: config.host, pids: [1234] }]
function processInfo(source = config) {
  return {
    pid: 1234,
    argv: ['/usr/bin/node', ...hostStartArgs(source)],
    cwd: source.runtime.root,
    home: source.home,
    startedAt: 1000,
  }
}

/** 带 TLS 的预览配置；公开仓不内置证书，测试自己给出成对路径。 */
const tlsConfig = resolveConfig({
  DSH_TEST_PUBLIC_URL: 'https://127.0.0.1:3090/',
  DSH_TEST_TLS_CERT: '/tmp/cert.pem',
  DSH_TEST_TLS_KEY: '/tmp/key.pem',
})
const scratch: string[] = []
afterEach(() => {
  for (const root of scratch.splice(0)) {
    const absolute = resolve(root)
    if (
      absolute !== root ||
      dirname(absolute) !== realpathSync(tmpdir()) ||
      !absolute.split('/').at(-1)?.startsWith('dsh-instance-test-') ||
      canonicalPath(absolute) !== absolute
    )
      throw new Error('unsafe instance fixture cleanup')
    rmSync(absolute, { recursive: true, force: true })
  }
})

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-instance-test-'))
  scratch.push(root)
  return root
}

describe('runtime and import contract', () => {
  it('defaults to independent npm runtime and preserves the state identity', () => {
    expect(config).toMatchObject({
      home: expect.stringContaining('.dsh-preview'),
      profile: 'preview',
      port: '3090',
      host: '127.0.0.1',
    })
    expect(config.runtime).toMatchObject({
      mode: 'install',
      root: '/tmp/dsh-lab-npm-runtime/node_modules/@deepseek-ai/dsh',
      bin: '/tmp/dsh-lab-npm-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
      allowedCwds: ['/tmp/dsh-lab-npm-runtime/node_modules/@deepseek-ai/dsh', '/tmp/dsh-lab-npm-runtime'],
    })
  })
  it.each([
    '/tmp/custom',
    '/tmp/custom/node_modules/@deepseek-ai/dsh',
    '/tmp/custom/node_modules/@deepseek-ai/dsh/lib/bin.js',
  ])('accepts DSH_INSTALL %s', (install) => {
    expect(resolveRuntime({ DSH_INSTALL: install }).bin).toBe('/tmp/custom/node_modules/@deepseek-ai/dsh/lib/bin.js')
  })
  it('only explicitly selects source, with its distinct bin and cwd', () => {
    expect(resolveRuntime({ DSH_SOURCE: '../host', DSH_INSTALL: '/tmp/ignored' }, '/tmp/project')).toEqual({
      mode: 'source',
      root: '/tmp/host',
      allowedCwds: ['/tmp/host'],
      bin: '/tmp/host/apps/cli/lib/bin.js',
      manifest: '/tmp/host/apps/cli/package.json',
    })
    expect(() => resolveRuntime({ DSH_SOURCE: '' })).toThrow('explicit')
  })
  it.each(['3080', '0', '65536', '3090/../3080', 'NaN'])('rejects dangerous/invalid port %s', (port) => {
    expect(() => resolveConfig({ DSH_TEST_PORT: port })).toThrow('port')
  })
  it('rejects profile traversal and all-address binding', () => {
    expect(() => resolveConfig({ DSH_TEST_PROFILE: '../../web' })).toThrow('profile')
    expect(() => resolveConfig({ DSH_TEST_HOST: '0.0.0.0' })).toThrow('address')
  })
  it('defaults to a loopback plain-HTTP preview without built-in certificates', () => {
    expect(config.publicUrl).toBe('http://127.0.0.1:3090/')
    expect(config.tlsCert).toBeUndefined()
    expect(config.tlsKey).toBeUndefined()
    const args = hostStartArgs(config)
    expect(readFlag(args, '--public-url')).toBe(config.publicUrl)
    expect(args).not.toContain('--tls-cert')
    expect(args).not.toContain('--tls-key')
    expect(args).toContain('127.0.0.1:3090')
    expect(args).toContain('localhost:3090')
  })

  it('allows explicit HTTP without TLS and validates paired override paths', () => {
    const plain = resolveConfig({ DSH_TEST_PUBLIC_URL: 'http://127.0.0.1:3090/' })
    expect(plain.tlsCert).toBeUndefined()
    expect(hostStartArgs(plain)).not.toContain('--tls-key')
    expect(
      resolveConfig(
        {
          DSH_TEST_PUBLIC_URL: 'https://127.0.0.1:3090/',
          DSH_TEST_TLS_CERT: 'cert.pem',
          DSH_TEST_TLS_KEY: 'key.pem',
        },
        '/tmp/project',
      ),
    ).toMatchObject({ tlsCert: '/tmp/project/cert.pem', tlsKey: '/tmp/project/key.pem' })
    expect(() => resolveConfig({ DSH_TEST_TLS_CERT: '/tmp/cert' })).toThrow('together')
    expect(() => resolveConfig({ DSH_TEST_TLS_CERT: '', DSH_TEST_TLS_KEY: '' })).toThrow('together')
    expect(() =>
      resolveConfig({
        DSH_TEST_PUBLIC_URL: 'http://127.0.0.1:3090/',
        DSH_TEST_TLS_CERT: '/tmp/cert',
        DSH_TEST_TLS_KEY: '/tmp/key',
      }),
    ).toThrow('HTTPS')
  })
  it('validates TLS paths without reading certificate/private-key contents', () => {
    const root = fixture()
    expect(() => assertTlsFiles({ tlsCert: join(root, 'missing-cert'), tlsKey: join(root, 'missing-key') })).toThrow(
      'missing',
    )
    expect(() => assertTlsFiles({ tlsCert: root })).toThrow('paired')
    expect(() => assertTlsFiles({ tlsCert: root, tlsKey: root })).toThrow('missing')
    expect(() => assertTlsFiles({})).not.toThrow()
  })
  it.each([
    'ftp://example.com',
    'https://user:pass@example.com',
    'https://example.com/?token=secret',
    'https://example.com/?',
    'https://example.com/#',
    'https://example.com/#secret',
    'https://example.com:3080',
    'https://example.com/ backslash',
  ])('rejects unsafe public URL %s', (value) => {
    expect(() => resolvePublicUrl(value)).toThrow()
  })
  it('normalizes a public base path and trusts its exact authority, not a wildcard', () => {
    const prefixed = resolveConfig({ DSH_TEST_PUBLIC_URL: 'https://review.example:8443/dsh' })
    expect(prefixed.publicUrl).toBe('https://review.example:8443/dsh/')
    expect(hostStartArgs(prefixed)).toContain('review.example:8443')
    expect(hostStartArgs(prefixed)).not.toContain('*')
  })
  it('imports without invoking main or starting any server', () => {
    const url = new URL('../local-test-instance.mjs', import.meta.url).href
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `process.argv[2] = 'start'; await import(${JSON.stringify(url)}); console.log('import-only')`,
      ],
      { encoding: 'utf8', timeout: 5000 },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('import-only\n')
    expect(result.stderr).toBe('')
  })
})

describe('isolated home and reset target safety', () => {
  it('permits a resolved tmp child outside live and runtime', () => {
    expect(
      assertSafeHomePaths('/tmp/test-home', '/tmp/test-home', '/tmp', ['/home/person/.dsh'], ['/tmp/runtime']),
    ).toBe('/tmp/test-home')
  })
  it('permits a dedicated home beside the live one', () => {
    expect(
      assertSafeHomePaths(
        '/home/person/.dsh-preview',
        '/home/person/.dsh-preview',
        '/tmp',
        ['/home/person/.dsh'],
        ['/home/person/dsh-lab'],
      ),
    ).toBe('/home/person/.dsh-preview')
  })
  it.each(['/tmp', '/tmp-other/home', '/home/person/.dsh', 'tmp/home', '/'])('rejects target %s', (home) => {
    expect(() => assertSafeHomePaths(home, home, '/tmp', [])).toThrow('refusing DSH_HOME')
  })
  it('rejects both descendant and ancestor overlaps, including live tmp home', () => {
    expect(() => assertSafeHomePaths('/tmp/test-home', '/tmp/test-home', '/tmp', ['/tmp/test-home/live'])).toThrow(
      'overlapping',
    )
    expect(() =>
      assertSafeHomePaths('/tmp/test-home/nested', '/tmp/test-home/nested', '/tmp', ['/tmp/test-home']),
    ).toThrow('overlapping')
    expect(() =>
      assertSafeHomePaths('/tmp/test-home', '/tmp/test-home', '/tmp', [], ['/tmp/test-home/runtime']),
    ).toThrow('overlapping')
  })
  it('rejects a lexical tmp child escaping through a realpath alias', () => {
    expect(() => assertSafeHomePaths('/tmp/alias/home', '/home/person/.dsh', '/tmp', ['/home/person/.dsh'])).toThrow(
      'refusing DSH_HOME',
    )
  })
  it('resolves missing children through existing symlink ancestors', () => {
    const root = fixture()
    mkdirSync(join(root, 'actual'))
    symlinkSync(join(root, 'actual'), join(root, 'alias'))
    expect(canonicalPath(join(root, 'alias', 'missing', 'home'))).toBe(join(root, 'actual', 'missing', 'home'))
  })
  it('refuses a dangling symlink instead of treating it as a safe missing child', () => {
    const root = fixture()
    symlinkSync(join(root, 'missing-target'), join(root, 'dangling'))
    expect(() => canonicalPath(join(root, 'dangling', 'child'))).toThrow('dangling symlink')
  })
})

describe('listener and process ownership', () => {
  it('matches the exact port, not remote addresses, pid text or larger ports', () => {
    const text =
      'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 511 127.0.0.1:30900 0.0.0.0:* users:(("node",pid=9,fd=1))\nLISTEN 0 511 127.0.0.1:3090 0.0.0.0:* users:(("node",pid=1234,fd=1))\nLISTEN 0 511 [::1]:3090 [::]:*\nLISTEN 0 511 127.0.0.1:3080 127.0.0.1:3090 users:(("node",pid=3080,fd=1))'
    expect(parseListeners(text, '3090')).toEqual([
      { address: '127.0.0.1', pids: [1234] },
      { address: '::1', pids: [] },
    ])
  })
  it('owns an exact npm command with package cwd or exact prefix cwd', () => {
    expect(assessOwnership(config, processInfo(), listener).owned).toBe(true)
    expect(assessOwnership(config, { ...processInfo(), cwd: '/tmp/dsh-lab-npm-runtime' }, listener).owned).toBe(true)
  })
  it('owns explicitly selected source but never adopts it as npm', () => {
    const source = resolveConfig({ DSH_SOURCE: '/tmp/dsh-source' })
    const proc = { ...processInfo(), argv: ['/usr/bin/node', ...hostStartArgs(source)], cwd: source.runtime.root }
    expect(assessOwnership(source, proc, listener).owned).toBe(true)
    expect(assessOwnership(config, proc, listener).owned).toBe(false)
  })
  it.each(['bin', 'cwd', 'home', 'profile', 'port', 'host'])('rejects a listener with mismatched %s', (field) => {
    const proc = processInfo()
    switch (field) {
      case 'bin':
        proc.argv[1] += '.unrelated'
        break
      case 'cwd':
        proc.cwd = '/tmp/unknown'
        break
      case 'home':
        proc.home = '/home/person/.dsh'
        break
      case 'profile':
        proc.argv[3] = 'web'
        break
      case 'port':
        proc.argv[7] = '3080'
        break
      case 'host':
        proc.argv[5] = '127.0.0.2'
        break
    }
    expect(assessOwnership(config, proc, listener).owned).toBe(false)
  })
  it('rejects unknown, shared and wrong-address listener ownership', () => {
    expect(assessOwnership(config, undefined, listener).owned).toBe(false)
    expect(assessOwnership(config, processInfo(), [{ address: config.host, pids: [] }]).owned).toBe(false)
    expect(assessOwnership(config, processInfo(), [{ address: config.host, pids: [1234, 5678] }]).owned).toBe(false)
    expect(assessOwnership(config, processInfo(), [{ address: '0.0.0.0', pids: [1234] }]).owned).toBe(false)
    expect(assessOwnership({ ...config, port: '3080' }, processInfo(), listener).owned).toBe(false)
  })
  it.each(['--public-url', '--tls-cert', '--tls-key'])('rejects a changed TLS/public identity %s', (flag) => {
    const proc = processInfo(tlsConfig)
    proc.argv[proc.argv.indexOf(flag) + 1] = 'different-value'
    expect(assessOwnership(tlsConfig, proc, listener).owned).toBe(false)
  })
  it('rejects a plain-HTTP process when the preview expects TLS', () => {
    const plain = resolveConfig({ DSH_TEST_PUBLIC_URL: 'http://127.0.0.1:3090/' })
    expect(
      assessOwnership(tlsConfig, { ...processInfo(plain), argv: ['/usr/bin/node', ...hostStartArgs(plain)] }, listener)
        .owned,
    ).toBe(false)
    const proc = processInfo()
    const i = proc.argv.indexOf('localhost:3090')
    proc.argv.splice(i - 1, 2)
    expect(assessOwnership(config, proc, listener).owned).toBe(true)
  })
  it('refuses duplicate flags rather than inferring process identity', () => {
    const proc = processInfo()
    proc.argv.push('--profile=web')
    expect(readFlag(proc.argv, '--profile')).toBeUndefined()
    expect(assessOwnership(config, proc, listener).owned).toBe(false)
  })
})

describe('safe status and current-process launch links', () => {
  const launch = 'dsh web: http://127.0.0.1:3090/?token=test-only-secret'
  it('keeps the token available by default and redacts it when requested', () => {
    expect(extractLaunchUrl(launch, config)).toBe('http://127.0.0.1:3090/?token=test-only-secret')
    expect(extractLaunchUrl(launch, config, true)).toBe('http://127.0.0.1:3090/?token=REDACTED')
  })
  it.each([
    'dsh web: http://127.0.0.1:3080/?token=secret',
    'dsh web: http://other:3090/?token=secret',
    'dsh web: http://user:pass@127.0.0.1:3090/?token=secret',
    'dsh web: http://127.0.0.1:3090/',
  ])('rejects an unrelated/invalid launch URL', (launchText) => {
    expect(extractLaunchUrl(launchText, config)).toBeUndefined()
  })
  it('maps only the current backend or advertised launch token to the public prefix', () => {
    const prefixed = resolveConfig({ DSH_TEST_PUBLIC_URL: 'https://review.example:8443/dsh/' })
    expect(extractLaunchUrl(launch, prefixed)).toBe('https://review.example:8443/dsh/?token=test-only-secret')
    expect(extractLaunchUrl('dsh web: https://review.example:8443/dsh/?token=current', prefixed)).toBe(
      'https://review.example:8443/dsh/?token=current',
    )
    expect(extractLaunchUrl('dsh web: https://review.example:8443/other/?token=current', prefixed)).toBeUndefined()
    expect(extractLaunchUrl('dsh web: http://127.0.0.1:3090/?token=a&token=b', prefixed)).toBeUndefined()
    expect(extractLaunchUrl('dsh web: http://127.0.0.1:3090/?token=a&extra=secret', prefixed)).toBeUndefined()
    expect(extractLaunchUrl('dsh web: http://127.0.0.1:3090/?token=a#secret', prefixed)).toBeUndefined()
  })
  it('redacts status links regardless of the caller-provided launch URL', () => {
    const text = statusLines(
      config,
      { listeners: listener, proc: processInfo(), owned: true, reason: 'verified' },
      '0.2.2-rc.1',
      'http://127.0.0.1:3090/?token=private-value',
    ).join('\n')
    expect(text).toContain('public:  http://127.0.0.1:3090/')
    expect(text).toContain('token=REDACTED')
    expect(text).not.toContain('private-value')
  })
  it('rejects stale log dates and unknown process start time', () => {
    expect(isCurrentLaunchLog(1000, 999)).toBe(false)
    expect(isCurrentLaunchLog(undefined, 2000)).toBe(false)
    expect(isCurrentLaunchLog(1000, 1000)).toBe(true)
  })
  it('reports configured and actual versions without claiming an unowned PID', () => {
    const observation = {
      listeners: listener,
      proc: processInfo(),
      actualRuntime: { mode: 'source', version: '0.2.2-rc.2', bin: '/tmp/source/apps/cli/lib/bin.js' },
      owned: false,
      reason: 'runtime differs',
    }
    const text = statusLines(config, observation, '0.2.2-rc.1', 'http://127.0.0.1:3090/?token=secret').join('\n')
    expect(text).toContain('version: 0.2.2-rc.1')
    expect(text).toContain('actual:  source 0.2.2-rc.2')
    expect(text).toContain('pid:     1234')
    expect(text).toContain('UNOWNED')
    expect(text).not.toContain('token=')
  })
  it('never prints stopped-process tokens', () => {
    const text = statusLines(config, { listeners: [], owned: false }, '0.2.2-rc.1', 'secret-token').join('\n')
    expect(text).toContain('(not running)')
    expect(text).not.toContain('secret-token')
  })
})

describe('non-destructive plugin installation', () => {
  it('uses one normal add command, with no remove/force/exemption steps', () => {
    expect(pluginInstallArgs(config, '/tmp/plugin.tgz')).toEqual([
      config.runtime.bin,
      'plugin',
      '--profile',
      config.profile,
      'add',
      '/tmp/plugin.tgz',
    ])
  })
  it('accepts qualified exact versions and rejects a mismatch before mutation', () => {
    const pkg = { name: '@vuact/test-plugin', version: '1.0.0', engines: { dsh: '0.2.2-rc.1' } }
    expect(() => assertPluginCompatibility(pkg, '0.2.2-rc.1')).not.toThrow()
    expect(() => assertPluginCompatibility(pkg, '0.2.2-rc.2')).toThrow('no version exemption granted')
    expect(() => assertPluginCompatibility(pkg, '0.2.2-rc.2')).toThrow('existing plugins were not removed')
  })
  it('checks dsh peers even when engines.dsh matches', () => {
    const pkg = { name: 'test-plugin', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh': '0.2.2-rc.2' } }
    expect(() => assertPluginCompatibility(pkg, '0.2.2-rc.1')).toThrow('requires dsh')
    expect(() => assertPluginCompatibility({ ...pkg, engines: { dsh: '0.2.2-rc.1' } }, '0.2.2-rc.1')).toThrow(
      '@deepseek-ai/dsh',
    )
  })
  it('checks every dsh service peer in peer-only sidebar manifests', () => {
    const pkg = {
      name: 'dsh-better-sidebar',
      version: '0.32.1',
      peerDependencies: {
        '@deepseek-ai/dsh-client': '0.2.2-rc.1',
        '@deepseek-ai/dsh-session': '0.2.2-rc.2',
        '@deepseek-ai/cordis': '~4.1.0',
      },
    }
    expect(() => assertPluginCompatibility(pkg, '0.2.2-rc.1')).toThrow('@deepseek-ai/dsh-session')
    expect(() =>
      assertPluginCompatibility(
        { ...pkg, peerDependencies: { ...pkg.peerDependencies, '@deepseek-ai/dsh-session': '0.2.2-rc.1' } },
        '0.2.2-rc.1',
      ),
    ).not.toThrow()
  })
  it.each(['not-semver', '', null])('rejects malformed dsh peer range %s', (range) => {
    expect(() =>
      assertPluginCompatibility(
        { name: 'test-plugin', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-client': range } },
        '0.2.2-rc.1',
      ),
    ).toThrow('requires dsh')
  })
  it('rejects malformed identity and unknown runtime rather than trusting install exit status', () => {
    expect(() => assertPluginCompatibility({ name: '../escape', version: '1.0.0' }, '0.2.2-rc.1')).toThrow(
      'name/version',
    )
    expect(() => assertPluginCompatibility({ name: 'test-plugin', version: '1.0.0' }, '(unknown)')).toThrow(
      'exact Host version',
    )
  })
})

describe('host upgrade contract', () => {
  it('pins one exact release into the configured npm prefix without scripts', () => {
    const args = helpers.hostUpgradeArgs(config, '0.2.3-alpha.2')
    expect(args.slice(0, 2)).toEqual(['install', '--prefix'])
    expect(args[2]).toBe('/tmp/dsh-lab-npm-runtime')
    expect(args).toContain('@deepseek-ai/dsh@0.2.3-alpha.2')
    expect(args).toContain('--ignore-scripts')
    expect(args).toContain('--no-audit')
    expect(args[args.indexOf('--registry') + 1]).toBe('https://registry.npmjs.org')
  })

  it('rejects an invalid version, a non-HTTP registry and a source checkout', () => {
    expect(() => helpers.hostUpgradeArgs(config, 'latest')).toThrow('invalid DSH version')
    expect(() => helpers.hostUpgradeArgs(config, '0.2.2-rc.5', 'file:///tmp/registry')).toThrow('registry')
    const source = resolveConfig({ DSH_SOURCE: '/tmp/dsh-source' })
    expect(() => helpers.hostUpgradeArgs(source, '0.2.2-rc.5')).toThrow('independent npm installation')
  })

  it('reads installed profile plugins with the requirements the Host enforces', () => {
    const home = fixture()
    const profile = join(home, 'profiles', 'preview')
    mkdirSync(join(profile, 'node_modules', '@vuact', 'dsh-dev-kit'), { recursive: true })
    writeFileSync(
      join(profile, 'package.json'),
      JSON.stringify({ dependencies: { '@vuact/dsh-dev-kit': 'file:/tmp/dev-kit.tgz', 'dsh-other': '^1.0.0' } }),
    )
    writeFileSync(
      join(profile, 'node_modules', '@vuact', 'dsh-dev-kit', 'package.json'),
      JSON.stringify({
        name: '@vuact/dsh-dev-kit',
        version: '0.2.9',
        engines: { dsh: '0.2.2-rc.5' },
        peerDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5', react: '18.3.1' },
      }),
    )
    const rows = helpers.installedPlugins(resolveConfig({ DSH_TEST_HOME: home }))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: '@vuact/dsh-dev-kit', version: '0.2.9', enginesDsh: '0.2.2-rc.5' })
    expect(Object.keys(rows[0].peers)).toEqual(['@deepseek-ai/dsh-agent'])
  })

  it('blocks a release excluded by engines.dsh and ignores non-DSH peers', () => {
    const plugins = [
      { name: '@vuact/dsh-dev-kit', version: '0.2.9', enginesDsh: '0.2.2-rc.5', peers: {} },
      {
        name: 'peer-only',
        version: '1.0.0',
        enginesDsh: undefined,
        peers: { '@deepseek-ai/dsh-client': '0.2.2-rc.5' },
      },
      { name: 'sidebar', version: '1.0.0', enginesDsh: undefined, peers: { react: '18.3.1' } },
    ]
    const blocking = helpers.incompatiblePlugins(plugins, '0.2.3-alpha.2')
    expect(blocking.map((row: { name: string }) => row.name)).toEqual(['@vuact/dsh-dev-kit', 'peer-only'])
    expect(blocking[0].unmet).toEqual([{ requirement: 'engines.dsh', range: '0.2.2-rc.5' }])
    expect(helpers.incompatiblePlugins(plugins, '0.2.2-rc.5').map((row: { name: string }) => row.name)).toEqual([])
  })
})

describe('third-party plugin resolution', () => {
  it('routes everything to npmjs unless a private registry is configured', () => {
    expect(helpers.registryFor('@vuact/x')).toBe('https://registry.npmjs.org')
    expect(helpers.registryFor('dsh-better-sidebar')).toBe('https://registry.npmjs.org')
    expect(helpers.registryFor('@vuact/x', 'https://example.test')).toBe('https://example.test')
  })

  it('picks the newest release whose own manifest admits the target Host', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        versions: {
          '0.1.22': { engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0' } },
          '0.2.0': { engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' } },
          '0.3.0': { engines: { dsh: '0.2.2-rc.5' } },
        },
      }),
    })
    expect(await helpers.newestAdmitting('@vuact/p', '0.2.3-alpha.2', { fetchImpl })).toBe('0.2.0')
    expect(await helpers.newestAdmitting('@vuact/p', '0.2.2-rc.5', { fetchImpl })).toBe('0.3.0')
  })

  it('returns undefined when no release admits the target', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ versions: { '0.5.5': { engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0' } } } }),
    })
    expect(await helpers.newestAdmitting('dsh-ops', '0.2.3-alpha.2', { fetchImpl })).toBeUndefined()
  })

  it('falls back to DSH peers when a release declares no engines.dsh', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        versions: {
          '1.0.0': { peerDependencies: { '@deepseek-ai/dsh-client': '0.2.2-rc.5' } },
          '1.1.0': { peerDependencies: { '@deepseek-ai/dsh-client': '0.2.3-alpha.2' } },
        },
      }),
    })
    expect(await helpers.newestAdmitting('p', '0.2.3-alpha.2', { fetchImpl })).toBe('1.1.0')
  })

  it('treats every --plugin tarball as replaced before asking a registry', () => {
    const names = helpers.localPluginNames(
      [
        { name: '@vuact/dsh-dev-kit', version: '0.4.6' },
        { name: '@vuact/dsh-preset-manager', version: '0.4.6' },
      ],
      ['dsh-better-sidebar'],
    )
    expect([...names].sort()).toEqual(['@vuact/dsh-dev-kit', '@vuact/dsh-preset-manager', 'dsh-better-sidebar'])
  })

  it('reports profile dependency specs that an upgrade changed', () => {
    expect(
      helpers.profileDependencyChanges(
        {
          '@vuact/dsh-dev-kit': '/tmp/vuact-dsh-dev-kit-0.4.5.tgz',
          '@vuact/dsh-preset-manager': '/tmp/vuact-dsh-preset-manager-0.4.7.tgz',
          'dsh-better-sidebar': '0.37.0',
        },
        {
          '@vuact/dsh-dev-kit': '/tmp/vuact-dsh-dev-kit-0.4.5.tgz',
          '@vuact/dsh-preset-manager': 'artifacts/host-compat/0.4.0-rc.2/vuact-dsh-preset-manager-0.4.6.tgz',
          'dsh-better-sidebar': '0.37.0',
        },
      ),
    ).toEqual([
      {
        name: '@vuact/dsh-preset-manager',
        from: '/tmp/vuact-dsh-preset-manager-0.4.7.tgz',
        to: 'artifacts/host-compat/0.4.0-rc.2/vuact-dsh-preset-manager-0.4.6.tgz',
      },
    ])
  })
})

describe('preview Host RPC and preset-source reconciliation', () => {
  it('unwraps a successful /api Remote response', () => {
    expect(
      helpers.parseRpcResponse(200, JSON.stringify({ result: { ok: true, value: { status: { state: 'stale' } } } })),
    ).toEqual({
      ok: true,
      status: 200,
      value: { status: { state: 'stale' } },
    })
  })

  it('keeps the Remote error code from a refused invocation', () => {
    expect(
      helpers.parseRpcResponse(
        200,
        JSON.stringify({
          result: { ok: false, error: { code: 'preset/operation-failed', message: 'fetch failed', details: {} } },
        }),
      ),
    ).toEqual({
      ok: false,
      status: 200,
      error: { code: 'preset/operation-failed', message: 'fetch failed', details: {} },
    })
  })

  it.each([
    [404, 'not found', 'endpoint-unavailable'],
    [401, 'unauthorized', 'unauthorized'],
    [500, 'handler failure', 'http-500'],
  ])('classifies HTTP %i without claiming an RPC result', (status, text, code) => {
    const parsed = helpers.parseRpcResponse(status, text)
    expect(parsed).toMatchObject({ ok: false, status, error: { code } })
  })

  it('rejects a 200 response that carries no JSON envelope', () => {
    expect(helpers.parseRpcResponse(200, '<html>')).toMatchObject({ ok: false, error: { code: 'invalid-response' } })
    expect(helpers.parseRpcResponse(200, JSON.stringify({ result: { ok: false } }))).toMatchObject({
      ok: false,
      error: { code: 'invalid-response' },
    })
  })
})

describe('runtime provisioning contract', () => {
  it('installs a dist-tag into the configured prefix and records the exact version', () => {
    const args = helpers.provisionHostArgs(config, 'latest')
    expect(args.slice(0, 2)).toEqual(['install', '--prefix'])
    expect(args[2]).toBe('/tmp/dsh-lab-npm-runtime')
    expect(args).toContain('@deepseek-ai/dsh@latest')
    expect(args).toContain('--save-exact')
    expect(args).toContain('--ignore-scripts')
    expect(args).toContain('--no-audit')
    expect(args[args.indexOf('--registry') + 1]).toBe('https://registry.npmjs.org')
  })

  it('accepts an exact version and rejects an unsafe spec, a non-HTTP registry and a source checkout', () => {
    expect(helpers.provisionHostArgs(config, '0.3.0-rc.4')).toContain('@deepseek-ai/dsh@0.3.0-rc.4')
    expect(() => helpers.provisionHostArgs(config, 'latest; rm -rf /')).toThrow('invalid DSH version or dist-tag')
    expect(() => helpers.provisionHostArgs(config, 'latest', 'file:///tmp/registry')).toThrow('registry')
    const source = resolveConfig({ DSH_SOURCE: '/tmp/dsh-source' })
    expect(() => helpers.provisionHostArgs(source, 'latest')).toThrow('independent npm installation')
  })

  it('carries DSH_TEST_VERSION into the resolved config so provisioning can pin a release', () => {
    expect(resolveConfig({ DSH_TEST_VERSION: ' 0.3.0-rc.4 ' }).version).toBe('0.3.0-rc.4')
    expect(resolveConfig({ DSH_TEST_VERSION: ' ' }).version).toBeUndefined()
    expect(config.version).toBeUndefined()
  })
})

describe('preview instance ownership', () => {
  it('names the instance unit after its port', () => {
    expect(unitName(3090)).toBe('dsh-test-3090.service')
  })

  it('starts under its own unit instead of the caller cgroup', () => {
    const unit = { known: false, active: false }
    expect(launchPlan(unit, true)).toBe('unit')
  })

  it('reuses a loaded unit, active or not, rather than spawning a second Host', () => {
    expect(launchPlan({ known: true, active: true }, true)).toBe('already-running')
    expect(launchPlan({ known: true, active: false }, true)).toBe('unit')
  })

  it('falls back to a child process only without a user manager', () => {
    expect(launchPlan({ known: false, active: false }, false)).toBe('child')
  })
})
