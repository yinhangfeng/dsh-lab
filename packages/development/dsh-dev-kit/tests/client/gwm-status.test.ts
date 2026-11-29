import { describe, expect, it } from 'vitest'
import { gwmStatusText, gwmStatusView, type GwmStatusView } from '../../src/client/gwm-status.ts'

const labels = {
  gwmStatusBuiltin: 'Built-in',
  gwmStatusGlobal: 'Global',
  gwmStatusActive: 'Active',
  gwmStatusPath: 'PATH',
  gwmStatusInjected: 'injected',
  gwmStatusNotInjected: 'not injected',
  gwmStatusMissing: 'not found',
  gwmBuiltin: 'builtin',
  gwmGlobal: 'global',
}
const t = (key: keyof typeof labels) => labels[key]

describe('gwmStatusView', () => {
  it('rejects non-objects and unknown schema versions', () => {
    for (const body of [undefined, null, 3, 'status']) expect(gwmStatusView(body)).toBeUndefined()
    expect(gwmStatusView({ schemaVersion: 2 })).toBeUndefined()
  })

  it('defaults every unknown field instead of claiming success', () => {
    expect(gwmStatusView({ schemaVersion: 1 })).toEqual({
      builtinAvailable: false,
      builtinVersion: undefined,
      globalAvailable: false,
      globalVersion: undefined,
      source: 'builtin',
      pathInjected: false,
    })
    expect(gwmStatusView({ schemaVersion: 1, builtin: null, global: 'x' })).toMatchObject({
      builtinAvailable: false,
      globalAvailable: false,
    })
  })

  it('keeps only non-empty string versions and explicit booleans', () => {
    expect(
      gwmStatusView({
        schemaVersion: 1,
        source: 'global',
        pathInjected: true,
        builtin: { available: true, version: '' },
        global: { available: true, version: '1.2.3' },
      }),
    ).toEqual({
      builtinAvailable: true,
      builtinVersion: undefined,
      globalAvailable: true,
      globalVersion: '1.2.3',
      source: 'global',
      pathInjected: true,
    })
    expect(gwmStatusView({ schemaVersion: 1, builtin: { available: true, version: 7 } })).toMatchObject({
      builtinAvailable: true,
      builtinVersion: undefined,
    })
  })
})

describe('gwmStatusText', () => {
  const view = (patch: Partial<GwmStatusView> = {}): GwmStatusView => ({
    builtinAvailable: true,
    builtinVersion: '0.0.23',
    globalAvailable: false,
    globalVersion: undefined,
    source: 'builtin',
    pathInjected: true,
    ...patch,
  })

  it('shows proved versions and the active source', () => {
    expect(gwmStatusText(view(), t)).toBe('Built-in 0.0.23 · Global not found · Active builtin · PATH injected')
    expect(
      gwmStatusText(view({ source: 'global', globalAvailable: true, globalVersion: '1.0.0', pathInjected: false }), t),
    ).toBe('Built-in 0.0.23 · Global 1.0.0 · Active global · PATH not injected')
  })

  it('marks an available source without a version as unknown rather than zero', () => {
    expect(gwmStatusText(view({ builtinVersion: undefined }), t)).toContain('Built-in ?')
  })
})
