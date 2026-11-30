/**
 * Directory-row markers: Agent badges, Git state and the local glyph artwork.
 *
 * Presentation only: every input is already-published snapshot data.
 */
import type * as React from 'react'
import { element as h } from './element.ts'
import css from './Menu.module.css'
import {
  IconFolderOpenOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CheckoutState } from '../types.js'
import type { LocaleKey, Translate } from './locale.ts'
import { validPath, validTracking } from './directory-validation.ts'
import {
  aggregateRecentDirectories,
  currentCwdTargets,
  fittedMarkerCount,
  pathKey,
  relativeWorkspacePath,
} from './directory-model.ts'
import type { ClientSnapshot } from './directory-types.ts'

export function fitAgentMarkers(root: HTMLElement | null): void {
  for (const group of root?.querySelectorAll<HTMLElement>('[data-agent-markers]') ?? []) {
    const items = [...group.children].filter((item): item is HTMLElement => item instanceof HTMLElement)
    for (const item of items) {
      item.hidden = false
      item.removeAttribute('aria-hidden')
    }
    // Measure title/path and Git indicators without any tag pressure. Labels
    // use all remaining space, not an arbitrary percentage or a cropped chip.
    const parent = group.parentElement
    let budget
    if (parent) {
      group.style.width = '0px'
      const style = window.getComputedStyle(parent)
      const peers = [...parent.children].filter((item) => item !== group)
      budget = Math.max(
        0,
        parent.getBoundingClientRect().width -
          (Number.parseFloat(style.paddingLeft) || 0) -
          (Number.parseFloat(style.paddingRight) || 0) -
          peers.reduce((sum, item) => sum + item.getBoundingClientRect().width, 0) -
          peers.length * (Number.parseFloat(style.columnGap) || 0),
      )
    }
    group.style.width = 'max-content'
    const widths = items.map((item) => item.getBoundingClientRect().width)
    const gap = Number.parseFloat(window.getComputedStyle(group).columnGap) || 0
    const count = fittedMarkerCount(widths, budget ?? group.getBoundingClientRect().width, gap)
    items.forEach((item, index) => {
      item.hidden = index >= count
      if (item.hidden) item.setAttribute('aria-hidden', 'true')
    })
    group.style.width = `${widths.slice(0, count).reduce((sum, width) => sum + width, 0) + Math.max(0, count - 1) * gap}px`
    group.dataset.fitReady = 'true'
  }
}

