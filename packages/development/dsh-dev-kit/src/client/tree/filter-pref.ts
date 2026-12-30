/**
 * Per-session preference for the Agent file tree's row filter.
 *
 * It lives outside the tab body because the toggle renders in the tab strip
 * (`rightActions`) while the tree reads it from the body: one store keeps both
 * seats on the same value without threading state through the host.
 */
import * as React from 'react'

const values = new Map<string, boolean>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of Array.from(listeners)) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Only the Agent's own checkouts are listed unless the reader turns it off. */
export function treeFilterEnabled(sessionId: string): boolean {
  return values.get(sessionId) ?? true
}

export function setTreeFilterEnabled(sessionId: string, enabled: boolean): void {
  if (treeFilterEnabled(sessionId) === enabled) return
  values.set(sessionId, enabled)
  emit()
}

/** Drop a session's entry so a closed conversation leaves nothing behind. */
export function forgetTreeFilter(sessionId: string): void {
  if (values.delete(sessionId)) emit()
}

export function useTreeFilterEnabled(sessionId: string): boolean {
  const read = React.useCallback(() => treeFilterEnabled(sessionId), [sessionId])
  return React.useSyncExternalStore(subscribe, read, read)
}
