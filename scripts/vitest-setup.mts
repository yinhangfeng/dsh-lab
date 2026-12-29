// jsdom 31 no longer exposes AnimationEvent. React 18 decides whether to listen
// for unprefixed animation events via `'AnimationEvent' in window`; without the
// constructor it only registers prefixed names, so onAnimationStart never fires
// in DOM tests. Provide the standard constructor as a light compatibility shim.
const view = (
  globalThis as unknown as {
    window?: { Event?: unknown; AnimationEvent?: unknown }
  }
).window
if (view !== undefined && !('AnimationEvent' in view) && view.Event !== undefined) {
  Object.defineProperty(view, 'AnimationEvent', {
    configurable: true,
    writable: true,
    value: view.Event,
  })
}
