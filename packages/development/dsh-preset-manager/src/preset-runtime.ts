import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PresetCatalogInput } from './preset-definition.js'
import type { PresetRegistry, PresetSource } from './preset-manager.js'
import { PresetSourceController } from './config.js'
import { canonicalCacheRoot, RepositoryCache } from './repository-cache.js'
import { skillNames } from './preset-definition.js'
import type { CacheListener, SkillSnapshot, SkillsCache, PresetSourceConfig } from './types.js'

/** The caller supplies the actual Cordis profile identity; inherited environment is not an owner. */
export async function presetStoreDirectory(identity: string, cacheRoot: string): Promise<string> {
  const root = await canonicalCacheRoot(cacheRoot)
  return join(root, 'state', 'profiles', createHash('sha256').update(identity).digest('hex'), 'preset-manager-presets')
}
export function nativePresetRegistry(ctx: Context): PresetRegistry {
  return {
    register: (definition) => ctx.agentPresets.register(definition),
    resolve: (id) => ctx.agentPresets.resolve(id),
  }
}
interface Collection {
  cache: RepositoryCache
  off: () => void
  verified?: SkillSnapshot
}
type SelectionLeases = Map<string, { names: string[]; references: number }>
// Standing preset revisions can outlive a Host service replacement. Their leases belong to the Cordis root, not that transient service.
const selectionLeases = new WeakMap<object, SelectionLeases>()
interface PublicationGate {
  protectedNames: ReadonlySet<string> | null
  mutations: number
  selections: number
}
const publicationGates = new WeakMap<object, PublicationGate>()

