/**
 * Wire the repository index into one Host process.
 *
 * The index is read-only: it never changes a checkout, a Session cwd or the GWM
 * configuration, and it stops existing with the plugin or with its settings switch.
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { repositoriesRoute } from './routes.js'
import { RepositoryIndexService } from './service.js'
import { REPOSITORIES_ROUTE } from './types.js'

export { RepositoryIndexService, REPOSITORY_INDEX_TTL_MS } from './service.js'
export { REPOSITORIES_ROUTE, REPOSITORY_SCHEMA_VERSION } from './types.js'
export type { RepositoryCheckout, RepositoryEntry, RepositoryIndex } from './types.js'

/** Register the route; the returned disposer unregisters it and drops the cache. */
export function integrateRepositories(ctx: Context, service = new RepositoryIndexService()): () => void {
  const release = ctx.webServer.register({
    kind: 'exact',
    path: REPOSITORIES_ROUTE,
    handler: repositoriesRoute(
      ctx.connection,
      (root) => service.read(root),
      // The creation cwd is the workspace this Session was opened in; a later cwd
      // change must not move the scan into one of that workspace's checkouts.
      (sessionId) => ctx.sessions.get(SessionId(sessionId))?.header.cwd,
    ),
  })
  return () => {
    release()
    service.invalidate()
  }
}
