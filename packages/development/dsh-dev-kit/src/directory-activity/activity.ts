import type { ExecutionReceipt, Ownership, PathResolution, PathUse, SessionSource, SourceEvent } from '../types.js'
import {
  executionReceipt,
  mergeWritten,
  validWriteTime,
  record,
  resolvePath,
  string,
  tracksDirectory,
  type CallInput,
  type FinalOutcome,
} from './adapters.js'
import { resolutionKey } from './history.js'

/** Total order for `state.facts`; every reader relies on it instead of re-sorting. */
function compareFacts(a: ActivityFact, b: ActivityFact): number {
  return a.sourceSeq - b.sourceSeq || a.key.localeCompare(b.key)
}

/** First index whose element sorts after `fact`; the array is already ordered. */
function positionOf(facts: readonly ActivityFact[], fact: ActivityFact): number {
  let lo = 0,
    hi = facts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (compareFacts(facts[mid]!, fact) <= 0) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Session events that carry the committed working directory.
 *
 * The Host renamed the event from `working-directory/change` to `workspace-root/change`
 * on the `0.2.3-alpha` line; the payload is still `{ cwd }`. Both names are folded so one
 * build reads the same fact on either Host line, and a future rename shows up as a
 * failing snapshot instead of a silently wrong directory.
 */
export const CWD_EVENT_TYPES: readonly string[] = ['working-directory/change', 'workspace-root/change']

/** Whether a session event announces a committed working-directory change. */
export function isCwdChangeEvent(type: string): boolean {
  return CWD_EVENT_TYPES.includes(type)
}

export interface ActivityFact {
  key: string
  sourceSeq: number
  time: number
  paths: PathUse[]
  status: 'confirmed' | 'denied' | 'unknown'
  /** Original call's tool identity survives deduplication receipt eviction. */
  tool?: string
  incompleteShell: boolean
  lastSourceSeq?: number
  lastTime?: number
  count?: number
  /** Late recovered paths add directory evidence, not a fabricated recent switch. */
  supplemental?: true
}
export interface ActivityState {
  sessionId: string
  workspaceRoot: string | null
  currentCwd: string | null
  inheritedEventCount: number
  throughSeq: number
  lastActivityTime?: number
  sourceThroughSeq: number
  facts: ActivityFact[]
  /** Minimal first-use witnesses retained independently of the recent history window. */
  retainedFacts?: ActivityFact[]
  /** Successful immutable path-to-checkout enrichment; metadata/presence refresh separately. */
  resolutions?: Record<string, import('../types.js').PathResolution>
  ownership: Ownership[]
  receipts: ExecutionReceipt[]
  truncated: boolean
}
export function initialActivity(source: SessionSource): ActivityState {
  let cwd = source.workspaceRoot
  for (const event of source.events) {
    if (event.seq >= source.inheritedEventCount) break
    const data = record(event.data)
    if (isCwdChangeEvent(event.type) && string(data.cwd)) cwd = data.cwd as string
  }
  return {
    sessionId: source.sessionId,
    workspaceRoot: source.workspaceRoot,
    currentCwd: cwd,
    inheritedEventCount: source.inheritedEventCount,
    throughSeq: -1,
    sourceThroughSeq: source.sourceThroughSeq,
    facts: [],
    ownership: [],
    receipts: [],
    truncated: false,
  }
}

/** First occurrence wins, which is what `Array.prototype.find` used to return. */
function receiptIndex(receipts: readonly ExecutionReceipt[]): Map<string, ExecutionReceipt> {
  const index = new Map<string, ExecutionReceipt>()
  for (const receipt of receipts) if (!index.has(receipt.callId)) index.set(receipt.callId, receipt)
  return index
}

/** Incremental source fold. Calls are transient; persistent facts contain no command/file content. */
export class ActivityCollector {
  readonly calls = new Map<string, CallInput>()
  /** Process-local invalidation counter for directory/ownership changes, not generic activity. */
  indexVersion = 0
  private readonly completedCalls = new Set<string>()
  /** Key lookup for `state.facts`; a key fixes its sourceSeq, so order survives an update. */
  private readonly factIndex: Map<string, ActivityFact>
  private readonly retainedIndex: Map<string, ActivityFact>
  /**
   * Key lookup for `state.receipts`, kept in step with every mutation below.
   *
   * `acceptReceipt` looked the receipt up with `find` on every call, which made a
   * long session's write path linear in the retained receipt catalog.
   */
  private receiptIndex: Map<string, ExecutionReceipt>
  private resolutionCount: number
  /** Facts changed since the last compaction; settles are batched, not per event. */
  private dirty = false
  /**
   * Facts whose paths or write proof changed since the last {@link nextTouched}.
   *
   * Directory enrichment consumed this by re-scanning every fact on every event,
   * which is quadratic in the session's fact count. Every mutation of a fact runs
   * through this class, so recording the change here is what makes an incremental
   * consumer correct: a fact is listed exactly when it may need (re)resolution.
   * The key is the identity, so repeated changes to one fact collapse to one entry.
   */
  private readonly touched = new Map<string, ActivityFact>()
  constructor(
    readonly state: ActivityState,
    private readonly maxFacts = 20_000,
    private readonly maxPending = 512,
  ) {
    this.factIndex = new Map(state.facts.map((fact) => [fact.key, fact]))
    this.retainedIndex = new Map((state.retainedFacts ?? []).map((fact) => [fact.key, fact]))
    this.receiptIndex = receiptIndex(state.receipts)
    this.resolutionCount = Object.keys(state.resolutions ?? {}).length
  }
  /** Preserve existing identities; a refused new identity remains unknown even after GC/reload. */
  saveResolution(key: string, use: PathUse, value: PathResolution): boolean {
    const cache = (this.state.resolutions ??= {})
    if (use.identityOmitted) return false
    if (!cache[key]) {
      if (this.resolutionCount >= 24_096) {
        use.identityOmitted = true
        this.state.truncated = true
        this.dirty = true
        return false
      }
      this.resolutionCount++
    }
    cache[key] = value
    this.dirty = true
    return true
  }
  /** Note that this fact's paths or write proof may need (re)resolution. */
  private markTouched(fact: ActivityFact): void {
    this.touched.set(fact.key, fact)
  }
  /**
   * Take the next changed fact, or `undefined` when the delta is empty.
   *
   * Consumed entries leave the map, so a consumer that stops early keeps the rest
   * pending without re-walking them.
   */
  nextTouched(): ActivityFact | undefined {
    const next = this.touched.entries().next()
    if (next.done) return undefined
    this.touched.delete(next.value[0])
    return next.value[1]
  }
  /**
   * One receipt by callId.
   *
   * The enrichment step asks per fact; rebuilding a map there cost one full
   * catalog scan per call to answer a single question, so it reads this index —
   * already maintained alongside every receipt mutation — instead.
   */
  receiptByCallId(callId: string): ExecutionReceipt | undefined {
    return this.receiptIndex.get(callId)
  }
  /** Put a fact back for the next call; used when a bounded batch could not take it. */
  retouch(fact: ActivityFact): void {
    this.touched.set(fact.key, fact)
  }
  /**
   * One fact by key, without copying and scanning the whole list.
   *
   * `state.facts` is indexed; the retained list is small and only searched on a miss.
   */
  factByKey(key: string): ActivityFact | undefined {
    return this.factIndex.get(key) ?? this.retainedIndex.get(key)
  }
  /**
   * Every fact the state holds, retained first.
   *
   * A full scan supersedes the pending delta, so it clears `touched` rather than
   * letting a later call redo work this one already covered.
   */
  allFacts(): ActivityFact[] {
    this.touched.clear()
    return [...(this.state.retainedFacts ?? []), ...this.state.facts]
  }
  accept(event: SourceEvent): void {
    if (event.seq <= this.state.throughSeq) return
    const data = record(event.data)
    if (event.seq < this.state.inheritedEventCount) {
      if (isCwdChangeEvent(event.type) && string(data.cwd)) this.state.currentCwd = data.cwd as string
      this.state.throughSeq = event.seq
      return
    }
    if (Number.isFinite(event.time) && event.time >= 0)
      this.state.lastActivityTime = Math.max(this.state.lastActivityTime ?? 0, event.time)
    if (isCwdChangeEvent(event.type) && string(data.cwd)) {
      this.state.currentCwd = data.cwd as string
      this.upsert({
        key: `cwd:${event.seq}`,
        sourceSeq: event.seq,
        time: event.time,
        status: 'confirmed',
        incompleteShell: false,
        paths: [{ inputPath: data.cwd as string, path: data.cwd as string, evidence: 'cwd-change' }],
      })
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const id = string(data.subCallId) ?? string(data.callId),
        name = string(data.name)
      let args: unknown = data.arguments
      if (event.type === 'tool/call' && typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          args = {}
        }
      }
      if (id && name) {
        this.calls.set(id, {
          callId: id,
          rootCallId: string(data.rootCallId) ?? id,
          name,
          args,
          cwd: this.state.currentCwd,
          sourceSeq: event.seq,
          time: event.time,
        })
        if (this.calls.size > this.maxPending) {
          const evicted = this.calls.keys().next().value!
          this.calls.delete(evicted)
          if (!this.completedCalls.has(evicted)) this.state.truncated = true
          this.completedCalls.delete(evicted)
        }
      }
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const message = record(data.message)
      const id =
        string(data.subCallId) ??
        string(message.callId) ??
        string(message.toolCallId) ??
        string(record(message.source).callId)
      if (id) {
        const call = this.calls.get(id)
        if (call) {
          this.completedCalls.add(id)
          this.final(call, {
            isError: (data.isError ?? message.isError) === true,
            meta: data.meta,
            completedTime: event.time,
            ...(string(record(data.error).code) ? { errorCode: record(data.error).code as string } : {}),
          })
          // Keep a bounded call index so a canonical witness queued during hydration can
          // still replace the durable unknown receipt after its result was replayed.
        }
      }
    }
    // Parent-owned durable facts, not parentSession header or display-name guesses.
    if (event.type === 'team/member' && data.version === 2 && data.teamId === this.state.sessionId) {
      const member = record(data.member),
        id = string(member.id),
        label = string(member.name)
      if (id && label && (member.phase === 'active' || member.phase === 'provisioning' || member.phase === 'failed')) {
        this.own({ sessionId: id, label, relation: 'teammate', sourceSeq: event.seq })
      }
    } else if (event.type === 'subagent/catalog' && [0, 1, 2, 3].includes(data.version as number)) {
      const id = string(data.childId)
      // rc.5 v3 unifies durable children under continuable. Its public name is
      // an address, not proof of a teammate role; preserve only proven ownership.
      const modes =
        data.version === 3 ? ['continuable', 'external'] : ['one-shot', 'continuable', 'unknown', 'external']
      if (id && modes.includes(data.mode as string)) {
        this.own({
          sessionId: id,
          label: string(data.label) ?? id.slice(0, 12),
          relation: 'subagent',
          sourceSeq: event.seq,
          ...(data.mode === 'external' ? { startOnly: true } : {}),
        })
      }
    }
    this.state.throughSeq = event.seq
    this.state.sourceThroughSeq = Math.max(this.state.sourceThroughSeq, event.seq)
  }
  /** Final canonical result is a read-only witness; never copies canonical value or content. */
  final(call: CallInput, outcome: FinalOutcome): void {
    this.completedCalls.add(call.callId)
    if (this.completedCalls.size > this.maxPending * 2)
      this.completedCalls.delete(this.completedCalls.values().next().value!)
    if (tracksDirectory(call.name)) this.acceptReceipt(executionReceipt(call, outcome))
    // A supported activation confirms an external provider's startup directory only.
    const value = record(outcome.value)
    if (
      !outcome.isError &&
      value.kind === 'activation' &&
      string(value.subagentId) &&
      /^(subagent|subagent_fork|subagent_[a-z0-9_-]+)$/.test(call.name)
    ) {
      const args = record(call.args),
        start = string(args.cwd)
      const startCwd = start ? resolvePath(start, call.cwd) : call.cwd
      this.own({
        sessionId: value.subagentId as string,
        label: value.subagentId as string,
        relation: 'subagent',
        sourceSeq: call.sourceSeq,
        ...(startCwd ? { startCwd } : {}),
      })
    }
  }
  acceptReceipt(receipt: ExecutionReceipt): void {
    const existing = this.receiptIndex.get(receipt.callId)
    if (!existing) {
      const fact = this.factByKey(`call:${receipt.callId}`)
      // A fact can outlive its receipt. Do not guess legacy tool identity or let
      // weak backfill become a new dedup witness that blocks later positive proof.
      if (
        fact &&
        (fact.tool !== receipt.tool ||
          fact.status === 'denied' ||
          (fact.status === 'confirmed' && receipt.status !== 'confirmed'))
      )
        return
    }
    // Backfill lacks canonical value: never downgrade a witnessed execution. A later
    // canonical outcome may, however, add actual-write proof absent from durable meta.
    if (existing?.status === 'denied') return
    if (existing?.status === 'confirmed') {
      if (receipt.tool !== existing.tool || receipt.status === 'denied') return
      const completedTime = existing.completedTime ?? receipt.completedTime
      if (validWriteTime(completedTime)) existing.completedTime = completedTime
      const incoming = receipt.status === 'confirmed' ? receipt.paths : []
      const upgraded = existing.paths.filter((path) => {
        const next = incoming.find((item) => item.path === path.path)
        return (
          (!path.written && next?.written) ||
          (path.written && path.writtenAt === undefined && validWriteTime(completedTime))
        )
      })
      for (const path of incoming) if (path.written && validWriteTime(completedTime)) path.writtenAt ??= completedTime
      const added = incoming.filter((path) => !existing.paths.some((old) => old.path === path.path))
      if (!upgraded.length && !added.length) return
      this.indexVersion++
      this.dirty = true
      for (const path of upgraded)
        mergeWritten(path, {
          ...path,
          written: true,
          ...(validWriteTime(completedTime) ? { writtenAt: completedTime } : {}),
        })
      existing.paths = [...existing.paths, ...added]
      const fact = this.factByKey(`call:${receipt.callId}`)
      const supplement = (paths: PathUse[], kind: 'write' | 'paths') => {
        if (!paths.length) return
        const overlay: ActivityFact = {
          key: `${kind}:${receipt.callId}`,
          sourceSeq: receipt.sourceSeq,
          time: receipt.time,
          paths,
          status: 'confirmed',
          incompleteShell: false,
          supplemental: true,
          ...(kind === 'write' ? { count: 0 } : {}),
        }
        const cache = (this.state.resolutions ??= {})
        for (const path of paths) {
          const saved = cache[resolutionKey({ key: `call:${receipt.callId}` } as ActivityFact, path.path)]
          // Missing original identity remains unknown: today's checkout cannot prove history.
          if (existing.paths.find((item) => item.path === path.path)?.identityOmitted) path.identityOmitted = true
          this.saveResolution(
            resolutionKey(overlay, path.path),
            path,
            saved ?? {
              path: path.path,
              inputPath: path.inputPath,
              presence: 'unresolved',
              resolved: false,
            },
          )
        }
        this.upsert(overlay)
      }
      if (fact) {
        for (const path of fact.paths) {
          const next = upgraded.find((item) => item.path === path.path)
          if (next) mergeWritten(path, next)
        }
        const aggregate = (fact.count ?? 1) > 1 || (fact.lastSourceSeq ?? fact.sourceSeq) > fact.sourceSeq
        if (aggregate) supplement(added, 'paths')
        else for (const path of added) if (!fact.paths.some((old) => old.path === path.path)) fact.paths.push(path)
        // Write proof or an appended path changed without a new sourceSeq.
        this.markTouched(fact)
      } else {
        supplement(upgraded, 'write')
        supplement(added, 'paths')
      }
      return
    }
    if (existing?.completedTime !== undefined && receipt.completedTime === undefined)
      receipt.completedTime = existing.completedTime
    if (validWriteTime(receipt.completedTime))
      for (const path of receipt.paths) {
        if (path.written) path.writtenAt ??= receipt.completedTime
      }
    if (existing) {
      this.state.receipts[this.state.receipts.indexOf(existing)] = receipt
      // A receipt keeps its callId, so the index entry is refreshed, not re-keyed.
      this.receiptIndex.set(receipt.callId, receipt)
    } else {
      this.state.receipts.push(receipt)
      this.receiptIndex.set(receipt.callId, receipt)
    }
    this.upsert({
      key: `call:${receipt.callId}`,
      sourceSeq: receipt.sourceSeq,
      time: receipt.time,
      paths: receipt.paths,
      status: receipt.status,
      tool: receipt.tool,
      incompleteShell: receipt.incompleteShell,
    })
  }
  own(owner: Ownership): void {
    if (owner.sessionId === this.state.sessionId) return
    this.indexVersion++
    const previous = this.state.ownership.find((item) => item.sessionId === owner.sessionId)
    if (previous)
      Object.assign(previous, owner, {
        sourceSeq: Math.min(previous.sourceSeq, owner.sourceSeq),
        ...(previous.startCwd && !owner.startCwd ? { startCwd: previous.startCwd } : {}),
        ...(previous.startOnly && owner.startOnly === undefined ? { startOnly: true } : {}),
      })
    else if (this.state.ownership.length < 128) this.state.ownership.push(owner)
    else this.state.truncated = true
  }
  private upsert(fact: ActivityFact): void {
    this.indexVersion++
    const existing = this.factByKey(fact.key)
    if (existing !== undefined) {
      // Capacity refusal is permanent for this execution path, including a late
      // result arriving after its deduplication receipt has been evicted.
      for (const path of fact.paths)
        if (existing.paths.some((old) => old.path === path.path && old.identityOmitted)) path.identityOmitted = true
      const aggregate = (existing.count ?? 1) > 1 || (existing.lastSourceSeq ?? existing.sourceSeq) > existing.sourceSeq
      if (aggregate) {
        // An evicted dedup receipt can return after its fact absorbed later executions.
        // That one result must not replace the group's paths or multiply a new path by
        // the group's count. New paths are historical overlays, never new MRU switches.
        if (fact.status === 'confirmed') {
          for (const path of fact.paths) {
            const old = existing.paths.find((use) => use.path === path.path)
            if (old) mergeWritten(old, path)
          }
          const added = fact.paths.filter((path) => !existing.paths.some((old) => old.path === path.path))
          if (added.length) {
            const overlay: ActivityFact = {
              ...fact,
              key: `paths:${fact.key.startsWith('call:') ? fact.key.slice(5) : fact.key}`,
              paths: added,
              supplemental: true,
            }
            for (const path of added)
              this.saveResolution(resolutionKey(overlay, path.path), path, {
                path: path.path,
                inputPath: path.inputPath,
                presence: 'unresolved',
                resolved: false,
              })
            this.upsert(overlay)
          }
        }
      } else if (existing.status === 'confirmed') {
        if (fact.status === 'confirmed') {
          // The receipt may be gone, but this execution's confirmed paths and
          // positive proof are monotonic. Clone before merging so fact-only proof
          // never leaks back into the incoming receipt's local paths.
          existing.paths = existing.paths.map((old) => {
            const path = { ...old }
            const next = fact.paths.find((use) => use.path === path.path)
            if (next) mergeWritten(path, next)
            return path
          })
          for (const path of fact.paths)
            if (!existing.paths.some((old) => old.path === path.path)) existing.paths.push({ ...path })
        }
      } else if (existing.status !== 'denied') {
        // Same key means same sourceSeq, so an in-place update cannot change the order.
        Object.assign(existing, fact)
      }
      this.markTouched(existing)
      this.dirty = true
      return
    }
    this.factIndex.set(fact.key, fact)
    const facts = this.state.facts
    const last = facts.at(-1)
    // Live traffic arrives in order; only a late or replayed event needs a splice.
    if (last === undefined || compareFacts(last, fact) <= 0) facts.push(fact)
    else facts.splice(positionOf(facts, fact), 0, fact)
    this.markTouched(fact)
    this.dirty = true
  }
  /**
   * Compact at a batch boundary: one hydration chunk or one coalesced write.
   *
   * Compacting on every inserted fact made a burst quadratic (measured 45s for
   * 16k facts); the merge rules themselves are unchanged.
   */
  /** Resolution arrival can make an already-folded fact eligible for compression. */
  markResolved(): void {
    this.dirty = true
  }
  settle(protectedKeys: ReadonlySet<string> = new Set()): boolean {
    if (!this.dirty) return false
    this.dirty = false
    this.compact(protectedKeys)
    return true
  }
  /** Only identity-enriched facts can compress; pending carriers remain independent. */
  compact(protectedKeys: ReadonlySet<string> = new Set()): void {
    const completed = new Set(this.state.receipts.map((receipt) => receipt.callId))
    const pendingSeqs = [...this.calls.values()]
      .filter((call) => !completed.has(call.callId) && !this.completedCalls.has(call.callId))
      .map((call) => call.sourceSeq)
      .sort((a, b) => a - b)
    const pendingBetween = (low: number, high: number): boolean => {
      let lo = 0,
        hi = pendingSeqs.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (pendingSeqs[mid]! <= low) lo = mid + 1
        else hi = mid
      }
      return lo < pendingSeqs.length && pendingSeqs[lo]! < high
    }
    const signature = (item: ActivityFact): (string | undefined)[] =>
      item.paths.map((path) => {
        const checkout = this.state.resolutions?.[resolutionKey(item, path.path)]?.checkout
        return checkout ? checkout.id + ':' + checkout.repositoryId : undefined
      })
    for (let index = this.state.facts.length - 1; index > 0; index--) {
      const next = this.state.facts[index]!,
        previous = this.state.facts[index - 1]!
      const previousIds = signature(previous),
        nextIds = signature(next)
      if (
        !protectedKeys.has(previous.key) &&
        !protectedKeys.has(next.key) &&
        !pendingBetween(previous.sourceSeq, next.sourceSeq) &&
        previous.status === 'confirmed' &&
        next.status === 'confirmed' &&
        previous.incompleteShell === next.incompleteShell &&
        previous.supplemental === next.supplemental &&
        previous.count !== 0 &&
        next.count !== 0 &&
        previousIds.length === nextIds.length &&
        previousIds.length > 0 &&
        previousIds.every(
          (id, i) => id !== undefined && id === nextIds[i] && previous.paths[i]?.evidence === next.paths[i]?.evidence,
        )
      ) {
        previous.lastSourceSeq = Math.max(
          previous.lastSourceSeq ?? previous.sourceSeq,
          next.lastSourceSeq ?? next.sourceSeq,
        )
        previous.lastTime = Math.max(previous.lastTime ?? previous.time, next.lastTime ?? next.time)
        previous.count = (previous.count ?? 1) + (next.count ?? 1)
        // Keep receipt-local paths independent of an aggregate's ORed write flag.
        previous.paths = previous.paths.map((path) => ({ ...path }))
        // Same exact checkout identity: past mutation remains true after later reads.
        next.paths.forEach((path, i) => {
          mergeWritten(previous.paths[i]!, path)
        })
        this.state.facts.splice(index, 1)
        this.factIndex.delete(next.key)
        // `next` is gone; its absorbed write proof now belongs to `previous`.
        this.touched.delete(next.key)
        this.markTouched(previous)
        // Cleanup below retains frozen resolutions for the bounded recent receipt catalog.
      }
    }
    if (this.state.facts.length > this.maxFacts) {
      let excess = this.state.facts.length - this.maxFacts
      const dropped: ActivityFact[] = []
      this.state.facts = this.state.facts.filter((item) => {
        if (excess <= 0 || protectedKeys.has(item.key)) return true
        excess--
        dropped.push(item)
        return false
      })
      for (const item of dropped) {
        this.factIndex.delete(item.key)
        this.touched.delete(item.key)
      }
      const retained = (this.state.retainedFacts ??= [])
      for (const item of dropped) {
        if (item.status !== 'confirmed' || !item.paths.length) continue
        const known = retained.find(
          (old) =>
            old.paths.length === item.paths.length &&
            old.paths.every((path, i) => {
              const a = this.state.resolutions?.[resolutionKey(old, path.path)]?.checkout
              const b = this.state.resolutions?.[resolutionKey(item, item.paths[i]!.path)]?.checkout
              return a && b && a.id === b.id && a.repositoryId === b.repositoryId
            }),
        )
        if (known) {
          known.paths = known.paths.map((path) => ({ ...path }))
          item.paths.forEach((path, i) => {
            mergeWritten(known.paths[i]!, path)
          })
          this.markTouched(known)
          continue
        }
        if (retained.length < 4096) {
          retained.push(item)
          this.retainedIndex.set(item.key, item)
          this.markTouched(item)
        }
      }
      this.state.truncated = true
    }
    const receiptLimit = Math.min(this.maxFacts, 512)
    if (this.state.receipts.length > receiptLimit) {
      this.state.receipts.sort((a, b) => a.sourceSeq - b.sourceSeq)
      this.state.receipts.splice(0, this.state.receipts.length - receiptLimit)
      // Eviction drops entries, so the index is rebuilt rather than patched.
      this.receiptIndex = receiptIndex(this.state.receipts)
      // Receipts are deduplication witnesses, not the compact history or first-use index.
      // Their eviction alone does not claim the visible switch history was truncated.
    }
    const activeResolutionKeys = new Set(
      [
        ...(this.state.retainedFacts ?? []),
        ...this.state.facts,
        // Read/search/Shell receipts can never gain mutation proof: retaining their
        // per-file resolution keys would turn a compressed read burst into O(n × 512).
        ...this.state.receipts
          .filter((receipt) => ['write', 'edit', 'apply_patch'].includes(receipt.tool))
          .map((receipt) => ({ key: `call:${receipt.callId}`, paths: receipt.paths })),
      ].flatMap((item) => item.paths.map((path) => resolutionKey(item as ActivityFact, path.path))),
    )
    for (const key of Object.keys(this.state.resolutions ?? {}))
      if (!activeResolutionKeys.has(key)) delete this.state.resolutions![key]
    this.resolutionCount = Object.keys(this.state.resolutions ?? {}).length
  }
}
