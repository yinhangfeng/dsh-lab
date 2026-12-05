/**
 * One pending "move this Session to another category" request, from the shared
 * Session menu to the frame-wide dialog that answers it.
 *
 * The menu contribution is registered by the plugin, while the dialog belongs to
 * the `shell.overlay` layer rather than to any one Workspace section, so the two
 * cannot talk through props. This is the same shape the plugin uses for its other
 * cross-seat requests: a tiny external store the entry subscribes to. A request
 * carries a serial so the entry can retire exactly the one it handled and leave a
 * newer click alone.
 */
export interface MoveToCategoryRequest {
  readonly sessionId: string
  readonly serial: number
}

let current: MoveToCategoryRequest | undefined
let serial = 0
const listeners = new Set<() => void>()

/** Publish a request for the dialog entry that will answer it. */
export function requestMoveToCategory(sessionId: string): void {
  serial += 1
  current = { sessionId, serial }
  for (const listener of listeners) listener()
}

/** The request waiting for the dialog entry, if any. */
export function moveToCategoryRequest(): MoveToCategoryRequest | undefined {
  return current
}

/** Subscribe to new requests. */
export function subscribeMoveToCategory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Retire one handled request without touching a newer one. */
export function clearMoveToCategory(requestSerial: number): void {
  if (current?.serial !== requestSerial) return
  current = undefined
  for (const listener of listeners) listener()
}
