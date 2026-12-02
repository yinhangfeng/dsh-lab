// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'
import { SessionDocsBody, __pure, type Read } from '../../src/client/SessionDocsBody.tsx'
import { markdownImageUrl } from '../../src/client/docs-images.ts'
import { parseFrontmatterFields } from '../../src/client/docs-frontmatter.ts'

const { parseSite, routeUrl, resolveDocLink, depthOf } = __pure
const t = (key: keyof typeof __pure.COPY.en): string => __pure.COPY.en[key]
afterEach(() => cleanup())

function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

const DOC_ROUTE = '/dev-kit/api/docs/document'

/**
 * Reader stub that answers both endpoints: the site listing and one document per
 * path. A path missing from `docs` answers 404, which is what a stale listing does.
 */
function reader(site: unknown, docs: Record<string, string> = {}) {
  return vi.fn<Read>().mockImplementation(async (url: string) => {
    if (url.includes(DOC_ROUTE)) {
      const path = new URL(url).searchParams.get('path') ?? ''
      const content = docs[path]
      return content === undefined
        ? { ok: false, status: 404, json: async () => ({}) }
        : response({ content, path: `/ws/${path}` })
    }
    return response(site)
  })
}

describe('parseSite', () => {
  it('accepts a well-formed payload', () => {
    expect(parseSite({ entries: [{ path: 'docs/a.md', title: 'A' }] })).toEqual({
      entries: [{ path: 'docs/a.md', title: 'A' }],
    })
  })

  it('treats a missing listing as empty', () => {
    expect(parseSite({})).toEqual({ entries: [] })
  })

  it('drops malformed entries instead of rendering them', () => {
    expect(parseSite({ entries: [null, { path: 1 }, { path: 'a.md', title: 'A' }] }).entries).toEqual([
      { path: 'a.md', title: 'A' },
    ])
  })

  it('rejects non-objects', () => {
    expect(parseSite(null)).toEqual({ entries: [] })
    expect(parseSite('nope')).toEqual({ entries: [] })
  })
})

describe('routeUrl', () => {
  const doc = { baseURI: 'https://host/prefix/' } as Document
  const loc = { origin: 'https://host', href: 'https://host/prefix/' } as Location
  it('keeps a reverse-proxy prefix', () => {
    expect(routeUrl('/dev-kit/api/docs', { sessionId: 's' }, doc, loc)).toBe(
      'https://host/prefix/dev-kit/api/docs?sessionId=s',
    )
  })
  it('encodes the session id', () => {
    expect(routeUrl('/dev-kit/api/docs', { sessionId: 'a/b' }, doc, loc)).toContain('sessionId=a%2Fb')
  })
  it('refuses a foreign origin', () => {
    expect(() =>
      routeUrl('/dev-kit/api/docs', { sessionId: 's' }, { baseURI: 'https://evil/' } as Document, loc),
    ).toThrow(/invalid-origin/)
  })
  it('accepts the desktop shell page served from its own dsh-app scheme', () => {
    // Chromium reports `dsh-app://app` as the shell page's origin; Node's URL keeps a
    // non-special scheme opaque, so both the base and the route share that origin.
    const shell = { baseURI: 'dsh-app://app/' } as Document,
      shellLoc = { origin: 'null', href: 'dsh-app://app/' } as Location
    expect(routeUrl('/dev-kit/api/docs', { sessionId: 's' }, shell, shellLoc)).toBe(
      'dsh-app://app/dev-kit/api/docs?sessionId=s',
    )
  })
})

describe('depthOf', () => {
  it('counts nested directories below the docs root', () => {
    expect(depthOf('docs/notes.md')).toBe(0)
    expect(depthOf('docs/design/notes.md')).toBe(1)
    expect(depthOf('docs/design/deep/notes.md')).toBe(2)
  })
  it('accepts a path without the docs prefix', () => {
    expect(depthOf('notes.md')).toBe(0)
    expect(depthOf('design/notes.md')).toBe(1)
  })
})

describe('resolveDocLink', () => {
  it('resolves a sibling document', () => {
    expect(resolveDocLink('docs/notes.md', 'other.md')).toBe('docs/other.md')
  })
  it('resolves a subdirectory document', () => {
    expect(resolveDocLink('docs/notes.md', 'design/notes.md')).toBe('docs/design/notes.md')
  })
  it('resolves a parent-relative document', () => {
    expect(resolveDocLink('docs/design/notes.md', '../notes.md')).toBe('docs/notes.md')
  })
  it('ignores external, anchor and non-markdown links', () => {
    expect(resolveDocLink('docs/notes.md', 'https://x.com/a.md')).toBeUndefined()
    expect(resolveDocLink('docs/notes.md', '#section')).toBeUndefined()
    expect(resolveDocLink('docs/notes.md', 'image.png')).toBeUndefined()
    expect(resolveDocLink('docs/notes.md', '//host/a.md')).toBeUndefined()
  })
  it('refuses a link that escapes the site root', () => {
    expect(resolveDocLink('docs/notes.md', '../../outside.md')).toBeUndefined()
  })
})

