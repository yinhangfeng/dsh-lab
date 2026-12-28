import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/**
 * Which generation of the Host's own preset composition a compiled preset must mirror.
 *
 * DSH 0.4 removed the workflow engine: the two `dsh-workflow*` plugins stopped publishing after
 * `0.3.0-rc.5`, the `delegation` group lost its workflow children, and `dsh-progress-updates`
 * joined the standard preset. A row list that admits one generation cannot mount on the other,
 * so the compiler asks the running Host instead of pinning one shape.
 */
export type HostGeneration = '0.3' | '0.4'

/** Package whose version tracks the Host release line and is present on every supported Host. */
const HOST_ANCHOR_PACKAGE = '@deepseek-ai/dsh-agent-preset-registry'

/** Package that exists only while the removed workflow engine still ships. */
const RETIRED_WORKFLOW_PACKAGE = '@deepseek-ai/dsh-workflow-ptc'

interface PackageMeta {
  version?: string
}

interface PackageLookup {
  packageOf?(specifier: string, parentURL?: string): PackageMeta | undefined
}

/**
 * Installed version of `name` as the Host sees it, or undefined when this Host cannot tell.
 *
 * `pluginPackages` knows the whole installation and profile scope, so it answers without relying
 * on where this plugin happens to live. The createRequire fallback reads the package manifest
 * directly; it works because the Host installs a runtime resolution layer for profile plugins.
 */
function installedVersion(ctx: Context, name: string): string | undefined {
  try {
    const packages = ctx.get('pluginPackages') as PackageLookup | undefined
    const version = packages?.packageOf?.(name, ctx.baseUrl)?.version
    if (typeof version === 'string' && version !== '') return version
  } catch {
    // A Host without the service, or one that rejects the parent URL, falls through to disk.
  }
  try {
    const resolve = createRequire(ctx.baseUrl ?? import.meta.url)
    let directory = dirname(resolve.resolve(name))
    for (let depth = 0; depth < 8; depth += 1) {
      const manifest = join(directory, 'package.json')
      if (existsSync(manifest)) {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string }
        if (parsed.name === name && typeof parsed.version === 'string' && parsed.version !== '') return parsed.version
      }
      const parent = dirname(directory)
      if (parent === directory) return undefined
      directory = parent
    }
  } catch {
    return undefined
  }
  return undefined
}

function locatable(ctx: Context, name: string): boolean {
  try {
    createRequire(ctx.baseUrl ?? import.meta.url).resolve(name)
    return true
  } catch {
    return false
  }
}

/**
 * Generation a Host release belongs to.
 *
 * Only the major/minor pair decides: the removal happened at `0.4.0-alpha.1`, and every later
 * line keeps the 0.4 composition until someone publishes a different one.
 */
export function generationOfVersion(version: string): HostGeneration | undefined {
  const match = /^(\d+)\.(\d+)\./u.exec(version)
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return undefined
  return major === 0 && minor < 4 ? '0.3' : '0.4'
}

/**
 * The generation this Host's standard preset follows.
 *
 * The version is authoritative. When the Host cannot report one, the presence of the retired
 * workflow engine is the decisive fact: if it still resolves, the Host predates the removal.
 */
export function hostGeneration(ctx: Context): HostGeneration {
  const version = installedVersion(ctx, HOST_ANCHOR_PACKAGE)
  const known = version === undefined ? undefined : generationOfVersion(version)
  if (known) return known
  return locatable(ctx, RETIRED_WORKFLOW_PACKAGE) ? '0.3' : '0.4'
}
