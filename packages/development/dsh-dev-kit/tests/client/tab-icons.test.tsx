// @vitest-environment jsdom
/**
 * The sidebar tabs this package owns must reach the guide with a colored
 * glyph.
 *
 * better-sidebar's guide draws the entry's `icon` or nothing at all — it has
 * no placeholder — so an entry that omits one is the only blank slot beside
 * the colored glyphs every other provider registers. These assertions pin the
 * glyph onto both registrations so a future edit cannot quietly drop it.
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { codeServerTabIcon, outlineTabIcon, sessionDocsTabIcon } from '../../src/client/tab-icons.tsx'
import { createLauncher as createCodeServer } from '../../src/client/code-server.tsx'
import { CodeServerIcon } from '../../src/client/CodeServerIcon.tsx'
import { createLauncher as createOutline } from '../../src/client/outline/index.tsx'
import { createLauncher as createSessionDocs } from '../../src/client/session-docs.tsx'

/** The tab descriptors one registrar published, captured from a fake context. */
function registered(apply: (ctx: Context) => unknown): any[] {
  const tabs: any[] = []
  const ctx = {
    get: (name: string) => {
      if (name === 'sidebarRightTabs')
        return {
          register: (descriptor: unknown) => {
            tabs.push(descriptor)
            return () => {}
          },
        }
      if (name === 'slots') return { inject: (_name: string, cb: () => unknown) => cb(), register: () => () => {} }
      if (name === 'locale') return { bind: () => (key: string) => key, register: () => () => {} }
      return undefined
    },
    effect: (factory: () => unknown) => {
      factory()
    },
  } as unknown as Context
  apply(ctx)
  return tabs
}

/** The glyph element a themed icon renders at the caller's size. */
function glyphOf(icon: (props: { size?: number }) => React.ReactNode, size: number): React.ReactElement {
  const node = icon({ size }) as React.ReactElement
  expect(node.type).toBe('span')
  const children = node.props.children as React.ReactElement
  expect(children.props.size).toBe(size)
  return node
}

describe('sidebar guide glyphs', () => {
  it('draws each tab glyph inside a colored wrapper at the guide size', () => {
    const outline = glyphOf(outlineTabIcon, 22)
    const docs = glyphOf(sessionDocsTabIcon, 22)
    expect(typeof outline.props.className).toBe('string')
    expect(outline.props.className).not.toBe('')
    expect(typeof docs.props.className).toBe('string')
    expect(docs.props.className).not.toBe('')
    // The two cards sit side by side in the guide; sharing one accent would
    // make the pair read as a single repeated mark.
    expect(outline.props.className).not.toBe(docs.props.className)
  })

  it('gives code-server a themed Coder glyph at the guide size without changing its toolbar glyph', () => {
    const themed = glyphOf(codeServerTabIcon, 26)
    expect((themed.props.children as React.ReactElement).type).toBe(CodeServerIcon)
    expect(themed.props.className).toBeTruthy()
    const original = CodeServerIcon({ size: 16 })
    expect(original.type).toBe('svg')
    expect(original.props.width).toBe(16)
    expect(original.props.fill).toBe('currentColor')
  })
  it('publishes the themed code-server glyph on its sidebar start entry', () => {
    const [descriptor] = registered(createCodeServer)
    expect(descriptor.kind).toBe('dev-kit-code-server')
    expect(descriptor.guide).toHaveLength(1)
    expect(descriptor.guide[0]).toMatchObject({ id: 'code-server', order: 25, icon: codeServerTabIcon })
    expect(descriptor.guide[0].title()).toBe('title')
  })
  it('defaults to the 16px the capsule surface asks for', () => {
    const node = outlineTabIcon({}) as React.ReactElement
    expect((node.props.children as React.ReactElement).props.size).toBe(16)
  })

  it("forwards the guide's own class beside the color class", () => {
    const node = outlineTabIcon({ size: 26, className: 'guideSlot' }) as React.ReactElement
    expect(node.props.className).toContain('guideSlot')
  })

  it('publishes the outline glyph on the outline guide entry', () => {
    const [descriptor] = registered(createOutline)
    expect(descriptor.kind).toBe('dev-kit-outline')
    expect(descriptor.guide).toHaveLength(1)
    expect(descriptor.guide[0]).toMatchObject({ id: 'outline', order: 30, icon: outlineTabIcon })
    expect(descriptor.guide[0].title()).toBe('title')
    expect(descriptor.guide[0].description()).toBe('description')
  })

  it('publishes the docs glyph on the session-docs guide entry', () => {
    const [descriptor] = registered(createSessionDocs)
    expect(descriptor.kind).toBe('dev-kit-session-docs')
    expect(descriptor.guide).toHaveLength(1)
    expect(descriptor.guide[0]).toMatchObject({ id: 'session-docs', order: 20, icon: sessionDocsTabIcon })
    expect(descriptor.guide[0].title()).toBe('title')
    expect(descriptor.guide[0].description()).toBe('description')
  })
})
