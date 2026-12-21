import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type { NetworkMode, NetworkSessionState, ToolAttribution } from './types.js'

export const NETWORK_STORE_LIMITS = {
  sessions: 4096,
  calls: 20_000,
  callsPerSession: 2000,
} as const

const SESSION_TABLE = 'sessions'
const CALL_TABLE = 'calls'
const SESSIONS_KEY = 'sessions'
const CALLS_KEY = 'calls'

interface StoredSessions {
  schemaVersion: number
  sessions: Record<string, NetworkSessionState>
}

interface StoredCalls {
  schemaVersion: number
  calls: Record<string, ToolAttribution>
}

const STORE_SCHEMA_VERSION = 1

function validMode(value: unknown): value is NetworkMode {
  return value === 'fixed' || value === 'auto'
}

function validSessionState(candidate: unknown): candidate is NetworkSessionState {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    validMode(value.mode) &&
    typeof value.activeNode === 'string' &&
    value.activeNode.length > 0 &&
    typeof value.updatedAt === 'number' &&
    Number.isSafeInteger(value.updatedAt) &&
    value.updatedAt >= 0
  )
}

function validAttribution(candidate: unknown): candidate is ToolAttribution {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.callId === 'string' &&
    value.callId.length > 0 &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    typeof value.nodeId === 'string' &&
    value.nodeId.length > 0 &&
    typeof value.toolName === 'string' &&
    value.toolName.length > 0 &&
    (value.cwd === null || typeof value.cwd === 'string') &&
    typeof value.at === 'number' &&
    Number.isSafeInteger(value.at) &&
    value.at >= 0
  )
}

/**
 * Per-Session node selection and per-tool-call attribution.
 *
 * Writes are serialized so queued updates read the last accepted map and a failed
 * durable write never diverges from memory. Records are bounded; the oldest call
 * attributions are pruned first so a long-lived Host cannot grow without limit.
 */
export class NetworkStore {
  private writes: Promise<void> = Promise.resolve()
  private sessions = new Map<string, NetworkSessionState>()
  private calls = new Map<string, ToolAttribution>()
  private loaded = false
  /** Set when load() found a corrupted/unsupported record that was quarantined. */
  recovered = false
  /** Human-readable reason of the last quarantine, for a Host warning log. */
  recoveryReason: string | undefined

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    this.sessions = await this.loadSection(
      SESSION_TABLE,
      SESSIONS_KEY,
      snapshot.tables[SESSION_TABLE]?.[SESSIONS_KEY],
      readSessions,
    )
    this.calls = await this.loadSection(CALL_TABLE, CALLS_KEY, snapshot.tables[CALL_TABLE]?.[CALLS_KEY], readCalls)
    this.loaded = true
  }

  private async loadSection<T>(
    table: string,
    key: string,
    record: unknown,
    read: (value: unknown) => Map<string, T>,
  ): Promise<Map<string, T>> {
    if (record === undefined) return new Map()
    try {
      return read(record)
    } catch (error) {
      // Quarantine the bad record under a sibling key and boot that section empty, so one
      // corrupted entry cannot block the whole network module on every Host restart.
      this.recovered = true
      this.recoveryReason = error instanceof Error ? error.message : String(error)
      try {
        await this.unit.putRecord(table, `${key}-corrupt-${Date.now()}`, record)
      } catch {
        // Best-effort backup; an unwritable unit still boots with empty state.
      }
      return new Map()
    }
  }

  getSession(sessionId: string): NetworkSessionState | undefined {
    return this.sessions.get(sessionId)
  }

  async setSession(sessionId: string, state: NetworkSessionState): Promise<NetworkSessionState> {
    return this.mutate(async () => {
      if (!this.sessions.has(sessionId) && this.sessions.size >= NETWORK_STORE_LIMITS.sessions)
        throw new Error('Dev Kit network session capacity reached')
      const next = new Map(this.sessions)
      next.set(sessionId, state)
      await this.commitSessions(next)
      return state
    })
  }

  recordCall(attribution: ToolAttribution): Promise<ToolAttribution> {
    return this.mutate(async () => {
      if (this.calls.has(attribution.callId)) return this.calls.get(attribution.callId)!
      const next = new Map(this.calls)
      next.set(attribution.callId, attribution)
      let inSession = 0
      for (const entry of next.values()) if (entry.sessionId === attribution.sessionId) inSession += 1
      if (inSession > NETWORK_STORE_LIMITS.callsPerSession)
        pruneSession(next, attribution.sessionId, NETWORK_STORE_LIMITS.callsPerSession)
      if (next.size > NETWORK_STORE_LIMITS.calls) pruneOldest(next, next.size)
      await this.commitCalls(next)
      return attribution
    })
  }

  listCalls(sessionId: string): ToolAttribution[] {
    return [...this.calls.values()]
      .filter((entry) => entry.sessionId === sessionId)
      .sort((left, right) => left.at - right.at || left.callId.localeCompare(right.callId))
  }

  private mutate<T>(mutation: () => Promise<T>): Promise<T> {
    const operation = this.writes.then(mutation)
    this.writes = operation.then(
      () => {},
      () => {},
    )
    return operation
  }

  private async commitSessions(next: Map<string, NetworkSessionState>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredSessions = { schemaVersion: 1, sessions: Object.fromEntries(next) }
    await this.unit.putRecord(SESSION_TABLE, SESSIONS_KEY, payload)
    this.sessions = next
  }

  private async commitCalls(next: Map<string, ToolAttribution>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredCalls = { schemaVersion: 1, calls: Object.fromEntries(next) }
    await this.unit.putRecord(CALL_TABLE, CALLS_KEY, payload)
    this.calls = next
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}

function pruneSession(calls: Map<string, ToolAttribution>, sessionId: string, target: number): void {
  const matching = [...calls.values()]
    .filter((entry) => entry.sessionId === sessionId)
    .sort((left, right) => left.at - right.at || left.callId.localeCompare(right.callId))
  const excess = matching.length - target
  for (let index = 0; index < excess; index += 1) calls.delete(matching[index]!.callId)
}

function pruneOldest(calls: Map<string, ToolAttribution>, target: number): void {
  const ordered = [...calls.values()].sort(
    (left, right) => left.at - right.at || left.callId.localeCompare(right.callId),
  )
  const excess = ordered.length - target
  for (let index = 0; index < excess; index += 1) calls.delete(ordered[index]!.callId)
}

/** Parse persisted Session selections; future schemaVersion upgrades belong here. */
function readSessions(record: unknown): Map<string, NetworkSessionState> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network sessions')
  const value = record as Partial<StoredSessions>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.sessions !== 'object' ||
    value.sessions === null ||
    Array.isArray(value.sessions)
  )
    throw new Error('Invalid Dev Kit network sessions')
  const entries = Object.entries(value.sessions)
  if (entries.length > NETWORK_STORE_LIMITS.sessions || entries.some(([, state]) => !validSessionState(state)))
    throw new Error('Invalid Dev Kit network sessions')
  return new Map(entries)
}

/** Parse persisted call attributions; future schemaVersion upgrades belong here. */
function readCalls(record: unknown): Map<string, ToolAttribution> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network calls')
  const value = record as Partial<StoredCalls>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.calls !== 'object' ||
    value.calls === null ||
    Array.isArray(value.calls)
  )
    throw new Error('Invalid Dev Kit network calls')
  const entries = Object.entries(value.calls)
  if (entries.length > NETWORK_STORE_LIMITS.calls || entries.some(([, entry]) => !validAttribution(entry)))
    throw new Error('Invalid Dev Kit network calls')
  return new Map(entries)
}
