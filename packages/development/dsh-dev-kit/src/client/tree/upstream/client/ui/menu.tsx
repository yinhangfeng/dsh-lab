// @ts-nocheck — vendored from dsh-better-sidebar 0.37.0 (src/client/ui/menu.tsx)
// at commit ede7f7dc2fe9ea822af932f53b7f925e0de3c03d (tag v0.37.0).
// Regenerate with `node scripts/sync-better-sidebar-tree.mjs`; CI runs the same
// script with --check, so a manual edit fails instead of drifting. Upstream does
// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.
import type { ComponentProps, ReactNode } from 'react'
import { Menu as HostMenu, MenuSurface as HostMenuSurface } from '@deepseek-ai/dsh-client-ui-primitives/client'
import clsx from 'clsx'
import { forwardRef } from 'react'
import design from './design.module.css'
import css from './menu.module.css'

/** Preserve the host's placement and keyboard contracts on a plugin surface. */
export function Menu({ listClassName, ...props }: ComponentProps<typeof HostMenu>): ReactNode {
  return <HostMenu {...props} listClassName={clsx(design.surface, css.menu, listClassName)} />
}

export const MenuSurface = forwardRef<HTMLDivElement, ComponentProps<typeof HostMenuSurface>>(({ className, role = 'menu', ...props }, ref) => {
  return <HostMenuSurface {...props} ref={ref} role={role} className={clsx(design.surface, css.menu, className)} />
})
