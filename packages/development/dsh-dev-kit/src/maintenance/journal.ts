/**
 * Write-ahead maintenance records.
 *
 * The decision is persisted before the restart runs, so a process that dies mid-restart
 * leaves a plan behind and the next process can reconcile it instead of restarting twice.
 * The layout matches the existing `$DSH_HOME/maintenance` convention: `plans/<id>.json`
 * holds the intent, `journal/<id>.json` the outcome.
 */

import { appendFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface MaintenanceStep {
  kind: string
  ok: boolean
  detail: string
  at: string
}

export interface MaintenanceRecord {
  plan_id: string
  kind: 'idle-restart'
  started_at: string
  status: 'planned' | 'completed' | 'failed' | 'refused'
  steps: MaintenanceStep[]
  /** Why the restart was decided; kept for post-hoc "why did it restart then?" questions. */
  decision?: {
    window: string
    topology: string
    action: string
    /** `window` is the idle-window decision; `manual` is an explicit request. */
    trigger?: 'window' | 'manual'
    signals: Record<string, number | null>
  }
  pid?: number
}

/** Stable id: sortable, unique per attempt, safe as a file name. */
export function planIdFor(now: Date, pid: number): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
  return `dsh-idle-restart-${stamp}-${pid}`
}

async function readRecord(path: string): Promise<MaintenanceRecord | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Partial<MaintenanceRecord>
    if (typeof record.plan_id !== 'string' || typeof record.started_at !== 'string') return undefined
    return record as MaintenanceRecord
  } catch {
    // A corrupt or half-written file must not disable the capability.
    return undefined
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}

/** Rotated decision log ceiling; one line per in-window check is enough history. */
const MAX_LOG_BYTES = 256 * 1024

export class MaintenanceJournal {
  constructor(readonly directory: string) {}

  private get plans(): string {
    return join(this.directory, 'plans')
  }
  private get journal(): string {
    return join(this.directory, 'journal')
  }

  /** Persist the intent before anything irreversible happens. */
  async writePlan(record: MaintenanceRecord): Promise<void> {
    await mkdir(this.plans, { recursive: true })
    await writeJson(join(this.plans, `${record.plan_id}.json`), record)
  }

  /** Newest unreconciled plan, if the previous process died mid-restart. */
  async readPendingPlan(): Promise<MaintenanceRecord | undefined> {
    let names: string[]
    try {
      names = await readdir(this.plans)
    } catch {
      return undefined
    }
    const records = (
      await Promise.all(
        names.filter((name) => name.endsWith('.json')).map((name) => readRecord(join(this.plans, name))),
      )
    ).filter((record): record is MaintenanceRecord => record !== undefined)
    records.sort((a, b) => b.started_at.localeCompare(a.started_at))
    return records[0]
  }

  /** Record the outcome, then drop the plan so it is not reconciled twice. */
  async completePlan(record: MaintenanceRecord): Promise<void> {
    await mkdir(this.journal, { recursive: true })
    await writeJson(join(this.journal, `${record.plan_id}.json`), record)
    await unlink(join(this.plans, `${record.plan_id}.json`)).catch(() => undefined)
  }

  /** Rewrite one outcome in place, e.g. to append a late verification. */
  async rewriteJournal(record: MaintenanceRecord): Promise<void> {
    await mkdir(this.journal, { recursive: true })
    await writeJson(join(this.journal, `${record.plan_id}.json`), record)
  }

  /**
   * Append one human-readable decision line, rotating once past the ceiling.
   * The Host logger may be filtered by deployment level, so this file is the
   * dependable record of why a window did or did not restart anything.
   */
  async appendDecision(line: string): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const path = join(this.directory, 'idle-restart.log')
    const size = await stat(path)
      .then((info) => info.size)
      .catch(() => 0)
    if (size > MAX_LOG_BYTES) await rename(path, `${path}.1`).catch(() => undefined)
    await appendFile(path, `${line}\n`, 'utf8')
  }

  /** Most recent outcomes, newest first. */
  async recent(limit = 5): Promise<MaintenanceRecord[]> {
    let names: string[]
    try {
      names = await readdir(this.journal)
    } catch {
      return []
    }
    const records = (
      await Promise.all(
        names.filter((name) => name.endsWith('.json')).map((name) => readRecord(join(this.journal, name))),
      )
    ).filter((record): record is MaintenanceRecord => record !== undefined)
    records.sort((a, b) => b.started_at.localeCompare(a.started_at))
    return records.slice(0, limit)
  }
}
