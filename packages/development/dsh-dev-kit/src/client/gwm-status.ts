/** Sanitized read-only GWM status shown in the settings row. */
export interface GwmStatusView {
  builtinAvailable: boolean
  builtinVersion: string | undefined
  globalAvailable: boolean
  globalVersion: string | undefined
  source: 'builtin' | 'global'
  pathInjected: boolean
}

export type GwmStatusKey =
  | 'gwmStatusBuiltin'
  | 'gwmStatusGlobal'
  | 'gwmStatusActive'
  | 'gwmStatusPath'
  | 'gwmStatusInjected'
  | 'gwmStatusNotInjected'
  | 'gwmStatusMissing'
  | 'gwmBuiltin'
  | 'gwmGlobal'

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function section(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/** Parse the Host status defensively; unknown shapes render as unavailable, never as success. */
export function gwmStatusView(body: unknown): GwmStatusView | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = body as Record<string, unknown>
  if (value.schemaVersion !== 1) return undefined
  const builtin = section(value.builtin)
  const global = section(value.global)
  return {
    builtinAvailable: builtin.available === true,
    builtinVersion: text(builtin.version),
    globalAvailable: global.available === true,
    globalVersion: text(global.version),
    source: value.source === 'global' ? 'global' : 'builtin',
    pathInjected: value.pathInjected === true,
  }
}

/** Compose the read-only status line; a version is only shown when the probe proved it. */
export function gwmStatusText(view: GwmStatusView, t: (key: GwmStatusKey) => string): string {
  const version = (available: boolean, value: string | undefined) =>
    available ? (value ?? '?') : t('gwmStatusMissing')
  return [
    `${t('gwmStatusBuiltin')} ${version(view.builtinAvailable, view.builtinVersion)}`,
    `${t('gwmStatusGlobal')} ${version(view.globalAvailable, view.globalVersion)}`,
    `${t('gwmStatusActive')} ${t(view.source === 'global' ? 'gwmGlobal' : 'gwmBuiltin')}`,
    `${t('gwmStatusPath')} ${t(view.pathInjected ? 'gwmStatusInjected' : 'gwmStatusNotInjected')}`,
  ].join(' · ')
}
