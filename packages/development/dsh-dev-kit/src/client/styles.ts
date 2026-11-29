/**
 * Layout styles for the Dev Kit menu and rows.
 *
 * Official controls own appearance and interaction; these objects only place them.
 */
import type * as React from 'react'

export const S = {
  button: { width: 28, flex: '0 0 28px', padding: 0 },
  label: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 3,
    minWidth: 0,
    width: '100%',
    maxWidth: '100%',
    whiteSpace: 'normal',
    textAlign: 'left',
  },
  line: { display: 'flex', alignItems: 'center', gap: 10, width: '100%', minWidth: 0, height: 20 },
  repo: {
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '70%',
    fontSize: 13,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  branch: {
    flex: '1 1 0',
    minWidth: 0,
    fontSize: 11,
    color: 'var(--dsw-alias-label-tertiary, inherit)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  details: { display: 'flex', alignItems: 'center', gap: 4, width: '100%', minWidth: 0, height: 20 },
  path: {
    display: 'block',
    flex: '0 1 auto',
    minWidth: 0,
    fontSize: 11,
    lineHeight: 1.5,
    color: 'var(--dsw-alias-label-tertiary, inherit)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  secondary: {
    fontSize: 11,
    color: 'var(--dsw-alias-label-tertiary, inherit)',
    overflowWrap: 'anywhere',
    maxWidth: '100%',
  },
} satisfies Record<string, React.CSSProperties>