describe('splitFrontmatter', () => {
  it('splits a leading YAML block from the body', () => {
    expect(__pure.splitFrontmatter('---\ntitle: 甲\n---\n\n# 标题')).toEqual({ source: 'title: 甲', body: '\n# 标题' })
  })

  it('accepts an empty block and the `...` closing delimiter', () => {
    expect(__pure.splitFrontmatter('---\n---\n正文')).toEqual({ source: '', body: '正文' })
    expect(__pure.splitFrontmatter('---\na: 1\n...\n正文')).toEqual({ source: 'a: 1', body: '正文' })
  })

  it('leaves a document without frontmatter and an unterminated block alone', () => {
    expect(__pure.splitFrontmatter('# 标题')).toBeUndefined()
    expect(__pure.splitFrontmatter('---\ntitle: 甲')).toBeUndefined()
  })

  it('does not treat a later horizontal rule as frontmatter', () => {
    expect(__pure.splitFrontmatter('正文\n\n---\ntitle: 甲\n---')).toBeUndefined()
  })
})

describe('parseFrontmatterFields', () => {
  it('reads one top-level entry per line and unquotes scalars', () => {
    expect(parseFrontmatterFields('title: "甲"\ncount: 3')).toEqual([
      { key: 'title', value: '甲', block: false },
      { key: 'count', value: '3', block: false },
    ])
  })

  it('keeps a collection as a block under its key', () => {
    expect(parseFrontmatterFields('tags:\n  - a\n  - b')).toEqual([{ key: 'tags', value: '- a\n- b', block: true }])
  })

  it('marks an inline collection as a block and keeps it verbatim', () => {
    expect(parseFrontmatterFields('tags: [a, b]')).toEqual([{ key: 'tags', value: '[a, b]', block: true }])
  })

  it('returns no fields for an empty block and refuses a non-mapping', () => {
    expect(parseFrontmatterFields('')).toEqual([])
    expect(parseFrontmatterFields('- 甲')).toBeUndefined()
  })
})

describe('markdownImageUrl', () => {
  const base = 'https://host.example/app/'

  it('resolves a relative destination beside the document', () => {
    expect(markdownImageUrl(base, '/ws/docs/notes.md', 'img/a.png')).toBe(
      'https://host.example/app/api/file?path=%2Fws%2Fdocs%2Fimg%2Fa.png',
    )
  })

  it('keeps an absolute destination and drops query and fragment', () => {
    expect(decodeURIComponent(markdownImageUrl(base, '/ws/docs/notes.md', '/ws/x/b.png?v=1#top')!)).toBe(
      'https://host.example/app/api/file?path=/ws/x/b.png',
    )
  })

  it('leaves remote and malformed destinations alone', () => {
    expect(markdownImageUrl(base, '/ws/docs/notes.md', 'https://cdn.example/a.png')).toBeUndefined()
    expect(markdownImageUrl(base, '/ws/docs/notes.md', 'data:image/png;base64,AA')).toBeUndefined()
    expect(markdownImageUrl(base, '/ws/docs/notes.md', '%E0%A4%A')).toBeUndefined()
  })

  it('cannot resolve a relative destination without the document path', () => {
    expect(markdownImageUrl(base, undefined, 'img/a.png')).toBeUndefined()
  })
})

