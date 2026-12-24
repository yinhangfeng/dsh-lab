import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { validIdentity, verifySelfCertifyingNodeId, type IdentityKeyPair } from './crypto.js'
import {
  TOOL_ATTRIBUTION_OUTCOMES,
  type ForkImportRecord,
  type ForkOriginLink,
  type ForkOriginRecord,
  type NetworkMode,
  type NetworkSessionState,
  type SourceForkRecord,
  type ToolAttribution,
  type ToolAttributionOutcome,
} from './types.js'

export const NETWORK_STORE_LIMITS = {
  sessions: 4096,
  calls: 20_000,
  callsPerSession: 2000,
  forkRecords: 256,
} as const

const SESSION_TABLE = 'sessions'
const CALL_TABLE = 'calls'
const FORK_TABLE = 'forks'
const IDENTITY_TABLE = 'identity'
const GATEWAY_TABLE = 'gateway'
const TRUST_TABLE = 'trust'
const SESSIONS_KEY = 'sessions'
const CALLS_KEY = 'calls'
const FORK_IMPORTS_KEY = 'imports'
const SOURCE_FORKS_KEY = 'sources'
const FORK_ORIGINS_KEY = 'origins'
const IDENTITY_KEY = 'identity'
const GATEWAY_MEMBERS_KEY = 'members'
const TRUST_PINS_KEY = 'pins'

interface StoredSessions {
  schemaVersion: number
  sessions: Record<string, NetworkSessionState>
}

interface StoredCalls {
  schemaVersion: number
  calls: Record<string, ToolAttribution>
}

interface StoredForkImports {
  schemaVersion: number
  imports: Record<string, ForkImportRecord>
}

interface StoredSourceForks {
  schemaVersion: number
  sources: Record<string, SourceForkRecord>
}

interface StoredForkOrigins {
  schemaVersion: number
  origins: Record<string, ForkOriginRecord>
}

function sourceForkKey(record: Pick<SourceForkRecord, 'sourceSession' | 'targetNode' | 'atSeq'>): string {
  return `${record.sourceSession}\u0000${record.targetNode}\u0000${record.atSeq}`
}

export const NETWORK_STORE_SCHEMA_VERSION = 3

/** Durable gateway membership row. */
export interface GatewayMemberRecord {
  nodeId: string
  displayName: string
  publicKeyHex: string
  state: 'pending' | 'authorized' | 'paused' | 'revoked'
  joinedAt: number
  updatedAt: number
}

/** Durable TOFU pin for one peer node. */
export interface TrustPinRecord {
  nodeId: string
  displayName: string
  publicKeyHex: string
  pinnedAt: number
  updatedAt: number
  disabled: boolean
  trusted: boolean
  /** Owner preference: false keeps the node out of automatic (agent-chosen) switching. */
  autoSwitch: boolean
}

interface StoredIdentity {
  schemaVersion: number
  identity: IdentityKeyPair
}

interface StoredGatewayMembers {
  schemaVersion: number
  members: Record<string, GatewayMemberRecord>
}

interface StoredTrustPins {
  schemaVersion: number
  pins: Record<string, TrustPinRecord>
}

