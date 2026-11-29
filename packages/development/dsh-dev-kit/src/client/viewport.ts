/**
 * The one viewport question this package asks, in the place both its styles and
 * its gestures read it from.
 *
 * Below this width the frame turns the session list into a drawer and the side
 * card into a fullscreen panel, and the composer strip moves to a row of its own.
 * The number is the repository's mobile breakpoint; keeping it here means the
 * hook and the gesture installer cannot drift apart.
 */
import { useCallback, useSyncExternalStore } from 'react'

/** Narrow-layout media query, matching the frame's drawer breakpoint. */
export const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'

/** True on the narrow layout, where the strip owns a full-width row. */
export function useNarrowLayout(): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const media = typeof window === 'undefined' ? undefined : window.matchMedia?.(NARROW_VIEWPORT_QUERY)
    if (!media) return () => undefined
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }, [])
  const getSnapshot = useCallback(() => {
    const media = typeof window === 'undefined' ? undefined : window.matchMedia?.(NARROW_VIEWPORT_QUERY)
    return media ? media.matches : false
  }, [])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

/** Imperative form of {@link useNarrowLayout}, for the gesture listener. */
export function isNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches ?? false
}
