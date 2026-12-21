import { readFileSync } from 'node:fs'

declare const __DSH_PACKAGE_VERSION__: string | undefined

function readPluginVersion(): string {
  if (typeof __DSH_PACKAGE_VERSION__ === 'string' && __DSH_PACKAGE_VERSION__.trim() !== '') {
    return __DSH_PACKAGE_VERSION__.trim()
  }
  for (const relative of ['../../package.json', '../package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')) as {
        version?: unknown
      }
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') return parsed.version.trim()
    } catch {
      // Try the next layout; bundled entries sit one directory below the manifest.
    }
  }
  return 'unknown'
}

export const NETWORK_PLUGIN_VERSION = readPluginVersion()
