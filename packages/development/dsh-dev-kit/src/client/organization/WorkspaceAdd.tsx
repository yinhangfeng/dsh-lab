import * as React from 'react'
import { IconProjectAddOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { OrganizationBodyProps } from './contracts.ts'
import css from './organization.module.css'

type WorkspaceAddProps = Pick<
  OrganizationBodyProps,
  'renderFactorySlot' | 'useWorkspaceAddAvailable' | 'useWorkspaces' | 't'
> & {
  readonly enabled: boolean
}

/** The official Factory owns directory selection, adoption, cancellation and retry. */
export function WorkspaceAdd({ enabled, useWorkspaceAddAvailable, ...props }: WorkspaceAddProps) {
  const available = useWorkspaceAddAvailable((occupied) => occupied)
  // Retire the entire interaction when this tab or its composed picker goes away.
  // Re-enabling mounts a new instance, never a previous instance's open request.
  return available && enabled ? <WorkspaceAddInteraction {...props} /> : null
}

function WorkspaceAddInteraction({
  renderFactorySlot,
  useWorkspaces,
  t,
}: Pick<WorkspaceAddProps, 'renderFactorySlot' | 'useWorkspaces' | 't'>) {
  const anchorRef = React.useRef<HTMLButtonElement>(null)
  const [open, setOpen] = React.useState(false)
  const close = React.useCallback(() => setOpen(false), [])
  const direct = useWorkspaces((snapshot) => snapshot.phase === 'ready' && snapshot.items.length === 0)
  React.useEffect(() => {
    // With no Workspaces the Factory consumes an open request into its directory flow,
    // not a menu. Clear even an ignored busy request so cancelling cannot queue a reopen.
    // A pending baseline still keeps its menu request until the official list settles.
    if (open && direct) close()
  }, [open, direct, close])
  return (
    <>
      <Tooltip label={t('addWorkspace')} side="bottom" delayMs={500} portal>
        <button
          ref={anchorRef}
          type="button"
          className={css.iconButton}
          aria-label={t('addWorkspace')}
          onClick={() => setOpen(true)}
        >
          <IconProjectAddOutlineRegular size={16} />
        </button>
      </Tooltip>
      {/* Keep this occurrence mounted: onClose consumes the menu before its directory flow opens. */}
      {renderFactorySlot('workspace.picker', {
        open,
        anchorRef,
        onClose: close,
        // No navigation or Session creation: useWorkspaces publishes the adopted Workspace.
        onPick: close,
      })}
    </>
  )
}
