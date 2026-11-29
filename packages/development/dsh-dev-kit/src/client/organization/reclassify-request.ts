/**
 * One pending "reclassify this Session" request, from the shared Session menu to the
 * view that owns the category list.
 *
 * The menu contribution is registered by the plugin, while the dialog that answers it
 * lives inside one Workspace's section, so the two cannot talk through props. This is
 * the same shape the plugin uses for its other cross-seat requests: a tiny external
 * store the view subscribes to. A request carries a serial so the view can retire
 * exactly the one it handled and leave a newer click alone.
 */
export interface ReclassifyRequest {
  readonly sessionId: string
  readonly serial: number
}

let current: ReclassifyRequest | undefined
let serial = 0
const listeners = new Set<() => void>()

/** Publish a request for the view that owns this Session. */
export function requestReclassify(sessionId: string): void {
  serial += 1
  current = { sessionId, serial }
  for (const listener of listeners) listener()
}

/** The request waiting for a view, if any. */
export function reclassifyRequest(): ReclassifyRequest | undefined {
  return current
}

/** Subscribe to new requests. */
export function subscribeReclassify(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Retire one handled request without touching a newer one. */
export function clearReclassify(requestSerial: number): void {
  if (current?.serial !== requestSerial) return
  current = undefined
  for (const listener of listeners) listener()
}
