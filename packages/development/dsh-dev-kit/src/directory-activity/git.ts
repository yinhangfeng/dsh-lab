import { createHash } from 'node:crypto'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { PathResolution, PathUse, Presence } from '../types.js'
import { pathApi } from './adapters.js'
import { budgetGitWorld, type BudgetedGitWorld, type ProbeBudgetOptions } from './probe-budget.js'

export interface GitWorld {
  canonical(path: string): Promise<string>
  stat(path: string): Promise<'file' | 'directory' | undefined>
  git(cwd: string, args: readonly string[]): Promise<string | undefined>
  /** Metadata-only change token; absent providers fall back to a bounded TTL. */
  version?(path: string): Promise<string | null>
}
export function stableId(namespace: string, path: string): string {
  return createHash('sha256')
    .update(namespace + '\0' + path)
    .digest('hex')
    .slice(0, 24)
}

/** One execution world, exclusively public FS and managed subprocess APIs. */
export function hostGitWorld(
  fs: FileSystem,
  subprocess: SubprocessRuntime,
  signal: AbortSignal,
  budgetOptions?: ProbeBudgetOptions,
): BudgetedGitWorld {
  const env = {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_CONFIG: undefined,
    GIT_CONFIG_COUNT: undefined,
  }
  return budgetGitWorld(
    {
      canonical: async (path) => fs.processPath(await fs.resolve(path, { signal })),
      version: async (path) => {
        const info = await fs.stat(await fs.resolve(path, { signal }), signal)
        return info ? String(info.version) : null
      },
      stat: async (path) => {
        const info = await fs.stat(await fs.resolve(path, { signal }), signal)
        return info?.type === 'directory' ? 'directory' : info ? 'file' : undefined
      },
      git: async (cwd, args) => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
        const executable = await subprocess.resolveExecutable('git', undefined, deadline)
        deadline.throwIfAborted()
        const handle = subprocess.spawn({
          argv: [executable, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
          cwd,
          env,
          signal: deadline,
          graceMs: 500,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 64 * 1024 }, stderr: { maxBytes: 1024 } },
        })
        let text: string | undefined
        let failure: unknown
        try {
          const outcome = await handle.done
          const out = handle.collected.stdout?.readFrom(0)
          text = outcome.exitCode === 0 && out && !out.lossy ? out.text.trimEnd() : undefined
        } catch (error) {
          failure = error
          handle.terminate()
        }
        // A normal exit usually leaves an empty process range, so wait for that
        // observation without terminating: terminating a settled range would spawn a
        // synchronous `systemctl --user kill` on the shared Host event loop for every
        // Git call. A range that is still occupied (or unobservable) is terminated and
        // then given a second bounded wait to confirm it is empty.
        try {
          if (!(await handle.waitForExit(AbortSignal.timeout(2_000)))) {
            handle.terminate()
            if (!(await handle.waitForExit(AbortSignal.timeout(2_000))))
              throw new Error('Git range exit could not be confirmed')
          }
        } catch (error) {
          handle.terminate()
          throw error
        }
        if (failure) throw failure
        return text
      },
    },
    signal,
    budgetOptions,
  )
}

type Checkout = import('../types.js').CheckoutIdentity
interface ProbeResult {
  at: number
  resolved: boolean
  checkout?: Checkout
  markers: string[]
  fingerprint: string | undefined
}
interface CheckoutProbe {
  result: ProbeResult
  /** Git administrative paths are not part of the checkout's working tree. */
  gitDirs: string[]
  /** Expected rev-parse discovery output from the checkout root. */
  identity: string
  /** One shared confirmation after discovery's full metadata snapshot, before first reuse. */
  verification?: Promise<boolean>
}
export interface GitResolverOptions {
  now?: () => number
  negativeTtlMs?: number
  removedTtlMs?: number
}
/** Runtime-only provenance. Cold/restarted callers cannot retroactively prove historical identity. */
export interface GitIdentityFence {
  readonly path: string
  readonly capturedAt: number
  readonly checkout?: Checkout
}
interface FenceProof {
  markers: string[]
  fingerprint: string
  canonical: string
}

