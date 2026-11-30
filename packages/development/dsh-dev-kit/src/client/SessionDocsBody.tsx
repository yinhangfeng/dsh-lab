import * as React from 'react'
import {
  Button,
  MarkdownText,
  StateDot,
  Tooltip,
  IconRefreshOutlineRegular,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isHostRouteProtocol } from './host-origin.ts'
import { parseFrontmatterFields, splitFrontmatter } from './docs-frontmatter.ts'
import { markdownImageUrl } from './docs-images.ts'
import css from './SessionDocsBody.module.css'

/** Copy for the viewer; the Host skill body is separate. */
export const COPY = {
  en: {
    title: 'Docs',
    description: 'Markdown documents for this Session, kept out of the repository',
    empty: 'No documents for this Session yet.',
    emptyHint: 'Write a Markdown file under this Session\u2019s docs directory to see it here.',
    loading: 'Loading documents\u2026',
    unavailable: 'Documents are unavailable right now.',
    retry: 'Retry',
    refresh: 'Refresh',
    documents: 'Documents',
    copy: 'Copy',
    copied: 'Copied',
    footnotes: 'Footnotes',
    codeBlock: 'Code block',
    wrapLines: 'Wrap lines',
    unwrapLines: 'Do not wrap lines',
  },
  zh: {
    title: '文档',
    description: '本会话的 Markdown 文档，不进入仓库',
    empty: '本会话还没有文档。',
    emptyHint: '把 Markdown 文件放进本会话的 docs 目录，就会出现在这里。',
    loading: '正在加载文档\u2026',
    unavailable: '文档暂不可用。',
    retry: '重试',
    refresh: '刷新',
    documents: '文档',
    copy: '复制',
    copied: '已复制',
    footnotes: '脚注',
    codeBlock: '代码块',
    wrapLines: '自动换行',
    unwrapLines: '取消自动换行',
  },
} as const
export type LocaleKey = keyof typeof COPY.en
export type Translate = (key: LocaleKey) => string

/** One document in the site listing. */
export interface DocEntry {
  path: string
  title: string
}
/** What the site endpoint returns: the document directory, and nothing else. */
export interface SitePayload {
  entries: DocEntry[]
}

/** Read function seam so the body is testable without a network. */
export type Read = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/**
 * Module-level defaults. They must be reference-stable: a default created inside
 * the component changes identity on every render and, as an effect dependency,
 * would re-run the fetch forever.
 */
const defaultRead: Read = (url, init) => window.fetch(url, init)
const defaultTranslate: Translate = (key) => COPY.zh[key]

/** Workspace-relative prefix the Host puts in front of every document path. */
const DOCS_PREFIX = 'docs/'

/**
 * Narrow a payload defensively: the wire is untrusted, so every field is checked
 * before it can reach the renderer.
 */
export function parseSite(value: unknown): SitePayload {
  const record = (input: unknown): Record<string, unknown> | undefined =>
    input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined
  const root = record(value)
  if (!root) return { entries: [] }
  const entries: DocEntry[] = []
  for (const item of Array.isArray(root.entries) ? root.entries : []) {
    const entry = record(item)
    if (!entry || typeof entry.path !== 'string' || typeof entry.title !== 'string') continue
    entries.push({ path: entry.path, title: entry.title })
  }
  return { entries }
}

/** Same-origin URL for one endpoint, refusing any other route or origin. */
export function routeUrl(path: string, query: Record<string, string>, doc?: Document, location?: Location): string {
  const base = new URL(doc?.baseURI ?? location?.href ?? 'http://invalid/')
  const url = new URL(path.slice(1), base)
  if (
    !isHostRouteProtocol(url.protocol) ||
    url.origin !== base.origin ||
    (location?.origin && url.origin !== location.origin)
  )
    throw new Error('invalid-origin')
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  return url.href
}

/**
 * Nesting depth of a document path, used to indent the directory listing.
 * `docs/notes.md` is 0 and `docs/design/notes.md` is 1.
 */
export function depthOf(path: string): number {
  const relative = path.startsWith(DOCS_PREFIX) ? path.slice(DOCS_PREFIX.length) : path
  return Math.max(0, relative.split('/').length - 1)
}

/**
 * Resolve a Markdown link inside the document to a site-relative document path.
 * Returns `undefined` for anything that is not a relative Markdown file, so the
 * renderer leaves external links to the browser.
 */
