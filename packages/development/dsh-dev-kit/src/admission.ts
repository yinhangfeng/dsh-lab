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

/** `admit` refuses by carrying `rejection`; nothing else counts as a refusal. */
function admitted(verdict: unknown): boolean {
  return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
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

  let throughProvider: ((request: IncomingMessage) => boolean) | undefined
  // Newer Hosts only allow the call from a fiber that declared this dependency. A minimal
  // Context (some tests) has no `inject`, and then the direct call below is the only path.
  const inject = (ctx as unknown as { inject?: (deps: string[], fn: (scope: Context) => void) => void }).inject
  inject?.call(ctx, ['connection.authentication'], (providerCtx) => {
    const connection = (providerCtx as unknown as { connection?: { admit?: (request: unknown) => unknown } }).connection
    const call = connection?.admit
    if (typeof call !== 'function') return
    throughProvider = (request) => admitted(call.call(connection, request))
  })

  const admission: RequestAdmission = {
    admit(request: IncomingMessage) {
      if (throughProvider !== undefined) return throughProvider(request) ? ADMITTED : { rejection: 401 }
      // A substituted service (the verifier) or a minimal Context has no nested dependency.
      try {
        const connection = (ctx as unknown as { connection?: { admit?: (request: unknown) => unknown } }).connection
        const call = connection?.admit
        if (typeof call !== 'function') return UNAVAILABLE
        return admitted(call.call(connection, request)) ? ADMITTED : { rejection: 401 }
      } catch {
        // No way to verify is a refusal, never an open door.
        return UNAVAILABLE
      }
    },
  }
  byContext.set(ctx, admission)
  return admission
}
