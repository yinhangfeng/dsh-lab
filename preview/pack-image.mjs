#!/usr/bin/env node
/**
 * Pack a Worker-preview VFS image that carries Dev Kit.
 *
 * The harness ships a browser host (`apps/web` + the webworker runtime) whose
 * image is a static tar of the Node tree. Dev Kit is a Node plugin, so it needs
 * four adaptations that all live here — the package itself is untouched:
 *
 * 1. `node:dgram` / `node:v8` / `node:net` / `node:crypto` imports are rewritten to local shims
 *    (`preview/shims`), because the Worker has no UDP stack, no `v8` codec, a
 *    `net` stub without `BlockList`, and no Node asymmetric key APIs. Without
 *    these the plugin row fails to import or the node-network module cannot
 *    mount its local identity in the browser host.
 * 2. Its weak dependencies leave the staged manifest: `@vuact/gwm` is resolved
 *    through `createRequire().resolve()` inside a `try/catch` (missing only
 *    hides the bundled gwm skill), and `@deepseek-ai/dsh-exec-host` is an
 *    optional peer. The packer walks declarations, not call sites, so both
 *    would otherwise be pulled in as hard requirements.
 * 3. The home patch disables the stock `ui-sidebar`, whose `sidebar.panellist`
 *    seat Dev Kit's own shell claims, and inserts Dev Kit under the entry id
 *    `dev-kit` — the Host settings namespace the client's config form reads.
 * 4. After packing, `preview/adapt-image.mjs` bridges the browser preview's
 *    fetch/auth/HTTP seams and Worker `Buffer` gaps so Dev Kit's client routes
 *    and default-on showcase modules work on a static Pages deployment.
 *
 * Usage: node preview/pack-image.mjs --harness <harness-root> [--out <dir>]
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stampDemoFixture } from './fixtures/demo-data.mjs'
import { adaptRuntimeImage } from './adapt-image.mjs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')

/** Shell-served libraries: the page/harness provides them, so the staged manifest must not claim its own copies. */
const PAGE_LIBRARY = /^(react$|react-dom$|@deepseek-ai\/dsh-client-ui-primitives$|@deepseek-ai\/dsh-client-ui-slots$)/

/** Weak dependencies: absent at runtime is a documented degraded mode, not a failed boot. */
const WEAK_DEPENDENCIES = ['@vuact/gwm']
const WEAK_PEERS = ['@deepseek-ai/dsh-exec-host']

/** Builtin imports the Worker cannot serve, and the shim that stands in for each. */
const BUILTIN_SHIMS = {
  'node:crypto': 'shims-crypto.js',
  'node:dgram': 'shims-dgram.js',
  'node:v8': 'shims-v8.js',
  'node:net': 'shims-net.js',
}

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  if (index === -1) {
    if (fallback === undefined) throw new Error(`pack-image: --${name} is required`)
    return fallback
  }
  const value = argv[index + 1]
  if (value === undefined) throw new Error(`pack-image: --${name} needs a value`)
  return value
}

const harness = resolve(flag('harness'))
const pluginDir = resolve(flag('plugin', join(repo, 'packages/development/dsh-dev-kit')))
const outDir = resolve(flag('out', join(harness, 'apps/web/dist/preview')))
// The profile entry id is also the Host settings namespace; the client reads
// `configForms.get('dev-kit')`, so an id like `dsh-dev-kit` leaves its settings
// page permanently in the unavailable/read-only state.
const pluginId = 'dev-kit'
const packageName = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).name

const packer = await import(pathToFileURL(join(harness, 'packages/experimental/webworker-packer/lib/index.js')).href)
const runtime = await import(pathToFileURL(join(harness, 'packages/experimental/webworker-runtime/lib/index.js')).href)

/**
 * The stock home patch, read from the packer sources: the built `lib` does not
 * export `platformHomePatch`, and Node 24 strips the types on import.
 */