export function resolveDocLink(currentPath: string, href: string): string | undefined {
  if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return undefined
  if (!/\.md($|[?#])/i.test(href)) return undefined
  const clean = href.split(/[?#]/)[0]!
  const baseParts = currentPath.split('/').slice(0, -1)
  const stack = clean.startsWith('/') ? [] : [...baseParts]
  for (const part of clean.replace(/^\//, '').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
      continue
    }
    stack.push(part)
  }
  const joined = stack.join('/')
  return joined && !joined.split('/').includes('..') ? joined : undefined
}

/**
 * Localized chrome for the Markdown renderer. A new identity discards its
 * render cache, so this is built once per locale rather than per render.
 * The fence toolbar labels are the official document preview's own strings, so
 * a code block reads the same in both viewers.
 */
function useMarkdownLabels(t: Translate) {
  return React.useMemo(
    () => ({
      code: {
        copyLabel: t('copy'),
        copiedLabel: t('copied'),
        toolbarLabels: { codeLabel: t('codeBlock'), wrapLabel: t('wrapLines'), unwrapLabel: t('unwrapLines') },
      },
      footnotes: t('footnotes'),
    }),
    [t],
  )
}

export interface SessionDocsBodyProps {
  sessionId: string
  visible?: boolean
  t?: Translate
  read?: Read
}

type Status = 'loading' | 'ready' | 'error'

/**
 * Read-only Markdown viewer.
 *
 * The docs directory *is* the navigation: there is no privileged main document,
 * so the listing is the left column and the body opens the first document. A
 * Session with a single document hides the listing, because a one-row directory
 * is not a choice.
 */
export function SessionDocsBody({
  sessionId,
  visible = true,
  t = defaultTranslate,
  read = defaultRead,
}: SessionDocsBodyProps): React.JSX.Element {
  const [state, setState] = React.useState<{ owner: string; status: Status; site?: SitePayload }>({
    owner: sessionId,
    status: 'loading',
  })
  const [current, setCurrent] = React.useState<string | undefined>(undefined)
  const [doc, setDoc] = React.useState<
    { path: string; content: string; absolutePath?: string | undefined } | undefined
  >(undefined)
  const [docError, setDocError] = React.useState<string | undefined>(undefined)
  const [nonce, setNonce] = React.useState(0)

  const fetchDoc = React.useCallback(
    async (path: string): Promise<{ content: string; path?: string } | undefined> => {
      try {
        const url = routeUrl('/dev-kit/api/docs/document', { sessionId, path }, window.document, window.location)
        const response = await read(url, { credentials: 'same-origin' })
        if (!response.ok) return undefined
        const payload = (await response.json()) as { content?: unknown; path?: unknown }
        if (typeof payload?.content !== 'string') return undefined
        return typeof payload.path === 'string'
          ? { content: payload.content, path: payload.path }
          : { content: payload.content }
      } catch {
        return undefined
      }
    },
    [read, sessionId],
  )

  React.useEffect(() => {
    if (!visible || !sessionId) return undefined
    let active = true
    const controller = new AbortController()
    setState({ owner: sessionId, status: 'loading' })
    setDoc(undefined)
    setDocError(undefined)
    setCurrent(undefined)
    const load = async (): Promise<void> => {
      try {
        const url = routeUrl('/dev-kit/api/docs', { sessionId }, window.document, window.location)
        const response = await read(url, { signal: controller.signal, credentials: 'same-origin' })
        if (!response.ok) throw new Error(String(response.status))
        const site = parseSite(await response.json())
        if (!active) return
        setState({ owner: sessionId, status: 'ready', site })
        // Open the first document, so a Session with one document needs no click.
        const first = site.entries[0]
        if (!first) return
        setCurrent(first.path)
        const loaded = await fetchDoc(first.path)
        if (!active) return
        if (loaded === undefined) setDocError(first.path)
        else setDoc({ path: first.path, content: loaded.content, absolutePath: loaded.path })
      } catch {
        if (active && !controller.signal.aborted) setState({ owner: sessionId, status: 'error' })
      }
    }
    void load()
    return () => {
      active = false
      controller.abort()
    }
  }, [sessionId, visible, nonce, read, fetchDoc])

  const openDoc = React.useCallback(
    async (path: string): Promise<void> => {
      const loaded = await fetchDoc(path)
      // A failed navigation leaves the current document in place.
      if (loaded === undefined) return
      setDocError(undefined)
      setCurrent(path)
      setDoc({ path, content: loaded.content, absolutePath: loaded.path })
    },
    [fetchDoc],
  )

  const retry = (): void => setNonce((value) => value + 1)
  const markdownLabels = useMarkdownLabels(t)
  // The official preview splits frontmatter before parsing, so the body it hands
  // the renderer never contains the metadata block; split here for the same DOM.
  const content = doc?.content
  const split = React.useMemo(() => (content === undefined ? undefined : splitFrontmatter(content)), [content])
  // Relative image destinations resolve beside the document, through the same
  // authenticated file route the official preview uses.
  const absolutePath = doc?.absolutePath
  const pathImages = React.useMemo<MarkdownPathImages>(
    () => ({ resolve: (value: string) => markdownImageUrl(window.document.baseURI, absolutePath, value) }),
    [absolutePath],
  )
  const owned = state.owner === sessionId
  const site = owned ? state.site : undefined

  if (!sessionId)
    return (
      <div className={css.status}>
        <StateDot state="idle" />
        <span>{t('unavailable')}</span>
      </div>
    )
  if (!owned || state.status === 'loading')
    return (
      <div className={css.status}>
        <StateDot state="ongoing" />
        <span>{t('loading')}</span>
      </div>
    )
  if (state.status === 'error')
    return (
      <div className={css.status} role="alert">
        <StateDot state="error" />
        <span>{t('unavailable')}</span>
        <Button variant="ghost" size="sm" icon={<IconRefreshOutlineRegular size={14} />} onClick={retry}>
          {t('retry')}
        </Button>
      </div>
    )
  if (!site || site.entries.length === 0)
    return (
      <div className={css.empty}>
        <div className={css.emptyTitle}>{t('empty')}</div>
        <div className={css.emptyHint}>{t('emptyHint')}</div>
      </div>
    )

  const entries = site.entries
  const showDirectory = entries.length > 1
  return (
    <div className={css.root}>
      <div className={css.bar}>
        <span className={css.spacer} />
        <Tooltip label={t('refresh')}>
          <Button
            variant="ghost"
            size="sm"
            icon={<IconRefreshOutlineRegular size={14} />}
            aria-label={t('refresh')}
            onClick={retry}
          />
        </Tooltip>
      </div>
      <div className={css.main}>
        {showDirectory && (
          <nav className={css.directory} aria-label={t('documents')}>
            {entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                title={entry.path}
                aria-current={entry.path === current ? 'page' : undefined}
                className={entry.path === current ? `${css.docLink} ${css.docLinkActive}` : css.docLink}
                style={{ paddingLeft: 10 + depthOf(entry.path) * 12 }}
                onClick={() => void openDoc(entry.path)}
              >
                {entry.title}
              </button>
            ))}
          </nav>
        )}
        <div className={css.body}>
          {doc !== undefined ? (
            <>
              {split === undefined ? null : <FrontmatterBox source={split.source} />}
              <MarkdownText text={split?.body ?? doc.content} labels={markdownLabels} pathImages={pathImages} />
            </>
          ) : docError !== undefined ? (
            <div className={css.status} role="alert">
              <StateDot state="error" />
              <span>{t('unavailable')}</span>
              <Button variant="ghost" size="sm" icon={<IconRefreshOutlineRegular size={14} />} onClick={retry}>
                {t('retry')}
              </Button>
            </div>
          ) : (
            <div className={css.status}>
              <StateDot state="ongoing" />
              <span>{t('loading')}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Frame a leading YAML block the way the official preview does: a bordered
 * metadata box above the body, never heading text.
 *
 * The official viewer renders a key/value list; this one reads the same
 * top-level fields with a small line-based subset and falls back to the authored
 * text for anything it cannot attribute — the official fallback too.
 * @param props.source - YAML between the frontmatter delimiters.
 * @returns the metadata box.
 */
function FrontmatterBox({ source }: { source: string }): React.JSX.Element {
  const fields = React.useMemo(() => parseFrontmatterFields(source), [source])
  return (
    <div className={css.frontmatter} data-dev-kit-docs-frontmatter>
      {fields === undefined ? (
        <pre className={css.frontmatterSource}>{source}</pre>
      ) : fields.length === 0 ? null : (
        <dl className={css.fields}>
          {fields.map((field, index) => (
            <div key={index} className={css.field}>
              <dt className={css.key}>{field.key}</dt>
              <dd className={field.block ? css.block : css.value}>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

export const __pure = { parseSite, routeUrl, resolveDocLink, depthOf, splitFrontmatter, COPY }
