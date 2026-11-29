/**
 * The on-demand registrar modules this client has loaded, keyed by kind.
 *
 * It lives in its own module so a host that renders a registrar's view (the
 * narrow-layout Agent tree dialog) does not import the menu just to reach the
 * cache — that would close an import cycle through the client entry.
 */
import type { RegistrarKind } from './header-menu.tsx'

const loaded = new Map<RegistrarKind, Record<string, unknown>>()
const listeners = new Set<() => void>()
export function subscribeRegistrars(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function forgetRegistrar(kind: RegistrarKind, module: Record<string, unknown>): void {
  if (loaded.get(kind) !== module) return
  loaded.delete(kind)
  for (const listener of listeners) listener()
}

export function rememberRegistrar(kind: RegistrarKind, module: Record<string, unknown>): void {
  loaded.set(kind, module)
  for (const listener of listeners) listener()
}

/** The already-loaded registrar module, if any. */
export function loadedRegistrar(kind: RegistrarKind): Record<string, unknown> | undefined {
  return loaded.get(kind)
}
