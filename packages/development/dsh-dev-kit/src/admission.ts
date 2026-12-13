/**
 * Request admission for DevKit's own Host routes.
 *
 * DSH owns authentication: a request either carries a valid credential or it does not.
 * These routes only need that one answer — "may this caller reach DevKit?" — so they ask
 * the Host's connection service and refuse anything it does not admit. They deliberately
 * do not distinguish principal kinds: every principal the Host can currently mint is the
 * owner, and the plugin's own UI is only ever loaded into that owner's browser.
 *
 * Two shapes have to work with one implementation:
 *
 * - A real Host resolves services through a proxy that refuses a nested dependency the
 *   caller did not declare, so `connection.admit()` throws unless it is called from a
 *   fiber that injected `connection.authentication`. That is what the child fiber below
 *   is for; better-sidebar solves the same problem the same way.
 * - The Host verifier substitutes its own flat `connection` with no nested service, and
 *   minimal test Contexts have no `inject` at all. The direct call is their only path, so
 *   it stays as the fallback.
 */
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** Minimal admission surface the routes need; matches `HostConnectionHandle['admit']`. */
export interface RequestAdmission {
  admit(request: IncomingMessage): { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }
}

/**
 * Whether the Host admitted the request.
 *
 * Positive evidence only: an admitted verdict carries the peer it admitted. A refusal carries
 * `rejection`. Anything else — `undefined` from a void-returning future Host, a renamed field, a
 * thrown-and-swallowed error — is *not* admission, so an unrecognized shape fails closed.
 */
function admitted(verdict: unknown): boolean {
  return verdict !== null && typeof verdict === 'object' && 'peer' in verdict
}

/**
 * Carry the Host's own refusal status through.
 *
 * The Host distinguishes 401 (not authenticated), 403 (untrusted origin) and 503 (authenticator
 * unavailable); flattening them all to 401 would make an unavailable service indistinguishable
 * from a signed-out caller. Anything unrecognized becomes 401 — the safe default.
 */
function refusalOf(verdict: object): { readonly rejection: 401 | 403 | 503 } {
  const rejection = (verdict as { rejection?: unknown }).rejection
  return { rejection: rejection === 403 || rejection === 503 ? rejection : 401 }
}

const ADMITTED = Object.freeze({ peer: Object.freeze({ principal: Object.freeze({ kind: 'owner' }) }) })
const UNAVAILABLE = Object.freeze({ rejection: 503 as const })

/** Per-Context admission, so every route of one plugin shares one injected fiber. */
const byContext = new WeakMap<Context, RequestAdmission>()

/**
 * Resolve the admission surface for one plugin Context.
 * @param ctx - the plugin's Host Context.
 * @returns an object exposing the same `admit` contract the routes already consume.
 */
export function admissionFor(ctx: Context): RequestAdmission {
  const cached = byContext.get(ctx)
  if (cached !== undefined) return cached

  let throughProvider: ((request: IncomingMessage) => unknown) | undefined
  // A real Host only allows the call from a fiber that declared this dependency. A minimal
  // Context (some tests) has no `inject`, and then the direct call below is the only path.
  const inject = (ctx as unknown as { inject?: (deps: string[], fn: (scope: Context) => void) => void }).inject
  inject?.call(ctx, ['connection.authentication'], (providerCtx) => {
    const connection = (providerCtx as unknown as { connection?: { admit?: (request: unknown) => unknown } }).connection
    const call = connection?.admit
    if (typeof call !== 'function') return
    throughProvider = (request) => call.call(connection, request)
  })

  const admission: RequestAdmission = {
    admit(request: IncomingMessage) {
      // Both paths share one try/catch: a substituted service (the verifier), a minimal Context,
      // and an injected provider all fail the same way — refusal, never an open door.
      let verdict: unknown
      try {
        if (throughProvider !== undefined) verdict = throughProvider(request)
        else {
          const connection = (ctx as unknown as { connection?: { admit?: (request: unknown) => unknown } }).connection
          const call = connection?.admit
          if (typeof call !== 'function') return UNAVAILABLE
          verdict = call.call(connection, request)
        }
      } catch {
        return UNAVAILABLE
      }
      // A verdict the Host did not shape as we expect is a refusal, not an admission.
      if (verdict === undefined || verdict === null) return UNAVAILABLE
      return admitted(verdict) ? ADMITTED : refusalOf(verdict)
    },
  }
  byContext.set(ctx, admission)
  return admission
}
