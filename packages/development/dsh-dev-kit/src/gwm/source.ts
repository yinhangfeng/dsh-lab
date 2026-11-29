import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'

/** Packaged gwm resolved from this plugin's own dependency tree. */
export interface BuiltinGwm {
  available: boolean
  version?: string | undefined
  /** Absolute path to `dist/cli.js`. */
  cli?: string | undefined
  /** Absolute path to the shipped `skill/` directory. */
  skillDir?: string | undefined
  reason?: 'package-missing' | 'cli-missing' | 'skill-missing'
}

/**
 * Resolve the gwm package that this plugin depends on. No PATH lookup and no
 * global installation is consulted: an unresolvable package makes the built-in
 * source unavailable instead of silently falling back to another copy.
 */
export interface ResolveBuiltinOptions {
  /** Module whose dependency tree is searched; defaults to this plugin. */
  requireFrom?: string | URL
  /** Test seam replacing Node's resolver. */
  resolve?: (specifier: string) => string
}

export function resolveBuiltinGwm(options: ResolveBuiltinOptions = {}): BuiltinGwm {
  try {
    const resolve = options.resolve ?? createRequire(options.requireFrom ?? import.meta.url).resolve
    const manifestPath = resolve('@vuact/gwm/package.json')
    const directory = dirname(manifestPath)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    const cli = join(directory, 'dist', 'cli.js')
    const skillDir = join(directory, 'skill')
    if (!existsSync(cli)) return { available: false, reason: 'cli-missing' }
    if (!existsSync(join(skillDir, 'SKILL.md'))) return { available: false, reason: 'skill-missing' }
    return {
      available: true,
      version: typeof manifest.version === 'string' ? manifest.version : undefined,
      cli,
      skillDir,
    }
  } catch {
    return { available: false, reason: 'package-missing' }
  }
}

/**
 * First executable `gwm` on PATH, skipping Dev Kit's own shim directory so the
 * built-in copy is never reported as the global one.
 */
export function findGwmOnPath(pathValue: string | undefined, excluded: readonly string[]): string | undefined {
  if (!pathValue) return undefined
  const skip = new Set(excluded.filter((entry) => entry !== ''))
  for (const entry of pathValue.split(delimiter)) {
    if (entry === '' || skip.has(entry)) continue
    const candidate = join(entry, 'gwm')
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Missing or not executable: keep looking.
    }
  }
  return undefined
}
