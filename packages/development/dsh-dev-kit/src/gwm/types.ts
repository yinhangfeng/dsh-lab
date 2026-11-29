/** Owner-only read route for the Dev Kit GWM settings group. */
export const GWM_ROUTE = '/dev-kit/api/gwm'
export const GWM_SCHEMA_VERSION = 1

export interface GwmStatus {
  schemaVersion: 1
  enabled: boolean
  source: 'builtin' | 'global'
  /** Whether this Host process currently has the built-in shim directory on PATH. */
  pathInjected: boolean
  builtin: {
    available: boolean
    version?: string | undefined
    cli?: string | undefined
    reason?: string | undefined
  }
  global: {
    available: boolean
    version?: string | undefined
    path?: string | undefined
    reason?: string | undefined
  }
  /** Stable reason codes for fallbacks; never user data or credentials. */
  notes: string[]
}
