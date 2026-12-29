import { glob, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { builtinModules } from 'node:module'
import { load } from 'js-yaml'
import semver from 'semver'

import { HOST_VERSIONS } from './host-compat-supported.mjs'

export function validateDependencyName(name) {
  if (typeof name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name))
    throw new Error('Invalid dependency package name')
}

export function validateSelectedPackage(name, range, selected) {
  validateDependencyName(name)
  if (typeof range !== 'string' || !semver.validRange(range))
    throw new Error(`Unsupported dependency version specification: ${name}`)
  if (
    selected.name !== name ||
    !semver.valid(selected.version) ||
    !semver.satisfies(selected.version, range, { includePrerelease: true })
  ) {
    throw new Error(`Selected dependency version does not satisfy requirement: ${name}@${range}`)
  }
}

/** Host releases this repository currently qualifies; a package admits these unless its rules narrow the set to its own evidence. */
const QUALIFIED_HOSTS = HOST_VERSIONS
/**
 * cordis releases the bundles were qualified against. The platform line the Host ships
 * moved from `4.1` to `4.2.1`, so the peer must be a range admitting all of them rather
 * than the single `~4.1.0` it used to be pinned to.
 */
const QUALIFIED_CORDIS = ['4.1.0', '4.2.0-alpha.2', '4.2.0', '4.2.1']

/**
 * Whether a declared compatibility range admits every qualified Host.
 * @param range Declared `engines.dsh` or DSH peer range.
 * @param hosts Host releases this bundle must cover; defaults to every qualified one.
 * @returns true only for a real range that covers each of those releases.
 */
function admitsQualifiedHosts(range, hosts = QUALIFIED_HOSTS) {
  if (typeof range !== 'string' || range === '' || range === '*' || semver.validRange(range) === null) return false
  return hosts.every((host) => semver.satisfies(host, range, { includePrerelease: true }))
}

/** Per-package release rules; a package without an entry here is refused, never silently skipped. */
const PACKAGES = {
  '@vuact/dsh-preset-manager': {
    peers: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-skill',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-session-projection',
      '@deepseek-ai/dsh-working-directory',
      '@deepseek-ai/dsh-agent-preset-registry',
      '@deepseek-ai/dsh-config-editor',
      '@deepseek-ai/dsh-typert-protocol',
      '@deepseek-ai/dsh-typert-registry',
      '@deepseek-ai/dsh-subprocess',
    ],
    files: [
      'lib/index.js',
      'lib/index.d.ts',
      'lib/provider.js',
      'lib/provider.d.ts',
      'lib/repository-cache.js',
      'lib/skill-materializer.js',
      'lib/preset-manager.js',
      'lib/preset-store.js',
      'client.js',
      'README.md',
      'LICENSE',
      'locale/en.json',
      'locale/zh.json',
      'icon.svg',
      'skills/package.json',
      'skills/workspace-execution/SKILL.md',
    ],
    exports: ['.', './provider', './client', './skills', './locale/*.json'],
    rowIds: ['preset-manager-source'],
    checkRows: (rows, pkg) => {
      const [source] = rows
      if (source.name !== pkg.name || Object.keys(source.config ?? {}).length)
        throw new Error('Invalid Preset source declaration')
    },
  },
  '@vuact/dsh-dev-kit': {
    // The vendored better-sidebar 0.37 explorer targets the Host 0.4.0 line (its open-in-app
    // adapter reads the 0.4 `remote:desktopFiles` service), so older Host lines are no
    // longer advertised.
    hosts: ['0.4.0-rc.1', '0.4.0-rc.2'],
    peers: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-working-directory',
      '@deepseek-ai/dsh-subprocess',
      '@deepseek-ai/dsh-fs',
      '@deepseek-ai/dsh-session-persistence',
      '@deepseek-ai/dsh-host-webserver',
      '@deepseek-ai/dsh-storage',
      '@deepseek-ai/dsh-session-query',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-util-time',
    ],
    files: [
      'lib/index.js',
      'lib/index.d.ts',
      'client.js',
      'terminal-client.js',
      'code-server-client.js',
      'session-docs-client.js',
      'outline-client.js',
      'README.md',
      'LICENSE',
      'THIRD-PARTY-NOTICES.md',
      'locale/en.json',
      'locale/zh.json',
      'icon.svg',
    ],
    exports: [
      '.',
      './client',
      './terminal-client',
      './code-server-client',
      './session-docs-client',
      './outline-client',
      './locale/*.json',
    ],
    // DevKit owns the sidebar shell, so its patch disables the official one and mounts
    // itself. Nothing visible changes until another plugin registers a browser view.
    patchOverrides: [{ id: 'ui-sidebar', name: '@deepseek-ai/dsh-client-ui-sidebar', disabled: true }],
    rowIds: ['dev-kit'],
    checkRows: (rows, pkg) => {
      if (rows.length !== 1 || rows[0]?.name !== pkg.name || Object.keys(rows[0]?.config ?? {}).length > 0)
        throw new Error('Dev Kit patch must mount only its own development capability bundle')
    },
  },
}

