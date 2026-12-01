import type { Context, Fiber } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { ORGANIZATION_AUDIT_DESCRIPTOR, ORGANIZATION_AUDIT_SWEEP_MS, OrganizationAuditStore } from './audit-store.js'
import type { OrganizationAutomaticStore } from './automatic.js'
import {
  createOrganizationCoordinator,
  ORGANIZATION_TITLE_PROVIDER_ID,
  type OrganizationCoordinatorConfig,
  type OrganizationCoordinatorHandle,
} from './coordinator.js'
import {
  createOrganizationBatchRunner,
  type OrganizationBatchRunner,
  type OrganizationBatchRunnerConfig,
} from './batch.js'
import { ORGANIZATION_BATCH_PATHS, sessionOrganizationBatchRoute, type OrganizationBatchRoute } from './batch-routes.js'
import { ORGANIZATION_STATUS_PATHS, sessionOrganizationStatusRoute } from './status-route.js'
import { ORGANIZATION_BATCH_LIMITS, captureOrganizationBatchPolicy } from './batch-types.js'
import { createOrganizationLifecycle } from './lifecycle.js'

export interface OrganizationModelModuleConfig extends OrganizationCoordinatorConfig {
  /** Separate explicit opt-in; absent means batch-only and never acquires Native title ownership. */
  readonly automaticEnabled?: boolean
  readonly readConcurrency?: NonNullable<OrganizationBatchRunnerConfig['readConcurrency']>
  readonly modelConcurrency?: NonNullable<OrganizationBatchRunnerConfig['modelConcurrency']>
  readonly budget?: NonNullable<OrganizationBatchRunnerConfig['budget']>
}
export type OrganizationModelModuleReason =
  | 'disabled'
  | 'waiting-dependencies'
  | 'invalid-config'
  | 'automatic-off'
  | 'audit-unavailable'
  | 'unavailable'
/** Safe capability data only; never a live Context, prepared prompt, or raw provider exception. */
export interface OrganizationModelModuleStatus {
  readonly available: boolean
  readonly automaticReady: boolean
  readonly historicalReadFullLog: true
  readonly providerId: typeof ORGANIZATION_TITLE_PROVIDER_ID
  readonly reason?: OrganizationModelModuleReason
}
type AuditChange = NonNullable<NonNullable<ConstructorParameters<typeof OrganizationAuditStore>[1]>['onChange']>
export interface OrganizationModelModuleOptions {
  /** The separately loaded manual-data owner remains stable across model epochs. */
  readonly store: OrganizationAutomaticStore
  readonly storageBackend: string
  readonly config: () => OrganizationModelModuleConfig
  readonly onChange?: AuditChange
}
export interface OrganizationModelModuleHandle {
  readonly automaticReady: boolean
  readonly status: OrganizationModelModuleStatus
  readonly capabilities: OrganizationModelModuleStatus
  /** Host-only business owners; unavailable while pending/off/reconstructing. */
  readonly coordinator: OrganizationCoordinatorHandle | undefined
  readonly batchRunner: OrganizationBatchRunner | undefined
  /** Synchronously cancels the old epoch; a fresh immutable policy follows its complete drain. */
  changedConfig(): Promise<void>
  dispose(): Promise<void>
}
interface MountedModel {
  readonly coordinator: OrganizationCoordinatorHandle
  readonly batchRunner: OrganizationBatchRunner
  readonly status: () => OrganizationModelModuleStatus
  readonly dispose: () => Promise<void>
}
const required = [
  'llm',
  'sessionTitle',
  'sessions',
  'workspaceRegistry',
  'sessionQuery',
  'sessionPersistence',
  'storage',
  'webServer',
  'connection',
]
function status(
  reason?: OrganizationModelModuleReason,
  available = false,
  automaticReady = false,
): OrganizationModelModuleStatus {
  return Object.freeze({
    available,
    automaticReady,
    historicalReadFullLog: true,
    providerId: ORGANIZATION_TITLE_PROVIDER_ID,
    ...(reason === undefined ? {} : { reason }),
  })
}
function captureConfig(value: OrganizationModelModuleConfig): OrganizationModelModuleConfig {
  if (!value || typeof value.enabled !== 'boolean') throw new Error('invalid-config')
  // Off is resource-free even before the parent has supplied the remaining defaults.
  if (!value.enabled) return Object.freeze({ ...value, enabled: false })
  const positive = (number: number, max: number) => Number.isSafeInteger(number) && number > 0 && number <= max
  if (
    (value.automaticEnabled !== undefined && typeof value.automaticEnabled !== 'boolean') ||
    typeof value.allowCreate !== 'boolean' ||
    !positive(value.titleMaxLength, 1024) ||
    !positive(value.maxInputBytes, ORGANIZATION_BATCH_LIMITS.requestInputBytes) ||
    value.maxInputBytes < 128 ||
    !positive(value.maxOutputBytes, 1024 * 1024) ||
    !positive(value.maxOutputTokens, ORGANIZATION_BATCH_LIMITS.outputTokens) ||
    !positive(value.timeoutMs, ORGANIZATION_BATCH_LIMITS.timeoutMs)
  )
    throw new Error('invalid-config')
  const pair = value.provider !== undefined || value.model !== undefined
  const routePart = (part: unknown) =>
    typeof part === 'string' && part.length > 0 && part.length <= 256 && !part.includes('\0')
  if (pair && (!routePart(value.provider) || !routePart(value.model))) throw new Error('invalid-config')
  const policy = captureOrganizationBatchPolicy({
    // The automatic-create setting governs unattended work. Manual previews may
    // suggest new categories; their owner explicitly authorizes writes with Apply.
    allowCreate: true,
    unlimited: true,
    ...(value.readConcurrency === undefined ? {} : { readConcurrency: value.readConcurrency }),
    ...(value.modelConcurrency === undefined ? {} : { modelConcurrency: value.modelConcurrency }),
    ...(value.budget === undefined ? {} : { budget: value.budget }),
  })
  return Object.freeze({
    enabled: true,
    automaticEnabled: value.automaticEnabled === true,
    allowCreate: value.allowCreate,
    titleMaxLength: value.titleMaxLength,
    maxInputBytes: value.maxInputBytes,
    maxOutputBytes: value.maxOutputBytes,
    maxOutputTokens: value.maxOutputTokens,
    timeoutMs: value.timeoutMs,
    ...(pair ? { provider: value.provider!, model: value.model! } : {}),
    readConcurrency: policy.readConcurrency,
    modelConcurrency: policy.modelConcurrency,
    budget: Object.freeze({ ...policy.budget }),
  })
}