// Ahead/behind use the arrows every Git UI shares. Uncommitted changes use the dot
// those UIs also share; a diff glyph reads as "open a diff" rather than "there is one".
export function DirtyDot() {
  return h('span', { className: css.dirtyDot, 'aria-hidden': true })
}
export function DirectionGlyph({ down }: { down: boolean }) {
  return h(
    'svg',
    { width: 12, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
    h('path', {
      d: down ? 'M8 2v12M3.5 9.5 8 14l4.5-4.5' : 'M8 14V2M3.5 6.5 8 2l4.5 4.5',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}
export function dirtyIndicator(t: Translate, key = 'dirty') {
  return h(
    Tooltip,
    { key: `${key}-tip`, label: t('uncommitted'), portal: true, side: 'top', delayMs: 200 },
    h(
      'span',
      {
        className: css.dirtyIndicator,
        'data-git-state': 'dirty',
        'aria-label': t('uncommitted'),
        role: 'img',
      },
      h(DirtyDot),
    ),
  )
}
export function gitIndicators(status: CheckoutState | undefined, t: Translate): React.ReactElement[] {
  const result: React.ReactElement[] = status?.state === 'dirty' ? [dirtyIndicator(t)] : []
  const tracking = status?.tracking
  if (!status || !['dirty', 'clean'].includes(status.state) || !tracking || !validTracking(tracking)) return result
  // A stale reading stays visible but reads as an earlier one; it is never dressed
  // up as the current state.
  if (tracking.state === 'detached' || tracking.state === 'unborn') {
    const label = t(tracking.state === 'detached' ? 'detachedHead' : 'unbornBranch')
    result.push(
      h(
        Tooltip,
        {
          key: 'tracking-risk',
          label: `${label}\n${t('cachedUpstream')}`,
          portal: true,
          side: 'top',
          delayMs: 200,
        },
        h(
          'span',
          {
            className: css.trackingRisk,
            'data-git-tracking-risk': tracking.state,
            'aria-label': label,
            role: 'img',
          },
          h(IconWarningTriangleOutlineRegular, { size: 12 }),
        ),
      ),
    )
  }
  const stale = status.stale === true
  for (const direction of ['ahead', 'behind'] as const)
    if ((tracking[direction] ?? 0) > 0) {
      const n = tracking[direction]!,
        label = `${t(direction)}: ${n}\n${t('cachedUpstream')}${stale ? `\n${t('staleReading')}` : ''}`
      result.push(
        h(
          Tooltip,
          { key: direction, label, portal: true, side: 'top', delayMs: 200 },
          h(
            'span',
            {
              className: stale ? `${css.trackingIndicator} ${css.trackingStale}` : css.trackingIndicator,
              'data-git-tracking': direction,
              'data-git-stale': stale ? 'true' : undefined,
              'aria-label': label,
              role: 'img',
            },
            h(DirectionGlyph, { down: direction === 'behind' }),
            h('span', null, n > 999 ? '999+' : String(n)),
          ),
        ),
      )
    }
  return result
}
export function gitStatusTitle(status: CheckoutState | undefined, t: Translate): string {
  if (!status) return t('gitUnknown')
  const stateLabels: Record<CheckoutState['state'], LocaleKey> = {
    dirty: 'uncommitted',
    clean: 'clean',
    unknown: 'gitUnknown',
    'non-git': 'nonGit',
  }
  const parts = [t(stateLabels[status.state])]
  if (status.stale === true) parts.push(t('staleReading'))
  const tracking = status.tracking
  const trackingLabels: Partial<Record<string, LocaleKey>> = {
    'no-upstream': 'noUpstream',
    detached: 'detachedHead',
    unborn: 'unbornBranch',
    unknown: 'trackingUnknown',
  }
  if (tracking?.state && trackingLabels[tracking.state]) parts.push(t(trackingLabels[tracking.state]!))
  if (tracking && validTracking(tracking))
    for (const key of ['ahead', 'behind'] as const)
      if ((tracking[key] ?? 0) > 0) parts.push(`${t(key)}: ${tracking[key]}`)
  if (tracking && ['ahead', 'behind', 'synced', 'diverged'].includes(tracking.state)) parts.push(t('cachedUpstream'))
  return parts.join('\n')
}
export function currentDirectorySummary(snapshot: ClientSnapshot | undefined) {
  const seat = snapshot?.agents.find((agent) => agent.sessionId === snapshot.sessionId)
  if (!snapshot || !seat || !validPath(seat.currentCwd) || seat.coverage.status === 'start-only') return undefined
  const cwd = seat.currentCwd,
    targets = currentCwdTargets(snapshot),
    target = targets.get(seat.sessionId)
  // Resolving one known cwd target: an outside checkout still has a status to show.
  const row = aggregateRecentDirectories(snapshot, { workspaceOnly: false }).find((row) => row.key === target)
  const root = target === 'workspace' ? snapshot.workspaceRoot : row?.path
  return {
    path: cwd,
    root,
    label: relativeWorkspacePath(cwd, snapshot.workspaceRoot) || cwd,
    dirty: !!root && snapshot.gitStatus?.[root]?.state === 'dirty',
    state: root ? (snapshot.gitStatus?.[root]?.state ?? 'unknown') : 'unknown',
  }
}
export const FolderGlyph = () => h(IconFolderOpenOutlineRegular, { size: 16 })
export const WrittenGlyph = () =>
  h(
    'svg',
    {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    h('path', { d: 'm3 10 7.2-7.2a1.5 1.5 0 0 1 2.1 2.1L5.1 12.1l-2.6.6L3 10Z' }),
    h('path', { d: 'm9.5 3.5 2.1 2.1' }),
  )
// Neither qualified Host exports a semantic terminal Icon; the branded
// PluginArtworkTerminal is not toolbar artwork. Keep only this local glyph.
export const TerminalGlyph = () =>
  h(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
    h('rect', { x: 2, y: 3.5, width: 16, height: 13, rx: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
    h('path', {
      d: 'M5.5 8.5 8 10.5 5.5 12.5M10 13h4.5',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
export { CodeServerIcon as CodeGlyph } from './CodeServerIcon.tsx'
/** The checkout root's own name; never an inner path segment. */
export function checkoutName(path: unknown): string {
  const key = pathKey(path)
  if (!key) return ''
  const parts = key.split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? ''
}
