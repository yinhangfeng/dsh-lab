import { describe, expect, it, vi } from 'vitest'
import { DOCS_SESSION_ENV, registerDocsSessionEnv } from '../../src/session-docs/env.ts'

const agent = (id: string) => ({ session: { header: { id } } })

/** Registry double that records the contributor it was handed. */
function registry() {
  const release = vi.fn()
  const register = vi.fn(() => release)
  return { register, release }
}

type Contributor = {
  name: string
  variables: Record<string, { description: string }>
  resolve: (execution: { agent?: unknown }) => Record<string, string>
}

function contributorOf(shellEnv: { register: { mock: { calls: unknown[][] } } }): Contributor {
  return shellEnv.register.mock.calls[0]![0] as Contributor
}

describe('registerDocsSessionEnv', () => {
  it('publishes the conversation root, not the calling session', () => {
    const shellEnv = registry()
    const result = registerDocsSessionEnv(shellEnv as never, () => ({ rootOf: () => agent('root') }), true)
    expect(result.release).toBe(shellEnv.release)
    const contributor = contributorOf(shellEnv)
    expect(contributor.name).toBe('dev-kit-session-docs')
    expect(contributor.variables[DOCS_SESSION_ENV]?.description).toBeTruthy()
    expect(contributor.resolve({ agent: agent('child') })).toEqual({ [DOCS_SESSION_ENV]: 'root' })
  })

  it('publishes the session itself when the agent has no tree', () => {
    const shellEnv = registry()
    registerDocsSessionEnv(shellEnv as never, () => undefined, true)
    expect(contributorOf(shellEnv).resolve({ agent: agent('solo') })).toEqual({ [DOCS_SESSION_ENV]: 'solo' })
  })

  it('publishes nothing for a shell call outside an agent', () => {
    const shellEnv = registry()
    registerDocsSessionEnv(shellEnv as never, () => undefined, true)
    expect(contributorOf(shellEnv).resolve({})).toEqual({})
  })

  it('does nothing when disabled', () => {
    const shellEnv = registry()
    expect(registerDocsSessionEnv(shellEnv as never, () => undefined, false)).toEqual({ reason: 'disabled' })
    expect(shellEnv.register).not.toHaveBeenCalled()
  })

  it('reports an unavailable registry instead of throwing', () => {
    expect(registerDocsSessionEnv(undefined, () => undefined, true)).toEqual({ reason: 'unavailable' })
  })

  it('reports a throwing registry', () => {
    const shellEnv = {
      register: vi.fn(() => {
        throw new Error('key already owned')
      }),
    }
    expect(registerDocsSessionEnv(shellEnv as never, () => undefined, true)).toEqual({ reason: 'key already owned' })
  })
})