const STORE_SCHEMA_VERSION = NETWORK_STORE_SCHEMA_VERSION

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
    value.at >= 0 &&
    (value.catalogVersion === undefined ||
      (typeof value.catalogVersion === 'string' &&
        value.catalogVersion.length > 0 &&
        value.catalogVersion.length <= 128)) &&
    (value.execution === undefined ||
      (typeof value.execution === 'string' &&
        (['bound', 'proxy', 'scoped-proxy', 'gateway', 'fork-required'] as readonly string[]).includes(
          value.execution,
        ))) &&
    (value.scope === undefined ||
      (typeof value.scope === 'string' &&
        value.scope.length > 0 &&
        value.scope.length <= 256 &&
        !value.scope.includes('\u0000'))) &&
    (value.presetStatus === undefined ||
      (typeof value.presetStatus === 'string' &&
        (['matched', 'drifted', 'missing', 'broken', 'none'] as readonly string[]).includes(value.presetStatus))) &&
    (value.gateway === undefined ||
      (typeof value.gateway === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value.gateway))) &&
    (value.gatewayAction === undefined ||
      (typeof value.gatewayAction === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value.gatewayAction))) &&
    (value.gatewayAction === undefined || value.gateway !== undefined) &&
    (value.outcome === undefined ||
      (typeof value.outcome === 'string' && (TOOL_ATTRIBUTION_OUTCOMES as readonly string[]).includes(value.outcome)))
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
  private forkImports = new Map<string, ForkImportRecord>()
  private sourceForks = new Map<string, SourceForkRecord>()
  private forkOrigins = new Map<string, ForkOriginRecord>()
  private identity: IdentityKeyPair | undefined
  private gatewayMembers = new Map<string, GatewayMemberRecord>()
  private trustPins = new Map<string, TrustPinRecord>()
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
    this.forkImports = await this.loadSection(
      FORK_TABLE,
      FORK_IMPORTS_KEY,
      snapshot.tables[FORK_TABLE]?.[FORK_IMPORTS_KEY],
      readForkImports,
    )
    this.sourceForks = await this.loadSection(
      FORK_TABLE,
      SOURCE_FORKS_KEY,
      snapshot.tables[FORK_TABLE]?.[SOURCE_FORKS_KEY],
      readSourceForks,
    )
    this.forkOrigins = await this.loadSection(
      FORK_TABLE,
      FORK_ORIGINS_KEY,
      snapshot.tables[FORK_TABLE]?.[FORK_ORIGINS_KEY],
      readForkOrigins,
    )
    const identityRecord = snapshot.tables[IDENTITY_TABLE]?.[IDENTITY_KEY]
    if (identityRecord !== undefined) {
      try {
        this.identity = readIdentity(identityRecord)
      } catch (error) {
        this.recovered = true
        this.recoveryReason = error instanceof Error ? error.message : String(error)
        try {
          await this.unit.putRecord(IDENTITY_TABLE, `${IDENTITY_KEY}-corrupt-${Date.now()}`, identityRecord)
        } catch {
          // Best-effort backup.
        }
        this.identity = undefined
      }
    }
    this.gatewayMembers = await this.loadSection(
      GATEWAY_TABLE,
      GATEWAY_MEMBERS_KEY,
      snapshot.tables[GATEWAY_TABLE]?.[GATEWAY_MEMBERS_KEY],
      readGatewayMembers,
    )
    this.trustPins = await this.loadSection(
      TRUST_TABLE,
      TRUST_PINS_KEY,
      snapshot.tables[TRUST_TABLE]?.[TRUST_PINS_KEY],
      readTrustPins,
    )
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

  getIdentity(): IdentityKeyPair | undefined {
    return this.identity
  }

  /** Load the local identity, generating and persisting one on first use. */
  async ensureIdentity(): Promise<IdentityKeyPair> {
    if (this.identity !== undefined) return this.identity
    const { generateIdentity } = await import('./crypto.js')
    const identity = generateIdentity()
    await this.mutate(async () => {
      if (this.identity !== undefined) return
      if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
      const payload: StoredIdentity = { schemaVersion: STORE_SCHEMA_VERSION, identity }
      await this.unit.putRecord(IDENTITY_TABLE, IDENTITY_KEY, payload)
      this.identity = identity
    })
    return this.identity!
  }

  listGatewayMembers(): GatewayMemberRecord[] {
    return [...this.gatewayMembers.values()].sort((left, right) => left.joinedAt - right.joinedAt)
  }

  getGatewayMember(nodeId: string): GatewayMemberRecord | undefined {
    return this.gatewayMembers.get(nodeId)
  }

  async upsertGatewayMember(record: GatewayMemberRecord): Promise<GatewayMemberRecord> {
    return this.mutate(async () => {
      const next = new Map(this.gatewayMembers)
      next.set(record.nodeId, record)
      await this.commitGatewayMembers(next)
      return record
    })
  }

  async removeGatewayMember(nodeId: string): Promise<void> {
    if (!this.gatewayMembers.has(nodeId)) return
    await this.mutate(async () => {
      const next = new Map(this.gatewayMembers)
      next.delete(nodeId)
      await this.commitGatewayMembers(next)
    })
  }

  listTrustPins(): TrustPinRecord[] {
    return [...this.trustPins.values()].sort((left, right) => left.nodeId.localeCompare(right.nodeId))
  }

  getTrustPin(nodeId: string): TrustPinRecord | undefined {
    return this.trustPins.get(nodeId)
  }

  async setTrustPin(record: TrustPinRecord): Promise<TrustPinRecord> {
    return this.mutate(async () => {
      const next = new Map(this.trustPins)
      next.set(record.nodeId, record)
      await this.commitTrustPins(next)
      return record
    })
  }

  async setTrustAutoSwitch(nodeId: string, autoSwitch: boolean): Promise<void> {
    const existing = this.trustPins.get(nodeId)
    if (existing === undefined || existing.autoSwitch === autoSwitch) return
    await this.mutate(async () => {
      const next = new Map(this.trustPins)
      next.set(nodeId, { ...existing, autoSwitch, updatedAt: Date.now() })
      await this.commitTrustPins(next)
    })
  }

  async removeTrustPin(nodeId: string): Promise<void> {
    if (!this.trustPins.has(nodeId)) return
    await this.mutate(async () => {
      const next = new Map(this.trustPins)
      next.delete(nodeId)
      await this.commitTrustPins(next)
    })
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
      if (next.size > NETWORK_STORE_LIMITS.calls) pruneOldest(next, NETWORK_STORE_LIMITS.calls)
      await this.commitCalls(next)
      return attribution
    })
  }

  updateCallOutcome(callId: string, outcome: ToolAttributionOutcome): Promise<ToolAttribution | undefined> {
    return this.mutate(async () => {
      const current = this.calls.get(callId)
      if (current === undefined) return undefined
      if (current.outcome === outcome) return current
      const next = new Map(this.calls)
      const updated: ToolAttribution = { ...current, outcome }
      next.set(callId, updated)
      await this.commitCalls(next)
      return updated
    })
  }

  listCalls(sessionId: string): ToolAttribution[] {
    return [...this.calls.values()]
      .filter((entry) => entry.sessionId === sessionId)
      .sort((left, right) => left.at - right.at || left.callId.localeCompare(right.callId))
  }

  getForkImport(key: string): ForkImportRecord | undefined {
    return this.forkImports.get(key)
  }

  async recordForkImport(record: ForkImportRecord): Promise<ForkImportRecord> {
    return this.mutate(async () => {
      const key = `${record.sourceNode}\u0000${record.sourceSession}\u0000${record.atSeq}`
      const next = new Map(this.forkImports)
      next.set(key, record)
      if (next.size > NETWORK_STORE_LIMITS.forkRecords) pruneOldestForkImports(next, next.size)
      await this.commitForkImports(next)
      return record
    })
  }

  async removeForkImport(key: string): Promise<void> {
    if (!this.forkImports.has(key)) return
    await this.mutate(async () => {
      const next = new Map(this.forkImports)
      next.delete(key)
      await this.commitForkImports(next)
    })
  }

  listSourceForks(sessionId?: string): SourceForkRecord[] {
    return [...this.sourceForks.values()]
      .filter((record) => sessionId === undefined || record.sourceSession === sessionId)
      .sort((left, right) => left.createdAt - right.createdAt)
  }

  async recordSourceFork(record: SourceForkRecord): Promise<SourceForkRecord> {
    return this.mutate(async () => {
      const key = sourceForkKey(record)
      const next = new Map(this.sourceForks)
      next.set(key, record)
      if (next.size > NETWORK_STORE_LIMITS.forkRecords) pruneOldestSourceForks(next, next.size)
      await this.commitSourceForks(next)
      return record
    })
  }

  getForkOrigin(sessionId: string): ForkOriginRecord | undefined {
    return this.forkOrigins.get(sessionId)
  }

  async recordForkOrigin(record: ForkOriginRecord): Promise<ForkOriginRecord> {
    return this.mutate(async () => {
      const next = new Map(this.forkOrigins)
      next.set(record.sessionId, record)
      if (next.size > NETWORK_STORE_LIMITS.forkRecords) pruneOldestForkOrigins(next, next.size)
      await this.commitForkOrigins(next)
      return record
    })
  }

  async markForkOriginNotice(sessionId: string, injected: boolean): Promise<ForkOriginRecord | undefined> {
    const existing = this.forkOrigins.get(sessionId)
    if (existing === undefined || existing.noticeInjected === injected) return existing
    return this.mutate(async () => {
      const current = this.forkOrigins.get(sessionId)
      if (current === undefined || current.noticeInjected === injected) return current
      const updated: ForkOriginRecord = { ...current, noticeInjected: injected }
      const next = new Map(this.forkOrigins)
      next.set(sessionId, updated)
      await this.commitForkOrigins(next)
      return updated
    })
  }

  async removeForkOrigin(sessionId: string): Promise<void> {
    if (!this.forkOrigins.has(sessionId)) return
    await this.mutate(async () => {
      const next = new Map(this.forkOrigins)
      next.delete(sessionId)
      await this.commitForkOrigins(next)
    })
  }

  private mutate<T>(mutation: () => Promise<T>): Promise<T> {
    const operation = this.writes.then(mutation)
    this.writes = operation.then(
      () => {},
      () => {},
    )
    return operation
  }

  private async commitGatewayMembers(next: Map<string, GatewayMemberRecord>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredGatewayMembers = { schemaVersion: STORE_SCHEMA_VERSION, members: Object.fromEntries(next) }
    await this.unit.putRecord(GATEWAY_TABLE, GATEWAY_MEMBERS_KEY, payload)
    this.gatewayMembers = next
  }

  private async commitTrustPins(next: Map<string, TrustPinRecord>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredTrustPins = { schemaVersion: STORE_SCHEMA_VERSION, pins: Object.fromEntries(next) }
    await this.unit.putRecord(TRUST_TABLE, TRUST_PINS_KEY, payload)
    this.trustPins = next
  }

  private async commitSessions(next: Map<string, NetworkSessionState>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredSessions = { schemaVersion: STORE_SCHEMA_VERSION, sessions: Object.fromEntries(next) }
    await this.unit.putRecord(SESSION_TABLE, SESSIONS_KEY, payload)
    this.sessions = next
  }

  private async commitCalls(next: Map<string, ToolAttribution>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredCalls = { schemaVersion: STORE_SCHEMA_VERSION, calls: Object.fromEntries(next) }
    await this.unit.putRecord(CALL_TABLE, CALLS_KEY, payload)
    this.calls = next
  }

  private async commitForkImports(next: Map<string, ForkImportRecord>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredForkImports = { schemaVersion: STORE_SCHEMA_VERSION, imports: Object.fromEntries(next) }
    await this.unit.putRecord(FORK_TABLE, FORK_IMPORTS_KEY, payload)
    this.forkImports = next
  }

  private async commitSourceForks(next: Map<string, SourceForkRecord>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredSourceForks = { schemaVersion: STORE_SCHEMA_VERSION, sources: Object.fromEntries(next) }
    await this.unit.putRecord(FORK_TABLE, SOURCE_FORKS_KEY, payload)
    this.sourceForks = next
  }

  private async commitForkOrigins(next: Map<string, ForkOriginRecord>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit network store is not loaded')
    const payload: StoredForkOrigins = { schemaVersion: STORE_SCHEMA_VERSION, origins: Object.fromEntries(next) }
    await this.unit.putRecord(FORK_TABLE, FORK_ORIGINS_KEY, payload)
    this.forkOrigins = next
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

function pruneOldestForkImports(records: Map<string, ForkImportRecord>, target: number): void {
  const ordered = [...records.values()].sort((left, right) => left.createdAt - right.createdAt)
  const excess = ordered.length - target
  for (let index = 0; index < excess; index += 1) {
    const item = ordered[index]!
    records.delete(`${item.sourceNode}\u0000${item.sourceSession}\u0000${item.atSeq}`)
  }
}

function pruneOldestSourceForks(records: Map<string, SourceForkRecord>, target: number): void {
  const ordered = [...records.values()].sort((left, right) => left.createdAt - right.createdAt)
  const excess = ordered.length - target
  for (let index = 0; index < excess; index += 1) records.delete(sourceForkKey(ordered[index]!))
}

function pruneOldest(calls: Map<string, ToolAttribution>, target: number): void {
  const ordered = [...calls.values()].sort(
    (left, right) => left.at - right.at || left.callId.localeCompare(right.callId),
  )
  const excess = ordered.length - target
  for (let index = 0; index < excess; index += 1) calls.delete(ordered[index]!.callId)
}

/** Parse persisted Session selections; only the exact current schemaVersion is accepted (no migration). */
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

/** Parse persisted call attributions; only the exact current schemaVersion is accepted (no migration). */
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

function pruneOldestForkOrigins(records: Map<string, ForkOriginRecord>, target: number): void {
  while (records.size > target) {
    let oldestKey: string | undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const [key, record] of records) {
      if (record.createdAt < oldest) {
        oldest = record.createdAt
        oldestKey = key
      }
    }
    if (oldestKey === undefined) break
    records.delete(oldestKey)
  }
}