/** Owns independent name-set caches. Empty selections never initialize a repository or fall back. */
export class PresetRuntime implements PresetSource {
  private readonly collections = new Map<string, Collection>()
  private readonly listeners = new Set<CacheListener>()
  private readonly activeSelections: SelectionLeases
  private readonly publicationGate: PublicationGate
  private queue: Promise<unknown> = Promise.resolve()
  private disposed = false
  private cancellation = new AbortController()
  restoreOnly = false
  constructor(
    readonly controller: PresetSourceController,
    private readonly leaseOwner?: object,
  ) {
    const existing = leaseOwner ? selectionLeases.get(leaseOwner) : undefined
    this.activeSelections = existing ?? new Map()
    if (leaseOwner && !existing) selectionLeases.set(leaseOwner, this.activeSelections)
    this.publicationGate = (leaseOwner ? publicationGates.get(leaseOwner) : undefined) ?? {
      protectedNames: null,
      mutations: 0,
      selections: 0,
    }
    if (leaseOwner) publicationGates.set(leaseOwner, this.publicationGate)
  }
  private names(names: readonly string[]): string[] {
    return skillNames([...names]).sort()
  }
  private identity(names: readonly string[]): string {
    return JSON.stringify({
      source: this.sourceKey(),
      branch: this.controller.effectiveConfig.branch,
      cacheRoot: this.controller.effectiveConfig.cacheRoot,
      manifestPath: this.controller.effectiveConfig.manifestPath,
      names,
    })
  }
  /** Re-read the effective generation; the manager asks before an explicit import or edit. */
  async refresh(): Promise<unknown> {
    return this.controller.refreshEffective()
  }
  /** Repository identity: the same repository keeps its presets across branch or cache changes. */
  repository(): string {
    return this.controller.effectiveConfig.repository
  }
  sourceKey(): string {
    const { repository, presetManifestPath } = this.controller.effectiveConfig
    return JSON.stringify({ repository, presetManifestPath })
  }
  async catalog(): Promise<PresetCatalogInput> {
    const cache = this.controller.cache
    const catalog =
      cache instanceof RepositoryCache ? cache.readCatalog() : (this.controller.current()?.catalog ?? null)
    // Candidate parsing must use the metadata that accompanies this exact commit, not a failed newer fetch.
    const availableSkills =
      this.controller
        .current()
        ?.available.filter((item) => item.valid && !item.core)
        .map((item) => item.name) ?? []
    return {
      repository: this.repository(),
      sourceKey: this.sourceKey(),
      commit: catalog?.commit ?? this.controller.current()?.commit ?? '',
      manifest: catalog?.manifestHash ? { schemaVersion: 1, presets: catalog.entries } : null,
      availableSkills,
      readPrompt: async (path) => {
        const prompt = catalog?.prompts[path]
        if (prompt === undefined) throw new Error('Preset prompt is unavailable in the effective generation')
        return prompt
      },
      ...(catalog?.error ? { error: catalog.error } : {}),
      ...(catalog ? { entryErrors: catalog.errors } : {}),
    }
  }
  retainSelection(names: readonly string[]): () => void {
    const selected = this.names(names)
    if (this.publicationGate.protectedNames && selected.some((name) => !this.publicationGate.protectedNames!.has(name)))
      throw new Error('Source publication in progress; retry creating this skill selection after synchronization')
    const key = JSON.stringify(selected)
    const entry = this.activeSelections.get(key) ?? { names: selected, references: 0 }
    entry.references++
    this.activeSelections.set(key, entry)
    let released = false
    return () => {
      if (released) return
      released = true
      if (--entry.references === 0) this.activeSelections.delete(key)
    }
  }
  beginMutation(): () => void {
    if (this.publicationGate.protectedNames)
      throw new Error('Source publication in progress; retry preset changes after synchronization')
    this.publicationGate.mutations++
    let released = false
    return () => {
      if (!released) {
        released = true
        this.publicationGate.mutations--
      }
    }
  }
  beginSourcePublication(): () => void {
    const gate = this.publicationGate
    if (gate.protectedNames || gate.mutations || gate.selections)
      throw new Error('Preset changes or skill synchronization in progress; retry source activation')
    gate.protectedNames = new Set([...this.activeSelections.values()].flatMap((selection) => selection.names))
    let released = false
    return () => {
      if (!released) {
        released = true
        gate.protectedNames = null
      }
    }
  }
  matchesEffective(snapshot: SkillSnapshot): boolean {
    const cache = this.controller.cache
    const config = this.controller.effectiveConfig
    return (
      snapshot.repository === config.repository &&
      snapshot.branch === config.branch &&
      cache instanceof RepositoryCache &&
      snapshot.metadataPath.startsWith(`${cache.cacheRoot}/snapshots/`)
    )
  }
  /** Validate all currently known live/cache collections plus durable enabled presets before source activation. */
  async validateSource(
    cache: SkillsCache,
    config: PresetSourceConfig,
    signal: AbortSignal,
    durableNames: readonly string[] = [],
  ): Promise<void> {
    signal.throwIfAborted()
    const names = this.names([
      ...new Set([
        ...durableNames,
        ...(this.publicationGate.protectedNames ?? []),
        ...[...this.activeSelections.values()].flatMap((selection) => selection.names),
      ]),
    ])
    const available =
      cache
        .current()
        ?.available.filter((item) => item.valid)
        .map((item) => item.name) ?? []
    const missing = names.filter((name) => !available.includes(name))
    if (missing.length)
      throw new Error(`Source change remains pending; active presets require missing skills: ${missing.join(', ')}`)
    if (!names.length) return
    if (!(cache instanceof RepositoryCache)) throw new Error('Source change cannot validate per-preset resources')
    const commit = cache.current()?.commit
    if (!commit) throw new Error('Source change has no validated commit')
    const validation = cache.forSelection(names)
    try {
      await validation.initialize()
      const snapshot =
        validation.current()?.commit === commit && validation.isCurrentMaterialization(validation.current()!)
          ? validation.current()!
          : await validation.sync({ signal, force: true })
      signal.throwIfAborted()
      if (
        snapshot.commit !== commit ||
        cache.current()?.commit !== commit ||
        snapshot.repository !== config.repository ||
        snapshot.branch !== config.branch
      )
        throw new Error('Source generation changed during dependency validation; refresh and retry')
    } finally {
      await validation.dispose()
    }
  }
  async available(): Promise<readonly string[]> {
    return (
      this.controller
        .current()
        ?.available.filter((item) => item.valid && !item.core)
        .map((item) => item.name) ?? []
    )
  }
  subscribe(listener: CacheListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private emit(snapshot: SkillSnapshot | null): void {
    const status = this.controller.cache?.status()
    if (status && !this.disposed)
      for (const listener of this.listeners) {
        try {
          listener(snapshot, status)
        } catch {
          /* Consumers own errors. */
        }
      }
  }
  currentForSkills(names: readonly string[]): SkillSnapshot | null {
    const selected = this.names(names)
    if (!selected.length) return null
    return this.collections.get(this.identity(selected))?.verified ?? null
  }
  ensureSkills(names: readonly string[], expectedCommit?: string): Promise<SkillSnapshot | null> {
    return this.ensureSelection(names, expectedCommit)
  }
  private ensureSelection(
    names: readonly string[],
    expectedCommit?: string,
    signal?: AbortSignal,
    allowMissing = false,
  ): Promise<SkillSnapshot | null> {
    const selected = this.names(names)
    if (!selected.length) return Promise.resolve(null)
    if (this.publicationGate.protectedNames)
      return Promise.reject(new Error('Source publication in progress; retry skill synchronization'))
    this.publicationGate.selections++
    signal = signal ? AbortSignal.any([signal, this.cancellation.signal]) : this.cancellation.signal
    const result = this.queue.then(async () => {
      if (this.disposed) throw new Error('Preset runtime disposed')
      signal?.throwIfAborted()
      const before = this.controller.current()
      if (expectedCommit !== undefined && before?.commit !== expectedCommit)
        throw new Error('Repository generation changed; refresh and retry')
      const available = await this.available()
      const missing = selected.filter((name) => !available.includes(name))
      if (missing.length && !allowMissing) throw new Error(`Missing repository skills: ${missing.join(', ')}`)
      const invalid = selected.filter((name) => before?.available.some((item) => item.name === name && !item.valid))
      // Invalid candidates retain the requested tuple's independently verified history, even when
      // other requested names were deleted. Only healthy updates materialize a reduced selection;
      // the provider filters absent names from advertising without rewriting the retained snapshot.
      const materialized = invalid.length ? selected : selected.filter((name) => available.includes(name))
      const source = this.controller.cache
      if (!(source instanceof RepositoryCache))
        throw new Error('Repository cache does not support per-preset selections')
      const sourceKey = this.identity(selected)
      let collection = this.collections.get(sourceKey)
      const previous =
        !invalid.length || JSON.stringify(collection?.cache.selectedSkills) === JSON.stringify(selected)
          ? collection?.verified
          : undefined
      if (collection && JSON.stringify(collection.cache.selectedSkills) !== JSON.stringify(materialized)) {
        collection.off()
        await collection.cache.dispose()
        this.collections.delete(sourceKey)
        collection = undefined
      }
      if (!collection) {
        const cache = source.forSelection(materialized)
        collection = {
          cache,
          off: cache.subscribe((snapshot) => this.emit(snapshot)),
          ...(previous ? { verified: previous } : {}),
        }
        this.collections.set(sourceKey, collection)
        if (materialized.length) await cache.initialize()
      }
      if (invalid.length) {
        // Invalid overrides are not deletions. Keep an independently verified prior exact selection.
        const retained = collection.cache.current()
        if (!collection.verified && retained) collection.verified = retained
        throw new Error(`Invalid repository skills: ${invalid.join(', ')}`)
      }
      if (!materialized.length && before) {
        collection.verified = { ...before, skills: [] }
        return collection.verified
      }
      let snapshot = collection.cache.current()
      const commit = expectedCommit ?? before?.commit
      if (
        !snapshot ||
        snapshot.commit !== commit ||
        (!this.restoreOnly && !collection.cache.isCurrentMaterialization(snapshot))
      ) {
        if (this.restoreOnly)
          throw new Error('Cached preset dependencies are unavailable; explicit synchronization is required')
        snapshot = await collection.cache.sync({ force: true, signal })
      }
      if (
        (commit !== undefined && snapshot.commit !== commit) ||
        sourceKey !== this.identity(selected) ||
        (expectedCommit !== undefined && this.controller.current()?.commit !== expectedCommit)
      )
        throw new Error('Repository generation changed; refresh and retry')
      collection.verified = snapshot
      this.controller.historicalRoots.add(await canonicalCacheRoot(collection.cache.cacheRoot))
      // Persist roots, not a new source config. Cold history resolves these roots read-only.
      await this.controller.store?.write(this.controller.effectiveConfig, [...this.controller.historicalRoots])
      this.emit(snapshot)
      return snapshot
    })
    const settled = result.finally(() => {
      this.publicationGate.selections--
    })
    this.queue = settled.catch(() => undefined)
    return settled
  }
  async ensureForSkills(
    names: readonly string[],
    request: { signal?: AbortSignal | undefined } = {},
  ): Promise<SkillSnapshot | null> {
    if (!names.length) return null
    request.signal?.throwIfAborted()
    await this.controller.ensure(request)
    request.signal?.throwIfAborted()
    const snapshot = await this.ensureSelection(names, this.controller.current()?.commit, request.signal, true)
    request.signal?.throwIfAborted()
    return snapshot
  }
  async cancel(): Promise<void> {
    this.cancellation.abort(new Error('Preset skill synchronization cancelled'))
    await this.queue.catch(() => undefined)
    if (!this.disposed) this.cancellation = new AbortController()
  }
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.cancellation.abort(new Error('Preset runtime disposed'))
    for (const collection of this.collections.values()) {
      collection.off()
      await collection.cache.dispose()
    }
    await this.queue.catch(() => undefined)
    this.collections.clear()
    if (!this.leaseOwner) this.activeSelections.clear()
    this.listeners.clear()
  }
}
