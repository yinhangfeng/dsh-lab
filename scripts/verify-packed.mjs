import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkPackage, validateDependencyName, validateSelectedPackage } from './package-check.mjs'
import { runChecked, unpackCandidate } from './packed-support.mjs'

const rootRequire = createRequire(new URL('../package.json', import.meta.url))

/** Per-package packed assertions; a package without an entry is refused, never silently passed. */
const CHECKS = {
  '@vuact/dsh-preset-manager': {
    sourceDir: 'development/dsh-preset-manager',
    entry: 'lib/index.js',
    async assert(plugin, _run, directory) {
      if (typeof plugin.apply !== 'function' || typeof plugin.Config !== 'function')
        throw new Error('Packed Preset Host exports missing')
      const config = plugin.Config({ selectionMode: 'repository', selectedSkills: ['sample'] })
      if (config.presetManifestPath !== 'dsh/presets' || config.manifestPath !== '' || 'selectedSkills' in config)
        throw new Error('Packed Preset metadata-only defaults or legacy config migration failed')
      const materializer = await import(pathToFileURL(join(directory, 'lib/skill-materializer.js')).href)
      if ('parseAdapters' in materializer || materializer.MATERIALIZER_VERSION !== 'preset-content-v4-skill-roots')
        throw new Error('Packed Preset obsolete materializer')
      const text = (name, body) => Buffer.from(`---\nname: ${name}\ndescription: Packed fixture.\n---\n${body}\n`)
      const entries = new Map([
        ['skills/sample/SKILL.md', { mode: '100644', bytes: text('sample', 'root') }],
        ['skills/sample/root-only.txt', { mode: '100644', bytes: Buffer.from('not merged') }],
        ['dsh/skills/sample/SKILL.md', { mode: '100644', bytes: text('sample', 'DSH') }],
        ['skills/fallback/SKILL.md', { mode: '100644', bytes: text('fallback', 'fallback') }],
      ])
      const discovered = await materializer.prepareSkills({ entries })
      const selected = await materializer.prepareSkills({ entries, selectedSkills: ['sample', 'fallback'] })
      if (
        discovered.skills.length ||
        discovered.available.length !== 2 ||
        selected.skills.find((skill) => skill.name === 'sample')?.source !== 'dsh/skills/sample' ||
        selected.files.has('skills/sample/root-only.txt') ||
        !selected.files.get('skills/sample/SKILL.md').bytes.equals(entries.get('dsh/skills/sample/SKILL.md').bytes)
      )
        throw new Error('Packed Preset skill root selection failed')
      const legacyPath = 'dsh/presets/catalog.json'
      const legacyConfig = plugin.Config({ presetManifestPath: legacyPath })
      if (legacyConfig.presetManifestPath !== legacyPath)
        throw new Error('Packed explicit legacy preset path was rewritten')
      const catalogReader = await import(pathToFileURL(join(directory, 'lib/repository-cache.js')).href)
      const yaml = Buffer.from('name: Packed fixture\ntoolset: standard\nskills: [sample]\ninstructions: fixture\n')
      const definitions = new Map([['dsh/presets/sample.yaml', { mode: '100644', bytes: yaml }]])
      const readBlob = async (entry) => entry.bytes
      for (const requestedPath of [config.presetManifestPath, legacyPath]) {
        const catalog = await catalogReader.prepareCatalog(
          definitions,
          readBlob,
          '1'.repeat(40),
          requestedPath,
          materializer.DEFAULT_LIMITS,
        )
        if (
          catalog.error ||
          catalog.entries.length !== 1 ||
          catalog.manifestPath !== 'dsh/presets' ||
          catalog.sourceResolutionVersion !== 1
        )
          throw new Error('Packed YAML preset directory or legacy default compatibility failed')
      }
      const oldDefinitions = new Map([
        [legacyPath, { mode: '100644', bytes: Buffer.from('{"schemaVersion":1,"presets":[]}') }],
      ])
      const oldCatalog = await catalogReader.prepareCatalog(
        oldDefinitions,
        readBlob,
        '1'.repeat(40),
        config.presetManifestPath,
        materializer.DEFAULT_LIMITS,
      )
      if (
        oldCatalog.error ||
        oldCatalog.manifestPath !== legacyPath ||
        oldCatalog.manifestHash === null ||
        oldCatalog.entries.length
      )
        throw new Error('Packed JSON-only legacy source compatibility failed')
    },
    consumer:
      "import { apply, Config, type PresetSourceService } from './lib/index.js'\nimport { normalizeConfig } from './lib/config.js'\nimport { apply as provider } from './lib/provider.js'\nconst config = Config(normalizeConfig({}))\nconst path: string = config.presetManifestPath\nlet service: PresetSourceService | undefined\nvoid path; void apply; void provider; void service\n",
  },
  '@vuact/dsh-subagent-doubao': {
    sourceDir: 'subagent/subagent-doubao',
    entry: 'lib/index.js',
    assert(plugin, run) {
      if (typeof plugin.apply !== 'function' || typeof run.startDoubaoRun !== 'function')
        throw new Error('Packed runtime import failed')
      if (run.resolveConfig({}).permissionMode !== 'ask_always') throw new Error('Packed safe default missing')
      if (run.doubaoWebLink('abc') !== 'https://www.doubao.com/chat/abc')
        throw new Error('Packed conversation link missing')
    },
    consumer:
      "import { Config, apply, type ResolvedConfig } from './lib/index.js'\nimport { resolveConfig, startDoubaoRun } from './lib/run.js'\nimport { PROJECTION_KEY } from './lib/status.js'\nconst schema = Config({})\nconst resolved: ResolvedConfig = resolveConfig({})\nconst mode: string = resolved.permissionMode\nvoid schema; void resolved; void mode; void apply; void startDoubaoRun; void PROJECTION_KEY\n",
  },
  '@vuact/dsh-subagent-genius': {
    sourceDir: 'subagent/subagent-genius',
    entry: 'lib/index.js',
    assert(plugin, run) {
      if (typeof plugin.apply !== 'function' || typeof run.startGeniusRun !== 'function')
        throw new Error('Packed runtime import failed')
      const config = run.resolveConfig({})
      if (config.permissionMode !== 'default') throw new Error('Packed safe default missing')
      // Reading user settings would silently void the configured permission mode.
      if (JSON.stringify(config.settingSources) !== '["project"]') throw new Error('Packed settings isolation missing')
      const argv = run.geniusArgv(config, 'task')
      if (argv.includes('--dangerously-skip-permissions')) throw new Error('Packed argv must never bypass permissions')
      if (!argv.includes('json') || argv.includes('stream-json')) throw new Error('Packed output format changed')
      if (argv[argv.indexOf('--permission-mode') + 1] !== 'default') throw new Error('Packed permission flag missing')
    },
    // `Config` is the runtime shape (its volatile field is a reference), so a
    // resolved plain config is deliberately NOT assignable to it.
    consumer:
      "import { apply } from './lib/index.js'\nimport { geniusArgv, resolveConfig, startGeniusRun } from './lib/run.js'\nconst resolved = resolveConfig({})\nconst argv: string[] = geniusArgv(resolved, 'task')\nvoid argv; void apply; void startGeniusRun\n",
  },
  '@vuact/dsh-dev-kit': {
    sourceDir: 'development/dsh-dev-kit',
    entry: 'lib/index.js',
    assert(plugin) {
      if (typeof plugin.apply !== 'function' || plugin.name !== 'dev-kit')
        throw new Error('Packed Dev Kit registration missing')
    },
    consumer: "import { apply, name } from './lib/index.js'\nvoid apply; void name\n",
  },
}