function validOriginLink(candidate: unknown): candidate is ForkOriginLink {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  const bounded = (input: unknown, max: number): input is string =>
    typeof input === 'string' && input.length > 0 && input.length <= max
  return (
    bounded(value.nodeId, 128) &&
    bounded(value.nodeName, 256) &&
    bounded(value.sessionId, 256) &&
    bounded(value.title, 512) &&
    typeof value.atSeq === 'number' &&
    Number.isSafeInteger(value.atSeq) &&
    value.atSeq >= 0
  )
}

function validNullableBounded(value: unknown, max: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= max)
}

function validForkOrigin(candidate: unknown): candidate is ForkOriginRecord {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    validOriginLink(value.source) &&
    Array.isArray(value.ancestors) &&
    value.ancestors.length <= 16 &&
    value.ancestors.every(validOriginLink) &&
    typeof value.sharedId === 'string' &&
    value.sharedId.length > 0 &&
    validNullableBounded(value.sourceCwd, 4096) &&
    typeof value.targetCwd === 'string' &&
    value.targetCwd.length > 0 &&
    validNullableBounded(value.sourceCategory, 512) &&
    validNullableBounded(value.sourcePreset, 256) &&
    typeof value.createdAt === 'number' &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt >= 0 &&
    typeof value.noticeInjected === 'boolean'
  )
}

