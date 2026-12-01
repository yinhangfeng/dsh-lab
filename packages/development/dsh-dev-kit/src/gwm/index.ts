import type { Context } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { delimiter } from 'node:path'
import { normalizeGwmConfig, type GwmConfig } from './config.js'
import { gwmStatusRoute } from './routes.js'
import { gwmBinDirectory, prependPathEntry, removeGwmShim, writeGwmShim } from './shim.js'
import { readGwmSkill, registerGwmSkillProvider, type GwmSkillDoc } from './skill.js'
import { findGwmOnPath, resolveBuiltinGwm } from './source.js'
import { GWM_ROUTE, GWM_SCHEMA_VERSION, type GwmStatus } from './types.js'

export const GWM_PROBE_TTL_MS = 60_000

interface GlobalProbe {
  at: number
  available: boolean
  version?: string | undefined
  path?: string | undefined
  reason?: string | undefined
}

let globalProbe: GlobalProbe | undefined

/** Test hook: forget the cached global probe. */
export function resetGwmProbeCache(): void {
  globalProbe = undefined
}

/**
 * Wire the built-in gwm source into this Host process.
 *
 * Built-in mode puts one shim directory on `process.env.PATH`, which every
 * model shell call, quick command and Host-spawned terminal inherits. The
 * shim, the PATH entry and the skill provider are disposed with the plugin.
 */
/** A `.volatile()` row reaches `apply()` as a reference; read its live value. */
type GwmConfigSource = GwmConfig | undefined | { get?: () => GwmConfig | undefined }

export async function integrateGwm(ctx: Context, config: GwmConfigSource): Promise<void> {
  const readConfig = (): GwmConfig | undefined => {
    const reference = config as { get?: unknown } | undefined
    if (typeof reference?.get === 'function') return (config as { get: () => GwmConfig | undefined }).get()
    return config as GwmConfig | undefined
  }
  const builtin = resolveBuiltinGwm()
  const binDir = gwmBinDirectory()
  const doc: GwmSkillDoc | undefined =
    builtin.available && builtin.skillDir !== undefined ? readGwmSkill(builtin.skillDir) : undefined
  let normalized = normalizeGwmConfig(readConfig())
  let notes: string[] = []
  let releasePath: (() => void) | undefined
  const dropPath = (): void => {
    releasePath?.()
    releasePath = undefined
  }
  /**
   * The shim file and the PATH entry are the switch: writing them publishes
   * `gwm` to every inherited shell, removing them takes the command away again.
   * Both follow the saved setting live, so a toggle never needs a Host restart.
   */
  const sync = (): void => {
    normalized = normalizeGwmConfig(readConfig())
    notes = [...normalized.notes]
    const on = normalized.enabled && normalized.source === 'builtin'
    if (!builtin.available) {
      if (on) notes.push('builtin-unavailable')
      dropPath()
      return
    }
    if (on) {
      if (doc === undefined) {
        notes.push('builtin-skill-unavailable')
        dropPath()
        return
      }
      try {
        writeGwmShim(binDir, process.execPath, builtin.cli!)
        releasePath ??= prependPathEntry(binDir)
      } catch {
        notes.push('shim-unavailable')
        dropPath()
      }
      return
    }
    removeGwmShim(binDir)
    dropPath()
  }
  // The skill provider and the status route exist only while the module is on, so a
  // disabled integration is not in the skill catalog at all.
  let releaseSkill: (() => void) | undefined
  let releaseRoute: (() => void) | undefined
  const unmount = (): void => {
    releaseSkill?.()
    releaseSkill = undefined
    releaseRoute?.()
    releaseRoute = undefined
  }
  const mount = (): void => {
    if (!normalized.enabled) {
      unmount()
      return
    }
    releaseSkill ??= registerGwmSkillProvider(ctx, {
      active: () => normalized.enabled && normalized.source === 'builtin' && builtin.available && doc !== undefined,
      doc: () => doc,
      version: () => builtin.version,
    })
    releaseRoute ??= ctx.webServer.register({
      kind: 'exact',
      path: GWM_ROUTE,
      handler: gwmStatusRoute(admissionFor(ctx), read),
    })
  }
  // Declared before mount() uses it: a hoisted function keeps the mount block above readable.
  async function read(): Promise<GwmStatus> {
    return {
      schemaVersion: GWM_SCHEMA_VERSION,
      enabled: normalized.enabled,
      source: normalized.source,
      pathInjected: (process.env.PATH ?? '').split(delimiter).includes(binDir),
      builtin: {
        available: builtin.available,
        version: builtin.version,
        cli: builtin.cli,
        reason: builtin.reason,
      },
      global: await probeGlobal(ctx, normalized.globalExecutable, binDir),
      notes,
    }
  }
  sync()
  mount()
  ctx.effect(
    () => () => {
      unmount()
      dropPath()
    },
    'dev-kit: gwm mounts',
  )
  ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some((path) => path[0] === 'gwm')) return
    sync()
    mount()
  })
}

async function probeGlobal(ctx: Context, configured: string, binDir: string): Promise<GwmStatus['global']> {
  const executable = configured !== '' ? configured : findGwmOnPath(process.env.PATH, [binDir])
  if (executable === undefined) return { available: false, reason: 'not-found' }
  const cached = globalProbe
  if (cached !== undefined && cached.path === executable && Date.now() - cached.at < GWM_PROBE_TTL_MS) {
    return { available: cached.available, version: cached.version, path: cached.path, reason: cached.reason }
  }
  const version = await readVersion(ctx, executable)
  globalProbe = {
    at: Date.now(),
    available: version !== undefined,
    version,
    path: executable,
    ...(version === undefined ? { reason: 'version-failed' } : {}),
  }
  return {
    available: version !== undefined,
    version,
    path: executable,
    reason: version === undefined ? 'version-failed' : undefined,
  }
}

async function readVersion(ctx: Context, executable: string): Promise<string | undefined> {
  let handle
  try {
    handle = ctx.subprocess.spawn({
      argv: [executable, '--version'],
      cwd: process.cwd(),
      graceMs: 500,
      signal: AbortSignal.timeout(3_000),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 4096 },
        stderr: { maxBytes: 4096 },
      },
    })
  } catch {
    return undefined
  }
  try {
    const outcome = await handle.done
    if (outcome.exitCode !== 0) return undefined
    const stdout = handle.collected.stdout?.readFrom(0)
    return stdout?.text.trim() || undefined
  } catch {
    return undefined
  } finally {
    handle.terminate()
    await handle.waitForExit(AbortSignal.timeout(500)).catch(() => false)
  }
}
