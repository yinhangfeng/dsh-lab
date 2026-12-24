import { readFileSync } from 'node:fs'

declare const __DSH_PACKAGE_VERSION__: string | undefined

/** Injected build value, or undefined when the module runs unbundled. */
function buildVersion(): string | undefined {
  return typeof __DSH_PACKAGE_VERSION__ === 'string' ? __DSH_PACKAGE_VERSION__ : undefined
}

/**
 * Resolve the plugin version: the bundled define wins, otherwise the nearest manifest.
 * Both the define and the reader are injectable so every fallback stays testable.
 */
export function readPluginVersion(
  define: string | null = buildVersion() ?? null,
  readText: (relative: string) => string = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8'),
): string {
  if (typeof define === 'string' && define.trim() !== '') return define.trim()
  for (const relative of ['../../package.json', '../package.json']) {
    try {
      const parsed = JSON.parse(readText(relative)) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') return parsed.version.trim()
    } catch {
      // Try the next layout; bundled entries sit one directory below the manifest.
    }
  }
  return 'unknown'
}

export const NETWORK_PLUGIN_VERSION = readPluginVersion()
