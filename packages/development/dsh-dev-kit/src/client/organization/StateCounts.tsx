import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBodyProps } from './contracts.ts'
import type { WorkspaceHeaderCounts } from './WorkspaceHeader.tsx'
import css from './organization.module.css'

/** Read-only whole-list summary; it never selects a status or changes the list. */
export function StateCounts({
  counts,
  t,
}: {
  readonly counts?: WorkspaceHeaderCounts | undefined
  readonly t: OrganizationBodyProps['t']
}) {
  const summary = counts ? t('groupCounts', { ...counts }) : t('countsLoading')
  return (
    <Tooltip label={summary} side="bottom" delayMs={500} portal>
      <span
        className={`${css.groupCounts} ${css.toolbarCounts}`}
        role="group"
        aria-label={summary}
        data-attention-counts=""
      >
        <span data-count="attention" data-active={counts && counts.attention > 0 ? '' : undefined}>
          {counts?.attention ?? '—'}
        </span>
        /
        <span data-count="running" data-active={counts && counts.running > 0 ? '' : undefined}>
          {counts?.running ?? '—'}
        </span>
        /<span data-count="total">{counts?.total ?? '—'}</span>
      </span>
    </Tooltip>
  )
}
