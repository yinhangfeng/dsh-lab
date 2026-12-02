/**
 * Host-side owner of the session documentation viewer: resolves a Session's
 * documentation directory and serves the read-only document tree.
 *
 * No storage unit and no writes: the docs tree lives in the user's workspace and
 * is authored by the Agent's own file tools. One conversation owns one directory,
 * so every Session resolves to its tree root before the directory is built.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DocsReader } from './routes.js'
import {
  RootSessions,
  type AgentsLike,
  type LiveSessionsLike,
  type StoredHeadersLike,
  type SubagentTreesLike,
} from './root.js'
import { readDocument, readSite, type DocsError, type DocsSite } from './site.js'

/** Minimal shape of the workspace registry this service needs. */
export interface WorkspaceRegistryLike {
  list: () => readonly { id: string; path: string; sessionIds?: readonly string[] }[]
}

/** Minimal shape of the session registry this service needs. */
export interface SessionsLike {
  get: (id: string) => { header?: { cwd?: string } } | undefined
}

/** One resolved documentation target: the directory owner and its workspace. */
export interface DocsTarget {
  /** Workspace root that holds the `.dsh` tree. */
  workspace: string
  /** Session whose `docs/` directory is read; the tree root, never a child. */
  session: string
}

/**
 * Resolve a Session's workspace root.
 *
 * Order matters: the workspace registry is authoritative for registered
 * workspaces, while the Session header cwd covers a Session opened in a
 * directory that was never registered. Both are validated by the caller.
 */
export function workspaceForSession(
  registry: WorkspaceRegistryLike | undefined,
  sessions: SessionsLike | undefined,
  sessionId: string,
): string | undefined {
  try {
    for (const workspace of registry?.list() ?? []) {
      if (workspace.sessionIds?.includes(sessionId)) return workspace.path
    }
  } catch {
    // A registry fault falls through to the Session header.
  }
  try {
    return sessions?.get(sessionId)?.header?.cwd
  } catch {
    return undefined
  }
}

/** Reader backed by the workspace filesystem. */
export class SessionDocsService implements DocsReader {
  constructor(
    private readonly registry: WorkspaceRegistryLike | undefined,
    private readonly sessions: SessionsLike | undefined,
    private readonly roots: RootSessions,
  ) {}

  /**
   * Documentation target for one Session.
   *
   * The tree root owns the directory, so a subagent or a sidebar conversation
   * reads and writes the same one as the conversation it belongs to.
   * @param sessionId - the Session asking for its docs.
   * @returns the target, or `undefined` when no workspace can be resolved.
   */
  async target(sessionId: string): Promise<DocsTarget | undefined> {
    const root = await this.roots.rootOf(sessionId)
    const workspace = workspaceForSession(this.registry, this.sessions, root)
    if (workspace === undefined) return undefined
    return { workspace, session: root }
  }

  async site(sessionId: string): Promise<DocsSite | DocsError> {
    const target = await this.target(sessionId)
    if (target === undefined) return 'unknown-session'
    return readSite(target.workspace, target.session)
  }

  async document(sessionId: string, path: string): Promise<{ content: string; path: string } | DocsError> {
    const target = await this.target(sessionId)
    if (target === undefined) return 'unknown-session'
    return readDocument(target.workspace, target.session, path)
  }
}

/** Optional Host services the viewer resolves a Session through. */
interface ServiceLookup {
  get?: (name: string) => unknown
  workspaceRegistry?: WorkspaceRegistryLike
  sessions?: SessionsLike
  agents?: AgentsLike
  subagents?: SubagentTreesLike
  sessionPersistence?: StoredHeadersLike
}

/**
 * Build the service from the plugin context, tolerating missing capabilities.
 *
 * Every lookup here is optional: a Host without the workspace registry, the
 * subagent service or session persistence still resolves a Session, at worst to
 * its own directory.
 */
export function createSessionDocsService(ctx: Context): SessionDocsService {
  const lookup = ctx as unknown as ServiceLookup
  // Cordis get() is the optional capability seam. Falling back to a property
  // after get() returns undefined trips its undeclared-inject guard on a real Host.
  const read = (name: keyof ServiceLookup): unknown => (lookup.get ? lookup.get(name) : (lookup[name] as unknown))
  const registry = read('workspaceRegistry') as WorkspaceRegistryLike | undefined
  const sessions = read('sessions') as SessionsLike | undefined
  // Tree lookups are deferred: a service provided after this plugin is still used.
  const roots = new RootSessions(
    () => read('agents') as AgentsLike | undefined,
    () => read('subagents') as SubagentTreesLike | undefined,
    () => read('sessions') as LiveSessionsLike | undefined,
    () => read('sessionPersistence') as StoredHeadersLike | undefined,
  )
  return new SessionDocsService(registry, sessions, roots)
}
