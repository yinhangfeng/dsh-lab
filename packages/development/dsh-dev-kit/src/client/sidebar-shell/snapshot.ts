/** Bare source consumed by the renderer's injected selector hooks; no React/store runtime. */
export interface SnapshotSource<T> {
  readonly getSnapshot: () => T
  readonly subscribe: (listener: () => void) => () => void
}

export interface MutableSnapshot<T> extends SnapshotSource<T> {
  readonly set: (next: T) => void
}

export function createSnapshot<T>(initial: T): MutableSnapshot<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next) => {
      if (Object.is(snapshot, next)) return
      snapshot = next
      for (const listener of Array.from(listeners)) listener()
    },
  }
}