/** Only the named shell adapter may disable the one exact native shell entry. */
export function bundlePatchRows(patch, packageName) {
  const rules = PACKAGES[packageName]
  if (!rules) throw new Error(`No release rules for package: ${String(packageName)}`)
  const overrides = rules.patchOverrides ?? []
  if (!Array.isArray(patch) || patch.length !== overrides.length + 1)
    throw new Error('Unsupported bundle patch operation')
  for (const [index, expected] of overrides.entries()) {
    const actual = patch[index]
    if (
      !actual ||
      typeof actual !== 'object' ||
      Array.isArray(actual) ||
      Object.keys(actual).sort().join() !== Object.keys(expected).sort().join() ||
      Object.entries(expected).some(([key, value]) => actual[key] !== value)
    )
      throw new Error('Unsupported bundle patch override')
  }
  const operation = patch[overrides.length]
  if (!operation || Object.keys(operation).join() !== 'insert' || !Array.isArray(operation.insert))
    throw new Error('Unsupported bundle patch operation')
  const rows = operation.insert
  if (rows.some((row) => !row || Object.keys(row).some((key) => !['id', 'name', 'config'].includes(key))))
    throw new Error('Unsupported bundle patch row property')
  if (rows.map((row) => row.id).join() !== rules.rowIds.join()) throw new Error('Unexpected bundle patch rows')
  return rows
}

