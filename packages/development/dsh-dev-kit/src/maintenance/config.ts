import z from '@deepseek-ai/schemastery'
import { TimingConfigSchema, type TimingConfig } from './timing.js'

/** How the Host process may be restarted; `auto` follows the launch topology. */
export type RestartMethodName = 'auto' | 'systemd' | 'execve' | 'exit' | 'off'

export interface IdleRestartConfig {
  /** Master switch. Off by default: restarting the Host is a lifecycle action. */
  enabled: boolean
  /** Decide and log, but never restart. */
  dryRun: boolean
  /** When a restart may happen, in the same vocabulary Host Schedule uses. */
  timing: TimingConfig
  /** Minutes each occurrence stays open for retries; zero means the instant only. */
  windowMinutes: number
  /** Continuous idle time required before acting. */
  graceMinutes: number
  /** Poll spacing while inside the window. */
  checkIntervalMinutes: number
  /** Allow at most one restart per local calendar day. */
  oncePerDay: boolean
  /** Minimum spacing between two restarts regardless of the day boundary. */
  cooldownMinutes: number
  /** Treat an imminent Schedule delivery as activity. */
  skipIfScheduledWithinMinutes: number
  /** Treat running background jobs as activity. */
  countJobsAsBusy: boolean
  /** Treat live terminal sessions as activity. */
  countTerminalsAsBusy: boolean
  method: RestartMethodName
  /** Allow the ladder to restart through a supervisor it does not recognize. */
  allowUnknownSupervisor: boolean
  /** Delay the supervisor restart so the deciding turn can finish. */
  restartDelaySeconds: number
  /** Hold an Agent maintenance claim across the restart so queued input survives. */
  holdMaintenance: boolean
}

/** Schema for the whole row; the interface above is the read shape. */
export const IdleRestartConfigSchema = z.object({
  enabled: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  timing: TimingConfigSchema,
  windowMinutes: z.number().step(1).min(0).max(1440).default(120),
  graceMinutes: z.number().step(1).min(0).max(1440).default(10),
  checkIntervalMinutes: z.number().step(1).min(1).max(120).default(5),
  oncePerDay: z.boolean().default(true),
  cooldownMinutes: z.number().step(1).min(0).max(1440).default(30),
  skipIfScheduledWithinMinutes: z.number().step(1).min(0).max(1440).default(15),
  countJobsAsBusy: z.boolean().default(true),
  countTerminalsAsBusy: z.boolean().default(true),
  method: z
    .union([z.const('auto'), z.const('systemd'), z.const('execve'), z.const('exit'), z.const('off')])
    .default('auto'),
  allowUnknownSupervisor: z.boolean().default(false),
  restartDelaySeconds: z.number().step(1).min(0).max(300).default(0),
  holdMaintenance: z.boolean().default(true),
})

/** Parse and default one row; the result is the shape the service reads. */
export function IdleRestartConfig(value: object | null | undefined): IdleRestartConfig {
  return IdleRestartConfigSchema(value as never) as IdleRestartConfig
}
