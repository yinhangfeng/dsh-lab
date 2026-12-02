import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSessionDocsService } from '../../src/session-docs/service.ts'
describe('public optional service lookup', () => {
  it('does not read undeclared registry properties after Cordis get returns undefined', async () => {
    const ctx = {
      get: (name: string) => (name === 'sessions' ? { get: () => ({ header: { cwd: '/workspace' } }) } : undefined),
      get workspaceRegistry() {
        throw new Error('undeclared inject')
      },
    } as unknown as Context
    expect(await createSessionDocsService(ctx).target('s')).toEqual({ workspace: '/workspace', session: 's' })
  })
  it('still permits plain non-Cordis adapters with no get method', async () => {
    const ctx = { sessions: { get: () => ({ header: { cwd: '/plain' } }) } } as unknown as Context
    expect(await createSessionDocsService(ctx).target('s')).toEqual({ workspace: '/plain', session: 's' })
  })
  it('reports an unresolvable workspace as an unknown session', async () => {
    const ctx = { get: () => undefined } as unknown as Context
    const service = createSessionDocsService(ctx)
    expect(await service.site('s')).toBe('unknown-session')
    expect(await service.document('s', 'docs/notes.md')).toBe('unknown-session')
  })
  it('falls back to the session itself when no tree service is present', async () => {
    const ctx = {
      get: (name: string) =>
        name === 'sessions'
          ? { get: (id: string) => ({ header: { id, cwd: `/ws/${id}` } }) }
          : name === 'agents'
            ? { get: () => undefined }
            : undefined,
    } as unknown as Context
    expect(await createSessionDocsService(ctx).target('child')).toEqual({ workspace: '/ws/child', session: 'child' })
  })
})
