/**
 * Wire the repository index into one Host process.
 *
 * The index is read-only: it never changes a checkout, a Session cwd or the GWM
 * configuration, and it stops existing with the plugin or with its settings switch.
 * The reference record next to it is the operator's own recent picks, so it opens
 * only while the module is on and closes with it.
 */
import type { Context } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-storage'
import { repositoriesRoute } from './routes.js'
import { RepositoryReferenceStore } from './references-store.js'
import { repositoryReferencesRoute } from './references-routes.js'
import { RepositoryIndexService } from './service.js'
import { REPOSITORIES_ROUTE } from './types.js'
import { REPOSITORY_REFERENCES_ROUTE } from './references.js'

export { RepositoryIndexService, REPOSITORY_INDEX_TTL_MS } from './service.js'
export { REPOSITORIES_ROUTE, REPOSITORY_SCHEMA_VERSION } from './types.js'
export { REPOSITORY_REFERENCES_ROUTE, REPOSITORY_REFERENCES_SCHEMA_VERSION } from './references.js'
export { RepositoryReferenceStore } from './references-store.js'
export type { RepositoryCheckout, RepositoryEntry, RepositoryIndex } from './types.js'
export type { ReferenceEntry, RepositoryReferencesPayload } from './references.js'

export interface RepositoryReferencesOptions {
  /** Storage backend name from the Host config; the reference record lives there. */
  storageBackend?: string | undefined
}

/** The creation cwd is the workspace this Session was opened in; a later cwd change
 * must not move the scan into one of that workspace's checkouts. */
function rootResolver(ctx: Context): (sessionId: string) => string | undefined {
  return (sessionId) => ctx.sessions.get(SessionId(sessionId))?.header.cwd
}

/**
 * Register the routes; the returned disposer unregisters them, drops the cache and
 * closes the reference record. A Host without a KV backend keeps the index and loses
 * only the reference order, because a pick that cannot be stored is still a pick.
 */
export async function integrateRepositories(
  ctx: Context,
  service = new RepositoryIndexService(),
  options: RepositoryReferencesOptions = {},
): Promise<() => void> {
  const rootOf = rootResolver(ctx)
  const releases: Array<() => void> = [
    ctx.webServer.register({
      kind: 'exact',
      path: REPOSITORIES_ROUTE,
      handler: repositoriesRoute(admissionFor(ctx), (root) => service.read(root), rootOf),
    }),
  ]
  const references = await openReferences(ctx, service, rootOf, options).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : 'failed'
    ctx.logger.warn(`dev-kit: repository references are unavailable (${reason})`)
    return undefined
  })
  if (references) releases.push(references.release)
  return () => {
    for (const release of releases) release()
    service.invalidate()
    void references?.close()
  }
}

async function openReferences(
  ctx: Context,
  service: RepositoryIndexService,
  rootOf: (sessionId: string) => string | undefined,
  options: RepositoryReferencesOptions,
): Promise<{ release: () => void; close: () => Promise<void> } | undefined> {
  const backend = ctx.storage.backend.get(options.storageBackend ?? 'json')
  if (!backend.kv) return undefined
  const unit = await backend.kv.open({
    name: 'dev_kit_repository_references',
    version: 1,
    tables: ['references'],
    hasGlobal: false,
    layout: 'per-record',
  })
  try {
    const store = new RepositoryReferenceStore(unit)
    await store.load()
    const release = ctx.webServer.register({
      kind: 'exact',
      path: REPOSITORY_REFERENCES_ROUTE,
      handler: repositoryReferencesRoute(
        admissionFor(ctx),
        store,
        rootOf,
        // The same cached index the picker reads: recording never triggers a second walk.
        (root) => service.read(root),
      ),
    })
    return { release, close: () => store.close() }
  } catch (error) {
    // A corrupt record or a taken route must not leave the unit open behind the index.
    await unit.close().catch(() => {})
    throw error
  }
}
