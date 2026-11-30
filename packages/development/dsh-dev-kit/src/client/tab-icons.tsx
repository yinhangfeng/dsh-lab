/**
 * The guide glyphs for the sidebar tabs this package owns.
 *
 * The host's guide draws `entry.icon` at 22px (26px when the entry also has a
 * description line) and leaves the color to the provider, so each glyph is
 * wrapped in the class that hands it this package's accent token. Without a
 * wrapper the primitive would inherit the card's ink and read as a plain
 * neutral mark next to the colored glyphs the other providers register.
 *
 * `entry.icon` is a component, not a render function: the guide mounts it with
 * `{ size }`, so a bare `(size: number) => ReactNode` would receive the props
 * object as its size.
 */
import * as React from 'react'
import {
  IconFlatListOutlineRegular,
  IconListPenOutlineRegular,
  type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CodeServerIcon } from './CodeServerIcon.tsx'
import styles from './tab-icons.module.css'

const css = styles as Record<'outline' | 'sessionDocs' | 'codeServer', string>

/** One guide glyph: the primitive at the caller's size, in its class's color. */
function themed(className: string, Glyph: (props: IconProps) => React.ReactNode) {
  return ({ size = 16, className: extra }: IconProps): React.ReactNode => (
    <span className={extra === undefined ? className : `${className} ${extra}`}>
      <Glyph size={size} />
    </span>
  )
}

/** 大纲: an index of the conversation's questions and headings. */
export const outlineTabIcon = themed(css.outline, IconFlatListOutlineRegular)

/** 文档: the Markdown documents this Session keeps outside the repository. */
export const sessionDocsTabIcon = themed(css.sessionDocs, IconListPenOutlineRegular)

/** code-server uses its own favicon at the size requested by the guide:
 * 16px in better-sidebar's cards, or 22/26px in the native fallback guide.
 */
export const codeServerTabIcon = themed(css.codeServer, CodeServerIcon)

/** Pure surface for tests: the components the guide registrations pass on. */
export const __pure = { outlineTabIcon, sessionDocsTabIcon, codeServerTabIcon }
