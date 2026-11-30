import * as React from 'react'
import { IconProjectAddOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBodyProps } from './contracts.ts'
import { WorkspaceDirectoryDialog } from './WorkspaceDirectoryDialog.tsx'
import css from './organization.module.css'

type WorkspaceAddProps = Pick<OrganizationBodyProps, 'useWorkspaceAddAvailable' | 'workspaceDirectory' | 't'> & {
  readonly enabled: boolean
}

/** Add-only interaction: the + opens directory selection, never a Workspace-choice menu. */
export function WorkspaceAdd({ enabled, useWorkspaceAddAvailable, ...props }: WorkspaceAddProps) {
  const available = useWorkspaceAddAvailable((occupied) => occupied)
  // Re-enabling mounts a fresh interaction and cannot inherit a retired chooser's answer.
  return available && enabled ? <WorkspaceAddInteraction {...props} /> : null
}

function WorkspaceAddInteraction({ workspaceDirectory, t }: Pick<WorkspaceAddProps, 'workspaceDirectory' | 't'>) {
  const anchorRef = React.useRef<HTMLButtonElement>(null)
  const [open, setOpen] = React.useState(false)
  const restoreFocus = React.useRef(false)
  const close = React.useCallback(() => {
    restoreFocus.current = true
    setOpen(false)
  }, [])
  React.useEffect(() => {
    if (open || !restoreFocus.current) return
    const frame = requestAnimationFrame(() => {
      restoreFocus.current = false
      const anchor = anchorRef.current
      const focused = document.activeElement
      if (focused !== document.body && focused !== anchor) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      if (anchor?.isConnected && !anchor.disabled) anchor.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <>
      <Tooltip label={t('addWorkspace')} side="bottom" delayMs={500} portal>
        <button
          ref={anchorRef}
          type="button"
          className={css.iconButton}
          aria-label={t('addWorkspace')}
          disabled={open}
          onClick={() => setOpen(true)}
        >
          <IconProjectAddOutlineRegular size={16} />
        </button>
      </Tooltip>
      {open && <WorkspaceDirectoryDialog actions={workspaceDirectory} onClose={close} t={t} />}
    </>
  )
}
