import { homedir } from 'node:os'
import { admissionFor } from '../admission.js'
import { join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Emitted by the Loader after volatile configuration was committed into this fiber. */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}
import { IdleRestartConfig } from './config.js'
import { IdleRestartService, type MaintenanceRuntime } from './service.js'
import {
  MAINTENANCE_CANCEL_ROUTE,
  MAINTENANCE_RESTART_ROUTE,
  MAINTENANCE_ROUTE,
  maintenanceCancelRoute,
  maintenanceRestartRoute,
  maintenanceRoute,
} from './routes.js'
import { registerMaintenanceTool } from './tool.js'
import { execveSelf, gatherTopology, probeListening, probeSystemdScope, spawnDetached } from './probes.js'

export { IdleRestartConfig, IdleRestartConfigSchema, type RestartMethodName } from './config.js'
export {
  describeTiming,
  nextOccurrence,
  occurrenceWindow,
  TimingConfigSchema,
  validateTiming,
  type OccurrenceWindow,
  type TimingConfig as TimingConfigValue,
  type TimingKind,
} from './timing.js'
export {
  IdleRestartService,
  type CheckTrigger,
  type MaintenanceRuntime,
  type MaintenanceStatus,
  type RestartRequest,
  type RestartRequestResult,
} from './service.js'
export {
  MAINTENANCE_CANCEL_ROUTE,
  MAINTENANCE_RESTART_ROUTE,
  MAINTENANCE_ROUTE,
  maintenanceCancelRoute,
  maintenanceRestartRoute,
  maintenanceRoute,
} from './routes.js'
export { MAINTENANCE_TOOL, registerMaintenanceTool } from './tool.js'
export {
  classifyTopology,
  cgroupUnit,
  cgroupIsScope,
  describeTopology,
  macosAppBundle,
  type LaunchTopology,
  type TopologyInput,
} from './topology.js'
export { planRestart, describeAction, systemdRestartArgv, type RestartAction, type RestartPlanInput } from './ladder.js'
export {
  evaluateDrain,
  evaluateIdle,
  type DrainReason,
  type DrainVerdict,
  type IdlePolicy,
  type IdleSignals,
  type IdleVerdict,
} from './idle.js'
export { decide, type Decision, type DecisionPolicy, type DecisionState } from './state.js'
export { isValidTimeZone, localClock, parseClock, sameLocalDay } from './window.js'
export { MaintenanceJournal, planIdFor, type MaintenanceRecord } from './journal.js'

/** `$DSH_HOME/maintenance`, matching the existing plan and journal convention. */
export function maintenanceDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'maintenance')
}

function defaultRuntime(ctx: Context): MaintenanceRuntime {
  return {
    now: () => Date.now(),
    topology: () => gatherTopology(),
    scope: (unit) => probeSystemdScope(unit),
    identity: () => ({ pid: process.pid, execPath: process.execPath, argv: [...process.argv], env: process.env }),
    // Fixed summary only: never the helper argv, which carries a unit name.
    spawn: (argv) => spawnDetached(argv, () => ctx.logger.warn('Dev Kit restart helper could not be started')),
    exit: (code) => {
      process.exit(code)
    },
    execve: (execPath, argv, env) => execveSelf(execPath, argv, env),
    flush: async () => {
      // Durable Session state must reach disk before the image or the process goes away.
      const agents = ctx.get('agents')?.list() ?? []
      await Promise.all(agents.map((agent) => ctx.sessions.flush(agent.session).catch(() => false)))
    },
    health: () => probeListening(ctx.webServer.getOrigin()),
    hostTimeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
  }
}

/**
 * Mount the maintenance capability.
 *
 * The route and tool are always registered so a disabled configuration reports
 * `enabled: false` instead of a missing endpoint; only the poll timer is gated on
 * `enabled`, which keeps a disabled plugin completely inert.
 */
export async function integrateMaintenance(
  ctx: Context,
  config: Volatile<IdleRestartConfig | undefined> | IdleRestartConfig | undefined,
  runtime?: MaintenanceRuntime,
  directory?: string,
): Promise<IdleRestartService> {
  // The settings form commits volatile values into this reference, so every decision
  // reads the current configuration rather than the one loaded with the plugin.
  const read = (): IdleRestartConfig =>
    IdleRestartConfig(isVolatile(config) ? config.get() : config) as IdleRestartConfig
  const service = new IdleRestartService(ctx, read, runtime ?? defaultRuntime(ctx), directory ?? maintenanceDirectory())
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'idleRestart')) service.configChanged()
  })
  ctx.effect(() => () => service.dispose())
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: MAINTENANCE_ROUTE,
        handler: maintenanceRoute(admissionFor(ctx), () => service.status()),
      }),
    'dev-kit: maintenance route',
  )
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: MAINTENANCE_RESTART_ROUTE,
        handler: maintenanceRestartRoute(admissionFor(ctx), (request) => service.requestRestart(request)),
      }),
    'dev-kit: maintenance restart route',
  )
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: MAINTENANCE_CANCEL_ROUTE,
        handler: maintenanceCancelRoute(admissionFor(ctx), () => service.cancelWait()),
      }),
    'dev-kit: maintenance restart cancel route',
  )
  registerMaintenanceTool(ctx, () => service.status())
  await service.start()
  return service
}

/** A schema `.volatile()` leaf arrives as a reference whose `get()` holds the current value. */
function isVolatile(value: unknown): value is Volatile<IdleRestartConfig | undefined> {
  return typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function'
}
