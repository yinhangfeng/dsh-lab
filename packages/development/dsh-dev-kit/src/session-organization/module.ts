import type { Context } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-storage'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { isNonOrdinaryOrigin } from './input.js'
import { sessionOrganizationRoute, type OrganizationRoute } from './routes.js'
import { OrganizationError, OrganizationStore, type OrganizationStoreOptions } from './store.js'
import { isUngroupedScope, ungroupedSessionIds } from './ungrouped.js'
import { ORGANIZATION_ROUTE } from './types.js'
import { ORGANIZATION_PRESETS_ROUTE } from './presets-types.js'
import { sessionOrganizationPresetsRoute, type PresetRegistryFace } from './presets-route.js'
import { ORGANIZATION_STATE_DESCRIPTOR, ORGANIZATION_STATE_PATHS, SessionTaskStateStore } from './task-state.js'
import { sessionOrganizationStateRoute, type OrganizationStateRoute } from './state-routes.js'

/**
 * How long a reserved category waits for its Session. A creation that never happens
 * must not file whatever appears in the same directory much later.
 */
const RESERVATION_TTL_MS = 15_000

export interface SessionOrganizationDataOptions extends OrganizationStoreOptions {
  readonly storageBackend: string
}
export interface SessionOrganizationDataHandle {
  readonly store: OrganizationStore
  /** Withdraw HTTP admission now; the integrating owner drains models before data close. */
  readonly withdraw: () => void
  readonly dispose: () => Promise<void>
}
/**
 * Only the owned data store and exact owner route. The assembly owns volatile/HMR
 * mounting, and must await dispose before reopening this unit. No Session/model,
 * cwd, native order or another module's resources are changed here.
 */
