import { readFile, readdir } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, join, resolve } from 'node:path'
import type { UserConfig } from 'tsdown'
import { cssModules } from './css-modules.ts'

interface BundleManifest {
  name: string
  version: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

/**
 * Identifier the Host and Client bundles read their own version from.
 *
 * A release rewrites `package.json` only, so a hand-written cache-buster or runtime manifest
 * read (which fails once the Host entry is bundled one level below the package root) drifts
 * from the published version. Injecting the manifest value keeps both halves in step.
 */
export const PACKAGE_VERSION_DEFINE = '__DSH_PACKAGE_VERSION__'

export interface ClientEntry {
  /** Typed browser entry relative to the package root. */
  source: string
  /** Module-table ID, including the feature suffix for independent lazy entries. */
  id: string
  /** Artifact relative to lib/. */
  file: string
}

/**
 * A release build ships the smallest artifact; every other build stays debuggable.
 *
 * Release: browser bundles minified, and no source maps at all — a published tarball is
 * downloaded and installed, and its maps are the largest part of it while nothing reads
 * them unless a browser devtools or a manual reverse lookup asks. The shipped `src/`
 * stays, so the code is still readable after install.
 *
 * Everything else — a local build, and the build CI runs its gates and tests against —
 * keeps readable bundles with maps, so a stack trace, a diff and a bundle inspection
 * still show real names. Host bundles are never minified: they run in Node and never
 * reach a browser.
 */
const RELEASE_ENV = 'DSH_LAB_RELEASE'

const releaseBuild = (): boolean => process.env[RELEASE_ENV] === '1'

const PLATFORM_EXTERNALS = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
])

/**
 * Own build preset, following official DSH and better-sidebar's CJS closure-factory contract.
 * TypeScript emits declarations separately; tsdown must not clean them or share Node chunks
 * with browser factories. Services/React keep their Host-supplied runtime identities.
 */
export async function pluginBundles(packageDir: string, clients: readonly ClientEntry[] = []): Promise<UserConfig[]> {
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')) as BundleManifest
  const production = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]
  const isProduction = (id: string): boolean => production.some((name) => id === name || id.startsWith(`${name}/`))
  const files = await readdir(join(packageDir, 'src'))
  const hostEntries = files.filter((file) => file === 'index.ts' || file === 'run.ts')
  const nodeBase: UserConfig = {
    cwd: packageDir,
    outDir: 'lib',
    format: 'esm',
    platform: 'node',
    target: 'node24',
    fixedExtension: false,
    clean: false,
    dts: false,
    sourcemap: !releaseBuild(),
    define: { [PACKAGE_VERSION_DEFINE]: JSON.stringify(manifest.version) },
    deps: { neverBundle: isProduction, alwaysBundle: (id) => !isBuiltin(id) && !isProduction(id) },
    outputOptions: { codeSplitting: false },
  }
  // Each bundled entry gets its own invocation: one published index/run file, no hidden chunks.
  const hosts: UserConfig[] =
    manifest.name === '@vuact/dsh-preset-manager'
      ? [
          {
            ...nodeBase,
            entry: files.filter((file) => file.endsWith('.ts')).map((file) => `src/${file}`),
            unbundle: true,
            outputOptions: {},
          },
        ]
      : hostEntries.map((file) => ({ ...nodeBase, entry: { [basename(file, '.ts')]: `src/${file}` } }))
  return [
    ...hosts,
    ...clients.map(({ source, id, file }): UserConfig => ({
      cwd: packageDir,
      entry: { client: source },
      outDir: 'lib',
      format: 'cjs',
      platform: 'browser',
      target: 'es2023',
      fixedExtension: false,
      clean: false,
      dts: false,
      sourcemap: !releaseBuild(),
      minify: releaseBuild(),
      deps: {
        neverBundle: (specifier) => PLATFORM_EXTERNALS.has(specifier),
        alwaysBundle: (specifier) => !PLATFORM_EXTERNALS.has(specifier),
      },
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        [PACKAGE_VERSION_DEFINE]: JSON.stringify(manifest.version),
      },
      inputOptions: { resolve: { conditionNames: ['browser', 'import', 'default'] } },
      plugins: [
        cssModules(id),
        {
          name: 'dsh-lab-client-purity',
          resolveId(specifier) {
            if (isBuiltin(specifier)) throw new Error(`Client bundle ${id} imports Node builtin ${specifier}`)
            if (specifier.startsWith('@deepseek-ai/') && !PLATFORM_EXTERNALS.has(specifier)) {
              throw new Error(
                `Client bundle ${id} imports undeclared shared runtime ${specifier}; use type-only imports and injected services`,
              )
            }
            return null
          },
        },
      ],
      outputOptions: {
        entryFileNames: file,
        codeSplitting: false,
        banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {`,
        intro: 'var module = { exports: {} }; var exports = module.exports;',
        footer: 'return module.exports; } });',
      },
    })),
  ]
}
