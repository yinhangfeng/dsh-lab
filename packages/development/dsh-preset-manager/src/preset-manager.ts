import { randomUUID } from 'node:crypto'
import {
  compilePreset,
  defaultVariants,
  enabledVariants,
  parseCatalog,
  parsePresetSpec,
  parseVariants,
  repositoryRuntimeId,
  validateSkills,
  variantRuntimeId,
  variantSpec,
} from './preset-definition.js'
import type {
  PresetCatalog,
  PresetCatalogInput,
  PresetProvenance,
  PresetSpec,
  RepositoryCandidate,
  ToolsetVariants,
} from './preset-definition.js'
import { capabilityExpanded, leafConfig, toolsetBaseline } from './toolsets.js'
import type { HostGeneration } from './host-generation.js'
import type { CompiledPresetDefinition } from './toolsets.js'
import { PresetConflictError, publishedVersion } from './preset-store.js'
import type { LocalPreset, PresetState, PresetStore, PublishedVersion, RepositoryImport } from './preset-store.js'
import type { Toolset } from './toolsets.js'

export interface PresetRegistry {
  register(definition: CompiledPresetDefinition): Promise<() => Promise<void>>
  resolve(id: string): Promise<{ id: string; broken?: string }>
}
export interface PresetSource {
  /** Repository the configured source points at; branch and caches are not identity. */
  repository?(): string
  /**
   * Re-read the effective generation. A base catalog that lags its branch cannot materialize a
   * selection, so an explicit user action refreshes first; absent means the caller cannot ask.
   */
  refresh?(): Promise<unknown>
  /** Offline metadata from the exact effective snapshot. This method must not fetch. */
  catalog(): Promise<PresetCatalogInput>
  available(): Promise<readonly string[]>
  /** Host owns union/per-selection immutable cache generation and roots. No installation. */
  ensureSkills(names: readonly string[], expectedCommit?: string): Promise<unknown>
}
export interface ManagerOptions {
  store: PresetStore
  registry: PresetRegistry
  source: PresetSource
  now?: () => string
  uuid?: () => string
  providerName?: string
  /** Millisecond clock, injected so timing diagnostics stay testable. */
  clock?: () => number
  /** Slow-operation report; absent means the caller does not want diagnostics. */
  warn?: (message: string) => void
  /** Whether this Host can execute the PTC toolset; the UI warns when false. */
  ptcAvailable?: boolean
  /** Whether the profile resolves `dsh-ops/integration`; the OPS PTC variant needs it. */
  opsAvailable?: boolean
  /**
   * Which Host preset composition to compile against. Absent keeps the 0.3 rows, which is what a
   * caller that cannot inspect the Host (tests, embedders) already got.
   */
  hostGeneration?: HostGeneration | undefined
}
export interface RevisionRequest {
  expectedRevision: number
}
export interface ConfirmedRequest extends RevisionRequest {
  confirmed: boolean
}
export interface LocalInput {
  name: string
  description?: string
  prompt?: string
  skills?: string[]
  /** Toolset combinations to register; defaults to the spec's declared toolset alone. */
  variants?: ToolsetVariants
}
export interface RepositoryCandidateView extends RepositoryCandidate {
  runtimeId: string
  variants: ToolsetVariants
  selected: boolean
  status: 'available' | 'ready' | 'invalid' | 'needs-confirmation' | 'retained'
  diagnostic?: string
}
export interface PresetManagerView {
  revision: number
  sourceKey: string
  commit: string
  candidates: RepositoryCandidateView[]
  localPresets: (LocalPreset & { status: 'ready' | 'disabled' | 'retained' | 'error'; diagnostic?: string })[]
  selectedRepositoryIds: string[]
  imports: PresetState['imports']
  versions: PublishedVersion[]
  catalogError: string | null
  runtimeErrors: Record<string, string>
  ptcAvailable: boolean
  opsAvailable: boolean
  coldResumeLimitation: string
}
interface Registration {
  dispose: () => Promise<void>
  version: PublishedVersion
}
const SLOW_OPERATION_MS = 3000
const COLD_RESUME =
  'Live Agents and their children retain DSH revision leases. After Host restart, DSH resumes by preset id using the currently registered generation; historical definitions and exact compiled child rows are stored as recovery input, not automatically selected for cold resume. Legacy versions without child rows use the current compiler and cannot reconstruct their exact former composition.'

