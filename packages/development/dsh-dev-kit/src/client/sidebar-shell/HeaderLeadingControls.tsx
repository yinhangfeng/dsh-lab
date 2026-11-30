// Adapted from @deepseek-ai/dsh-client-ui-sidebar@0.2.2-rc.5.
// Copyright (c) 2026 DeepSeek. MIT; see THIRD-PARTY-NOTICES.md.
import {
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRootInjected } from './contract/slots.ts'
import css from './HeaderLeadingControls.module.css'

type HeaderLeadingControlsProps = PropsRuntime<'shell.leading'> &
  InjectFace<SidebarRootInjected> &
  PropsLocale<'plugin.dev-kit.sidebar-shell'>

export function HeaderLeadingControls({
  toggleSidebar,
  startSession,
  trackEntryClick,
  useRemoteAccess,
  useShortcuts,
  t,
}: HeaderLeadingControlsProps) {
  const canStartSession = useRemoteAccess('session/create')
  const desktop = document.documentElement.hasAttribute('data-platform')
  const shortcut = useShortcuts((rows) => rows.find((row) => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts((rows) => rows.find((row) => row.id === 'session.new'))
  return (
    <div className={css.controls}>
      <Tooltip label={t('toggle.open')} shortcutKeys={shortcut?.keys} delayMs={500}>
        <button
          data-sidebar-opener
          type="button"
          className={css.iconButton}
          aria-label={t('toggle.open')}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => {
            toggleSidebar()
          }}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>
      </Tooltip>
      {desktop && canStartSession && (
        <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('session.new.label')}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={() => {
              trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
              startSession()
            }}
          >
            <IconNewChatOutlineRegular size={16} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
