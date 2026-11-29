import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { transform } from 'lightningcss'
import type { TsdownPlugin } from 'tsdown'

/**
 * CSS Modules and stylesheet inlining for closure-factory client bundles.
 *
 * Mirrors the official DSH contract: `x.module.css` compiles to a hashed class
 * map and injects one tagged `<style>` when the factory runs; `x.css?inline`
 * exports the text; a plain `x.css` import injects without a class map.
 *
 * Virtual ids end in `.mjs` on purpose — tsdown's own CSS pipeline matches ids
 * ending in `.css` and would require `@tsdown/css` plus a separate asset route.
 *
 * Known limitation: relative `url()` references are left verbatim, because this
 * preset emits no CSS assets. Use theme tokens, colors and gradients, or inline
 * data URIs, until asset emission is added deliberately.
 */
const MODULE_PREFIX = '\0dsh-css:',
  GLOBAL_PREFIX = '\0dsh-global-css:',
  INLINE_PREFIX = '\0dsh-inline-css:',
  VIRTUAL_SUFFIX = '.mjs',
  INLINE_QUERY = '?inline'

export type StylesheetKind = 'module' | 'global' | 'inline'

export interface Stylesheet {
  kind: StylesheetKind
  file: string
}

/**
 * Classify a relative or absolute stylesheet specifier.
 * Bare package stylesheets stay with the bundler's own resolution.
 */
export function classifyStylesheet(source: string): StylesheetKind | undefined {
  if (!source.startsWith('.') && !isAbsolute(source)) return undefined
  const specifier = source.split('?')[0] ?? ''
  if (source.endsWith(INLINE_QUERY) && specifier.endsWith('.css')) return 'inline'
  if (specifier.endsWith('.module.css')) return 'module'
  if (specifier.endsWith('.css')) return 'global'
  return undefined
}

/** Style injection prologue shared by module and global stylesheets. */
function injectionPrologue(pluginId: string, file: string, css: string): string {
  const tagId = `${pluginId}/${basename(file)}`
  return [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(tagId)};`,
    "if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {",
    "  const tag = document.createElement('style');",
    `  tag.dataset.plugin = ${JSON.stringify(pluginId)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
  ].join('\n')
}

/** Compile one stylesheet into the module source the bundle should contain. */
export function stylesheetModule(pluginId: string, file: string, css: string, kind: StylesheetKind): string {
  if (kind === 'inline') return `export default ${JSON.stringify(css)};`
  if (kind === 'global') return `${injectionPrologue(pluginId, file, css)}\nexport {};`
  const { code, exports } = transform({
    filename: file,
    code: Buffer.from(css),
    cssModules: { pattern: '[hash]_[local]' },
    minify: true,
  })
  const classMap: Record<string, string> = {}
  for (const [local, value] of Object.entries(exports ?? {}).sort(([left], [right]) => (left < right ? -1 : 1)))
    classMap[local] = value.name
  return `${injectionPrologue(pluginId, file, code.toString())}\nexport default ${JSON.stringify(classMap)};`
}

/**
 * Resolve and load stylesheets for one client entry.
 * @param pluginId - module-table id, used as the style tag's owning plugin.
 */
export function cssModules(pluginId: string): TsdownPlugin {
  const kinds = new Map<string, { kind: StylesheetKind; file: string }>()
  const prefix = (kind: StylesheetKind): string =>
    kind === 'module' ? MODULE_PREFIX : kind === 'global' ? GLOBAL_PREFIX : INLINE_PREFIX
  return {
    name: 'dsh-lab-css-modules',
    resolveId(source, importer) {
      const kind = classifyStylesheet(source)
      if (kind === undefined) return null
      if (importer === undefined) return null
      const file = resolve(dirname(importer), source.split('?')[0] ?? source)
      const id = `${prefix(kind)}${file}${VIRTUAL_SUFFIX}`
      kinds.set(id, { kind, file })
      return { id }
    },
    async load(id) {
      const entry = kinds.get(id)
      if (entry === undefined) return null
      const css = await readFile(entry.file, 'utf8')
      return { code: stylesheetModule(pluginId, entry.file, css, entry.kind), moduleType: 'js' }
    },
  }
}