function readForkOrigins(record: unknown): Map<string, ForkOriginRecord> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network fork origins')
  const value = record as Partial<StoredForkOrigins>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.origins !== 'object' ||
    value.origins === null ||
    Array.isArray(value.origins)
  )
    throw new Error('Invalid Dev Kit network fork origins')
  const entries = Object.entries(value.origins)
  if (entries.length > NETWORK_STORE_LIMITS.forkRecords || entries.some(([, entry]) => !validForkOrigin(entry)))
    throw new Error('Invalid Dev Kit network fork origins')
  return new Map(entries)
}

function validForkImport(candidate: unknown): candidate is ForkImportRecord {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.sourceNode === 'string' &&
    value.sourceNode.length > 0 &&
    typeof value.sourceSession === 'string' &&
    value.sourceSession.length > 0 &&
    typeof value.atSeq === 'number' &&
    Number.isSafeInteger(value.atSeq) &&
    value.atSeq >= 0 &&
    typeof value.sharedId === 'string' &&
    value.sharedId.length > 0 &&
    typeof value.nodeId === 'string' &&
    value.nodeId.length > 0 &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    typeof value.cwd === 'string' &&
    value.cwd.length > 0 &&
    typeof value.createdAt === 'number' &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt >= 0
  )
}

function validSourceFork(candidate: unknown): candidate is SourceForkRecord {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.sourceSession === 'string' &&
    value.sourceSession.length > 0 &&
    typeof value.targetNode === 'string' &&
    value.targetNode.length > 0 &&
    typeof value.targetSessionId === 'string' &&
    value.targetSessionId.length > 0 &&
    typeof value.cwd === 'string' &&
    value.cwd.length > 0 &&
    typeof value.atSeq === 'number' &&
    Number.isSafeInteger(value.atSeq) &&
    value.atSeq >= 0 &&
    typeof value.sharedId === 'string' &&
    value.sharedId.length > 0 &&
    typeof value.createdAt === 'number' &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt >= 0
  )
}