describe('SessionDocsBody', () => {
  it('opens the first document without a click', async () => {
    const read = reader({ entries: [{ path: 'docs/notes.md', title: '备注' }] }, { 'docs/notes.md': '# 备注\n\n正文' })
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('正文')).toBeTruthy())
  })

  it('renders with the official document typography, not the compact variant', async () => {
    // The pane is meant to read like the official Markdown viewer: the compact
    // variant would grey the body and flatten the headings.
    const read = reader({ entries: [{ path: 'docs/notes.md', title: '备注' }] }, { 'docs/notes.md': '# 标题\n\n正文' })
    const { container } = render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('正文')).toBeTruthy())
    expect(container.querySelector('[data-markdown-variant="compact"]')).toBeNull()
  })

  it('frames leading frontmatter as a key/value list instead of body text', async () => {
    const read = reader(
      { entries: [{ path: 'docs/notes.md', title: '备注' }] },
      { 'docs/notes.md': '---\ntitle: 甲\ntags:\n  - a\n---\n\n正文' },
    )
    const { container } = render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('正文')).toBeTruthy())
    const box = container.querySelector('[data-dev-kit-docs-frontmatter]')
    expect(box?.querySelector('dt')?.textContent).toBe('title')
    expect(box?.querySelector('dd')?.textContent).toBe('甲')
    // A collection keeps its authored block rather than collapsing to one line.
    expect(box?.querySelectorAll('dd')[1]?.textContent).toBe('- a')
    // The delimiters and the metadata never reach the Markdown body.
    expect(container.textContent).not.toContain('---')
  })

  it('keeps frontmatter verbatim when it is not a flat mapping', async () => {
    const read = reader(
      { entries: [{ path: 'docs/notes.md', title: '备注' }] },
      { 'docs/notes.md': '---\n- 甲\n- 乙\n---\n\n正文' },
    )
    const { container } = render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('正文')).toBeTruthy())
    const box = container.querySelector('[data-dev-kit-docs-frontmatter]')
    expect(box?.querySelector('pre')?.textContent).toBe('- 甲\n- 乙')
    expect(box?.querySelector('dl')).toBeNull()
  })

  it('resolves a relative image beside the document through the file route', async () => {
    const read = reader(
      { entries: [{ path: 'docs/notes.md', title: '备注' }] },
      { 'docs/notes.md': '![图](img/a.png)' },
    )
    const { container } = render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(container.querySelector('img')).toBeTruthy())
    const src = container.querySelector('img')?.getAttribute('src') ?? ''
    expect(src).toContain('/api/file?path=')
    expect(decodeURIComponent(src)).toContain('/ws/docs/img/a.png')
  })

  it('hides the directory when a Session has one document', async () => {
    const read = reader({ entries: [{ path: 'docs/notes.md', title: '备注' }] }, { 'docs/notes.md': '# 备注' })
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('备注')).toBeTruthy())
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('shows the directory and switches documents', async () => {
    const read = reader(
      {
        entries: [
          { path: 'docs/a.md', title: '甲' },
          { path: 'docs/b.md', title: '乙' },
        ],
      },
      { 'docs/a.md': '# 甲文', 'docs/b.md': '# 乙文' },
    )
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('甲文')).toBeTruthy())
    const nav = screen.getByRole('navigation')
    expect(within(nav).getByRole('button', { name: '甲' }).getAttribute('aria-current')).toBe('page')
    within(nav).getByRole('button', { name: '乙' }).click()
    await waitFor(() => expect(screen.getByText('乙文')).toBeTruthy())
    expect(within(nav).getByRole('button', { name: '乙' }).getAttribute('aria-current')).toBe('page')
  })

  it('keeps the current document when a switch fails', async () => {
    const read = reader(
      {
        entries: [
          { path: 'docs/a.md', title: '甲' },
          { path: 'docs/b.md', title: '乙' },
        ],
      },
      { 'docs/a.md': '# 甲文' },
    )
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('甲文')).toBeTruthy())
    within(screen.getByRole('navigation')).getByRole('button', { name: '乙' }).click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.getByText('甲文')).toBeTruthy()
  })

  it('reports an unavailable document instead of an endless loading body', async () => {
    const read = reader({ entries: [{ path: 'docs/a.md', title: '甲' }] })
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText(__pure.COPY.en.retry)).toBeTruthy())
  })

  it('shows the empty state when there are no documents', async () => {
    const read = reader({ entries: [] })
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText(__pure.COPY.en.empty)).toBeTruthy())
  })

  it('shows a retry action on failure', async () => {
    const read = vi.fn<Read>().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) })
    render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText(__pure.COPY.en.retry)).toBeTruthy())
  })

  it('fetches the listing once per session and does not loop on default props', async () => {
    // Regression: defaults created inside the component changed identity every
    // render and, as effect dependencies, refetched forever.
    const read = reader({ entries: [{ path: 'docs/notes.md', title: '主' }] }, { 'docs/notes.md': '# 主' })
    const listingCalls = (): number => read.mock.calls.filter(([url]) => !url.includes(DOC_ROUTE)).length
    const view = render(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await waitFor(() => expect(screen.getByText('主')).toBeTruthy())
    expect(listingCalls()).toBe(1)
    view.rerender(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    view.rerender(<SessionDocsBody sessionId="seat" read={read} t={t} />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(listingCalls()).toBe(1)
  })

  it('does not fetch while hidden', () => {
    const read = reader({ entries: [] })
    render(<SessionDocsBody sessionId="seat" visible={false} read={read} t={t} />)
    expect(read).not.toHaveBeenCalled()
  })

  it('ignores a late response for another session', async () => {
    let resolveFirst: ((value: Awaited<ReturnType<Read>>) => void) | undefined
    const read = vi.fn<Read>().mockImplementation(
      () =>
        new Promise<Awaited<ReturnType<Read>>>((resolve) => {
          resolveFirst = resolve
        }),
    )
    const view = render(<SessionDocsBody sessionId="a" read={read} t={t} />)
    view.rerender(<SessionDocsBody sessionId="b" read={read} t={t} />)
    resolveFirst?.(response({ entries: [{ path: 'docs/old.md', title: '旧会话' }] }))
    await waitFor(() => expect(screen.queryByText('旧会话')).toBeNull())
  })
})