/**
 * Optional auxiliary module only. Parent must dispose this owner BEFORE disposing
 * the manual-data Store: cancel coordinator/batch -> immediately fence/abort the
 * own Native provider -> await BOTH drains -> audit close -> (parent) data close. Never stops an Agent,
 * changes titles/categories on off, replaces a competing provider, or resumes jobs.
 */
export async function registerOrganizationModelModule(
  ctx: Context,
  options: OrganizationModelModuleOptions,
): Promise<OrganizationModelModuleHandle> {
  let desired: OrganizationModelModuleConfig | undefined
  let ready: { scope: Context; token: object; generation: number } | undefined
  let waiting: Fiber | undefined
  let generation = 0,
    closed = false,
    unsafeClose = false
  let reason: OrganizationModelModuleReason = 'disabled'
  let stopped = Promise.resolve(),
    updates = Promise.resolve()
  let disposal: Promise<void> | undefined
  const report = (code: OrganizationModelModuleReason): void => {
    reason = code
    try {
      ctx.logger?.warn?.(`dev-kit: organization model ${code}`)
    } catch {
      /* Safe diagnostics only. */
    }
  }
  const configurationCurrent = (): boolean => {
    try {
      return desired?.enabled === true && JSON.stringify(captureConfig(options.config())) === JSON.stringify(desired)
    } catch {
      return false
    }
  }
  const live = (epoch: number, token: object): boolean =>
    !closed && generation === epoch && configurationCurrent() && ready?.token === token
  const mount = async (): Promise<MountedModel> => {
    const capturedReady = ready,
      config = desired
    if (!capturedReady || !config?.enabled) throw new Error('unavailable')
    const scope = capturedReady.scope,
      epoch = capturedReady.generation,
      token = capturedReady.token
    if (
      typeof scope.llm?.prepareCall !== 'function' ||
      typeof scope.sessionTitle?.register !== 'function' ||
      typeof scope.sessionTitle?.get !== 'function' ||
      typeof scope.sessions?.list !== 'function' ||
      typeof scope.sessions?.get !== 'function' ||
      typeof scope.workspaceRegistry?.list !== 'function' ||
      typeof scope.workspaceRegistry?.get !== 'function' ||
      typeof scope.sessionQuery?.observeSession !== 'function' ||
      typeof scope.sessionPersistence?.stat !== 'function'
    )
      throw new Error('unavailable')
    let audit: OrganizationAuditStore | undefined,
      auditSweep: ReturnType<typeof setInterval> | undefined,
      coordinator: OrganizationCoordinatorHandle | undefined,
      runner: OrganizationBatchRunner | undefined,
      route: OrganizationBatchRoute | undefined
    let releaseProvider: (() => Promise<void>) | undefined
    const releases: Array<() => void> = []
    let active = true,
      automaticReady = false,
      nativeScheduling = false
    let mountReason: OrganizationModelModuleReason | undefined = config.automaticEnabled ? undefined : 'automatic-off'
    let teardown: Promise<void> | undefined
    const isCurrent = () => active && live(epoch, token)
    const dispose = (): Promise<void> => {
      if (teardown) return teardown
      active = false
      automaticReady = false
      // Stop admissions/claims immediately, including handlers retained by an in-flight body reader.
      let releaseFailed = false
      for (const release of releases.splice(0)) {
        try {
          release()
        } catch {
          releaseFailed = true
        }
      }
      const drains = [route?.dispose(), coordinator?.dispose(), runner?.dispose()]
      // Cancellation above precedes Native disposal, but Core's provider fence
      // must be withdrawn NOW, not after a slow cold reader has finally drained.
      let nativeDrain: Promise<void>
      try {
        nativeDrain = releaseProvider?.() ?? Promise.resolve()
      } catch {
        nativeDrain = Promise.reject(new Error('organization-native-cleanup'))
      }
      teardown = (async () => {
        const results = await Promise.allSettled([...drains, nativeDrain])
        let failed = releaseFailed || results.some((result) => result.status === 'rejected')
        try {
          if (auditSweep !== undefined) {
            clearInterval(auditSweep)
            auditSweep = undefined
          }
          await audit?.dispose()
        } catch {
          failed = true
        }
        if (failed) {
          unsafeClose = true
          throw new Error('organization-model-cleanup')
        }
      })()
      return teardown
    }
    try {
      const backend = scope.storage.backend.get(options.storageBackend)
      if (!backend.kv) throw new Error('audit-unavailable')
      audit = new OrganizationAuditStore(
        await backend.kv.open(ORGANIZATION_AUDIT_DESCRIPTOR),
        options.onChange === undefined ? {} : { onChange: options.onChange },
      )
      await audit.load()
      // Reclaim expired terminal audit rows at mount and then periodically; the
      // capacity guard inside the store also reclaims before reporting `capacity`.
      void audit.reclaim(isCurrent).catch(() => undefined)
      auditSweep = setInterval(() => {
        void audit?.reclaim(isCurrent).catch(() => undefined)
      }, ORGANIZATION_AUDIT_SWEEP_MS)
      auditSweep.unref?.()
      if (!isCurrent()) {
        await dispose()
        throw new Error('unavailable')
      }
      const loadedAudit = audit
      coordinator = createOrganizationCoordinator(
        {
          sessions: scope.sessions,
          workspaceRegistry: scope.workspaceRegistry,
          sessionTitle: scope.sessionTitle,
          llm: scope.llm,
          store: options.store,
          executionAudit: loadedAudit,
          acceptanceAudit: loadedAudit,
        },
        {
          config: () => ({ ...config, enabled: isCurrent() && automaticReady }),
          on: scope.on.bind(scope),
          nativeScheduling: () => nativeScheduling,
          report: (code) => {
            try {
              scope.logger?.warn?.(`dev-kit: organization coordinator ${code}`)
            } catch {
              /* Safe code only. */
            }
          },
        },
      )
      runner = createOrganizationBatchRunner(
        {
          query: scope.sessionQuery,
          sessions: scope.sessions,
          sessionPersistence: scope.sessionPersistence,
          workspaceRegistry: scope.workspaceRegistry,
          store: options.store,
          audit: loadedAudit,
          execution: {
            llm: scope.llm,
            audit: loadedAudit,
            diagnose: (report) => {
              try {
                scope.logger?.warn?.(`dev-kit: organization output ${JSON.stringify(report)}`)
              } catch {
                /* Safe closed-vocabulary report only. */
              }
            },
          },
          acceptanceAudit: loadedAudit,
        },
        {
          config: () => ({ ...config, enabled: isCurrent(), allowCreate: true }),
          on: scope.on.bind(scope),
        },
      )
      // Automatic classification never depends on owning the native title slot.
      // It takes the slot only when it is free (then titles come from this module);
      // otherwise it schedules itself from observed Session events and leaves the
      // existing title provider — and the whole composition — untouched.
      if (config.automaticEnabled) {
        automaticReady = true
        try {
          releaseProvider = scope.sessionTitle.register(coordinator.provider)
          nativeScheduling = true
        } catch {
          // Expected when any other title provider is registered: keep titles with
          // that owner and dispatch automatic work from observed Session events.
          nativeScheduling = false
        }
      }
      if (automaticReady) coordinator.start()
      if (!isCurrent()) {
        await dispose()
        throw new Error('unavailable')
      }
      const batchRunner = runner
      route = sessionOrganizationBatchRoute(admissionFor(scope), { runner: batchRunner, canRun: isCurrent })
      for (const path of ORGANIZATION_BATCH_PATHS) releases.push(scope.webServer.register({ ...path, handler: route }))
      // The automatic mode can be on and still idle; this read-only face says why.
      const statusRoute = sessionOrganizationStatusRoute(admissionFor(scope), {
        status: () => status(mountReason, isCurrent(), isCurrent() && automaticReady),
      })
      for (const path of ORGANIZATION_STATUS_PATHS)
        releases.push(scope.webServer.register({ ...path, handler: statusRoute }))
      return Object.freeze({
        coordinator,
        batchRunner,
        status: () => status(mountReason, isCurrent(), isCurrent() && automaticReady),
        dispose,
      })
    } catch (error) {
      await dispose()
      if (live(epoch, token)) {
        // Audit failures and all raw causes stay private; no executor/provider was
        // published before the acknowledged load, and no no-op audit fallback exists.
        report(audit === undefined || coordinator === undefined ? 'audit-unavailable' : 'unavailable')
      }
      throw error
    }
  }
  const resources = createOrganizationLifecycle({
    enabled: () => !closed && configurationCurrent() && ready !== undefined,
    open: mount,
    report: () => {
      if (reason !== 'audit-unavailable') report('unavailable')
    },
  })
  const cancelWaiting = (): Promise<void> => {
    const previous = waiting
    waiting = undefined
    const pending = previous?.dispose() ?? Promise.resolve()
    stopped = Promise.all([stopped, pending])
      .then(() => undefined)
      .catch(() => report('unavailable'))
    return stopped
  }
  const handle: OrganizationModelModuleHandle = {
    get automaticReady() {
      return resources.current()?.status().automaticReady ?? false
    },
    get status() {
      if (closed) return status('disabled')
      try {
        if (options.config().enabled !== true) return status('disabled')
      } catch {
        return status('invalid-config')
      }
      return resources.current()?.status() ?? status(reason)
    },
    get capabilities() {
      return this.status
    },
    get coordinator() {
      return resources.current()?.coordinator
    },
    get batchRunner() {
      return resources.current()?.batchRunner
    },
    changedConfig: () => {
      if (closed) return disposal ?? Promise.resolve()
      let next: OrganizationModelModuleConfig | undefined
      try {
        next = captureConfig(options.config())
      } catch {
        reason = 'invalid-config'
      }
      const revision = ++generation
      desired = next
      ready = undefined
      // Cancel old consumers immediately, before reading a new epoch's policy in any callback.
      const drained = resources.sync(),
        waitClosed = cancelWaiting()
      const operation = updates.then(async () => {
        await Promise.all([drained, waitClosed])
        if (closed || revision !== generation) return
        if (unsafeClose) {
          report('unavailable')
          return
        }
        if (!desired?.enabled) {
          if (desired) reason = 'disabled'
          return
        }
        reason = 'waiting-dependencies'
        const priorStop = stopped
        waiting = ctx.inject(required, async (scope) => {
          if (closed || revision !== generation || desired?.enabled !== true) return
          const token = {}
          ready = { scope, token, generation: revision }
          scope.effect(
            () => () => {
              if (ready?.token !== token) return
              ready = undefined
              reason = 'waiting-dependencies'
              return resources.sync()
            },
            'dev-kit: organization model readiness',
          )
          await priorStop
          if (!live(revision, token)) return
          await resources.sync()
        })
        await waiting.await()
      })
      updates = operation.catch(() => report('unavailable'))
      return updates
    },
    dispose: () => {
      if (disposal) return disposal
      closed = true
      generation++
      desired = undefined
      ready = undefined
      reason = 'disabled'
      const drained = resources.dispose(),
        waitClosed = cancelWaiting()
      disposal = Promise.all([drained, waitClosed, updates]).then(() => {
        if (unsafeClose) throw new Error('organization-model-cleanup')
      })
      return disposal
    },
  }
  ctx.effect(() => () => handle.dispose(), 'dev-kit: organization model module')
  await handle.changedConfig()
  return Object.freeze(handle)
}
