import { describe, expect, it } from 'vitest'
import { normalizeGwmConfig } from '../../src/gwm/config.js'

describe('normalizeGwmConfig', () => {
  it('defaults to the enabled built-in source', () => {
    expect(normalizeGwmConfig(undefined)).toEqual({
      enabled: true,
      source: 'builtin',
      globalExecutable: '',
      notes: [],
    })
  })

  it('keeps an explicit global source and absolute executable', () => {
    expect(normalizeGwmConfig({ enabled: true, source: 'global', globalExecutable: '/opt/gwm' })).toEqual({
      enabled: true,
      source: 'global',
      globalExecutable: '/opt/gwm',
      notes: [],
    })
  })

  it('treats a missing source as the default without reporting it', () => {
    expect(normalizeGwmConfig({ enabled: true } as never)).toEqual({
      enabled: true,
      source: 'builtin',
      globalExecutable: '',
      notes: [],
    })
  })

  it('falls back to builtin for an unknown source and reports it', () => {
    expect(normalizeGwmConfig({ enabled: true, source: 'weird', globalExecutable: '' })).toMatchObject({
      source: 'builtin',
      notes: ['source-invalid'],
    })
  })

  it('drops a relative executable and reports it', () => {
    expect(normalizeGwmConfig({ enabled: true, source: 'global', globalExecutable: 'bin/gwm' })).toMatchObject({
      globalExecutable: '',
      notes: ['executable-not-absolute'],
    })
  })

  it('honours the master switch', () => {
    expect(normalizeGwmConfig({ enabled: false, source: 'builtin', globalExecutable: '' })).toMatchObject({
      enabled: false,
    })
  })
})
