/** The tab's data seat. Keeps the explorer on the existing shared snapshot reader, not the old menu UI. */
import * as React from 'react'
import type { DirectoryStore } from './directory-types.ts'
import { useDirectorySnapshot } from './directory-store.ts'
import { treeSnapshotData, type TreeSnapshotData } from './tree/snapshot.ts'
import { useMenuConfig, type ViewConfig } from './settings.tsx'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { RpxViewOptions } from './tree/rpx-summary.ts'

export interface AgentTreeDataProps {
  sessionId: string
  visible: boolean
  render: (data: TreeSnapshotData, retry: () => void, rpxOptions?: RpxViewOptions) => React.ReactNode
}
export function AgentTreeDataSeat(
  props: AgentTreeDataProps & { store: DirectoryStore; form?: ConfigForm<ViewConfig> | undefined },
) {
  // The host's `visible` reports its bottom panel (`state.bottomOpen && active`), so a
  // tab docked in the right sidebar arrives here as "parked" while it is on screen.
  // Gating the read on it left the explorer on its loading line for good. This seat is
  // mounted only while its tab exists, so reading here is correct.
  const data = useDirectorySnapshot(props.store, props.sessionId, true)
  const config = useMenuConfig(props.form)
  return props.render(
    treeSnapshotData(props.sessionId, data.snapshot, data.status, {
      workspaceOnly: config.value?.workspaceOnly !== false,
      gitStatus: config.value?.gitStatus !== false,
      agentMarkers: config.value?.agentMarkers !== false,
    }),
    () => props.store.refresh(props.sessionId),
    config.value?.rpx,
  )
}
