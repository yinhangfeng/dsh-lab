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
  /**
   * Coarse classification of a Session created as a subagent child. Presence of
   * `parentSession` alone does not make a Session a child: historical ordinary
   * forks kept their source id there, and merging those would fold two
   * conversations into one directory.
   */
  readonly origin?: string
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
    const live = this.liveRoot(sessionId)
    if (live !== undefined) return live
    // The live tree could not answer — no service, or an Agent without an active
    // runtime owner — so the persisted lineage decides. Falling back to the id
    // here would split one conversation across two directories.
    let current = sessionId
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const parent = await this.parentOf(current)
      if (parent === undefined || parent === current) return current
      current = parent
    }
    return current
  }

  /** Root the live subagent tree reports, or `undefined` when it cannot answer. */
  private liveRoot(sessionId: string): string | undefined {
    const agent = this.liveAgent(sessionId)
    if (agent === undefined) return undefined
    const trees = this.subagents()
    if (trees === undefined || typeof trees.rootOf !== 'function') return undefined
    try {
      const root = trees.rootOf(agent)
      const id = root?.session?.header?.id
      return typeof id === 'string' ? id : undefined
    } catch {
      // No active runtime owner: the persisted lineage answers instead.
      return undefined
    }
  }

  private liveAgent(sessionId: string): AgentLike | undefined {
    try {
      return this.agents()?.get(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Parent of one Session, only when that Session is a subagent child.
   *
   * An ordinary fork is its own conversation: its header may still carry the
   * source id, but `origin` is what classifies a child.
   */
  private async parentOf(sessionId: string): Promise<string | undefined> {
    const header = await this.headerOf(sessionId)
    if (header?.origin !== 'subagent') return undefined
    return header.parentSession
  }

  private async headerOf(sessionId: string): Promise<LineageHeader | undefined> {
    try {
      const live = this.live()?.get(sessionId)
      if (live !== undefined) return live.header
    } catch {
      // A registry fault falls through to the persisted header.
    }
    try {
      return (await this.stored()?.stat(sessionId))?.header
    } catch {
      return undefined
    }
  }

  private remember(sessionId: string, root: string): void {
    if (this.cache.size >= MAX_CACHE) this.cache.clear()
    this.cache.set(sessionId, root)
  }
}
