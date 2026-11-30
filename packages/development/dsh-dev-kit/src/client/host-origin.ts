/**
 * Schemes a same-origin Host route may ride.
 *
 * A web deployment serves the GUI over http(s). The official desktop shell serves the
 * same GUI from its own `dsh-app:` scheme and forwards every non-static path to the
 * Host same-origin (`protocol.handle` → the shell's `forwardWebRequest`), so
 * `dsh-app://app/dev-kit/api/…` reaches exactly the route the http(s) deployment does.
 *
 * A http(s)-only whitelist rejected that page with `invalid-origin`. The throw escaped
 * the client entry's `apply`, and because DevKit's bundle patch disables the official
 * `ui-sidebar`, nothing was left to draw the left column: the desktop app showed an
 * empty sidebar instead of a degraded one.
 */
const HOST_ROUTE_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'dsh-app:'])

/**
 * Whether a Host route keeps a protocol the GUI itself can be served from.
 * Same-origin is still the caller's invariant; this only stops the scheme whitelist
 * from rejecting the desktop shell's page.
 * @param protocol - A `URL.protocol` value (`http:`, `https:`, `dsh-app:`)
 * @returns true when the GUI's own routes can be resolved on that scheme
 */
export function isHostRouteProtocol(protocol: string): boolean {
  return HOST_ROUTE_PROTOCOLS.has(protocol)
}
