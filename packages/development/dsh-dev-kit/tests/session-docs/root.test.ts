import { describe, expect, it, vi } from 'vitest'
import { RootSessions, rootOfAgent } from '../../src/session-docs/root.ts'

const agent = (id: string) => ({ session: { header: { id } } })
/** Header of a subagent child: the only kind the lineage walk may follow. */
const child = (parentSession: string) => ({ parentSession, origin: 'subagent' })

/** Resolver over the given optional services; absent ones read as `undefined`. */
function resolver(services: { agents?: unknown; subagents?: unknown; live?: unknown; stored?: unknown }): RootSessions {
  return new RootSessions(
    () => services.agents as never,
    () => services.subagents as never,
    () => services.live as never,
    () => services.stored as never,
  )
}

describe('rootOfAgent', () => {
  it('returns the tree root the subagent service reports', () => {
    expect(rootOfAgent({ rootOf: () => agent('root') }, agent('child'))).toBe('root')
  })

  it('stands for the agent itself when the tree service refuses it', () => {
    const refusing = {
      rootOf: () => {
        throw new Error('no active runtime owner')
      },
    }
    expect(rootOfAgent(refusing, agent('child'))).toBe('child')
  })

  it('stands for the agent itself without a tree service', () => {
    expect(rootOfAgent(undefined, agent('child'))).toBe('child')
  })
})

describe('RootSessions', () => {
  it('prefers the live agent tree over the persisted lineage', async () => {
    const stat = vi.fn()
    const roots = resolver({
      agents: { get: (id: string) => (id === 'child' ? agent('child') : undefined) },
      subagents: { rootOf: () => agent('root') },
      live: { get: () => undefined },
      stored: { stat },
    })
    expect(await roots.rootOf('child')).toBe('root')
    expect(stat).not.toHaveBeenCalled()
  })

  it('falls back to the persisted lineage when the live tree refuses the agent', async () => {
    // A resumed child can be live without an activation in the subagent manager;
    // falling back to its own id there would split the conversation in two.
    const roots = resolver({
      agents: { get: () => agent('child') },
      subagents: {
        rootOf: () => {
          throw new Error('agent has no active runtime owner')
        },
      },
      live: { get: () => undefined },
      stored: { stat: async (id: string) => ({ header: id === 'child' ? child('root') : {} }) },
    })
    expect(await roots.rootOf('child')).toBe('root')
  })

  it('follows the persisted lineage of a session that is no longer live', async () => {
    const lineage: Record<string, { parentSession?: string; origin?: string }> = {
      leaf: child('mid'),
      mid: child('root'),
      root: {},
    }
    const roots = resolver({
      agents: { get: () => undefined },
      live: { get: () => undefined },
      stored: { stat: async (id: string) => ({ header: lineage[id] ?? {} }) },
    })
    expect(await roots.rootOf('leaf')).toBe('root')
  })

  it('keeps an ordinary fork in its own directory', async () => {
    // Historical forks kept the source id in `parentSession`; only `origin`
    // classifies a subagent child, so a fork must not merge into its source.
    const roots = resolver({
      agents: { get: () => undefined },
      live: { get: () => undefined },
      stored: { stat: async () => ({ header: { parentSession: 'source' } }) },
    })
    expect(await roots.rootOf('fork')).toBe('fork')
  })

  it('memoizes a resolution', async () => {
    const stat = vi.fn(async (id: string) => ({ header: id === 'child' ? child('root') : {} }))
    const roots = resolver({
      agents: { get: () => undefined },
      live: { get: () => undefined },
      stored: { stat },
    })
    expect(await roots.rootOf('child')).toBe('root')
    // The walk reads the child and then the root it lands on.
    expect(stat).toHaveBeenCalledTimes(2)
    expect(await roots.rootOf('child')).toBe('root')
    // The repeat is answered from the memo, not by walking again.
    expect(stat).toHaveBeenCalledTimes(2)
  })

  it('stops on a cyclic lineage instead of looping', async () => {
    const roots = resolver({
      agents: { get: () => undefined },
      live: { get: () => undefined },
      stored: { stat: async (id: string) => ({ header: child(id === 'a' ? 'b' : 'a') }) },
    })
    expect(['a', 'b']).toContain(await roots.rootOf('a'))
  })

  it('falls back to the session itself when persistence fails', async () => {
    const roots = resolver({
      agents: { get: () => undefined },
      live: { get: () => undefined },
      stored: {
        stat: async () => {
          throw new Error('io')
        },
      },
    })
    expect(await roots.rootOf('solo')).toBe('solo')
  })

  it('uses a tree service that appears after construction', async () => {
    let subagents: unknown
    const roots = new RootSessions(
      () => ({ get: (id: string) => agent(id) }) as never,
      () => subagents as never,
      () => ({ get: () => undefined }) as never,
      () => ({ stat: async () => undefined }) as never,
    )
    expect(await roots.rootOf('first')).toBe('first')
    // A service provided later is read by the next resolution.
    subagents = { rootOf: () => agent('root') }
    expect(await roots.rootOf('second')).toBe('root')
  })
})
