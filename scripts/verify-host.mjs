import { cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'
import { checkPackage, validateSelectedPackage } from './package-check.mjs'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { runChecked, unpackCandidate } from './packed-support.mjs'

/** Where each verifiable bundle lives in this repository. */
const SOURCE_SUBDIRECTORY = {
  '@vuact/dsh-subagent-doubao': 'subagent/subagent-doubao',
  '@vuact/dsh-subagent-genius': 'subagent/subagent-genius',
}

/** Use the installed DSH's real resolution and Loader, never the current live profile. */
async function hostChild(directory, installDirectory, root, linked) {
  const anchor = join(installDirectory, 'package.json')
  const hostManifest = JSON.parse(await readFile(anchor, 'utf8'))
  if (hostManifest.name !== '@deepseek-ai/dsh')
    throw new Error('Host verification requires an installed @deepseek-ai/dsh')
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  // The candidate owns the compatibility range, so this verifier runs against every
  // Host that range admits instead of one hard-coded release.
  if (!semver.satisfies(hostManifest.version, manifest.engines.dsh, { includePrerelease: true })) {
    throw new Error(
      `Host verification requires a DSH release inside ${manifest.engines.dsh}; installed ${hostManifest.version}`,
    )
  }
  const hostRequire = createRequire(anchor)
  const boot = hostRequire('@deepseek-ai/dsh-app-boot')
  const { Context } = hostRequire('@deepseek-ai/cordis')
  const Loader = hostRequire('@deepseek-ai/cordis-plugin-loader').default
  const packageName = manifest.name
  const profileDir = join(root, linked ? 'linked-profile' : 'packed-profile')
  const destination = join(profileDir, 'node_modules', packageName)
  await mkdir(dirname(destination), { recursive: true })
  if (linked) await symlink(directory, destination, 'dir')
  else await cp(directory, destination, { recursive: true })
  // Link declared runtime dependencies from the qualified development tree, the way a
  // real install resolves them; without this an activation import fails and the rows
  // would silently stay inactive.
  // The extracted artifact carries no dependency tree, so resolve the qualified
  // development copy of the same package instead of the staged directory.
  const sourceDir = resolve(
    fileURLToPath(import.meta.url),
    '../../packages',
    SOURCE_SUBDIRECTORY[packageName] ?? 'subagent/subagent-doubao',
  )
  const sourceRequire = createRequire(join(sourceDir, 'package.json'))
  const modules = join(destination, 'node_modules')
  // Peers must resolve from the installed host; only ordinary dependencies are linked.
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const target = await realpath(dirname(sourceRequire.resolve(`${name}/package.json`)))
    const link = join(modules, name)
    await mkdir(dirname(link), { recursive: true })
    // A linked candidate already exposes its own node_modules through the symlink;
    // creating the same link twice is a no-op, not a failure.
    try {
      await symlink(target, link, 'dir')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [packageName]: 'file:' + directory },
      dsh: { profile: { bundles: [packageName] } },
    }),
  )
  const profile = boot.loadProfileDirectory('dsh-audit', profileDir, anchor)
  if (profile.skippedBundles.length) throw new Error('Host refused candidate bundle')
  const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: join(root, 'home') })
  const ctx = new Context()
  try {
    await ctx.plugin(boot.PluginPackages, { resolution })
    const parent = pathToFileURL(join(await realpath(destination), 'lib/index.js')).href
    for (const name of Object.keys(manifest.peerDependencies)) {
      const actual = ctx.pluginPackages.packageOf(name, parent)?.dir
      const expected = dirname(hostRequire.resolve(`${name}/package.json`))
      if (!actual || (await realpath(actual)) !== (await realpath(expected)))
        throw new Error(
          `Host peer identity mismatch: ${name}; actual=${actual}; expected=${expected}; linkedRoots=${JSON.stringify(resolution.linkedRoots)}`,
        )
    }
    for (const [name, range] of Object.entries({ ...manifest.peerDependencies, ...manifest.dependencies })) {
      const selected = ctx.pluginPackages.packageOf(name, parent)
      if (!selected) throw new Error(`Host dependency unavailable: ${name}`)
      validateSelectedPackage(name, range, selected.manifest)
    }
    const meta = ctx.pluginPackages.metaOf(packageName, parent)
    if (meta?.error || typeof meta?.title?.zh !== 'string' || !meta.icon)
      throw new Error('Host metadata resource validation failed')
    // Use real DSH registries for registration. No model/native task is driven here.
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-session').default)
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-session-projection').default)
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-system-prompt').default)
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-tools').default)
    ctx.provide('workingDirectory')
    ctx.set('workingDirectory', { get: (session) => session.header.cwd ?? root, ensure: async () => root })
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-subagent').default)
    // Explicit fake native seam: exercise the packed provider and real completion manager
    // without starting a real CLI or model. Streams and owned cleanup are observable.
    let cleaned = false
    ctx.provide('subprocess')
    ctx.set('subprocess', {
      resolveExecutable: async () => '/fake/cli',
      spawn() {
        const stdout = new PassThrough(),
          stderr = new PassThrough()
        const terminal = Promise.withResolvers()
        queueMicrotask(() => {
          if (packageName === '@vuact/dsh-subagent-genius') {
            // The documented genius one-shot contract: one JSON object on stdout.
            stderr.end('')
            stdout.end(
              JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'GENIUS_HOST_FIXTURE_OK',
                stop_reason: 'end_turn',
                session_id: 'host-fixture',
                permission_denials: [],
              }) + '\n',
            )
          } else {
            stderr.end('{"type":"session","session_id":"host-fixture"}\n')
            stdout.end('DSH_HOST_FIXTURE_OK\n')
          }
          terminal.resolve({ exitCode: 0, signal: null })
        })
        return {
          stdout,
          stderr,
          stdin: undefined,
          control: undefined,
          collected: {},
          done: terminal.promise,
          terminate() {},
          async waitForExit() {
            cleaned = true
            return true
          },
        }
      },
    })
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-agent').default)
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(profileDir, 'package.json')).href })
    const entries = boot.composeEntries(profile.layers.map((layer) => layer.patches))
    await ctx.loader.root.update(entries)
    await ctx.loader.await()

    if (packageName === '@vuact/dsh-subagent-doubao') {
      if (!ctx.subagents.getProvider('doubao') || !ctx.tools.get('subagent_doubao'))
        throw new Error('Host Loader provider/tool registration failed')
      const before = ctx.tools.get('subagent_doubao')
      const session = ctx.sessions.create(randomUUID(), { meta: { cwd: root } })
      const delivered = Promise.withResolvers()
      const parentAgent = {
        id: session.id,
        session,
        ctx,
        options: {},
        status: 'idle',
        model: { selection: { provider: 'fixture', model: 'fixture' } },
        inbox: { nextStep: [], nextTurn: [] },
        followup(message) {
          delivered.resolve(message)
        },
        steer(message) {
          delivered.resolve(message)
        },
        whenIdle: async () => {},
        cancel() {},
      }
      const detach = ctx.agents.enter(parentAgent)
      try {
        const receipt = await before.execute(
          { description: 'Audit parent delivery', prompt: 'Fixed fake task', cwd: root },
          { agent: parentAgent, signal: AbortSignal.timeout(5_000) },
        )
        // rc.1 identified the activation by child id; rc.5 returns the model-facing name.
        const identified = typeof receipt?.name === 'string' || typeof receipt?.subagentId === 'string'
        if (receipt?.kind !== 'activation' || !identified)
          throw new Error('Host tool did not return activation receipt')
        const notice = await Promise.race([
          delivered.promise,
          new Promise((_, reject) => {
            const timeout = setTimeout(() => reject(new Error('Host completion notice timeout')), 5_000)
            delivered.promise.finally(() => clearTimeout(timeout)).catch(() => {})
          }),
        ])
        if (
          !cleaned ||
          !notice.content.some((block) => block.type === 'text' && block.text.includes('DSH_HOST_FIXTURE_OK'))
        )
          throw new Error('Host completion did not follow cleanup with final text')
        console.log(
          'Packed/linked provider -> official tool -> real activation manager -> parent notice (fake CLI, non-driving parent): PASS',
        )
      } finally {
        detach()
      }
      // The same bundle also ships the read-only external-task projection.
      if (!ctx.sessionProjections.summaryKeys().has('externalTaskStatus'))
        throw new Error('Host Loader did not register the external task projection')
      const statusSession = ctx.sessions.create(randomUUID(), { meta: { cwd: root } })
      statusSession.append('subagent/catalog', {
        version: 2,
        childId: 'host-child',
        childCreatedAt: Date.now() + 1_000,
        mode: 'external',
        label: '宿主验收任务',
      })
      const statusView = ctx.sessionProjections.snapshot(statusSession, ctx.sessionProjections.summaryKeys()).values
        .externalTaskStatus
      if (statusView?.entries?.[0]?.status !== 'running')
        throw new Error('Host projection did not report a live external run')
      console.log('Same bundle -> real projection registry -> live external run view: PASS')
      await ctx.loader.root.update([])
      await ctx.loader.await()
      if (ctx.subagents.getProvider('doubao') || ctx.tools.get('subagent_doubao'))
        throw new Error('Host unload left provider/tool registrations')
      if (!before.description.includes('does not accept follow-up'))
        throw new Error('External tool incorrectly advertises continuation')
    } else if (packageName === '@vuact/dsh-subagent-genius') {
      if (!ctx.subagents.getProvider('genius') || !ctx.tools.get('subagent_genius'))
        throw new Error('Host Loader provider/tool registration failed')
      const tool = ctx.tools.get('subagent_genius')
      // An external one-shot backend must advertise no continuation to the model.
      if (tool.description.includes('accepts follow-up'))
        throw new Error('External tool incorrectly advertises continuation')
      // The provider must be registered with no parent-enforced start capabilities.
      const provider = ctx.subagents.getProvider('genius')
      if (provider.inheritsParentContext !== false) throw new Error('Provider must not claim inherited parent context')
      for (const capability of ['agentOptions', 'agentPreset', 'outputSchema', 'depthLimit']) {
        if (provider.capabilities?.[capability] !== false) throw new Error(`Provider must not advertise ${capability}`)
      }
      // Drive the real activation manager through the official tool with the fake CLI seam,
      // proving the completion notice follows owned cleanup and carries the final text.
      const session = ctx.sessions.create(randomUUID(), { meta: { cwd: root } })
      const delivered = Promise.withResolvers()
      const parentAgent = {
        id: session.id,
        session,
        ctx,
        options: {},
        status: 'idle',
        model: { selection: { provider: 'fixture', model: 'fixture' } },
        inbox: { nextStep: [], nextTurn: [] },
        followup(message) {
          delivered.resolve(message)
        },
        steer(message) {
          delivered.resolve(message)
        },
        whenIdle: async () => {},
        cancel() {},
      }
      const detach = ctx.agents.enter(parentAgent)
      try {
        const receipt = await tool.execute(
          { description: 'Audit parent delivery', prompt: 'Fixed fake task', cwd: root },
          { agent: parentAgent, signal: AbortSignal.timeout(5_000) },
        )
        // rc.1 identified the activation by child id; rc.5 returns the model-facing name.
        const identified = typeof receipt?.name === 'string' || typeof receipt?.subagentId === 'string'
        if (receipt?.kind !== 'activation' || !identified)
          throw new Error('Host tool did not return activation receipt')
        const notice = await Promise.race([
          delivered.promise,
          new Promise((_, reject) => {
            const timeout = setTimeout(() => reject(new Error('Host completion notice timeout')), 5_000)
            delivered.promise.finally(() => clearTimeout(timeout)).catch(() => {})
          }),
        ])
        if (!cleaned) throw new Error('Host completion did not follow owned cleanup')
        if (!notice.content.some((block) => block.type === 'text' && block.text.includes('GENIUS_HOST_FIXTURE_OK'))) {
          throw new Error('Host completion notice did not carry the final text')
        }
        console.log(
          'Packed/linked genius provider -> official tool -> real activation manager -> parent notice (fake CLI, non-driving parent): PASS',
        )
      } finally {
        detach()
      }
      await ctx.loader.root.update([])
      await ctx.loader.await()
      if (ctx.subagents.getProvider('genius') || ctx.tools.get('subagent_genius'))
        throw new Error('Host unload left provider/tool registrations')
    } else {
      throw new Error(`No host checks for package: ${packageName}`)
    }
    console.log(
      `Installed DSH ${hostManifest.version} resolution + Loader + registries (${linked ? 'linked directory' : 'packed install layout'}): PASS`,
    )
    console.log('Real CLI + model-driven parent end-to-end and rendered UI: NOT QUALIFIED by this fake-task host audit')
  } finally {
    await ctx.fiber.dispose()
  }
}

export async function verifyHost(tarball, installDirectory, linkedDirectory) {
  if (!isAbsolute(installDirectory)) throw new Error('Host installation path must be absolute')
  const unpacked = await unpackCandidate(tarball)
  try {
    await checkPackage(unpacked.directory)
    for (const [directory, mode] of [
      [unpacked.directory, 'packed'],
      ...(linkedDirectory ? [[await realpath(linkedDirectory), 'linked']] : []),
    ]) {
      await checkPackage(directory)
      runChecked(
        process.execPath,
        [fileURLToPath(import.meta.url), '--child', directory, installDirectory, unpacked.root, mode],
        { stdio: 'inherit' },
      )
    }
  } finally {
    await unpacked.dispose()
  }
}

if (process.argv[2] === '--child') {
  await hostChild(process.argv[3], process.argv[4], process.argv[5], process.argv[6] === 'linked')
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || !process.argv[3])
    throw new Error('Usage: verify-host <tarball> <absolute-dsh-installation> [linked-package-directory]')
  await verifyHost(process.argv[2], process.argv[3], process.argv[4])
}
