// Adapted from @deepseek-ai/dsh-client-ui-sidebar@0.3.0-rc.1.
// Copyright (c) 2026 DeepSeek. MIT; see THIRD-PARTY-NOTICES.md.
import { createSnapshot, type SnapshotSource } from './snapshot.ts'

export const FIXED_PANEL_ID = 'plugins'
export interface PanelPins {
  readonly unpinned: SnapshotSource<readonly string[]>
  readonly setPinned: (id: string, pinned: boolean) => void
}
export function createPanelPins(): PanelPins {
  const store = createSnapshot<readonly string[]>([])
  return {
    unpinned: store,
    setPinned: (id, pinned) => {
      const current = store.getSnapshot()
      if (id === FIXED_PANEL_ID || pinned !== current.includes(id)) return
      store.set(pinned ? current.filter((entry) => entry !== id) : [...current, id])
    },
  }
}
