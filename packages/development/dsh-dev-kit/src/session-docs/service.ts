/**
 * Host-side owner of the session documentation viewer: resolves a Session's
 * workspace root and serves the read-only document tree.
 *
 * No storage unit and no writes: the docs tree lives in the user's workspace and
 * is authored by the Agent's own file tools.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DocsReader } from './routes.js'
import { readDocument, readSite, type DocsError, type DocsSite } from './site.js'

/** Minimal shape of the workspace registry this service needs. */
export interface WorkspaceRegistryLike {
  list: () => readonly { id: string; path: string; sessionIds?: readonly string[] }[]
}

/** Minimal shape of the session registry this service needs. */
export interface SessionsLike {
  get: (id: string) => { header?: { cwd?: string } } | undefined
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
  ) {}

  /** Workspace root for a Session, or `undefined` when it cannot be resolved. */
  workspaceFor(sessionId: string): string | undefined {
    return workspaceForSession(this.registry, this.sessions, sessionId)
  }

  site(workspace: string, sessionId: string): Promise<DocsSite | DocsError> {
    return readSite(workspace, sessionId)
  }

  document(workspace: string, sessionId: string, path: string): Promise<{ content: string; path: string } | DocsError> {
    return readDocument(workspace, sessionId, path)
  }
}

/** Build the service from the plugin context, tolerating a missing registry. */
export function createSessionDocsService(ctx: Context): SessionDocsService {
  // Optional capability: a Host without the workspace registry still resolves a
  // Session through its header cwd.
  const lookup = ctx as unknown as {
    get?: (name: string) => unknown
    workspaceRegistry?: WorkspaceRegistryLike
    sessions?: SessionsLike
  }
  // Cordis get() is the optional capability seam. Falling back to a property
  // after get() returns undefined trips its undeclared-inject guard on a real Host.
  const registry = (lookup.get ? lookup.get('workspaceRegistry') : lookup.workspaceRegistry) as
    | WorkspaceRegistryLike
    | undefined
  const sessions = (lookup.get ? lookup.get('sessions') : lookup.sessions) as SessionsLike | undefined
  return new SessionDocsService(registry, sessions)
}