export async function registerSessionOrganizationData(
  ctx: Context,
  options: SessionOrganizationDataOptions,
): Promise<SessionOrganizationDataHandle> {
  // Optional for the enclosing DevKit: only this opted-in capability requires it.
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new OrganizationError('unavailable')
  const backend = ctx.storage.backend.get(options.storageBackend)
  if (!backend.kv) throw new OrganizationError('unavailable')
  const unit = await backend.kv.open({
    name: 'dev_kit_session_organization',
    version: 1,
    tables: ['workspaces'],
    hasGlobal: false,
    layout: 'per-record',
  })
  const store = new OrganizationStore(unit, options)
  const stateUnit = await backend.kv.open(ORGANIZATION_STATE_DESCRIPTOR)
  const states = new SessionTaskStateStore(stateUnit)
  let release: (() => void) | undefined
  let releasePresets: (() => void) | undefined
  let presetsRoute: ReturnType<typeof sessionOrganizationPresetsRoute> | undefined
  let stopReserving: (() => void) | undefined
  /** Workspace path → the category its next created Session belongs to. */
  const reserved = new Map<string, { workspaceId: string; taskSetId: string; at: number }>()
  let route: OrganizationRoute | undefined
  let stateRoute: OrganizationStateRoute | undefined
  const stateReleases: (() => void)[] = []
  let stopObserving: (() => void) | undefined
  try {
    await store.load()
    await states.load()
    const claimed = (workspaceId: string, sessionId: string): boolean => {
      const workspace = registry.get(workspaceId as Parameters<Context['workspaceRegistry']['get']>[0])
      return workspace?.sessionIds.includes(sessionId as never) === true
    }
    route = sessionOrganizationRoute(admissionFor(ctx), {
      store,
      // Hold the intent here rather than in the store: it is one pending creation,
      // not durable organization state, and it must not survive a restart.
      reserve: (workspaceId, taskSetId) => {
        const workspace = registry.get(WorkspaceId(workspaceId))
        if (!workspace) throw new OrganizationError('not-found')
        if (!store.snapshot(workspaceId).taskSets.some((row) => row.id === taskSetId))
          throw new OrganizationError('not-found')
        let directory: string
        try {
          directory = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
        } catch {
          // A Workspace whose environment record is gone cannot scope a creation intent.
          throw new OrganizationError('not-found')
        }
        reserved.set(directory, { workspaceId, taskSetId, at: Date.now() })
      },
      // The reserved scope owns no Workspace: its members are exactly the Sessions
      // no Workspace claims. It answers membership per Session because the live
      // registry does not enumerate every persisted Session.
      workspace: (workspaceId) =>
        isUngroupedScope(workspaceId)
          ? {
              sessionIds: ungroupedSessionIds(
                registry.list(),
                ctx.sessions.list().map((session) => session.id),
              ),
            }
          : registry.get(workspaceId as Parameters<Context['workspaceRegistry']['get']>[0]),
      member: (workspaceId, sessionId) =>
        isUngroupedScope(workspaceId)
          ? !registry.list().some((workspace) => workspace.sessionIds.includes(sessionId as never))
          : claimed(workspaceId, sessionId),
    })
    release = ctx.webServer.register({ kind: 'exact', path: ORGANIZATION_ROUTE, handler: route })
    // The preset roster is optional: a Host without the registry answers available:false.
    presetsRoute = sessionOrganizationPresetsRoute(admissionFor(ctx), {
      registry: () => ctx.get('agentPresets') as PresetRegistryFace | undefined,
    })
    releasePresets = ctx.webServer.register({ kind: 'exact', path: ORGANIZATION_PRESETS_ROUTE, handler: presetsRoute })
    stateRoute = sessionOrganizationStateRoute(admissionFor(ctx), { states })
    for (const path of ORGANIZATION_STATE_PATHS)
      stateReleases.push(ctx.webServer.register({ ...path, handler: stateRoute }))
    // A reserved category is applied the moment its Session exists, so the new row is
    // never briefly unfiled; the header cwd is the same fact the Workspace validates
    // the attachment against, which is what ties the Session to its reservation.
    stopReserving = ctx.on('session/created', (session) => {
      if (isNonOrdinaryOrigin(session.header.origin)) return
      const cwd = session.header.cwd
      if (cwd === undefined) return
      const hit = reserved.get(cwd)
      if (hit === undefined) return
      reserved.delete(cwd)
      if (Date.now() - hit.at > RESERVATION_TTL_MS) return
      void store
        .mutate(
          {
            action: 'move',
            requestId: `reserve:${session.id}`,
            workspaceId: hit.workspaceId,
            sessionId: session.id,
            taskSetId: hit.taskSetId,
            expectedAssignmentRevision: 0,
          },
          () => true,
        )
        .catch(() => undefined)
    })
    // Turn boundaries are the only Host-owned signal for "working" vs "handled".
    stopObserving = ctx.on('session/event', (session, event) => {
      if (isNonOrdinaryOrigin((session as { readonly header?: { readonly origin?: unknown } }).header?.origin)) return
      const type = (event as { readonly type?: unknown }).type
      if (type !== 'turn/start' && type !== 'turn/end') return
      const id = (session as { readonly id?: unknown }).id
      if (typeof id !== 'string') return
      // A cancelled turn is the user's own decision, not work waiting for them.
      const reason = (event as { readonly data?: { readonly reason?: { readonly kind?: unknown } } }).data?.reason
      if (type === 'turn/start') {
        void states.observe(id, 'running').catch(() => undefined)
        return
      }
      if (reason?.kind === 'aborted') void states.observe(id, 'idle').catch(() => undefined)
      else void states.turnEnded(id).catch(() => undefined)
    })
  } catch (error) {
    stopReserving?.()
    reserved.clear()
    stopObserving?.()
    await stateRoute?.dispose()
    for (const stop of stateReleases.splice(0)) stop()
    await states.close()
    releasePresets?.()
    await presetsRoute?.dispose()
    await route?.dispose()
    await store.close()
    throw error
  }
  let disposed: Promise<void> | undefined
  const withdraw = (): void => {
    stopReserving?.()
    stopReserving = undefined
    reserved.clear()
    stopObserving?.()
    stopObserving = undefined
    route?.withdraw()
    for (const stop of stateReleases.splice(0)) stop()
    const stopPresets = releasePresets
    releasePresets = undefined
    stopPresets?.()
    const stop = release
    release = undefined
    stop?.()
  }
  return {
    store,
    withdraw,
    dispose: () => {
      if (disposed) return disposed
      // The parent may already have withdrawn HTTP while draining model consumers.
      withdraw()
      // Store.close blocks new direct writes synchronously; the parent invokes
      // this only AFTER model consumers drain. HTTP guards already reject late
      // bodies/queued handlers, while an in-progress put remains authoritative.
      const httpDrain = route?.dispose()
      const presetsDrain = presetsRoute?.dispose()
      const stateDrain = stateRoute?.dispose()
      const dataDrain = store.close()
      const statesDrain = states.close()
      disposed = Promise.all([httpDrain, presetsDrain, stateDrain, dataDrain, statesDrain]).then(() => undefined)
      return disposed
    },
  }
}