/** Static distribution checks; this does not assert runtime or native-task qualification. */
export async function checkPackage(directory) {
  /** Rules this build shape cannot evaluate; a caller must report them, never count them as passed. */
  const notRun = []
  const root = await realpath(directory)
  const safePath = async (path) => {
    if (typeof path !== 'string' || isAbsolute(path) || path.split(/[\\/]/).includes('..'))
      throw new Error('Invalid package path')
    const target = await realpath(resolve(root, path))
    const rel = relative(root, target)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      throw new Error('Package path leaves package root')
    return target
  }
  const pkg = JSON.parse(await readFile(await safePath('package.json'), 'utf8'))
  const rules = PACKAGES[pkg.name]
  if (rules === undefined) throw new Error(`No release rules for package: ${String(pkg.name)}`)
  if (pkg.optionalDependencies || pkg.bundledDependencies || pkg.bundleDependencies)
    throw new Error('Unsupported optional/bundled dependency form')
  for (const dependencies of [pkg.dependencies ?? {}, pkg.peerDependencies ?? {}]) {
    for (const [name, range] of Object.entries(dependencies)) {
      validateDependencyName(name)
      if (typeof range !== 'string' || !semver.validRange(range))
        throw new Error(`Unsupported dependency version specification: ${name}`)
    }
  }
  // A bundle declares the Host releases it supports, not one exact install: an
  // installed Host moves between qualified releases without a plugin rebuild, so
  // the range must admit every release that bundle was qualified on, and may not
  // narrow to a single one unless that is all the bundle has evidence for.
  const qualified = rules.hosts ?? QUALIFIED_HOSTS
  if (!admitsQualifiedHosts(pkg.engines?.dsh, qualified))
    throw new Error('DSH compatibility must be a range covering every qualified Host version')
  // The browser half also depends on the shared React the Host module table owns.
  const RUNTIME_PEERS = { react: '^18.2.0', 'react-dom': '^18.2.0' }
  for (const name of rules.peers) {
    if (name === '@deepseek-ai/cordis') {
      if (!admitsQualifiedHosts(pkg.peerDependencies?.[name], QUALIFIED_CORDIS))
        throw new Error(`Required host peer missing or incompatible: ${name}`)
    } else {
      const expected = RUNTIME_PEERS[name] ?? pkg.engines.dsh
      if (pkg.peerDependencies?.[name] !== expected)
        throw new Error(`Required host peer missing or incompatible: ${name}`)
    }
    if (pkg.dependencies?.[name]) throw new Error(`Host peer must not be installed as dependency: ${name}`)
  }
  if (pkg.name === '@vuact/dsh-preset-manager') {
    if (pkg.files?.includes('resources/adaptations.json')) throw new Error('Removed preset patch resource declared')
    for await (const ignored of glob('resources/adaptations.json', { cwd: root }))
      throw new Error(`Removed preset patch resource published: ${ignored}`)
  }
  const browserExports = Object.entries(pkg.exports ?? {}).filter(
    ([key]) => key === './client' || key.endsWith('-client'),
  )
  const browserPaths = new Map(
    browserExports.map(([key, exported]) => [
      key,
      (typeof exported === 'string' ? exported : exported?.default)?.replace(/^\.\//, ''),
    ]),
  )
  const clientPath = browserPaths.get('./client')
  const required = rules.files.map((path) => browserPaths.get(`./${path.replace(/\.js$/, '')}`) ?? path)
  for (const path of required)
    if (!(await stat(await safePath(path))).isFile()) throw new Error(`Missing release file: ${path}`)
  const targets = (value) =>
    typeof value === 'string'
      ? [value]
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(targets)
        : []
  if (!pkg.exports?.['.'] || !pkg.exports?.['./locale/*.json'] || pkg.exports?.['./icon'] !== './icon.svg')
    throw new Error('Required package export missing')
  for (const subpath of rules.exports)
    if (!pkg.exports?.[subpath]) throw new Error(`Required package export missing: ${subpath}`)
  for (const target of targets(pkg.exports)) {
    if (!target.startsWith('./') || target.split(/[\\/]/).includes('..')) throw new Error('Invalid export path')
    if (target.includes('*')) {
      const matches = []
      for await (const path of glob(target, { cwd: root })) matches.push(path)
      if (!matches.length) throw new Error(`Empty export path: ${target}`)
      for (const path of matches) await safePath(path)
    } else await safePath(target)
  }
  for (const path of required) {
    if (!pkg.files?.some((pattern) => pattern === path || path.startsWith(pattern.replace(/\/$/, '') + '/')))
      throw new Error(`Release file not declared in files: ${path}`)
  }
  for (const language of ['en', 'zh']) {
    const value = JSON.parse(await readFile(await safePath(`locale/${language}.json`), 'utf8'))
    if (!value.meta?.title?.trim() || !value.meta?.description?.trim())
      throw new Error(`Invalid display metadata: ${language}`)
  }
  const icon = await readFile(await safePath('icon.svg'), 'utf8')
  if (
    Buffer.byteLength(icon) > 262_144 ||
    !/<svg\b/.test(icon) ||
    !/viewBox=/.test(icon) ||
    !/<\/svg>/.test(icon) ||
    /<script\b|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?:https?:|javascript:)/i.test(icon)
  )
    throw new Error('Invalid package icon')
  if (!pkg.dsh?.bundle?.patch) throw new Error('Missing bundle patch')
  const patch = load(await readFile(await safePath(pkg.dsh.bundle.patch), 'utf8'))
  // Existing packages remain insert-only. The shell adapter has one exact,
  // reviewed ui-sidebar disable override, never a generic core-patch exemption.
  const rows = bundlePatchRows(patch, pkg.name)
  rules.checkRows(rows, pkg)
  // A bundle that ships a Client half must declare it under its own package id;
  // a stale id makes the browser import fail even though the Host half activated.
  if (pkg.exports?.['./client'] !== undefined) {
    const client = await readFile(await safePath(clientPath), 'utf8')
    const declared = /id:\s*["'`]([^"'`]+)["'`]/u.exec(client)?.[1]
    if (declared !== pkg.name) throw new Error(`Client bundle id must equal the package name: ${String(declared)}`)
    if (!pkg.dsh?.client || pkg.dsh.client.platform !== 'web')
      throw new Error('Client half requires a web dsh.client declaration')
    // A dictionary key present in one language only renders as a raw key in the other,
    // which is silent at build time and visible only in the rendered UI. Pairing tables by
    // indentation cannot run on a minified release bundle, so that shape reports the rule
    // as not run here instead of passing silently; the readable build CI gates enforces it
    // before the release build replaces it.
    if (client.length / Math.max(1, client.split('\n').length) > 200) {
      notRun.push('client dictionary parity (minified bundle)')
    } else {
      for (const ns of client.matchAll(/\b(?:zh|en)\s*:\s*\{([\s\S]*?)\n\s{4,}\},/g)) {
        const keys = [...ns[1].matchAll(/^\s{6,}([A-Za-z][A-Za-z0-9_]*)\s*:/gm)].map((m) => m[1])
        if (keys.length === 0) continue
        const other = ns[0].trimStart().startsWith('zh') ? 'en' : 'zh'
        for (const key of keys) {
          if (!new RegExp(`\\b${other}\\s*:\\s*\\{[\\s\\S]*?\\n\\s{6,}${key}\\s*:`).test(client)) {
            throw new Error(`Client dictionary key "${key}" is missing from the ${other} table`)
          }
        }
      }
    }
    // Selector hooks throw at render time when called without a selector; that crash
    // abdicates the slot entry permanently, so the panel would never mount again.
    for (const hook of ['useSession', 'useSessions', 'useSessionStatus']) {
      const bare = new RegExp(`\\b${hook}\\s*\\(\\s*\\)`)
      if (bare.test(client)) throw new Error(`Client half calls ${hook}() without a selector`)
    }
  }
  for await (const path of glob('lib/**/*.{js,d.ts}', { cwd: root })) {
    const text = await readFile(await safePath(path), 'utf8')
    if (/(?:from\s*["']|import\s*["']|(?:import|require)\s*\(\s*["'`])@acme\/(?:acme|prov)-cli-protocol/u.test(text))
      throw new Error(`private runtime import in ${path}`)
    // The minifier quotes a call's argument with backticks, and a call keeps its parentheses,
    // so prose like "import `x`" is not read as a module specifier; a bare side-effect
    // import still uses a plain quote.
    for (const match of text.matchAll(
      /(?:\bfrom\s*["']|\bimport\s*["']|\b(?:import|require)\s*\(\s*["'`])([^"'`\r\n]+)["'`]/gu,
    )) {
      const specifier = match[1]
      const browserArtifact = [...browserPaths.values()].includes(path)
      if (browserArtifact && (specifier.startsWith('node:') || builtinModules.includes(specifier)))
        throw new Error(`Node builtin in browser artifact ${path}: ${specifier}`)
      if (specifier.startsWith('.') || specifier.startsWith('node:') || builtinModules.includes(specifier)) continue
      const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
      validateDependencyName(name)
      const sharedBrowserModule =
        browserArtifact &&
        ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-slots'].includes(
          name,
        )
      // Browser declarations reference Host-provided contracts, not Node runtime imports.
      const browserContract =
        path.startsWith('lib/types/client/') &&
        path.endsWith('.d.ts') &&
        (name === 'react' ||
          name === 'react-dom' ||
          name.startsWith('@deepseek-ai/dsh-') ||
          (rules.clientContracts?.includes(specifier) && Object.hasOwn(pkg.devDependencies ?? {}, name)))
      if (
        !sharedBrowserModule &&
        !browserContract &&
        !Object.hasOwn(pkg.dependencies ?? {}, name) &&
        !Object.hasOwn(pkg.peerDependencies ?? {}, name)
      )
        throw new Error(`undeclared external dependency in ${path}: ${name}`)
    }
  }
  for (const rule of notRun) process.stderr.write(`package-check: NOT RUN ${rule} (${pkg.name})\n`)
  return { notRun }
}
