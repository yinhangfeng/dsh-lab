import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DOCS_DIR_ENV, docsDirectoryFor, registerDocsSessionEnv } from '../../src/session-docs/env.ts'
import { DOCS_DIR, SESSION_ROOT } from '../../src/session-docs/site.ts'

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

/** Options over the given services; `workspace` is what the registry answers. */
function options(overrides: { shellEnv?: unknown; workspace?: string; subagents?: unknown } = {}) {
  return {
    shellEnv: (overrides.shellEnv ?? registry()) as never,
    subagents: () => (overrides.subagents ?? { rootOf: () => agent('root') }) as never,
    registry: () => ({ list: () => [{ id: 'ws', path: overrides.workspace ?? '/ws', sessionIds: ['root'] }] }) as never,
    sessions: () => ({ get: () => undefined }) as never,
    enabled: true,
  }
}

describe('docsDirectoryFor', () => {
  it('builds the conversation directory the viewer reads', () => {
    expect(docsDirectoryFor(options(), agent('child'))).toBe(join('/ws', SESSION_ROOT, 'root', DOCS_DIR))
  })

  it('uses the tree root even when the agent reports its own session', () => {
    // The child's own id must not appear: the conversation owns one directory.
    expect(docsDirectoryFor(options(), agent('child'))).not.toContain('child')
  })

  it('answers nothing when no workspace resolves', () => {
    const unresolved = { ...options(), registry: () => undefined as never, sessions: () => undefined as never }
    expect(docsDirectoryFor(unresolved, agent('solo'))).toBeUndefined()
  })
})

describe('registerDocsSessionEnv', () => {
  it('publishes the conversation directory, not the calling session', () => {
    const shellEnv = registry()
    const result = registerDocsSessionEnv(options({ shellEnv }))
    expect(result.release).toBe(shellEnv.release)
    const contributor = contributorOf(shellEnv)
    expect(contributor.name).toBe('dev-kit-session-docs')
    expect(contributor.variables[DOCS_DIR_ENV]?.description).toBeTruthy()
    expect(contributor.resolve({ agent: agent('child') })).toEqual({
      [DOCS_DIR_ENV]: join('/ws', SESSION_ROOT, 'root', DOCS_DIR),
    })
  })

  it('publishes nothing for a shell call outside an agent', () => {
    const shellEnv = registry()
    registerDocsSessionEnv(options({ shellEnv }))
    expect(contributorOf(shellEnv).resolve({})).toEqual({})
  })

  it('publishes nothing when the directory cannot be resolved', () => {
    const shellEnv = registry()
    registerDocsSessionEnv({
      ...options({ shellEnv }),
      registry: () => undefined as never,
      sessions: () => undefined as never,
    })
    expect(contributorOf(shellEnv).resolve({ agent: agent('solo') })).toEqual({})
  })

  it('warns once when no directory resolves, instead of failing silently', () => {
    const warn = vi.fn()
    const shellEnv = registry()
    registerDocsSessionEnv({
      ...options({ shellEnv }),
      registry: () => undefined as never,
      sessions: () => undefined as never,
      warn,
    })
    const contributor = contributorOf(shellEnv)
    expect(contributor.resolve({ agent: agent('a') })).toEqual({})
    expect(contributor.resolve({ agent: agent('b') })).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('warns once when the default environment lookup fails but still publishes the cwd fallback', () => {
    const warn = vi.fn()
    const shellEnv = registry()
    registerDocsSessionEnv({
      ...options({ shellEnv }),
      registry: () =>
        ({
          list: () => [{ id: 'ws', defaultEnvironmentId: 'gone', sessionIds: ['root'] }],
          environments: {
            mainDirectory: () => {
              throw new Error('unknown environment')
            },
          },
        }) as never,
      sessions: () => ({ get: () => ({ header: { cwd: '/fallback' } }) }) as never,
      warn,
    })
    const contributor = contributorOf(shellEnv)
    expect(contributor.resolve({ agent: agent('a') })).toEqual({
      [DOCS_DIR_ENV]: join('/fallback', SESSION_ROOT, 'root', DOCS_DIR),
    })
    expect(contributor.resolve({ agent: agent('b') })).toEqual({
      [DOCS_DIR_ENV]: join('/fallback', SESSION_ROOT, 'root', DOCS_DIR),
    })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does nothing when disabled', () => {
    const shellEnv = registry()
    expect(registerDocsSessionEnv({ ...options({ shellEnv }), enabled: false })).toEqual({ reason: 'disabled' })
    expect(shellEnv.register).not.toHaveBeenCalled()
  })

  it('reports an unavailable registry instead of throwing', () => {
    expect(registerDocsSessionEnv({ ...options(), shellEnv: undefined })).toEqual({ reason: 'unavailable' })
  })

  it('reports a throwing registry', () => {
    const shellEnv = {
      register: vi.fn(() => {
        throw new Error('bash env key is already owned')
      }),
    }
    expect(registerDocsSessionEnv(options({ shellEnv }))).toEqual({ reason: 'bash env key is already owned' })
  })

  it('can be published again after the previous registration is released', () => {
    // The switch disposes and re-applies; the registry refuses a live duplicate name.
    const shellEnv = registry()
    const first = registerDocsSessionEnv(options({ shellEnv }))
    first.release?.()
    expect(registerDocsSessionEnv(options({ shellEnv })).release).toBe(shellEnv.release)
  })
})
