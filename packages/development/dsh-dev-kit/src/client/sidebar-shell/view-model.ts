import { createSnapshot, type SnapshotSource } from './snapshot.ts'

export const NATIVE_VIEW = 'native'
export const CLASSIFIED_VIEW = 'dev-kit:classified'
/**
 * Browser-side memory for the selected view. The choice is a display preference,
 * so it belongs to this browser profile rather than the Host profile, and a
 * stored value only applies while that view is actually registered.
 */
export const ACTIVE_VIEW_STORAGE_KEY = 'dsh.native-sidebar-adapter.active-view'
export interface ViewTabMetadata {
  readonly id: string
  readonly label: string
  readonly order: number
}
/** Registration identity is supervision-only; never inspect its component or private state. */
export interface ViewCandidate extends ViewTabMetadata {
  readonly registration: object
}
export interface BodyCandidate {
  readonly id: string
  readonly registration: object
}
export interface BrowserViewsSnapshot {
  readonly active: string
  /** The settings switch that keeps the native Sessions tab out of the strip. */
  readonly hideNative: boolean
  readonly tabs: readonly (ViewTabMetadata & {
    readonly available: boolean
    readonly generation: number
    readonly bodyGeneration: number
  })[]
}
export interface BrowserViewsModel extends SnapshotSource<BrowserViewsSnapshot> {
  readonly sync: (tabs: readonly ViewCandidate[], bodies: readonly BodyCandidate[]) => void
  readonly select: (id: string) => void
  readonly setHideNative: (hidden: boolean) => void
  readonly fault: (registration: object) => void
  readonly faultView: (id: string) => void
  readonly faultTab: (id: string) => void
}

/** Normalize registry/Locale notifications into one identity-stable bare observable. */
function readStoredView(): string | undefined {
  try {
    const value = globalThis.localStorage?.getItem(ACTIVE_VIEW_STORAGE_KEY)
    return value !== null && value !== undefined && value.length > 0 && value.length <= 200 ? value : undefined
  } catch {
    return undefined
  }
}
function storeView(id: string): void {
  try {
    globalThis.localStorage?.setItem(ACTIVE_VIEW_STORAGE_KEY, id)
  } catch {
    /* A blocked or full storage must not break view switching. */
  }
}
export function createBrowserViewsModel(): BrowserViewsModel {
  // A remembered view survives the empty registry at startup: it is applied as
  // soon as its tab and body register, and dropped once a real tab list proves
  // the view is gone.
  let desired = readStoredView() ?? NATIVE_VIEW
  const source = createSnapshot<BrowserViewsSnapshot>({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
  let hideNative = false
  let tabs: readonly ViewCandidate[] = []
  let bodies: readonly BodyCandidate[] = []
  const faults = new WeakSet<object>()
  // Ids that ever registered: a remembered view is only forgotten once it had a
  // real registration and that registration is gone.
  const seen = new Set<string>()
  const generations = new WeakMap<object, number>()
  let nextGeneration = 0
  const generationOf = (registration: object): number => {
    let generation = generations.get(registration)
    if (generation === undefined) {
      generation = ++nextGeneration
      generations.set(registration, generation)
    }
    return generation
  }
  const publish = (requested = desired): void => {
    const unique = new Set<string>()
    const next = tabs
      .filter((tab) => {
        if (!tab.id || tab.id === NATIVE_VIEW || unique.has(tab.id) || faults.has(tab.registration)) return false
        unique.add(tab.id)
        return true
      })
      .map(({ id, label, order, registration }) => {
        const body = bodies.find((candidate) => candidate.id === id && !faults.has(candidate.registration))
        return {
          id,
          label,
          order: Number.isFinite(order) ? order : 0,
          available: body !== undefined,
          generation: generationOf(registration),
          bodyGeneration: body === undefined ? 0 : generationOf(body.registration),
        }
      })
      .sort((a, b) => a.order - b.order)
    for (const tab of next) seen.add(tab.id)
    const matches = requested === NATIVE_VIEW || next.some((tab) => tab.id === requested && tab.available)
    if (!matches && requested !== NATIVE_VIEW) {
      // A remembered view survives an empty registry and a temporarily missing
      // body. It is forgotten only once it had registered and every trace of it
      // (tab and body) is gone, so a late registration cannot lose the choice.
      const gone =
        seen.has(requested) &&
        !next.some((tab) => tab.id === requested) &&
        !bodies.some((body) => body.id === requested)
      if (gone) {
        desired = NATIVE_VIEW
        storeView(NATIVE_VIEW)
      }
    }
    const active = matches ? requested : NATIVE_VIEW
    if (matches) desired = active
    const previous = source.getSnapshot()
    const equal =
      previous.tabs.length === next.length &&
      previous.tabs.every((tab, index) => {
        const candidate = next[index]!
        return (
          tab.id === candidate.id &&
          tab.label === candidate.label &&
          tab.order === candidate.order &&
          tab.available === candidate.available &&
          tab.generation === candidate.generation &&
          tab.bodyGeneration === candidate.bodyGeneration
        )
      })
    if (previous.active === active && previous.hideNative === hideNative && equal) return
    source.set({ active, hideNative, tabs: equal ? previous.tabs : next })
  }
  // A faulted view falls back for this session only: the stored preference stays, so a
  // transient crash (a plugin update mid-flight, a slow module) does not silently rewrite
  // the user's choice to `native` forever. Only a real selection or a view that is
  // provably gone writes the preference.
  const forget = (): void => {
    desired = NATIVE_VIEW
    publish(NATIVE_VIEW)
  }
  return {
    getSnapshot: source.getSnapshot,
    subscribe: source.subscribe,
    sync: (nextTabs, nextBodies) => {
      tabs = nextTabs
      bodies = nextBodies
      publish()
    },
    setHideNative: (hidden) => {
      hideNative = hidden
      publish()
    },
    select: (id) => {
      const snapshot = source.getSnapshot()
      const available = id === NATIVE_VIEW || snapshot.tabs.some((tab) => tab.id === id && tab.available)
      if (!available) {
        // A refused selection is not a preference: keep the current view and the
        // remembered value instead of retrying a surface that cannot render.
        publish()
        return
      }
      desired = id
      storeView(id)
      publish(id)
    },
    // A faulted view is not a preference worth restoring, but only that view may
    // be forgotten: a crash in an unrelated background pane must not eject the
    // user from the view they are using.
    fault: (registration) => {
      if (faults.has(registration)) return
      faults.add(registration)
      const ids = [
        ...tabs.filter((tab) => tab.registration === registration).map((tab) => tab.id),
        ...bodies.filter((body) => body.registration === registration).map((body) => body.id),
      ]
      if (ids.includes(desired)) forget()
      else publish()
    },
    faultView: (id) => {
      if (bodies.some((body) => body.id === id && faults.has(body.registration))) return
      for (const body of bodies) if (body.id === id) faults.add(body.registration)
      if (id === desired) forget()
      else publish()
    },
    faultTab: (id) => {
      if (tabs.some((tab) => tab.id === id && faults.has(tab.registration))) return
      for (const tab of tabs) if (tab.id === id) faults.add(tab.registration)
      if (id === desired) forget()
      else publish()
    },
  }
}