export class PresetManager {
  private readonly registrations = new Map<string, Registration>()
  private readonly errors = new Map<string, string>()
  private queue: Promise<unknown> = Promise.resolve()
  private disposed = false
  constructor(private readonly options: ManagerOptions) {}
  /** The Host preset composition this manager compiles against. */
  private generation(): HostGeneration {
    return this.options.hostGeneration ?? '0.3'
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => {
      if (this.disposed) throw new Error('Preset manager disposed')
      return operation()
    })
    this.queue = result.catch(() => undefined)
    return result
  }
  private async ensureSkills(names: readonly string[], expectedCommit?: string): Promise<void> {
    // Content-blank local presets do not initialize or clone a repository just to create a persona.
    if (!names.length) return
    if (expectedCommit !== undefined) {
      const before = await this.options.source.catalog()
      if (before.commit !== expectedCommit) throw new Error('Repository generation changed; refresh and retry')
    }
    await this.options.source.ensureSkills(names, expectedCommit)
    if (expectedCommit !== undefined && (await this.options.source.catalog()).commit !== expectedCommit)
      throw new Error('Repository generation changed; refresh and retry')
  }
  private now(): string {
    return this.options.now?.() ?? new Date().toISOString()
  }
  private elapsed(): number {
    return this.options.clock?.() ?? Date.now()
  }
  /** One line only when a user-visible operation took long enough to look stuck. */
  private reportSlow(operation: string, started: number, phases: Record<string, number>): void {
    const total = this.elapsed() - started
    if (total < SLOW_OPERATION_MS || !this.options.warn) return
    const detail = Object.entries(phases)
      .map(([name, ms]) => `${name}=${ms}ms`)
      .join(' ')
    this.options.warn(`Preset ${operation} took ${total}ms (${detail})`)
  }
  private uuid(): string {
    return this.options.uuid?.() ?? randomUUID()
  }
  /**
   * Read the catalog for an explicit user action. The base cache may lag the branch it tracks, and
   * a lagging base cannot materialize a selection, so refresh first; a failed refresh keeps the
   * cached generation and lets the later generation check report the real conflict.
   */
  private async currentCatalog(): Promise<PresetCatalog> {
    try {
      await this.options.source.refresh?.()
    } catch (error) {
      // The cached generation may still serve the request; a real conflict reports itself later.
      this.options.warn?.(`Preset source refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.catalog()
  }
  private async catalog(): Promise<PresetCatalog> {
    const input = await this.options.source.catalog()
    const repository = this.options.source.repository?.() ?? input.repository
    return parseCatalog(repository === undefined ? input : { ...input, repository })
  }
  private requireConfirmation(request: ConfirmedRequest): void {
    if (request.confirmed !== true) throw new Error('Explicit user confirmation is required')
  }
  private async candidate(
    id: string,
    catalog: PresetCatalog,
  ): Promise<RepositoryCandidate & { spec: PresetSpec; hash: string }> {
    if (catalog.error) throw new Error(catalog.error)
    const entry = catalog.candidates.find((item) => item.id === id)
    if (!entry?.valid || !entry.spec || !entry.hash) throw new Error(entry?.error ?? 'Repository preset is unavailable')
    return { ...entry, spec: entry.spec, hash: entry.hash }
  }
  /**
   * The repository definition plus the skills the user bound to this import. The definition keeps
   * following its repository; only the extra names are local.
   */
  private withExtraSkills(imported: RepositoryImport, spec: PresetSpec): PresetSpec {
    const extra = imported.extraSkills ?? []
    if (!extra.length) return spec
    const skills = [...spec.skills]
    for (const name of extra) if (!skills.includes(name)) skills.push(name)
    return { ...spec, skills }
  }
  private provenance(entry: RepositoryCandidate & { hash: string }): PresetProvenance {
    return {
      repository: entry.repository,
      sourceKey: entry.sourceKey,
      repositoryId: entry.id,
      commit: entry.commit,
      hash: entry.hash,
    }
  }
  private compile(version: PublishedVersion, id = version.runtimeId): CompiledPresetDefinition {
    const isRepository = version.runtimeId.startsWith('preset-repo-')
    if (isRepository && !version.provenance) throw new Error('Repository version is missing source provenance')
    // Rows are host-specific. A definition stored by another Host generation is rebuilt with the
    // current one instead of mounting packages this Host no longer publishes.
    const generation = this.generation()
    const reusable =
      version.compiledDefinition !== undefined && version.compilerBaseline === toolsetBaseline(generation)
    const compiled = reusable
      ? structuredClone(version.compiledDefinition as CompiledPresetDefinition)
      : compilePreset(
          version.spec,
          version.runtimeId,
          this.options.providerName,
          isRepository ? version.provenance?.repository : undefined,
          // The OPS combination adds a consumer row bound to this exact preset id; rebuilding it
          // without that row would drop the profile's OPS binding.
          version.runtimeId.endsWith('-ops-ptc'),
          generation,
        )
    // Safe migration for legacy exact rows: the owning source is recovered from durable provenance.
    if (isRepository) {
      const providerConfig = leafConfig(compiled.plugins, 'preset-repository-skills')
      if (!providerConfig || !version.provenance)
        throw new Error('Repository version cannot recover its source binding')
      const binding = providerConfig.repositorySourceKey
      if (binding !== undefined && binding !== version.provenance.repository)
        throw new Error('Repository version source binding mismatch')
      const provider = compiled.plugins.find((row) => row.id === 'preset-repository-skills' && !('group' in row))
      if (!provider || 'group' in provider) throw new Error('Repository version cannot recover its provider row')
      provider.config = { ...providerConfig, repositorySourceKey: version.provenance.repository }
    }
    return { ...compiled, id }
  }
  private async ensureVersionSkills(version: PublishedVersion): Promise<void> {
    if (version.runtimeId.startsWith('preset-repo-')) {
      const current = await this.options.source.catalog()
      const repository = this.options.source.repository?.() ?? current.repository ?? current.sourceKey
      if (!version.provenance || repository !== version.provenance.repository)
        throw new Error(
          'Repository source changed; imported preset retains its original source and cannot use replacement skills',
        )
    }
    await this.ensureSkills(version.spec.skills)
  }
  private async checkedRegister(definition: CompiledPresetDefinition): Promise<() => Promise<void>> {
    const dispose = await this.options.registry.register(definition)
    try {
      const result = await this.options.registry.resolve(definition.id)
      if (result.broken) throw new Error(`Preset activation failed: ${result.broken}`)
      if (result.id !== definition.id) throw new Error('Preset registry identity mismatch')
      return dispose
    } catch (error) {
      await dispose()
      throw error
    }
  }
  private async install(version: PublishedVersion): Promise<void> {
    const old = this.registrations.get(version.runtimeId)
    if (
      old?.version.hash === version.hash &&
      old.version.compilerBaseline === version.compilerBaseline &&
      old.version.compiledHash === version.compiledHash
    ) {
      this.errors.delete(version.runtimeId)
      return
    }
    // Temporary validation is real native activation, not merely schema validation.
    const temporary = await this.checkedRegister(this.compile(version, `preset-validation-${this.uuid()}`))
    await temporary()
    if (old) {
      await old.dispose()
      this.registrations.delete(version.runtimeId)
    }
    try {
      const dispose = await this.checkedRegister(this.compile(version))
      this.registrations.set(version.runtimeId, { dispose, version })
      this.errors.delete(version.runtimeId)
    } catch (error) {
      if (old) {
        try {
          this.registrations.set(version.runtimeId, {
            dispose: await this.checkedRegister(this.compile(old.version)),
            version: old.version,
          })
        } catch {
          const diagnostic = 'Activation and last-good rollback failed; stored recovery input was preserved'
          this.errors.set(version.runtimeId, diagnostic)
          throw new Error(diagnostic, { cause: error })
        }
      }
      throw error
    }
  }
  private async retire(id: string): Promise<void> {
    const current = this.registrations.get(id)
    if (current) {
      await current.dispose()
      this.registrations.delete(id)
    }
    this.errors.delete(id)
  }
  /** Runtime ids of every toolset variant a record can expose. */
  private variantIds(runtimeId: string, spec: PresetSpec): string[] {
    return (['standard', 'ptc', 'opsPtc'] as const).map((key) => variantRuntimeId(runtimeId, key, spec.toolset))
  }
  /** Publish exactly the enabled variants; retire the sibling that was switched off. */
  private async publishVariants(
    state: PresetState,
    runtimeId: string,
    spec: PresetSpec,
    variants: ToolsetVariants,
    provenance?: PresetProvenance,
  ): Promise<void> {
    const keep = new Set<string>()
    for (const key of enabledVariants(variants)) {
      // The OPS combination needs the integration package; skip it instead of breaking activation.
      if (key === 'opsPtc' && this.options.opsAvailable === false) {
        this.errors.set(runtimeId, 'OPS PTC variant skipped: dsh-ops is not installed in this profile')
        continue
      }
      const id = variantRuntimeId(runtimeId, key, spec.toolset)
      keep.add(id)
      const version = publishedVersion(
        id,
        variantSpec(spec, key),
        provenance,
        this.now(),
        key === 'opsPtc',
        this.generation(),
      )
      await this.install(version)
      this.record(state, version)
    }
    // Retire every identity this record could own, including a twin left behind when the
    // repository changed its declared toolset.
    for (const id of [runtimeId, `${runtimeId}-standard`, `${runtimeId}-ptc`, `${runtimeId}-ops-ptc`]) {
      if (!keep.has(id)) await this.retire(id)
    }
  }
  private async retireVariants(runtimeId: string, spec: PresetSpec): Promise<void> {
    for (const id of this.variantIds(runtimeId, spec)) await this.retire(id)
  }
  private record(state: PresetState, version: PublishedVersion): void {
    state.lastGood[version.runtimeId] = version
    if (
      !state.versions.some(
        (item) =>
          item.runtimeId === version.runtimeId &&
          item.hash === version.hash &&
          item.compilerBaseline === version.compilerBaseline &&
          item.compiledHash === version.compiledHash,
      )
    )
      state.versions.push(version)
  }
  private async mutate(request: RevisionRequest, change: (state: PresetState) => Promise<void>): Promise<PresetState> {
    const previous = new Map([...this.registrations].map(([id, entry]) => [id, entry.version]))
    try {
      return await this.options.store.transact(request.expectedRevision, change)
    } catch (error) {
      // A persistent write failure after activation must restore runtime as well as disk state.
      for (const id of this.registrations.keys()) if (!previous.has(id)) await this.retire(id)
      for (const version of previous.values()) {
        try {
          await this.install(version)
        } catch {
          this.errors.set(version.runtimeId, 'Persistent save failed and runtime rollback needs attention')
        }
      }
      throw error
    }
  }
  async initialize(): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      const state = await this.options.store.read()
      const active: { id: string; spec?: PresetSpec }[] = [
        ...state.selectedRepositoryIds.map((id) => ({ id })),
        ...state.localPresets.filter((item) => item.enabled).map((item) => ({ id: item.id, spec: item.spec })),
      ]
      for (const record of active) {
        const declared = record.spec ?? state.lastGood[record.id]?.spec
        const ids = declared ? this.variantIds(record.id, declared) : [record.id]
        const id = ids.find((candidate) => state.lastGood[candidate]) ?? record.id
        const version = state.lastGood[id]
        if (!version) continue
        let dependencyError: string | undefined
        try {
          await this.ensureVersionSkills(version)
        } catch (error) {
          dependencyError = error instanceof Error ? error.message : 'Cached dependencies unavailable'
        }
        try {
          await this.install(version)
          if (dependencyError) this.errors.set(id, dependencyError)
        } catch (error) {
          this.errors.set(id, error instanceof Error ? error.message : 'Preset restore failed')
        }
      }
      return this.view()
    })
  }
  async list(): Promise<PresetManagerView> {
    return this.exclusive(() => this.view())
  }
  private async view(): Promise<PresetManagerView> {
    const state = await this.options.store.read()
    const catalog = await this.catalog()
    const candidates: RepositoryCandidateView[] = catalog.candidates.map((entry) => {
      const runtimeId = repositoryRuntimeId(entry.repository, entry.id)
      const selected = state.selectedRepositoryIds.includes(runtimeId)
      const old = state.lastGood[runtimeId]
      const expanded = !!(old && entry.spec && capabilityExpanded(old.spec, entry.spec, this.generation()))
      const diagnostic = this.errors.get(runtimeId) ?? entry.error
      const status = !entry.valid
        ? selected && old
          ? 'retained'
          : 'invalid'
        : expanded && selected
          ? 'needs-confirmation'
          : diagnostic && old
            ? 'retained'
            : selected && old
              ? 'ready'
              : 'available'
      const imported = state.imports.find((item) => item.runtimeId === runtimeId)
      const variants = imported?.variants ?? defaultVariants(entry.spec?.toolset ?? 'standard')
      return { ...entry, runtimeId, variants, selected, status, ...(diagnostic ? { diagnostic } : {}) }
    })
    for (const item of state.imports.filter(
      (item) =>
        state.selectedRepositoryIds.includes(item.runtimeId) &&
        !candidates.some((entry) => entry.runtimeId === item.runtimeId),
    )) {
      const old = state.lastGood[item.runtimeId]
      candidates.push({
        id: item.repositoryId,
        runtimeId: item.runtimeId,
        repository: item.repository,
        sourceKey: item.sourceKey ?? catalog.sourceKey,
        commit: old?.provenance?.commit ?? '',
        valid: false,
        variants: item.variants,
        selected: true,
        status: 'retained',
        diagnostic: catalog.error ?? 'Source no longer provides this preset; last-good definition retained',
      })
    }
    return {
      revision: state.revision,
      sourceKey: catalog.sourceKey,
      commit: catalog.commit,
      candidates,
      localPresets: state.localPresets.map((item) => {
        const diagnostic = this.errors.get(item.id)
        return {
          ...item,
          status: !item.enabled ? 'disabled' : diagnostic ? (state.lastGood[item.id] ? 'retained' : 'error') : 'ready',
          ...(diagnostic ? { diagnostic } : {}),
        }
      }),
      selectedRepositoryIds: state.selectedRepositoryIds,
      imports: state.imports,
      versions: state.versions,
      catalogError: catalog.error ?? null,
      runtimeErrors: Object.fromEntries(this.errors),
      ptcAvailable: this.options.ptcAvailable ?? true,
      opsAvailable: this.options.opsAvailable ?? true,
      coldResumeLimitation: COLD_RESUME,
    }
  }
  async setRepositorySelection(request: ConfirmedRequest & { ids: string[] }): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      const started = this.elapsed()
      const phases: Record<string, number> = {}
      const mark = (name: string, from: number) => {
        phases[name] = (phases[name] ?? 0) + (this.elapsed() - from)
      }
      this.requireConfirmation(request)
      if (!Array.isArray(request.ids) || request.ids.length > 128 || new Set(request.ids).size !== request.ids.length)
        throw new Error('Invalid repository selection')
      const catalog = await this.currentCatalog()
      await this.mutate(request, async (state) => {
        const selection = request.ids.map((id) => {
          const current = catalog.candidates.find((item) => repositoryRuntimeId(catalog.repository, item.id) === id)
          if (current) return { runtimeId: id, repositoryId: current.id }
          const retained = state.imports.find(
            (item) => item.runtimeId === id && state.selectedRepositoryIds.includes(id),
          )
          if (retained) return { runtimeId: id, repositoryId: retained.repositoryId }
          // Bare source ids remain accepted for compatibility, but owned runtime ids never change source.
          if (id.startsWith('preset-repo-') || id.startsWith('preset-local-'))
            throw new Error('Unknown or retired repository preset identity')
          return { runtimeId: repositoryRuntimeId(catalog.repository, id), repositoryId: id }
        })
        const desired = selection.map((item) => item.runtimeId)
        if (new Set(desired).size !== desired.length) throw new Error('Duplicate normalized repository selection')
        // Every selected preset becomes visible at the same moment: the whole selection is resolved
        // and its skills materialized first, so a slow repository never publishes one preset while
        // the others are still being prepared.
        const pending: (
          | { runtimeId: string; prior: PublishedVersion }
          | {
              runtimeId: string
              entry: RepositoryCandidate & { spec: PresetSpec; hash: string }
              variants: ToolsetVariants
              provenance: PresetProvenance
            }
        )[] = []
        for (const selected of selection) {
          const { runtimeId, repositoryId } = selected
          const prior = state.lastGood[runtimeId]
          const candidate = catalog.candidates.find(
            (item) => item.id === repositoryId && repositoryRuntimeId(catalog.repository, item.id) === runtimeId,
          )
          // Retained invalid/deleted/other-source records remain selected until explicitly unchecked.
          if ((!candidate?.valid || catalog.error) && state.selectedRepositoryIds.includes(runtimeId) && prior) continue
          const entry = await this.candidate(repositoryId, catalog)
          if (runtimeId !== repositoryRuntimeId(entry.repository, entry.id))
            throw new Error('Repository preset source identity mismatch')
          let imported = state.imports.find((item) => item.runtimeId === runtimeId)
          if (!imported) {
            imported = {
              runtimeId,
              repository: catalog.repository,
              sourceKey: catalog.sourceKey,
              repositoryId,
              variants: defaultVariants(entry.spec.toolset),
            }
            state.imports.push(imported)
          }
          const merged = this.withExtraSkills(imported, entry.spec)
          if (prior && capabilityExpanded(prior.spec, merged, this.generation())) {
            pending.push({ runtimeId, prior })
            continue
          }
          const materializeStart = this.elapsed()
          await this.ensureSkills(merged.skills, entry.commit)
          mark('materialize', materializeStart)
          pending.push({
            runtimeId,
            entry: { ...entry, spec: merged },
            variants: imported.variants,
            provenance: this.provenance(entry),
          })
        }
        for (const item of pending) {
          if ('prior' in item) {
            await this.ensureVersionSkills(item.prior)
            await this.install(item.prior)
            this.errors.set(item.runtimeId, 'Capability expansion requires explicit update confirmation')
            continue
          }
          const publishStart = this.elapsed()
          await this.publishVariants(state, item.runtimeId, item.entry.spec, item.variants, item.provenance)
          mark('publish', publishStart)
        }
        for (const id of state.selectedRepositoryIds)
          if (!desired.includes(id)) {
            const spec = state.lastGood[id]?.spec
            if (spec) await this.retireVariants(id, spec)
            else await this.retire(id)
          }
        state.selectedRepositoryIds = desired
      })
      this.reportSlow('preset import', started, phases)
      return this.view()
    })
  }
  /** Called after the Host has successfully synchronized its effective source. */
  async sync(): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      const started = this.elapsed()
      const phases: Record<string, number> = {}
      const current = await this.options.store.read()
      const catalog = await this.catalog()
      await this.mutate({ expectedRevision: current.revision }, async (state) => {
        for (const imported of state.imports.filter((item) => state.selectedRepositoryIds.includes(item.runtimeId))) {
          const old = state.lastGood[imported.runtimeId]
          const entry = catalog.candidates.find(
            (item) => item.id === imported.repositoryId && item.repository === imported.repository,
          )
          if (catalog.error || !entry?.valid || !entry.spec || !entry.hash) {
            this.errors.set(
              imported.runtimeId,
              catalog.error ?? entry?.error ?? 'Source preset missing; last-good retained',
            )
            continue
          }
          if (old && capabilityExpanded(old.spec, entry.spec, this.generation())) {
            this.errors.set(imported.runtimeId, 'Capability expansion requires explicit update confirmation')
            continue
          }
          try {
            const merged = this.withExtraSkills(imported, entry.spec)
            const materializeStart = this.elapsed()
            await this.ensureSkills(merged.skills, entry.commit)
            phases.materialize = (phases.materialize ?? 0) + (this.elapsed() - materializeStart)
            await this.publishVariants(
              state,
              imported.runtimeId,
              merged,
              imported.variants,
              this.provenance({ ...entry, hash: entry.hash }),
            )
            this.errors.delete(imported.runtimeId)
          } catch (error) {
            this.errors.set(
              imported.runtimeId,
              error instanceof Error ? error.message : 'Preset synchronization failed',
            )
          }
        }
        for (const local of state.localPresets.filter((item) => item.enabled)) {
          try {
            validateSkills(local.spec.skills, await this.options.source.available())
            await this.ensureSkills(local.spec.skills)
            await this.publishVariants(state, local.id, local.spec, local.variants, local.provenance)
            this.errors.delete(local.id)
          } catch (error) {
            this.errors.set(local.id, error instanceof Error ? error.message : 'Local preset dependencies unavailable')
          }
        }
      })
      this.reportSlow('preset republish', started, phases)
      return this.view()
    })
  }
  async confirmRepositoryUpdate(request: ConfirmedRequest & { repositoryId: string }): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      this.requireConfirmation(request)
      const catalog = await this.catalog()
      await this.mutate(request, async (state) => {
        const entry = await this.candidate(request.repositoryId, catalog)
        const runtimeId = repositoryRuntimeId(entry.repository, entry.id)
        if (!state.selectedRepositoryIds.includes(runtimeId)) throw new Error('Preset is not selected')
        await this.ensureSkills(entry.spec.skills, entry.commit)
        const imported = state.imports.find((item) => item.runtimeId === runtimeId)
        await this.publishVariants(
          state,
          runtimeId,
          entry.spec,
          imported?.variants ?? defaultVariants(entry.spec.toolset),
          this.provenance(entry),
        )
      })
      return this.view()
    })
  }
  async createBlank(request: RevisionRequest & LocalInput): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      await this.mutate(request, async (state) => {
        this.assertUniqueName(state, request.name)
        const uuid = this.uuid()
        const spec = parsePresetSpec({
          id: uuid,
          name: request.name,
          description: request.description ?? '',
          prompt: request.prompt ?? '',
          skills: request.skills ?? [],
          toolset: 'standard',
          plugins: [],
        })
        await this.createLocal(state, `preset-local-${uuid}`, spec, {
          ...(request.variants === undefined ? {} : { variants: parseVariants(request.variants) }),
        })
      })
      return this.view()
    })
  }
  /**
   * Create a local preset from a repository candidate. The dialog collects the name, copy and
   * combinations up front, so the record is written once, with the user's edits already applied,
   * instead of creating a copy and immediately reopening it for editing.
   */
  async copyRepository(
    // The name stays optional so a caller that only identifies the candidate still gets a copy
    // named after it; the dialog supplies the name the user chose.
    request: RevisionRequest & Omit<LocalInput, 'name'> & { repositoryId: string; name?: string },
  ): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      const catalog = await this.catalog()
      await this.mutate(request, async (state) => {
        const entry = await this.candidate(request.repositoryId, catalog)
        const name = request.name ?? entry.spec.name
        this.assertUniqueName(state, name)
        const uuid = this.uuid()
        const spec = parsePresetSpec({
          ...entry.spec,
          id: uuid,
          name,
          ...(request.description === undefined ? {} : { description: request.description }),
          ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
          ...(request.skills === undefined ? {} : { skills: request.skills }),
        })
        await this.createLocal(state, `preset-local-${uuid}`, spec, {
          provenance: this.provenance(entry),
          expectedCommit: entry.commit,
          ...(request.variants === undefined ? {} : { variants: parseVariants(request.variants) }),
        })
      })
      return this.view()
    })
  }
  /** Two local presets with the same name are indistinguishable in the preset picker. */
  private assertUniqueName(state: PresetState, name: string, exceptId?: string): void {
    const wanted = name.trim().toLocaleLowerCase()
    const clash = state.localPresets.find(
      (item) => item.id !== exceptId && item.spec.name.trim().toLocaleLowerCase() === wanted,
    )
    if (clash) throw new Error('A local preset with this name already exists')
  }
  private async createLocal(
    state: PresetState,
    id: string,
    spec: PresetSpec,
    {
      provenance,
      expectedCommit,
      variants: requested,
    }: { provenance?: PresetProvenance; expectedCommit?: string; variants?: ToolsetVariants } = {},
  ): Promise<void> {
    if (state.localPresets.some((item) => item.id === id)) throw new Error('Duplicate local identity')
    validateSkills(spec.skills, await this.options.source.available())
    await this.ensureSkills(spec.skills, expectedCommit)
    const variants = requested ?? defaultVariants(spec.toolset)
    await this.publishVariants(state, id, spec, variants, provenance)
    state.localPresets.push({ id, spec, variants, enabled: true, ...(provenance ? { provenance } : {}) })
  }
  async updateLocal(request: RevisionRequest & LocalInput & { id: string }): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      await this.mutate(request, async (state) => {
        const local = state.localPresets.find((item) => item.id === request.id)
        if (!local) throw new Error('Local preset not found')
        this.assertUniqueName(state, request.name, local.id)
        const spec = parsePresetSpec({
          ...local.spec,
          name: request.name,
          description: request.description ?? local.spec.description,
          prompt: request.prompt ?? local.spec.prompt,
          skills: request.skills ?? local.spec.skills,
        })
        validateSkills(spec.skills, await this.options.source.available())
        const variants = request.variants === undefined ? local.variants : parseVariants(request.variants)
        if (local.enabled) {
          await this.ensureSkills(spec.skills)
          await this.publishVariants(state, local.id, spec, variants, local.provenance)
        }
        local.spec = spec
        local.variants = variants
      })
      return this.view()
    })
  }
  /**
   * Bind extra skills to an imported preset. The definition keeps following its repository; these
   * names are added on top, so a later source sync keeps them and republishes the union.
   */
  async setExtraSkills(
    request: ConfirmedRequest & { runtimeId: string; extraSkills: string[] },
  ): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      this.requireConfirmation(request)
      if (
        !Array.isArray(request.extraSkills) ||
        request.extraSkills.length > 64 ||
        new Set(request.extraSkills).size !== request.extraSkills.length
      )
        throw new Error('Invalid extra skills')
      await this.mutate(request, async (state) => {
        const imported = state.imports.find((item) => item.runtimeId === request.runtimeId)
        if (!imported || !state.selectedRepositoryIds.includes(imported.runtimeId))
          throw new Error('Preset is not imported')
        if (request.extraSkills.length) validateSkills(request.extraSkills, await this.options.source.available())
        // No generation pin here: the edit names skills, and the base catalog may lag the branch.
        // A pinned generation would reject the save whenever the source moved since the page opened.
        await this.ensureSkills(request.extraSkills)
        // Publish from the newest generation so the definition and its dependencies agree.
        const entry = await this.candidate(imported.repositoryId, await this.currentCatalog())
        const probe: RepositoryImport = { ...imported, extraSkills: [...request.extraSkills] }
        if (!probe.extraSkills?.length) delete probe.extraSkills
        const merged = this.withExtraSkills(probe, entry.spec)
        const prior = state.lastGood[imported.runtimeId]
        if (prior && capabilityExpanded(prior.spec, merged, this.generation())) {
          this.errors.set(imported.runtimeId, 'Capability expansion requires explicit update confirmation')
          return
        }
        if (request.extraSkills.length) imported.extraSkills = [...request.extraSkills]
        else delete imported.extraSkills
        await this.publishVariants(state, imported.runtimeId, merged, imported.variants, this.provenance(entry))
        this.errors.delete(imported.runtimeId)
      })
      return this.view()
    })
  }
  async setLocalEnabled(request: ConfirmedRequest & { id: string; enabled: boolean }): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      this.requireConfirmation(request)
      if (typeof request.enabled !== 'boolean') throw new Error('Invalid enabled flag')
      await this.mutate(request, async (state) => {
        const local = state.localPresets.find((item) => item.id === request.id)
        if (!local) throw new Error('Local preset not found')
        if (request.enabled) {
          validateSkills(local.spec.skills, await this.options.source.available())
          await this.ensureSkills(local.spec.skills)
          await this.publishVariants(state, local.id, local.spec, local.variants, local.provenance)
        } else await this.retireVariants(local.id, local.spec)
        local.enabled = request.enabled
      })
      return this.view()
    })
  }
  /** Toggle which toolset variants a record registers; identity stays bound to one toolset. */
  async setVariants(
    request: ConfirmedRequest & { runtimeId: string; variants: ToolsetVariants },
  ): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      this.requireConfirmation(request)
      const variants = parseVariants(request.variants)
      await this.mutate(request, async (state) => {
        const imported = state.imports.find((item) => item.runtimeId === request.runtimeId)
        const local = state.localPresets.find((item) => item.id === request.runtimeId)
        if (!imported && !local) throw new Error('Preset not found')
        const spec = imported
          ? (state.lastGood[imported.runtimeId]?.spec ??
            (await this.catalog()).candidates.find(
              (item) => item.id === imported.repositoryId && item.repository === imported.repository,
            )?.spec)
          : local?.spec
        if (!spec) throw new Error('Preset definition unavailable; synchronize the source first')
        if (imported) {
          if (!state.selectedRepositoryIds.includes(imported.runtimeId)) throw new Error('Preset is not imported')
          imported.variants = variants
          await this.publishVariants(
            state,
            imported.runtimeId,
            spec,
            variants,
            state.lastGood[imported.runtimeId]?.provenance,
          )
        } else if (local) {
          local.variants = variants
          if (local.enabled) await this.publishVariants(state, local.id, spec, variants, local.provenance)
          else for (const id of this.variantIds(local.id, spec)) await this.retire(id)
        }
      })
      return this.view()
    })
  }
  async removeLocal(request: ConfirmedRequest & { id: string }): Promise<PresetManagerView> {
    return this.exclusive(async () => {
      this.requireConfirmation(request)
      await this.mutate(request, async (state) => {
        const local = state.localPresets.find((item) => item.id === request.id)
        if (!local) throw new Error('Local preset not found')
        await this.retireVariants(local.id, local.spec)
        state.localPresets = state.localPresets.filter((item) => item.id !== request.id)
        // Historical definitions and provenance remain as durable recovery/audit input.
      })
      return this.view()
    })
  }
  async dispose(): Promise<void> {
    const disposal = this.queue.then(async () => {
      if (this.disposed) return
      for (const id of this.registrations.keys()) await this.retire(id)
      this.disposed = true
    })
    this.queue = disposal.catch(() => undefined)
    await disposal
  }
}
export { PresetConflictError }
