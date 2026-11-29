import { describe, expect, it } from 'vitest'
import { bundlePatchRows } from '../package-check.mjs'
import { clientDeclarationOrder } from '../compile-client-types.mjs'

const devKit = '@vuact/dsh-dev-kit'
const shellOverride = { id: 'ui-sidebar', name: '@deepseek-ai/dsh-client-ui-sidebar', disabled: true }
const insert = { insert: [{ id: 'dev-kit', name: devKit }] }

// Pure policy checks: no packaging, installation, profile writes or Host activity.
describe('dev-kit sidebar shell patch boundary', () => {
  it('accepts only the reviewed native shell override followed by its own insert', () => {
    expect(bundlePatchRows([shellOverride, insert], devKit)).toEqual(insert.insert)
    expect(
      bundlePatchRows([{ disabled: true, name: shellOverride.name, id: shellOverride.id }, insert], devKit),
    ).toEqual(insert.insert)
  })

  it.each([
    { ...shellOverride, id: 'ui-workspace' },
    { ...shellOverride, name: '@deepseek-ai/dsh-client-ui-workspace' },
    { ...shellOverride, disabled: false },
    { ...shellOverride, config: {} },
    { id: shellOverride.id, disabled: true },
  ])('refuses a changed, widened or incomplete core override', (override) => {
    expect(() => bundlePatchRows([override, insert], devKit)).toThrow('patch')
  })

  it('rejects later overrides, reordered operations and disabled inserted rows', () => {
    expect(() => bundlePatchRows([shellOverride, insert, shellOverride], devKit)).toThrow('patch')
    expect(() => bundlePatchRows([insert, shellOverride], devKit)).toThrow('patch')
    expect(() =>
      bundlePatchRows([shellOverride, { insert: [{ ...insert.insert[0], disabled: true }] }], devKit),
    ).toThrow('patch')
    expect(() => bundlePatchRows([shellOverride, { insert: [{ id: 'other', name: devKit }] }], devKit)).toThrow('patch')
  })

  it('keeps other capabilities insert-only', () => {
    const otherInsert = { insert: [{ id: 'other', name: '@vuact/dsh-preset-manager' }] }
    expect(() => bundlePatchRows([shellOverride, otherInsert], '@vuact/dsh-preset-manager')).toThrow('patch')
    expect(() => bundlePatchRows([], '@unreviewed/plugin')).toThrow('No release rules')
  })
})

describe('public Client declaration ordering', () => {
  const entry = (name: string, devDependencies: Record<string, string> = {}) => ({
    manifest: { name, devDependencies },
    config: `${name}/tsconfig.client.json`,
  })

  it('builds a local contract before its consumer independently of directory order', () => {
    const consumer = entry('@vuact/dsh-dev-kit', { '@lab/local-contract': 'workspace:*', react: '18.3.1' })
    const provider = entry('@lab/local-contract')
    expect(clientDeclarationOrder([consumer, provider]).map((item) => item.manifest.name)).toEqual([
      provider.manifest.name,
      consumer.manifest.name,
    ])
    expect(clientDeclarationOrder([provider, consumer]).map((item) => item.manifest.name)).toEqual([
      provider.manifest.name,
      consumer.manifest.name,
    ])
  })

  it('ignores external contracts and produces stable ordering for unrelated packages', () => {
    const a = entry('a', { '@deepseek-ai/dsh-client-ui-slots': '0.2.2-rc.5' })
    const b = entry('b')
    expect(clientDeclarationOrder([b, a])).toEqual([a, b])
  })

  it('refuses local cycles and duplicate package names before generating artifacts', () => {
    expect(() => clientDeclarationOrder([entry('a', { b: 'workspace:*' }), entry('b', { a: 'workspace:*' })])).toThrow(
      'cycle',
    )
    expect(() => clientDeclarationOrder([entry('a'), entry('a')])).toThrow('Duplicate')
  })
})
