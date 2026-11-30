/**
 * The last-resort shell: the official session list stays usable when DevKit's own shell
 * cannot claim the seat.
 *
 * It is not a second occupant. The registry allows one declaration per seat, and an entry
 * may only render the seats it declared, so two shells cannot take turns on the same
 * column (see the validation record). This component is therefore registered by the same
 * entry that would otherwise render the full shell — either because claiming threw, or
 * because the settings switch asks for it. It draws only what a Session needs: the brand,
 * New Session, the official WorkspaceBrowser and the footer actions.
 */
import type { ReactNode } from 'react'
import { FishLogo, IconNewChatOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import type { SidebarSectionHookContext } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './SidebarFallback.module.css'

/**
 * `sidebar.workspaces` is a section-injected seat: the typed surface only hands it to the
 * frame that owns the scroll handoff. The runtime resolves any seat this entry declared, and
 * the fallback has no handoff to own, so it renders the seat directly.
 */
type RenderWorkspaces = (
  name: 'sidebar.workspaces',
  owner: { wide: boolean; expandSidebar: () => void },
  options: { hookContext: SidebarSectionHookContext },
) => ReactNode

/**
 * The seat declares a contextual hook context, so rendering it needs one. The fallback owns
 * no scroll handoff: its column is the browser's own scroller, so the hook is a no-op that
 * still satisfies the contract.
 */
const NO_SCROLLER: SidebarSectionHookContext = {
  useSectionScroller: () => ({ bindScrollerRef: () => {} }),
}

export function SidebarFallback({ startSession, renderSlot, t }: SidebarRootComponentProps) {
  const workspaces = renderSlot as unknown as RenderWorkspaces
  return (
    <div className={css.root} data-dev-kit-sidebar-shell="fallback">
      <div className={css.brand}>
        {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
      </div>
      <button
        type="button"
        className={css.newSession}
        aria-label={t('session.new.label')}
        onClick={() => {
          startSession()
        }}
      >
        <IconNewChatOutlineRegular size={16} />
        <span className={css.label}>{t('session.new')}</span>
      </button>
      <div className={css.body}>
        {workspaces('sidebar.workspaces', { wide: true, expandSidebar: () => {} }, { hookContext: NO_SCROLLER })}
      </div>
      <div className={css.footer}>{renderSlot('sidebar.footer.action', { wide: true })}</div>
    </div>
  )
}