function readForkImports(record: unknown): Map<string, ForkImportRecord> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network fork imports')
  const value = record as Partial<StoredForkImports>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.imports !== 'object' ||
    value.imports === null ||
    Array.isArray(value.imports)
  )
    throw new Error('Invalid Dev Kit network fork imports')
  const entries = Object.entries(value.imports)
  if (entries.length > NETWORK_STORE_LIMITS.forkRecords || entries.some(([, entry]) => !validForkImport(entry)))
    throw new Error('Invalid Dev Kit network fork imports')
  return new Map(entries)
}

function readSourceForks(record: unknown): Map<string, SourceForkRecord> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network source forks')
  const value = record as Partial<StoredSourceForks>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.sources !== 'object' ||
    value.sources === null ||
    Array.isArray(value.sources)
  )
    throw new Error('Invalid Dev Kit network source forks')
  const entries = Object.entries(value.sources)
  if (entries.length > NETWORK_STORE_LIMITS.forkRecords || entries.some(([, entry]) => !validSourceFork(entry)))
    throw new Error('Invalid Dev Kit network source forks')
  return new Map(entries)
}

function readIdentity(record: unknown): IdentityKeyPair {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network identity')
  const value = record as Partial<StoredIdentity>
  if (value.schemaVersion !== STORE_SCHEMA_VERSION || !validIdentity(value.identity)) {
    throw new Error('Invalid Dev Kit network identity')
  }
  return value.identity
}

