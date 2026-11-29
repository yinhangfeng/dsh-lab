// @vitest-environment jsdom
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'tsdown'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyStylesheet, cssModules, stylesheetModule } from '../css-modules.ts'
import { pluginBundles } from '../tsdown-preset.ts'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  document.querySelectorAll('style[data-plugin-css]').forEach((tag) => tag.remove())
})

describe('client stylesheet classification', () => {
  it.each([
    ['./a.module.css', 'module'],
    ['./a.css', 'global'],
    ['./a.css?inline', 'inline'],
    ['../deep/x.module.css', 'module'],
  ])('classifies %s as %s', (source, kind) => {
    expect(classifyStylesheet(source)).toBe(kind)
  })
  it('ignores non-stylesheet and package specifiers', () => {
    expect(classifyStylesheet('./a.ts')).toBeUndefined()
    expect(classifyStylesheet('@xterm/xterm/css/xterm.css')).toBeUndefined()
  })
})

describe('compiled stylesheet modules', () => {
  it('hashes local class names and exports the class map', () => {
    const code = stylesheetModule(
      '@vuact/fixture',
      '/pkg/src/client/Panel.module.css',
      '.root{color:red}.title{font-weight:600}',
      'module',
    )
    expect(code).toContain('export default')
    const map = JSON.parse(/export default (\{.*\});$/s.exec(code)![1]!) as Record<string, string>
    expect(Object.keys(map).sort()).toEqual(['root', 'title'])
    expect(map.root).toMatch(/^[a-z0-9]+_root$/i)
    expect(map.root).not.toBe(map.title)
    expect(code).toContain('data-plugin-css')
  })

  it('injects exactly one tagged style per stylesheet, even across repeated evaluation', () => {
    const code = stylesheetModule('@vuact/fixture', '/pkg/src/client/Panel.module.css', '.root{color:red}', 'module')
    const evaluate = new Function(code.replace(/export default .*$/s, 'return undefined'))
    evaluate()
    evaluate()
    const tags = document.querySelectorAll('style[data-plugin-css]')
    expect(tags).toHaveLength(1)
    expect(tags[0]!.getAttribute('data-plugin')).toBe('@vuact/fixture')
    expect(tags[0]!.getAttribute('data-plugin-css')).toBe('@vuact/fixture/Panel.module.css')
    expect(tags[0]!.textContent).toContain('color:red')
  })

  it('injects a plain stylesheet without exporting a class map', () => {
    const code = stylesheetModule('@vuact/fixture', '/pkg/src/client/global.css', ':root{--x:1}', 'global')
    expect(code).toContain('export {};')
    expect(code).not.toContain('export default')
  })

  it('exports inline text without injecting a tag', () => {
    const code = stylesheetModule('@vuact/fixture', '/pkg/src/client/theme.css', ':root{--x:1}', 'inline')
    expect(code).toBe('export default ":root{--x:1}";')
    expect(code).not.toContain('createElement')
  })
})

describe('stylesheet plugin inside the real client build', () => {
  it('bundles a CSS module import into the closure factory with hashed classes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-lab-css-'))
    directories.push(directory)
    await mkdir(join(directory, 'src/client'), { recursive: true })
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name: '@vuact/css-fixture', version: '0.0.0', type: 'module' }),
    )
    await writeFile(
      join(directory, 'src/client/Panel.module.css'),
      '.root{display:flex}.label{color:var(--dsw-alias-label-primary)}',
    )
    await writeFile(
      join(directory, 'src/client/index.ts'),
      [
        "import css from './Panel.module.css'",
        'export const className = css.root',
        'export const labelClass = css.label',
      ].join('\n'),
    )
    const configs = await pluginBundles(directory, [
      { source: 'src/client/index.ts', id: '@vuact/css-fixture', file: 'client.js' },
    ])
    await build({ ...configs.at(-1)!, config: false, cwd: directory })
    const { readFile } = await import('node:fs/promises')
    const bundle = await readFile(join(directory, 'lib/client.js'), 'utf8')
    expect(bundle).toContain('__ModuleLoader__')
    expect(bundle).toContain('data-plugin-css')
    expect(bundle).toMatch(/[a-z0-9]+_root/i)
    expect(bundle).toContain('var(--dsw-alias-label-primary)')
    expect(bundle).not.toContain("import css from './Panel.module.css'")
  }, 30_000)

  it('leaves package stylesheets to the bundler instead of claiming them', () => {
    const plugin = cssModules('@vuact/fixture')
    const resolve = plugin.resolveId as (source: string, importer?: string) => unknown
    expect(resolve('@xterm/xterm/css/xterm.css', '/pkg/src/client/a.tsx')).toBeNull()
    expect(resolve('./a.module.css', '/pkg/src/client/a.tsx')).toEqual({
      id: '\0dsh-css:/pkg/src/client/a.module.css.mjs',
    })
  })
})