const homePatchOf = async () => {
  try {
    const repository = await import(
      pathToFileURL(join(harness, 'packages/experimental/webworker-packer/src/repository.ts')).href
    )
    return repository.platformHomePatch(harness, 'web')
  } catch {
    // Fallback for runtimes without type stripping: the one row the web profile carries.
    return [
      {
        id: 'session-persistence-jsonl',
        config: { root: { __jsExpr: "dshHomePath('sessions')" }, compression: 'none' },
      },
    ]
  }
}

/** Resolve a package directory even when its `exports` hides `./package.json`. */
const resolveDir = (require, name) => {
  try {
    return dirname(require.resolve(`${name}/package.json`))
  } catch {}
  let file
  try {
    file = require.resolve(name)
  } catch {
    return undefined
  }
  for (let dir = dirname(file); dir !== '/' && dir !== ''; dir = dirname(dir)) {
    try {
      if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === name) return dir
    } catch {}
  }
  return undefined
}

rmSync(join('/tmp', 'dsh-preview-stage'), { recursive: true, force: true })
const staging = join('/tmp', 'dsh-preview-stage', pluginId)
cpSync(pluginDir, staging, {
  recursive: true,
  dereference: true,
  filter: (path) => !path.startsWith(`${pluginDir}/node_modules`),
})

