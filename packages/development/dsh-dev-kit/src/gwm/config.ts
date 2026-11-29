import z from '@deepseek-ai/schemastery'

/** Where Dev Kit takes the gwm CLI from. */
export type GwmSource = 'builtin' | 'global'

/** Public configuration row; the Host normalizes it before use. */
export interface GwmConfig {
  /** Master switch for the built-in CLI, PATH shim and skill. */
  enabled: boolean
  /** `builtin` uses the packaged `@vuact/gwm`; `global` uses an installed CLI. */
  source: string
  /** Optional absolute path to a global gwm; empty means look it up on PATH. */
  globalExecutable: string
}

export const GwmConfigSchema: z<GwmConfig> = z.object({
  enabled: z.boolean().default(true),
  source: z.string().default('builtin'),
  globalExecutable: z.string().default(''),
})

/** Configuration the module actually acts on, plus displayable reasons for fallbacks. */
export interface NormalizedGwmConfig {
  enabled: boolean
  source: GwmSource
  globalExecutable: string
  notes: GwmConfigNote[]
}

/** Stable reason codes; the client renders its own localized text. */
export type GwmConfigNote = 'source-invalid' | 'executable-not-absolute'

export function normalizeGwmConfig(config: GwmConfig | undefined): NormalizedGwmConfig {
  const notes: GwmConfigNote[] = []
  const rawSource = config?.source
  const source = rawSource === 'global' ? 'global' : 'builtin'
  // A missing row means "default", not an invalid choice; only a real unknown value is reported.
  if (rawSource !== undefined && rawSource !== 'builtin' && rawSource !== 'global') notes.push('source-invalid')
  const rawExecutable = typeof config?.globalExecutable === 'string' ? config.globalExecutable.trim() : ''
  const absolute = rawExecutable.startsWith('/')
  if (rawExecutable !== '' && !absolute) notes.push('executable-not-absolute')
  return {
    enabled: config?.enabled !== false,
    source,
    globalExecutable: absolute ? rawExecutable : '',
    notes,
  }
}
