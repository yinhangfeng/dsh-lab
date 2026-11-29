import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSessionDocsService } from '../../src/session-docs/service.ts'
describe('public optional service lookup', () => {
  it('does not read undeclared registry properties after Cordis get returns undefined', () => {
    const ctx = {
      get: (name: string) => (name === 'sessions' ? { get: () => ({ header: { cwd: '/workspace' } }) } : undefined),
      get workspaceRegistry() {
        throw new Error('undeclared inject')
      },
    } as unknown as Context
    expect(createSessionDocsService(ctx).workspaceFor('s')).toBe('/workspace')
  })
  it('still permits plain non-Cordis adapters with no get method', () => {
    const ctx = { sessions: { get: () => ({ header: { cwd: '/plain' } }) } } as unknown as Context
    expect(createSessionDocsService(ctx).workspaceFor('s')).toBe('/plain')
  })
})