const manifestPath = join(staging, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
// The image has no plugin manager, so an engines range can only refuse boot.
// Pinning a range here also pins the harness: the image is built from whatever
// `HARNESS_REF` names, and the staged manifest has to stay loadable across that.
if (manifest.engines?.dsh !== undefined) delete manifest.engines.dsh
for (const name of WEAK_DEPENDENCIES) delete manifest.dependencies?.[name]
for (const name of WEAK_PEERS) delete manifest.peerDependencies?.[name]
for (const name of Object.keys(manifest.peerDependencies ?? {})) {
  if (PAGE_LIBRARY.test(name)) delete manifest.peerDependencies[name]
}
for (const name of Object.keys(manifest.dependencies ?? {})) {
  if (PAGE_LIBRARY.test(name)) delete manifest.dependencies[name]
}

const entryPath = join(staging, 'lib/index.js')
let entrySource = readFileSync(entryPath, 'utf8')
for (const [specifier, file] of Object.entries(BUILTIN_SHIMS)) {
  if (!entrySource.includes(`from "${specifier}"`)) continue
  cpSync(join(here, 'shims', file.replace('shims-', '')), join(staging, 'lib', file))
  if (Array.isArray(manifest.files)) manifest.files.push(`lib/${file}`)
  entrySource = entrySource.replaceAll(`from "${specifier}"`, `from "./${file}"`)
}
writeFileSync(entryPath, entrySource)
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

const workspaces = packer.indexWorkspacePackages(harness)
workspaces.set(packageName, staging)

// Every other declared dependency resolves from the harness tree or the
// plugin's own install; anything left is a page library and gets a stub so the
// sweep sees a loadable, empty module instead of a missing file.
const stubbed = []
const require = createRequire(join(pluginDir, 'package.json'))
const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})])
const baseRoster = new Set(packer.profileRoster(harness, 'web').roster)
for (const name of declared) {
  if (baseRoster.has(name) || workspaces.has(name) || name === 'ws') continue
  const real = PAGE_LIBRARY.test(name) ? undefined : resolveDir(require, name)
  if (real !== undefined) {
    workspaces.set(name, real)
    continue
  }
  const stub = join('/tmp', 'dsh-preview-stage', 'stubs', name.replace('/', '__'))
  mkdirSync(stub, { recursive: true })
  writeFileSync(
    join(stub, 'package.json'),
    `${JSON.stringify(
      {
        name,
        version: '0.0.0-preview-stub',
        main: 'index.js',
        exports: { '.': './index.js', './package.json': './package.json' },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(join(stub, 'index.js'), 'module.exports = {}\n')
  workspaces.set(name, stub)
  stubbed.push(name)
}

const homePatch = [
  ...(await homePatchOf()),
  { id: 'ui-sidebar', disabled: true },
  {
    insert: [
      {
        id: pluginId,
        name: packageName,
        config: {
          // The public demo ships with the two showcase modules on: categories
          // have fixture data, and the network UI is visible even though the
          // Worker has no real peers to connect to.
          sessionOrganization: true,
          network: { enabled: true, displayName: '预览节点' },
        },
      },
    ],
  },
]

const result = packer.packVfsImage({
  profile: 'web',
  roster: [...packer.profileRoster(harness, 'web').roster, packageName],
  installation: packer.installationManifest(harness),
  workspaces,
  resolveFrom: harness,
  configTrees: packer.configTrees(harness),
  homePatch,
})

if (result.missing.length > 0) {
  throw new Error(
    `pack-image: ${String(result.missing.length)} dependencies did not resolve:\n  ${result.missing.join('\n  ')}`,
  )
}

// Preview-only runtime seams are patched on the packed (lowered) image entries,
// then the tar is recompressed with the same header convention the packer uses.
adaptRuntimeImage(result.files, { packageName })
const image = gzipSync(runtime.packTar(result.files), { level: 9 })
image[9] = 255

mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'vfs-image.tar.gz'), image)
for (const archive of result.lazyArchives) {
  mkdirSync(dirname(join(outDir, archive.name)), { recursive: true })
  writeFileSync(join(outDir, archive.name), archive.image)
}

// The demo overlay is generated, not harvested: everything the public page
// shows is synthetic (see preview/fixtures/demo-data.mjs).
const demoFixture = (() => {
  const trees = stampDemoFixture(join('/tmp', 'dsh-preview-demo-fixture'))
  const packed = packer.packPreviewFixture([
    { mount: 'home', directory: trees.home },
    { mount: 'workspace', directory: trees.workspace },
  ])
  const file = 'fixtures/dsh-lab-demo.tar.gz'
  mkdirSync(dirname(join(outDir, file)), { recursive: true })
  writeFileSync(join(outDir, file), packed.image)
  return {
    id: 'dsh-lab-demo',
    label: 'Dev Kit 演示',
    description:
      '三个演示仓库、七个会话，按工作区内的模块/子项目归类（结算页、折扣引擎、事件消费、发布脚本等）；节点网络默认开启（离线演示），终端在预览里不可用。',
    overlays: [file],
  }
})()

const fixtures = [
  demoFixture,
  ...packer.previewFixtures(harness).map((fixture) => {
    const packed = packer.packPreviewFixture(fixture.trees)
    const file = `fixtures/${fixture.id}.tar.gz`
    mkdirSync(dirname(join(outDir, file)), { recursive: true })
    writeFileSync(join(outDir, file), packed.image)
    return { id: fixture.id, label: fixture.label, description: fixture.description, overlays: [file] }
  }),
]
writeFileSync(
  join(outDir, runtime.PREVIEW_FIXTURE_MANIFEST_FILE),
  `${JSON.stringify(
    { version: runtime.PREVIEW_FIXTURE_MANIFEST_VERSION, defaultFixture: fixtures[0]?.id ?? null, fixtures },
    null,
    2,
  )}\n`,
)

process.stdout.write(
  [
    `vfs image   ${join(outDir, 'vfs-image.tar.gz')}`,
    `  size        ${(image.byteLength / 1024 / 1024).toFixed(2)} MB compressed`,
    `  plugin      ${String(result.packages.get(packageName))} files`,
    `  lazy        ${String(result.lazyArchives.length)} archive(s)`,
    `  stubbed     ${stubbed.length === 0 ? '(none)' : stubbed.join(', ')}`,
    `  fixtures    ${fixtures.map((fixture) => fixture.id).join(', ')}`,
    '',
  ].join('\n'),
)
