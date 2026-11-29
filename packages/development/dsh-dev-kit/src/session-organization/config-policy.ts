/** Pure auxiliary policy shared by Host configuration and browser Settings; no Host runtime imports. */
import type { OrganizationExecutionConfig } from './types.js'

/** One vocabulary for the Config schema and the auxiliary Settings selector. */
export const SESSION_ORGANIZATION_MODEL_ROUTES = Object.freeze(['session', 'explicit'] as const)
export type SessionOrganizationModelRoute = (typeof SESSION_ORGANIZATION_MODEL_ROUTES)[number]
export const SESSION_ORGANIZATION_MODEL_LIMITS = Object.freeze({
  // Per-request audit and batch admission share a 32 KiB hard cap; batch TOTAL is separate.
  maxInputBytes: Object.freeze({ min: 4 * 1024, max: 32 * 1024, default: 32 * 1024 }),
  maxOutputBytes: Object.freeze({ min: 1024, max: 32 * 1024, default: 8 * 1024 }),
  maxOutputTokens: Object.freeze({ min: 64, max: 4096, default: 512 }),
  timeoutMs: Object.freeze({ min: 1000, max: 120_000, default: 20_000 }),
  titleMaxLength: Object.freeze({ min: 8, max: 128, default: 48 }),
})
export const SESSION_ORGANIZATION_MODEL_ID_MAX_LENGTH = 256

/** Auxiliary calls only; this never changes the Agent's primary model selection. */
export interface SessionOrganizationModelConfig {
  route: SessionOrganizationModelRoute
  provider?: string
  model?: string
  maxInputBytes: number
  maxOutputBytes: number
  maxOutputTokens: number
  timeoutMs: number
  /** Native title length, measured in Unicode code points. */
  titleMaxLength?: number
}

/** Same exact identity tolerance as execution.resolveOrganizationRoute; no aliasing or trimming. */
export function validSessionOrganizationModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= SESSION_ORGANIZATION_MODEL_ID_MAX_LENGTH &&
    !value.includes('\0')
  )
}

/** Flat call policy consumed by both the coordinator and the batch runner. */
export interface ResolvedSessionOrganizationModelPolicy extends OrganizationExecutionConfig {
  readonly titleMaxLength: number
}
export class SessionOrganizationModelConfigError extends Error {
  readonly code = 'invalid-input'
  constructor() {
    super('organization-config:invalid-input')
  }
}

/** Read one current reference, without comparing the reference object to a scalar. */
function current(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function')
    return (value as { get: () => unknown }).get()
  return value
}
function invalid(): never {
  throw new SessionOrganizationModelConfigError()
}

/**
 * Capture one immutable generation. Missing fields receive documented defaults;
 * malformed present fields fail closed, never silently inherit a global route.
 * Session mode does not even read dormant explicit fields. With no overrides the
 * executor must use that target Session's own logged main route, or reject no-route.
 */
export function resolveSessionOrganizationModelPolicy(value: unknown): ResolvedSessionOrganizationModelPolicy {
  const row = current(value)
  if (row !== undefined && (row === null || typeof row !== 'object' || Array.isArray(row))) invalid()
  const source = (row ?? {}) as Record<string, unknown>
  const savedRoute = current(source.route)
  const route = savedRoute === undefined ? 'session' : savedRoute
  if (!(SESSION_ORGANIZATION_MODEL_ROUTES as readonly unknown[]).includes(route)) invalid()
  const numeric = (key: keyof typeof SESSION_ORGANIZATION_MODEL_LIMITS): number => {
    const limit = SESSION_ORGANIZATION_MODEL_LIMITS[key]
    const resolved = current(source[key])
    if (resolved === undefined) return limit.default
    if (!Number.isSafeInteger(resolved) || Number(resolved) < limit.min || Number(resolved) > limit.max) invalid()
    return resolved as number
  }
  const policy = {
    maxInputBytes: numeric('maxInputBytes'),
    maxOutputBytes: numeric('maxOutputBytes'),
    maxOutputTokens: numeric('maxOutputTokens'),
    timeoutMs: numeric('timeoutMs'),
    titleMaxLength: numeric('titleMaxLength'),
  }
  if (route === 'session') return Object.freeze(policy)
  const provider = current(source.provider),
    model = current(source.model)
  if (!validSessionOrganizationModelId(provider) || !validSessionOrganizationModelId(model)) invalid()
  return Object.freeze({ ...policy, provider, model })
}
