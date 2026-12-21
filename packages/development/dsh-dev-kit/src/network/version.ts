import { readFileSync } from 'node:fs'

function readPluginVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown
    }
    return typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version.trim() : 'unknown'
  } catch {
    return 'unknown'
  }
}

export const NETWORK_PLUGIN_VERSION = readPluginVersion()
