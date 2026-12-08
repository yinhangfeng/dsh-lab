// Adapted from @deepseek-ai/dsh-client-ui-sidebar@0.3.0-rc.1.
// Copyright (c) 2026 DeepSeek. MIT; see THIRD-PARTY-NOTICES.md.
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from './contract/slots.ts'

export function PanelIcon({ id, size, active, renderSlot }: FactoryComponentPropsOf<'sidebar.panel.icon'>) {
  return renderSlot('sidebar.panellist', { size, active }, { only: id })
}

/** Render the trailing content registered for one panel in its navigation row. */
export function PanelTrailing({ id, wide, active, renderSlot }: FactoryComponentPropsOf<'sidebar.panel.trailing'>) {
  return renderSlot('sidebar.panellist.trailing', { wide, active }, { only: id })
}