function validGatewayMember(candidate: unknown): candidate is GatewayMemberRecord {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.nodeId === 'string' &&
    /^[0-9a-f]{16}$/.test(value.nodeId) &&
    typeof value.displayName === 'string' &&
    typeof value.publicKeyHex === 'string' &&
    /^[0-9a-f]{64}$/.test(value.publicKeyHex) &&
    verifySelfCertifyingNodeId(value.nodeId, value.publicKeyHex) &&
    (value.state === 'pending' ||
      value.state === 'authorized' ||
      value.state === 'paused' ||
      value.state === 'revoked') &&
    typeof value.joinedAt === 'number' &&
    Number.isSafeInteger(value.joinedAt) &&
    value.joinedAt >= 0 &&
    typeof value.updatedAt === 'number' &&
    Number.isSafeInteger(value.updatedAt) &&
    value.updatedAt >= 0
  )
}

function readGatewayMembers(record: unknown): Map<string, GatewayMemberRecord> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network gateway members')
  const value = record as Partial<StoredGatewayMembers>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.members !== 'object' ||
    value.members === null ||
    Array.isArray(value.members)
  )
    throw new Error('Invalid Dev Kit network gateway members')
  const entries = Object.entries(value.members)
  if (entries.length > 4096 || entries.some(([, member]) => !validGatewayMember(member))) {
    throw new Error('Invalid Dev Kit network gateway members')
  }
  return new Map(entries)
}

function validTrustPin(candidate: unknown): candidate is TrustPinRecord {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.nodeId === 'string' &&
    /^[0-9a-f]{16}$/.test(value.nodeId) &&
    typeof value.displayName === 'string' &&
    typeof value.publicKeyHex === 'string' &&
    /^[0-9a-f]{64}$/.test(value.publicKeyHex) &&
    verifySelfCertifyingNodeId(value.nodeId, value.publicKeyHex) &&
    typeof value.pinnedAt === 'number' &&
    Number.isSafeInteger(value.pinnedAt) &&
    value.pinnedAt >= 0 &&
    typeof value.updatedAt === 'number' &&
    Number.isSafeInteger(value.updatedAt) &&
    value.updatedAt >= 0 &&
    typeof value.disabled === 'boolean' &&
    typeof value.trusted === 'boolean' &&
    (value.autoSwitch === undefined || typeof value.autoSwitch === 'boolean')
  )
}

function readTrustPins(record: unknown): Map<string, TrustPinRecord> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit network trust pins')
  const value = record as Partial<StoredTrustPins>
  if (
    value.schemaVersion !== STORE_SCHEMA_VERSION ||
    typeof value.pins !== 'object' ||
    value.pins === null ||
    Array.isArray(value.pins)
  )
    throw new Error('Invalid Dev Kit network trust pins')
  const entries = Object.entries(value.pins)
  if (entries.length > 4096 || entries.some(([, pin]) => !validTrustPin(pin))) {
    throw new Error('Invalid Dev Kit network trust pins')
  }
  // Pins written before the preference existed stay eligible for automatic switching.
  return new Map(entries.map(([nodeId, pin]) => [nodeId, { ...pin, autoSwitch: pin.autoSwitch !== false }]))
}
