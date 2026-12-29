// @ts-nocheck — vendored from dsh-better-sidebar 0.37.0 (src/client/ui/sidebar-toolbar.tsx)
// at commit ede7f7dc2fe9ea822af932f53b7f925e0de3c03d (tag v0.37.0).
// Regenerate with `node scripts/sync-better-sidebar-tree.mjs`; CI runs the same
// script with --check, so a manual edit fails instead of drifting. Upstream does
// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.
/** One 32px borderless row: workspace / title on the left, tools on the right. */
import type { ReactNode } from 'react'
import clsx from 'clsx'
import css from './sidebar-toolbar.module.css'

/** Props of {@link SidebarToolbar}. */
export interface SidebarToolbarProps {
  readonly start?: ReactNode
  readonly end?: ReactNode
  readonly className?: string
}

/** The single top row of a sidebar surface. */
export function SidebarToolbar({ start, end, className }: SidebarToolbarProps): ReactNode {
  return (
    <div className={clsx(css.toolbar, className)} data-sidebar-toolbar>
      {start !== undefined && <div className={css.start}>{start}</div>}
      {end !== undefined && <div className={css.end}>{end}</div>}
    </div>
  )
}