/** Nearest existing parent supports new files; Git owns identity, metadata only fences observations. */
export class GitResolver {
  private readonly cache = new Map<string, { at: number; value: PathResolution }>()
  private readonly removed = new Map<string, { at: number; probe: string; fingerprint: string | undefined }>()
  private readonly probes = new Map<string, ProbeResult>()
  /** Positive, version-proven observations indexed by canonical checkout root; bounded like probes. */
  private readonly checkoutProbes = new Map<string, CheckoutProbe>()
  private readonly probeInflight = new Map<string, Promise<ProbeResult>>()
  private readonly fences = new WeakMap<GitIdentityFence, FenceProof>()
  private readonly now: () => number
  private readonly negativeTtlMs: number
  private readonly removedTtlMs: number
  constructor(
    private readonly world: GitWorld,
    private readonly cacheSize = 512,
    private readonly ttlMs = 2_000,
    options: GitResolverOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.negativeTtlMs = options.negativeTtlMs ?? 2_000
    this.removedTtlMs = options.removedTtlMs ?? 5_000
    if (
      !Number.isSafeInteger(cacheSize) ||
      cacheSize < 0 ||
      [ttlMs, this.negativeTtlMs, this.removedTtlMs].some((value) => !Number.isFinite(value) || value < 0)
    )
      throw new RangeError('Invalid Git resolver cache')
  }
  /** Fresh means revalidate markers, not bypass negative cooldown or duplicate pending work. */
  resolveFresh(use: PathUse): Promise<PathResolution> {
    return this.resolve(use)
  }
  resolve(use: PathUse): Promise<PathResolution> {
    // FS marker reads precede joining a probe, so a new fact after an epoch transition
    // cannot join an old path-only pending promise. Git work still deduplicates by probe+fence.
    return this.inspect(use).then((result) => {
      this.put(this.cache, use.path, {
        at: this.now(),
        value: { ...result, ...(result.checkout ? { checkout: { ...result.checkout } } : {}) },
      })
      return result
    })
  }
  /** Synchronous hints only, never proof of a historical write and never starts I/O. */
  cachedIdentity(path: string): Checkout | undefined {
    const item = this.cache.get(path)
    return item && this.fresh(item.at, this.ttlMs) && item.value.checkout ? { ...item.value.checkout } : undefined
  }
  /** FS-only validation of a previously known identity; cold capture is intentionally unproven. */
  async captureIdentity(use: PathUse): Promise<GitIdentityFence> {
    const unknown: GitIdentityFence = Object.freeze({ path: use.path, capturedAt: this.now() })
    if (!this.world.version) return unknown
    try {
      const canonical = await this.world.canonical(use.path),
        api = pathApi(canonical)
      const candidates = [...this.probes.values()]
        .filter((item) => {
          if (!item.checkout || item.fingerprint === undefined) return false
          const relative = api.relative(item.checkout.path, canonical)
          return (
            relative === '' || (!api.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + api.sep))
          )
        })
        .sort((a, b) => b.checkout!.path.length - a.checkout!.path.length)
      const probe = candidates[0],
        checkout = probe?.checkout
      if (!probe || !checkout || (await this.fingerprint(probe.markers)) !== probe.fingerprint) return unknown
      // Known root is merely a candidate. Check every intervening directory for a nested
      // repository/submodule marker before minting proof for a previously unseen file.
      const nestedMarkers: string[] = []
      let path = (await this.world.stat(canonical)) === 'file' ? api.dirname(canonical) : canonical
      for (let depth = 0; path !== checkout.path && depth < 64; depth++) {
        nestedMarkers.push(api.join(path, '.git'))
        const parent = api.dirname(path)
        if (parent === path) return unknown
        path = parent
      }
      if (path !== checkout.path) return unknown
      const markerVersion = async (marker: string) => {
        try {
          return await this.world.version!(marker)
        } catch (error) {
          if ((error as { code?: string }).code === 'ENOTDIR') return null
          throw error
        }
      }
      const versions = await Promise.all(nestedMarkers.map(markerVersion))
      if (versions.some((version) => version !== null)) return unknown
      const markers = [...new Set([...probe.markers, ...nestedMarkers])]
      const fingerprint = await this.fingerprint(markers)
      if (
        fingerprint === undefined ||
        (await this.fingerprint(probe.markers)) !== probe.fingerprint ||
        (await this.world.canonical(use.path)) !== canonical
      )
        return unknown
      const fence: GitIdentityFence = Object.freeze({
        path: use.path,
        capturedAt: this.now(),
        checkout: Object.freeze({ ...checkout }),
      })
      // Recheck null markers too: a nested repo may have appeared during the reads above.
      const confirmed = await Promise.all(nestedMarkers.map(markerVersion))
      if (confirmed.some((version) => version !== null) || (await this.fingerprint(markers)) !== fingerprint)
        return unknown
      this.fences.set(fence, { markers, fingerprint, canonical })
      return fence
    } catch {
      return unknown
    }
  }
  async resolveCaptured(use: PathUse, fence: GitIdentityFence): Promise<PathResolution> {
    const unknown: PathResolution = {
      path: use.path,
      inputPath: use.inputPath,
      presence: 'unresolved',
      resolved: false,
    }
    const proof = this.fences.get(fence)
    if (fence.path !== use.path || !fence.checkout || !proof) return unknown
    try {
      if (
        (await this.world.canonical(use.path)) !== proof.canonical ||
        (await this.fingerprint(proof.markers)) !== proof.fingerprint
      )
        return unknown
      const presence = await this.presence(fence.checkout.path)
      if (presence !== 'present' || (await this.fingerprint(proof.markers)) !== proof.fingerprint) return unknown
      return {
        path: proof.canonical,
        inputPath: use.inputPath,
        presence,
        resolved: true,
        checkout: { ...fence.checkout },
      }
    } catch {
      return unknown
    }
  }
  private fresh(at: number, ttl: number): boolean {
    const age = this.now() - at
    return age >= 0 && age < ttl
  }
  private put<T>(map: Map<string, T>, key: string, value: T) {
    if (!this.cacheSize) return
    map.delete(key)
    map.set(key, value)
    if (map.size > this.cacheSize) map.delete(map.keys().next().value!)
  }
  private markers(path: string): string[] {
    const api = pathApi(path),
      markers: string[] = []
    for (let depth = 0; depth < 64; depth++) {
      // A bare repository stops discovery too, despite having no .git entry.
      markers.push(api.join(path, '.git'), api.join(path, 'HEAD'), api.join(path, 'objects'), api.join(path, 'refs'))
      const parent = api.dirname(path)
      if (parent === path) break
      path = parent
    }
    return markers
  }
  private async inspect(use: PathUse): Promise<PathResolution> {
    let canonical: string
    try {
      canonical = await this.world.canonical(use.path)
    } catch {
      return { path: use.path, inputPath: use.inputPath, presence: 'unresolved', resolved: false }
    }
    const api = pathApi(canonical)
    let probe = canonical,
      presence: Presence = 'present'
    try {
      const removed = this.removed.get(canonical)
      // Do not slide removed cooldown on repeated reads; metadata identities still revalidate.
      if (
        removed &&
        this.fresh(removed.at, this.removedTtlMs) &&
        (removed.fingerprint === undefined || (await this.fingerprint(this.markers(canonical))) === removed.fingerprint)
      ) {
        presence = 'removed'
        probe = removed.probe
      } else {
        const info = await this.world.stat(probe)
        if (info === 'file') probe = api.dirname(probe)
        else if (!info) {
          presence = 'removed'
          for (let depth = 0; depth < 64; depth++) {
            const parent = api.dirname(probe)
            if (parent === probe) break
            probe = parent
            if ((await this.world.stat(probe)) === 'directory') break
          }
          this.put(this.removed, canonical, {
            at: this.now(),
            probe,
            fingerprint: await this.fingerprint(this.markers(canonical)),
          })
        } else this.removed.delete(canonical)
      }
      const baseMarkers = this.markers(probe)
      const prior = this.probes.get(probe)
      const markers = [...new Set([...baseMarkers, ...(prior?.markers ?? [])])]
      const fingerprint = await this.fingerprint(markers)
      const key = JSON.stringify([probe, fingerprint ?? null])
      let result: ProbeResult
      const pending = this.probeInflight.get(key)
      if (pending) result = await pending
      else if (
        prior &&
        this.fresh(prior.at, prior.checkout ? this.ttlMs : this.negativeTtlMs) &&
        (fingerprint === undefined || fingerprint === prior.fingerprint)
      )
        result = prior
      else {
        const reused = await this.reuseCheckout(probe, use.path, canonical)
        if (reused) {
          result = reused
          this.put(this.probes, probe, reused)
        } else {
          // Validation awaited metadata: another caller may have started this exact probe meanwhile.
          let task = this.probeInflight.get(key)
          if (!task) {
            task = this.probe(probe, markers, fingerprint)
              .then((value) => {
                this.put(this.probes, probe, value)
                return value
              })
              .finally(() => {
                this.probeInflight.delete(key)
              })
            this.probeInflight.set(key, task)
          }
          result = await task
        }
      }
      return {
        path: canonical,
        inputPath: use.inputPath,
        presence,
        resolved: result.resolved,
        ...(result.checkout ? { checkout: { ...result.checkout } } : {}),
      }
    } catch {
      return { path: canonical, inputPath: use.inputPath, presence: 'inaccessible', resolved: false }
    }
  }
  /**
   * Reuse a checkout only after proving this directory is still inside that working tree.
   * The observation's original timestamp survives reuse; reads never extend its TTL.
   */
  private async reuseCheckout(probe: string, inputPath: string, canonical: string): Promise<ProbeResult | undefined> {
    if (!this.world.version) return undefined
    const api = pathApi(probe)
    const nested: string[] = []
    let path = probe
    for (let depth = 0; depth < 64; depth++) {
      const known = this.checkoutProbes.get(path)
      if (known) {
        const prior = known.result
        if (!this.fresh(prior.at, this.ttlMs)) return undefined
        // Git metadata beneath .git (including submodule/worktree admin dirs) is not a worktree.
        if (
          known.gitDirs.some((dir) => {
            const relative = api.relative(dir, probe)
            return (
              relative === '' ||
              (!api.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + api.sep))
            )
          })
        )
          return undefined
        const bareMarkers = nested.flatMap((dir) => [
          api.join(dir, 'HEAD'),
          api.join(dir, 'objects'),
          api.join(dir, 'refs'),
        ])
        const nestedMarkers = nested.map((dir) => api.join(dir, '.git'))
        const nestedVersions = JSON.parse((await this.fingerprint([...nestedMarkers, ...bareMarkers]))!) as (
          | string
          | null
        )[]
        if (nestedVersions.slice(0, nested.length).some((version) => version !== null)) return undefined
        // A nested bare repository has no .git marker, but still stops Git's discovery walk.
        for (let index = 0; index < nested.length; index++) {
          if (nestedVersions.slice(nested.length + index * 3, nested.length + index * 3 + 3).every((v) => v !== null))
            return undefined
        }
        const expected = new Map<string, string | null>()
        const priorVersions = JSON.parse(prior.fingerprint!) as (string | null)[]
        prior.markers.forEach((marker, index) => expected.set(marker, priorVersions[index]!))
        const extraMarkers = [...nestedMarkers, ...bareMarkers]
        for (const [index, marker] of extraMarkers.entries()) {
          const version = nestedVersions[index]!
          // A new read cannot replace the version that originally certified this identity.
          if (expected.has(marker) && expected.get(marker) !== version) return undefined
          expected.set(marker, version)
        }
        const markers = [...expected.keys()]
        const fingerprint = JSON.stringify([...expected.values()])
        // Recheck both positive and absent markers: a checkout can change during these awaits.
        if ((await this.fingerprint(markers)) !== fingerprint) return undefined
        // The first discovery queries ran before all admin paths were known. Confirm the
        // binding once after that metadata snapshot; otherwise an in-place commondir/config
        // change between discovery and the snapshot could certify the old identity as new.
        known.verification ??= this.world
          .git(path, [
            'rev-parse',
            '--is-inside-work-tree',
            '--show-toplevel',
            '--path-format=absolute',
            '--git-common-dir',
            '--absolute-git-dir',
            '--show-superproject-working-tree',
          ])
          .then(
            (output) => output === known.identity,
            () => false,
          )
        if (!(await known.verification)) return undefined
        if ((await this.world.canonical(inputPath)) !== canonical)
          throw new Error('Git path changed during checkout validation')
        if ((await this.fingerprint(markers)) !== fingerprint || !this.fresh(prior.at, this.ttlMs)) return undefined
        return { ...prior, markers, fingerprint }
      }
      nested.push(path)
      const parent = api.dirname(path)
      if (parent === path) break
      path = parent
    }
    return undefined
  }
  private adminMarkers(commonPath: string, adminPath: string): string[] {
    return [
      commonPath,
      adminPath,
      pathApi(adminPath).join(adminPath, 'HEAD'),
      pathApi(adminPath).join(adminPath, 'commondir'),
      pathApi(adminPath).join(adminPath, 'config.worktree'),
      pathApi(commonPath).join(commonPath, 'config'),
    ]
  }
  private async probe(probe: string, markers: string[], fingerprint: string | undefined): Promise<ProbeResult> {
    const unknown = (): ProbeResult => ({ at: this.now(), resolved: false, markers, fingerprint })
    try {
      const inside = await this.world.git(probe, ['rev-parse', '--is-inside-work-tree'])
      if (inside !== 'true') return { ...unknown(), resolved: inside === 'false' }
      // One rev-parse invocation answers all four discovery questions. Every extra
      // invocation is another managed subprocess on the shared Host event loop. A
      // path may legally contain a newline, which would split the combined reply
      // into more than the expected 3-4 lines; fall back to one call per question.
      const discovery = await this.world.git(probe, [
        'rev-parse',
        '--show-toplevel',
        '--path-format=absolute',
        '--git-common-dir',
        '--absolute-git-dir',
        '--show-superproject-working-tree',
      ])
      const lines = discovery?.split('\n')
      const fields =
        lines && (lines.length === 3 || lines.length === 4)
          ? lines
          : [
              await this.world.git(probe, ['rev-parse', '--show-toplevel']),
              await this.world.git(probe, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
              await this.world.git(probe, ['rev-parse', '--absolute-git-dir']),
              await this.world.git(probe, ['rev-parse', '--show-superproject-working-tree']),
            ]
      const [root, common, gitDir, superproject = ''] = fields
      if (!root || !common || !gitDir) return unknown()
      const checkoutPath = await this.world.canonical(root),
        commonPath = await this.world.canonical(common),
        adminPath = await this.world.canonical(gitDir)
      const adminMarkers = this.adminMarkers(commonPath, adminPath)
      const fullMarkers = [...new Set([...markers, ...adminMarkers])]
      const fullFingerprint = await this.fingerprint(fullMarkers)
      const branch = await this.world.git(probe, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      const presence = await this.presence(checkoutPath)
      // A marker transition while commands are queued cannot certify one consistent identity.
      if (
        fingerprint !== undefined &&
        ((await this.fingerprint(markers)) !== fingerprint || (await this.fingerprint(fullMarkers)) !== fullFingerprint)
      )
        return unknown()
      const checkout: Checkout = {
        id: stableId('checkout', checkoutPath + '\0' + commonPath),
        repositoryId: stableId('repository', commonPath),
        path: checkoutPath,
        repo: pathApi(checkoutPath).basename(pathApi(checkoutPath).dirname(commonPath)),
        branch: branch || null,
        kind: superproject ? 'submodule' : commonPath === adminPath ? 'primary' : 'worktree',
        presence,
      }
      const result: ProbeResult = {
        at: this.now(),
        resolved: true,
        checkout,
        markers: fullMarkers,
        fingerprint: fullFingerprint,
      }
      // A real root marker is required: without it metadata cannot prove Git's discovery boundary.
      const rootMarker = fullMarkers.indexOf(pathApi(checkoutPath).join(checkoutPath, '.git'))
      if (
        presence === 'present' &&
        fullFingerprint !== undefined &&
        rootMarker >= 0 &&
        (JSON.parse(fullFingerprint) as (string | null)[])[rootMarker] !== null
      ) {
        // Keep root evidence separate from the caller's child-directory evidence. Carrying
        // child markers into later root observations would grow validation work across TTLs.
        const rootMarkers = [...new Set([...this.markers(checkoutPath), ...adminMarkers])]
        const versions = JSON.parse(fullFingerprint) as (string | null)[]
        const evidence = new Map(fullMarkers.map((marker, index) => [marker, versions[index]!] as const))
        // Very deep paths may not have observed all root ancestors within the discovery bound.
        if (rootMarkers.every((marker) => evidence.has(marker)))
          this.put(this.checkoutProbes, checkoutPath, {
            result: {
              ...result,
              markers: rootMarkers,
              fingerprint: JSON.stringify(rootMarkers.map((marker) => evidence.get(marker))),
            },
            gitDirs: [commonPath, adminPath],
            identity: ['true', checkoutPath, commonPath, adminPath, ...(superproject ? [superproject] : [])].join('\n'),
          })
      }
      return result
    } catch {
      return unknown()
    }
  }
  private async fingerprint(markers: string[]): Promise<string | undefined> {
    if (!this.world.version) return undefined
    return JSON.stringify(
      await Promise.all(
        markers.map(async (path) => {
          try {
            return await this.world.version!(path)
          } catch (error) {
            if ((error as { code?: string }).code === 'ENOTDIR') return null
            throw error
          }
        }),
      ),
    )
  }
  async refresh(checkout: Checkout): Promise<Checkout> {
    const presence = await this.presence(checkout.path)
    if (presence !== 'present') return { ...checkout, presence }
    const fresh = await this.resolveFresh({ path: checkout.path, inputPath: checkout.path, evidence: 'file-path' })
    return fresh.checkout?.id === checkout.id
      ? { ...fresh.checkout, presence }
      : { ...checkout, presence: 'unresolved' }
  }
  async presence(path: string): Promise<Presence> {
    try {
      return (await this.world.stat(path)) === 'directory' ? 'present' : 'removed'
    } catch {
      return 'inaccessible'
    }
  }
}
