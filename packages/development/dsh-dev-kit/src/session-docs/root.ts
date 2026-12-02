/**
 * Root-Session resolution for the session documentation viewer.
 *
 * One conversation owns one docs directory, so a subagent Session or a sidebar
 * conversation resolves to the root of its tree before the directory is built.
 * A live Agent answers from the subagent tree that owns it; a Session that is no
 * longer live is followed through its persisted lineage, which is immutable.
 */

/** Bound on the lineage walk, so a corrupt chain cannot spin. */
const MAX_HOPS = 32
/** Bound on memoized resolutions. Lineage never changes, so entries never expire. */
const MAX_CACHE = 256

/** Minimal Agent shape this module needs. */
export interface AgentLike {
  readonly session: { readonly header: { readonly id: string } }
}

/** Minimal shape of the subagent tree service. */
export interface SubagentTreesLike {
  rootOf?: (agent: AgentLike) => AgentLike
}

/** Minimal shape of the live Agent registry. */
export interface AgentsLike {
  get: (id: string) => AgentLike | undefined
}

/** Lineage fields a Session header carries. */
export interface LineageHeader {
  readonly parentSession?: string
}

/** Minimal shape of the live Session registry. */
export interface LiveSessionsLike {
  get: (id: string) => { readonly header?: LineageHeader } | undefined
}

/** Minimal shape of session persistence: one header read per hop, never the event log. */
export interface StoredHeadersLike {
  stat: (id: string) => Promise<{ readonly header: LineageHeader } | undefined>
}

/**
 * Root Session of the tree that owns one live Agent.
 *
 * `rootOf` refuses an Agent with no active runtime owner; such an Agent is not
 * part of a live tree, so it stands for its own Session.
 * @param subagents - the subagent tree service, when the Host provides one.
 * @param agent - the live Agent to place in its tree.
 * @returns the root Session id.
 */
export function rootOfAgent(subagents: SubagentTreesLike | undefined, agent: AgentLike): string {
  try {
    const root = subagents?.rootOf?.(agent)
    if (root !== undefined && typeof root.session?.header?.id === 'string') return root.session.header.id
  } catch {
    // No active runtime owner: the Agent stands for itself.
  }
  return agent.session.header.id
}

/** Resolver that memoizes Session-to-root answers for the plugin's lifetime. */
export class RootSessions {
  private readonly cache = new Map<string, string>()

  /**
   * @param agents - reads the live Agent registry on demand, so a service that
   *   arrives after this resolver is still used.
   * @param subagents - reads the subagent tree service on demand.
   * @param live - reads the live Session registry on demand.
   * @param stored - reads session persistence on demand.
   */
  constructor(
    private readonly agents: () => AgentsLike | undefined,
    private readonly subagents: () => SubagentTreesLike | undefined,
    private readonly live: () => LiveSessionsLike | undefined,
    private readonly stored: () => StoredHeadersLike | undefined,
  ) {}

  /**
   * Root Session for one Session id.
   * @param sessionId - the Session to place in its tree.
   * @returns the root Session id, or the id itself when it has no ancestor.
   */
  async rootOf(sessionId: string): Promise<string> {
    const cached = this.cache.get(sessionId)
    if (cached !== undefined) return cached
    const root = await this.resolve(sessionId)
    this.remember(sessionId, root)
    return root
  }

  private async resolve(sessionId: string): Promise<string> {
    const agent = this.liveAgent(sessionId)
    if (agent !== undefined) return rootOfAgent(this.subagents(), agent)
    let current = sessionId
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const parent = await this.parentOf(current)
      if (parent === undefined || parent === current) return current
      current = parent
    }
    return current
  }

  private liveAgent(sessionId: string): AgentLike | undefined {
    try {
      return this.agents()?.get(sessionId)
    } catch {
      return undefined
    }
  }

  private async parentOf(sessionId: string): Promise<string | undefined> {
    try {
      const live = this.live()?.get(sessionId)
      if (live !== undefined) return live.header?.parentSession
    } catch {
      // A registry fault falls through to the persisted header.
    }
    try {
      return (await this.stored()?.stat(sessionId))?.header.parentSession
    } catch {
      return undefined
    }
  }

  private remember(sessionId: string, root: string): void {
    if (this.cache.size >= MAX_CACHE) this.cache.clear()
    this.cache.set(sessionId, root)
  }
}