/** Fresh extracted artifact with only explicitly linked external peers; no private protocol library. */
export async function verifyPacked(tarball) {
  const unpacked = await unpackCandidate(tarball)
  try {
    await checkPackage(unpacked.directory)
    const pkg = JSON.parse(await readFile(join(unpacked.directory, 'package.json'), 'utf8'))
    const check = CHECKS[pkg.name]
    if (check === undefined) throw new Error(`No packed checks for package: ${String(pkg.name)}`)
    const require = createRequire(new URL(`../packages/${check.sourceDir}/package.json`, import.meta.url))
    const modules = join(unpacked.directory, 'node_modules')
    const selectedDependencies = { ...pkg.peerDependencies, ...pkg.dependencies }
    if (check.clientConsumer) {
      // Type-only Client consumption uses the package's explicitly selected SDK inputs,
      // not private source aliases or implicit global type packages.
      for (const [name, range] of Object.entries(pkg.devDependencies ?? {})) {
        if (name.startsWith('@deepseek-ai/dsh-') || name === 'react' || name === 'react-dom')
          selectedDependencies[name] ??= range
      }
      const rootManifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      selectedDependencies['@types/react'] = rootManifest.devDependencies['@types/react']
    }
    for (const [name, range] of Object.entries(selectedDependencies)) {
      validateDependencyName(name)
      // Validate selected identity/version before using it as an external dependency.
      const manifest = require.resolve(`${name}/package.json`)
      validateSelectedPackage(name, range, JSON.parse(await readFile(manifest, 'utf8')))
      const target = await realpath(dirname(manifest))
      const destination = resolve(modules, name)
      const childPath = relative(modules, destination)
      if (!childPath || childPath === '..' || childPath.startsWith('..' + sep) || isAbsolute(childPath))
        throw new Error('Dependency destination leaves owned node_modules')
      await mkdir(dirname(destination), { recursive: true })
      await symlink(target, destination, 'dir')
    }
    const plugin = await import(pathToFileURL(join(unpacked.directory, check.entry)).href)
    const run =
      pkg.exports?.['./run'] !== undefined
        ? await import(pathToFileURL(join(unpacked.directory, 'lib/run.js')).href)
        : undefined
    await check.assert(plugin, run, unpacked.directory)
    if (pkg.exports?.['./client'] !== undefined) {
      const exported = pkg.exports['./client']
      const path = typeof exported === 'string' ? exported : exported.default
      const client = await readFile(join(unpacked.directory, path), 'utf8')
      if (!client.includes('__ModuleLoader__')) throw new Error('Packed client half is not a loadable module')
    }
    if (pkg.name === '@vuact/dsh-dev-kit') {
      const definitions = new Map()
      const window = {
        __ModuleLoader__: {
          load(definition) {
            if (
              !definition ||
              typeof definition.id !== 'string' ||
              typeof definition.factory !== 'function' ||
              definitions.has(definition.id)
            )
              throw new Error('Invalid packed browser factory')
            definitions.set(definition.id, definition)
          },
        },
      }
      for (const subpath of [
        './client',
        './terminal-client',
        './code-server-client',
        './session-docs-client',
        './outline-client',
        './agent-tree-client',
      ]) {
        const exported = pkg.exports[subpath]
        const file = typeof exported === 'string' ? exported : exported.default
        const source = await readFile(join(unpacked.directory, file), 'utf8')
        new Function('window', source)(window)
      }
      const requireClient = (name) => {
        if (name === 'react' || name === 'react/jsx-runtime') return rootRequire(name)
        // The vendored file tree is JSX and portals its row menu, so the packed
        // factory resolves both of these at load time.
        if (name === 'react/jsx-dev-runtime') return rootRequire('react/jsx-runtime')
        if (name === 'react-dom') return { createPortal: (node) => node }
        if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
        // The merged sidebar shell resolves localized view labels through the platform
        // slot helper; the packed check only needs the factory to load.
        if (name === '@deepseek-ai/dsh-client-ui-slots') return { resolveSlotLabel: (entry) => entry?.label ?? '' }
        throw new Error(`Unexpected packed factory import: ${name}`)
      }
      for (const [id, method] of [
        ['@vuact/dsh-dev-kit', 'apply'],
        ['@vuact/dsh-dev-kit/terminal-launcher', 'createLauncher'],
        ['@vuact/dsh-dev-kit/code-server', 'createLauncher'],
        ['@vuact/dsh-dev-kit/session-docs', 'createLauncher'],
      ]) {
        const definition = definitions.get(id)
        if (!definition || typeof definition.factory(requireClient)?.[method] !== 'function')
          throw new Error(`Packed browser contract missing: ${id}`)
      }
    }
    const consumers = [['consumer.mts', check.consumer]]
    if (check.clientConsumer) consumers.push(['client-consumer.mts', check.clientConsumer])
    for (const [filename, content] of consumers) {
      const consumer = join(unpacked.directory, filename)
      await writeFile(consumer, content)
      runChecked(
        process.execPath,
        [
          join(dirname(rootRequire.resolve('typescript/package.json')), 'bin/tsc'),
          '--ignoreConfig',
          '--noEmit',
          '--strict',
          '--skipLibCheck',
          '--module',
          'NodeNext',
          '--moduleResolution',
          'NodeNext',
          '--target',
          'ES2023',
          '--lib',
          'ES2024,DOM,DOM.Iterable',
          consumer,
        ],
        { cwd: unpacked.directory },
      )
    }
    console.log(
      `Fresh packed ${pkg.name}: contents + runtime import + TypeScript consumer: PASS (existing qualified peers; not a fresh registry install)`,
    )
  } finally {
    await unpacked.dispose()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Usage: verify-packed <tarball>')
  await verifyPacked(process.argv[2])
}
