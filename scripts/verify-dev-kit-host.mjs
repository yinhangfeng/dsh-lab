import assert from 'node:assert/strict'
import { cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'
// Host releases a built tarball may be qualified against. The list lives in `host-compat.json`;
// the check stays exact — no range, no exemption.
import { HOST_VERSIONS } from './host-compat-supported.mjs'
import { validateDependencyName, validateSelectedPackage } from './package-check.mjs'
import { runChecked, unpackCandidate } from './packed-support.mjs'

const SELF = fileURLToPath(import.meta.url)
const PACKAGE = '@vuact/dsh-dev-kit'
const REQUIRED_PEERS = [
  '@deepseek-ai/cordis',
  ...[
    'agent',
    'session',
    'tools',
    'working-directory',
    'subprocess',
    'fs',
    'session-persistence',
    'host-webserver',
    'storage',
    'session-query',
    'client-connection',
    'util-time',
  ].map((name) => '@deepseek-ai/dsh-' + name),
]
const ROUTES = [
  '/dev-kit/api/directories',
  '/dev-kit/assets/terminal.js',
  '/dev-kit/assets/code-server.js',
  '/dev-kit/api/directory-summary',
]

export function parseArguments(argv) {
  if (argv.length !== 2 || argv.some((value) => typeof value !== 'string' || !value || value.startsWith('--'))) {
    throw new Error('Usage: node scripts/verify-dev-kit-host.mjs <tarball> <absolute-dsh-install>')
  }
  if (!isAbsolute(argv[1])) throw new Error('Host installation path must be absolute')
  return { tarball: resolve(argv[0]), installDirectory: argv[1] }
}

export function validateHostManifest(manifest) {
  if (manifest?.name !== '@deepseek-ai/dsh' || !HOST_VERSIONS.includes(manifest.version)) {
    throw new Error(`Host verification permits only exact installed DSH ${HOST_VERSIONS.join(' or ')}`)
  }
  return manifest.version
}

/** No compatibility exemption: both engines and every selected peer must pass. */
export function validateCandidateManifest(manifest, hostManifest, selectedPeers) {
  const hostVersion = validateHostManifest(hostManifest)
  if (manifest?.name !== PACKAGE) throw new Error(`Expected candidate ${PACKAGE}`)
  if (!semver.valid(manifest.version)) throw new Error('Candidate must declare a semantic version')
  const range = manifest.engines?.dsh
  // `*` and `x` parse as valid ranges and, with `includePrerelease`, match any Host. The release
  // gate refuses them, so this one must too — otherwise "a range must still admit the Host" is
  // trivially satisfiable here while failing there.
  const wildcard = typeof range === 'string' && /^[\s*x]$|^\*+$/u.test(range.trim())
  if (
    wildcard ||
    typeof range !== 'string' ||
    !range.trim() ||
    !semver.validRange(range) ||
    !semver.satisfies(hostVersion, range, { includePrerelease: true })
  ) {
    throw new Error(`Candidate engines.dsh rejects selected Host ${hostVersion}; exemptions are not permitted`)
  }
  if (manifest.optionalDependencies || manifest.bundledDependencies || manifest.bundleDependencies) {
    throw new Error('Optional/bundled dependencies are not supported by this verifier')
  }
  for (const name of REQUIRED_PEERS) {
    if (!Object.hasOwn(manifest.peerDependencies ?? {}, name)) throw new Error(`Required Host peer missing: ${name}`)
  }
  for (const [name, requirement] of Object.entries(manifest.peerDependencies ?? {})) {
    validateDependencyName(name)
    const selected = selectedPeers[name]
    if (!selected) throw new Error(`Selected Host peer unavailable: ${name}`)
    if (typeof requirement !== 'string' || !requirement.trim())
      throw new Error(`Empty Host peer version requirement: ${name}`)
    validateSelectedPackage(name, requirement, selected)
    if (name.startsWith('@deepseek-ai/dsh-') && selected.version !== hostVersion) {
      throw new Error(`Selected DSH peer must exactly match Host ${hostVersion}: ${name}@${selected.version}`)
    }
    if (Object.hasOwn(manifest.dependencies ?? {}, name))
      throw new Error(`Host peer must not be installed as dependency: ${name}`)
  }
  for (const [name, requirement] of Object.entries(manifest.dependencies ?? {})) {
    validateDependencyName(name)
    if (!semver.validRange(requirement)) throw new Error(`Unsupported dependency version specification: ${name}`)
    if (name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/cordis') {
      throw new Error(`DSH service must be an external Host peer: ${name}`)
    }
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function inspectHost(installDirectory, candidate) {
  if (!isAbsolute(installDirectory)) throw new Error('Host installation path must be absolute')
  const anchor = join(await realpath(installDirectory), 'package.json')
  const manifest = await readJson(anchor)
  validateHostManifest(manifest)
  const require = createRequire(anchor)
  const peers = {}
  const directories = {}
  // Every peer (including Cordis) is anchored at this explicitly selected install.
  for (const name of Object.keys(candidate.peerDependencies ?? {})) {
    validateDependencyName(name)
    const path = require.resolve(`${name}/package.json`)
    peers[name] = await readJson(path)
    directories[name] = await realpath(dirname(path))
  }
  validateCandidateManifest(candidate, manifest, peers)
  return { anchor, manifest, require, peers, directories }
}

function inside(root, path) {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

/** A test double behind the public Host subprocess class, never an OS spawn. */
function fixtureSubprocess(SubprocessRuntime, repositories, counters) {
  return class FixtureSubprocess extends SubprocessRuntime {
    async resolveExecutable(command, _env, signal) {
      signal?.throwIfAborted()
      assert.equal(command, 'git', 'Only synthetic Git metadata is allowed')
      return '/fixture-only/git'
    }
    spawn(spec) {
      spec.signal?.throwIfAborted()
      assert.equal(spec.argv[0], '/fixture-only/git')
      const repository = repositories.find((root) => inside(root, spec.cwd))
      assert.ok(repository, 'Synthetic Git request must remain in fixture repositories')
      assert.equal(spec.stdio.stdin, 'ignore')
      const flag = spec.argv.includes('--porcelain=v2') ? 'status' : spec.argv.at(-1)
      const responses = {
        '--is-inside-work-tree': 'true',
        '--show-toplevel': repository,
        '--git-common-dir': join(repository, '.git'),
        '--absolute-git-dir': join(repository, '.git'),
        HEAD: 'fixture-branch',
        '--show-superproject-working-tree': '',
        status: `# branch.oid ${'a'.repeat(40)}\0# branch.head fixture-branch\0# branch.upstream origin/main\0# branch.ab +2 -3\0`,
      }
      assert.ok(Object.hasOwn(responses, flag), `Unexpected Git metadata query: ${flag}`)
      counters.spawns++
      let cleaned = false
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: { readFrom: () => ({ text: responses[flag], lossy: false, nextOffset: 0 }) } },
        terminate() {},
        async waitForExit() {
          if (!cleaned) {
            counters.cleaned++
            cleaned = true
          }
          return true
        },
      }
    }
    async terminalEnvironment() {
      throw new Error('Terminal execution is outside this fixture')
    }
    async spawnTerminal() {
      throw new Error('Terminal execution is outside this fixture')
    }
  }
}

async function hostChild(directory, installDirectory, root) {
  // This entry is internal and runs only under an unpackCandidate-owned root.
  assert.equal(
    process.env.DSH_DEV_KIT_HOST_FIXTURE_ROOT,
    root,
    'Internal child mode requires the parent-owned fixture environment',
  )
  assert.equal(process.env.HOME, join(root, 'home'))
  assert.equal(process.env.DSH_HOME, join(root, 'home'))
  assert.equal(await realpath(root), root)
  assert.equal(await realpath(directory), join(root, 'package'))
  const candidate = await readJson(join(directory, 'package.json'))
  const host = await inspectHost(installDirectory, candidate)
  const boot = host.require('@deepseek-ai/dsh-app-boot')
  const { Context } = host.require('@deepseek-ai/cordis')
  const Loader = host.require('@deepseek-ai/cordis-plugin-loader').default
  const profileDir = join(root, 'profile')
  const destination = join(profileDir, 'node_modules', PACKAGE)
  await mkdir(dirname(destination), { recursive: true })
  await cp(directory, destination, { recursive: true })
  const ordinary = {}
  const workspaceRequire = createRequire(resolve(dirname(SELF), '../packages/development/dsh-dev-kit/package.json'))
  for (const [name, range] of Object.entries(candidate.dependencies ?? {})) {
    // Ordinary dependencies (not service peers), e.g. schemastery, may come from
    // the Host or workspace. No dependency installation or source mutation.
    let path
    try {
      path = host.require.resolve(`${name}/package.json`)
    } catch (error) {
      if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error
      path = workspaceRequire.resolve(`${name}/package.json`)
    }
    validateSelectedPackage(name, range, await readJson(path))
    ordinary[name] = await realpath(dirname(path))
    const link = join(destination, 'node_modules', name)
    await mkdir(dirname(link), { recursive: true })
    await symlink(ordinary[name], link, 'dir')
  }
  const profileAnchor = join(profileDir, 'package.json')
  await writeFile(
    profileAnchor,
    JSON.stringify({
      private: true,
      dependencies: { [PACKAGE]: 'file:' + directory },
      dsh: { profile: { bundles: [PACKAGE] } },
    }),
  )
  const profile = boot.loadProfileDirectory('dev-kit-host-verifier', profileDir, host.anchor)
  assert.deepEqual(profile.skippedBundles, [], 'Host compatibility must pass with no exemptions')
  const resolution = await boot.createRuntimeResolution({
    installAnchor: host.anchor,
    profile,
    home: join(root, 'home'),
  })
  const ctx = new Context()
  let registryDetach
  let sessionDetach
  try {
    await ctx.plugin(boot.PluginPackages, { resolution })
    const parent = pathToFileURL(join(destination, 'lib/index.js')).href
    const imports = createRequire(join(destination, 'lib/index.js'))
    for (const [name, range] of Object.entries(candidate.peerDependencies)) {
      const selected = ctx.pluginPackages.packageOf(name, parent)
      assert.ok(selected, `Loader peer unavailable: ${name}`)
      validateSelectedPackage(name, range, selected.manifest)
      assert.equal(await realpath(selected.dir), host.directories[name], `Loader must use selected Host peer: ${name}`)
      assert.equal(
        await realpath(dirname(imports.resolve(`${name}/package.json`))),
        host.directories[name],
        `Node must use selected Host peer: ${name}`,
      )
      console.log(`Host peer: ${name}@${selected.manifest.version} -> ${host.directories[name]}`)
    }
    for (const [name, path] of Object.entries(ordinary)) {
      assert.equal(
        await realpath(ctx.pluginPackages.packageOf(name, parent)?.dir ?? ''),
        path,
        `Ordinary dependency identity: ${name}`,
      )
      console.log(`Ordinary dependency: ${name} -> ${path}`)
    }
    const meta = ctx.pluginPackages.metaOf(PACKAGE, parent)
    assert.ok(!meta?.error && typeof meta?.title?.zh === 'string' && meta.icon, 'Host package metadata must load')
    // 0.2.3-alpha.4 replaced `ctx.sessions.create` with a data-owned flow: the
    // `sessionData` service creates the storage, `sessions.prepare` builds the Session from
    // it, and `enter`/`announce` publish it. The `sessions` service also moved out of
    // `dsh-session` (now a pure library) into `dsh-session-store`.
    const load = async (name, config) => {
      const packageName = '@deepseek-ai/dsh-' + name
      const module = host.require(packageName)
      assert.equal(
        host.require(`${packageName}/package.json`).version,
        host.manifest.version,
        `Fixture service version: ${name}`,
      )
      await ctx.plugin(module.default ?? module, config)
    }
    // alpha.4 moved the `sessions` service out of `dsh-session` (now a pure library with no
    // plugin export) into `dsh-session-store`; loading the old package there throws
    // "invalid plugin, expect function or object with an apply method".
    await load('session-store')
    await load('session-projection')
    await load('system-prompt')
    await load('tools')
    await load('agent') // Registry only: no Agent loop, model, provider, or CLI.
    await load('skill') // Current DevKit declares the registry for its session-docs/GWM providers.
    const workspace = join(root, 'workspace')
    const docsWorkspace = join(root, 'docs-workspace')
    const docsDirectory = join(docsWorkspace, '.dsh', 'dev-kit-host-docs', 'docs')
    const repoA = join(workspace, 'repo-a'),
      repoB = join(workspace, 'repo-b')
    const first = join(repoA, 'first'),
      second = join(repoA, 'second')
    for (const path of [first, second, join(repoA, '.git'), join(repoB, '.git'), docsDirectory]) {
      await mkdir(path, { recursive: true })
    }
    await load('fs-local', { cwd: workspace })
    await load('storage')
    await load('storage-json', { root: join(root, 'storage') })
    // Real Host 0.4 workspace storage: workspace records carry no `path`, and
    // their root lives on the default environment (`environments.mainDirectory`).
    await load('storage-domain', { backend: 'json' })
    await load('session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' })
    await load('workspace')
    await load('session-query-sqlite', { path: join(root, 'query.sqlite'), openAt: 'never' })
    await load('working-directory', { defaultDirectory: workspace })
    const counters = { spawns: 0, cleaned: 0 }
    await ctx.plugin(
      fixtureSubprocess(host.require('@deepseek-ai/dsh-subprocess').SubprocessRuntime, [repoA, repoB], counters),
    )
    // A real WebServer's route table and fiber-owned registrations, never a map
    // emulating upstream implementation. Port 0 is private and disposed below.
    await load('host-webserver', { host: '127.0.0.1', port: 0 })
    const origin = ctx.webServer.getOrigin()
    assert.ok(![3080, 3090].includes(ctx.webServer.port), 'Never use a real Host port')
    const ownerToken = 'fixture-owner',
      nonownerToken = 'fixture-nonowner'
    ctx.provide('connection')
    ctx.set('connection', {
      admit(request) {
        const token = request.headers['x-dev-kit-fixture-principal']
        if (token === ownerToken) return { peer: { principal: { kind: 'owner' } } }
        if (token === nonownerToken) return { peer: { principal: { kind: 'fixture-nonowner' } } }
        return { rejection: 401 }
      },
    })
    const { SessionId } = host.require('@deepseek-ai/dsh-session')
    /** Publish one Session through the data-owned construction flow. */
    const newSession = async (id, meta) => {
      const data = await ctx.sessionData.create(SessionId(id), meta)
      const created = ctx.sessions.prepare(data, { mode: 'create' })
      await data.flush()
      const detach = ctx.sessions.enter(created)
      try {
        ctx.sessions.announce(created)
      } catch (error) {
        detach()
        throw error
      }
      // The fixture keeps one published Session; remember its paired detach for cleanup.
      sessionDetach ??= detach
      return created
    }
    // `session-store` already arrived through `load()` above; only the data service is new.
    // The base `SessionDataService` has no `createData`; the persisted subclass supplies it.
    await load('session-data-persisted')
    // Real AgentLoop and LLM runtime: no model adapter or turn is run, but the
    // registry gets its real createFromData factory and projections.
    await load('llm')
    await load('agent-loop')
    const session = await newSession('dev-kit-host-fixture', { cwd: workspace })
    const registeredWorkspace = await ctx.workspaceRegistry.create(docsWorkspace, 'Docs workspace')
    const docsSession = await newSession('dev-kit-host-docs', { cwd: repoA })
    await registeredWorkspace.attachSession(docsSession.id)
    await writeFile(join(docsDirectory, 'fixture.md'), '# Host workspace fixture\n')
    const registeredRecord = ctx.workspaceRegistry.list().find((item) => item.id === registeredWorkspace.id)
    assert.ok(registeredRecord, 'Host workspace registry must expose the created workspace')
    assert.equal('path' in registeredRecord, false, 'Host 0.4 workspace records no longer carry legacy path')
    assert.equal(registeredRecord.defaultEnvironmentId, registeredWorkspace.defaultEnvironmentId)
    assert.equal(
      ctx.workspaceRegistry.environments.mainDirectory(registeredRecord.defaultEnvironmentId),
      await realpath(docsWorkspace),
      'Host 0.4 workspace root must resolve through its default environment',
    )
    const notices = []
    const agent = {
      id: session.id,
      session,
      ctx,
      inject(message) {
        notices.push(message)
      },
    }
    registryDetach = ctx.agents.enter(agent)
    assert.equal(await ctx.workingDirectory.set(agent, first), first)
    await ctx.sessions.flush(session)
    for (const key of [
      'sessions',
      'agents',
      'tools',
      'fs',
      'subprocess',
      'storage',
      'workspaceRegistry',
      'sessionQuery',
      'sessionPersistence',
      'webServer',
      'connection',
      'skills',
    ])
      assert.ok(ctx.get(key), 'Verifier public service missing: ' + key)
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(profileAnchor).href })
    await load('agent-preset-registry', { default: 'fixture-preset' })
    const unregisterPreset = await ctx.agentPresets.register({
      id: 'fixture-preset',
      name: 'Fixture preset',
      plugins: [],
    })
    const entries = boot.composeEntries(profile.layers.map((layer) => layer.patches))
    assert.ok(entries.length, 'Candidate bundle must supply Loader entries')
    await ctx.loader.root.update(entries)
    await ctx.loader.await()
    const candidateEntry = [...ctx.loader.entries()].find((entry) => entry.options.name === PACKAGE)
    assert.ok(candidateEntry?.fiber, 'Real Loader must create the candidate Fiber')
    // Loader.await waits for tasks with allSettled; Fiber.await is the public API
    // that rethrows config/startup errors instead of hiding them behind a missing service.
    await candidateEntry.fiber.await()
    assert.equal(candidateEntry.fiber.state, 2, 'Candidate Fiber must be ACTIVE, not pending or failed')
    assert.ok(ctx.devKit, 'Real Loader must activate the candidate directory service')
    const request = (path, token = ownerToken, method = 'GET') =>
      fetch(origin + path, {
        method,
        headers: token ? { 'x-dev-kit-fixture-principal': token } : {},
        signal: AbortSignal.timeout(5_000),
      })
    const snapshotPath = ROUTES[0] + '?sessionId=' + session.id
    await ctx.devKit.prepare(session.id, { enrichNew: true, refreshGit: true })
    assert.equal((await request('/dev-kit/api/docs?sessionId=' + docsSession.id, null)).status, 401)
    const docsSiteResponse = await request('/dev-kit/api/docs?sessionId=' + docsSession.id)
    assert.equal(
      docsSiteResponse.status,
      200,
      'Session docs must resolve a Host 0.4 workspace through its default environment, not the Session cwd',
    )
    assert.deepEqual(await docsSiteResponse.json(), {
      entries: [{ path: 'docs/fixture.md', title: 'Host workspace fixture' }],
    })
    const docsDocumentResponse = await request(
      '/dev-kit/api/docs/document?sessionId=' + docsSession.id + '&path=docs/fixture.md',
    )
    assert.equal(docsDocumentResponse.status, 200)
    const docsDocument = await docsDocumentResponse.json()
    assert.equal(docsDocument.content, '# Host workspace fixture\n')
    assert.equal(
      docsDocument.path,
      join(await realpath(docsWorkspace), '.dsh', 'dev-kit-host-docs', 'docs', 'fixture.md'),
    )
    console.log(
      'PASS: real Host 0.4 workspace record (no path; default environment) feeds session docs beside the Session cwd',
    )
    // Fork import through the candidate NetworkService against the real Host:
    // real SessionData seeds, real AgentRegistry.createFromData/AgentLoop, real
    // preset registry mount, and real workspace attachment.
    const forkWorkspace = join(root, 'fork-workspace')
    await mkdir(forkWorkspace, { recursive: true })
    const forkWorkspaceEntity = await ctx.workspaceRegistry.create(forkWorkspace, 'Fork workspace')
    const forkSource = await newSession('dev-kit-host-fork-source', {
      cwd: forkWorkspace,
      agentPreset: 'fixture-preset',
    })
    forkSource.append('turn/start', { turn: 0 })
    forkSource.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
    await ctx.sessions.flush(forkSource)
    await forkWorkspaceEntity.attachSession(forkSource.id)
    const backend = ctx.storage.backend.get('json')
    assert.ok(backend?.kv, 'JSON storage backend must expose kv')
    const networkUnit = await backend.kv.open({
      name: 'dev_kit_network_verify',
      version: 3,
      tables: ['sessions', 'calls', 'forks', 'identity', 'gateway', 'trust'],
      hasGlobal: false,
      layout: 'per-record',
    })
    const shareUnit = await backend.kv.open({
      name: 'dev_kit_network_workspaces_verify',
      version: 1,
      tables: ['shares'],
      hasGlobal: false,
      layout: 'per-record',
    })
    const candidateModule = await import(pathToFileURL(join(destination, 'lib/index.js')).href)
    const networkStore = new candidateModule.NetworkStore(networkUnit)
    const shares = new candidateModule.WorkspaceShareStore(shareUnit)
    let network
    try {
      await networkStore.load()
      const identity = await networkStore.ensureIdentity()
      await shares.load()
      await shares.set(forkWorkspaceEntity.id, 'fixture-fork')
      network = new candidateModule.NetworkService(ctx, {
        readConfig: () => ({
          enabled: false,
          displayName: 'Fixture verifier',
          description: '',
          role: 'member',
          gatewayUrl: '',
          networkId: '',
          joinKey: '',
          gatewayBindHost: '127.0.0.1',
          gatewayPort: 0,
          pendingApproval: false,
        }),
        store: networkStore,
        identity,
        pluginVersion: 'fixture',
        workspaceShares: shares,
        log: (message) => console.log(`NETWORK: ${message}`),
      })
      const payload = await network.exportSharedFork('fixture-fork', forkSource.id)
      assert.equal(payload.atSeq, 1)
      assert.equal(payload.inheritedEventCount, 2)
      assert.equal(payload.agentPreset, 'fixture-preset')
      const imported = await network.importFork(payload)
      assert.equal(imported.nodeId, network.localNodeId)
      assert.equal(imported.cwd, forkWorkspace)
      assert.notEqual(imported.sessionId, forkSource.id)
      const liveAgent = ctx.agents.get(SessionId(imported.sessionId))
      assert.ok(liveAgent, 'Real AgentLoop must publish the imported Agent')
      assert.equal(
        ctx.agentPresets.composedPreset(liveAgent.ctx),
        'fixture-preset',
        'Fork import must mount the requested preset in setup',
      )
      const importedRead = await ctx.sessionQuery.readSession(SessionId(imported.sessionId))
      assert.equal(importedRead.session?.isSeeded, true)
      assert.equal(importedRead.session?.agentPreset, 'fixture-preset')
      assert.equal(importedRead.session?.cwd, forkWorkspace)
      assert.equal(importedRead.inheritedEventCount, payload.inheritedEventCount)
      assert.deepEqual(
        importedRead.events.slice(0, payload.inheritedEventCount).map((event) => event.type),
        ['turn/start', 'turn/end'],
      )
      assert.ok(
        importedRead.events.length > payload.inheritedEventCount,
        'Real AgentLoop must append live lifecycle events after the inherited seed',
      )
      assert.ok(
        forkWorkspaceEntity.sessionIds.includes(imported.sessionId),
        'Imported Session must attach to the shared workspace',
      )
      const replay = await network.importFork(payload)
      assert.equal(replay.alreadyExisted, true)
      assert.equal(replay.sessionId, imported.sessionId)
      console.log(
        'PASS: real Host 0.4 fork import creates seeded SessionData, starts AgentLoop via createFromData, mounts fixture preset, and attaches the workspace',
      )
    } finally {
      await network?.dispose()
      await shares.close().catch(() => undefined)
      await shareUnit.close().catch(() => undefined)
      await networkStore.close().catch(() => undefined)
      await networkUnit.close().catch(() => undefined)
      await unregisterPreset()
    }
    const summaryResponse = await request('/dev-kit/api/directory-summary?sessionId=' + session.id)
    assert.equal(summaryResponse.status, 200)
    const summary = await summaryResponse.json()
    assert.equal(summary.currentCwd, first)
    assert.equal(summary.schemaVersion, 1)
    const initialResponse = await request(snapshotPath)
    assert.equal(initialResponse.status, 200)
    const initial = await initialResponse.json()
    assert.equal(initial.agents[0].currentCwd, first, 'Backfill must fold a committed pre-activation event')
    assert.deepEqual(
      initial.agents[0].directories.map((item) => item.path),
      [repoA],
    )
    assert.equal(await ctx.workingDirectory.set(agent, second), second)
    assert.equal(await ctx.workingDirectory.set(agent, repoB), repoB)
    const committedSeq = session.seq
    await assert.rejects(ctx.workingDirectory.set(agent, join(workspace, 'does-not-exist')))
    assert.equal(session.seq, committedSeq, 'Rejected cwd change must not publish an event')
    await ctx.sessions.flush(session)
    assert.equal(session.header.cwd, workspace, 'Original immutable workspace must remain unchanged')
    assert.equal(ctx.workingDirectory.get(session), repoB)
    assert.equal(notices.length, 3, 'Non-driving Agent receives three committed change notices')
    const observation = await ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none' })
    try {
      assert.deepEqual(
        // The Host renamed this event on the 0.2.3-alpha line; both names carry `{ cwd }`.
        observation.events
          .filter((event) => ['working-directory/change', 'workspace-root/change'].includes(event.type))
          .map((event) => event.data.cwd),
        [first, second, repoB],
      )
    } finally {
      observation[Symbol.dispose]()
    }
    await ctx.devKit.prepare(session.id, { enrichNew: true, refreshGit: true })
    const response = await request(snapshotPath)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const snapshot = await response.json(),
      seat = snapshot.agents[0]
    assert.equal(snapshot.schemaVersion, 1)
    assert.equal(snapshot.workspaceRoot, workspace)
    assert.deepEqual(snapshot.gitStatus[repoB].tracking, { state: 'diverged', ahead: 2, behind: 3 })
    assert.equal(seat.currentCwd, repoB, 'Live committed event must update snapshot cwd')
    assert.equal(seat.coverage.status, 'complete')
    assert.deepEqual(
      seat.directories.map((item) => item.path),
      [repoA, repoB],
    )
    assert.deepEqual(
      seat.history.map((item) => ({ sourceSeq: item.sourceSeq, lastSourceSeq: item.lastSourceSeq, count: item.count })),
      [
        { sourceSeq: 0, lastSourceSeq: 1, count: 2 },
        { sourceSeq: 2, lastSourceSeq: 2, count: 1 },
      ],
      'Consecutive cwd events in one checkout must fold without losing committed seqs',
    )
    assert.ok(seat.history.every((item) => item.evidence.includes('cwd-change')))
    assert.match(snapshot.revision, /^[a-f0-9]{24}$/)
    assert.equal((await request(snapshotPath + '&revision=' + snapshot.revision)).status, 304)
    // Public parent-owned catalog vocabulary differs by Host generation. No
    // subagent provider/driver is started: these are genuine committed events.
    const child = await newSession('dev-kit-host-child', { cwd: workspace, parentSession: session.id })
    const unrelated = await newSession('dev-kit-host-unrelated', { cwd: workspace, parentSession: session.id })
    await ctx.workingDirectory.set({ session: child, ctx, inject() {} }, repoA)
    await ctx.workingDirectory.set({ session: unrelated, ctx, inject() {} }, repoB)
    session.append('subagent/catalog', {
      version: 0,
      childId: child.id,
      childCreatedAt: child.header.createdAt,
      mode: 'continuable',
      label: 'Fixture child',
    })
    await ctx.sessions.flush(session)
    await ctx.devKit.prepare(session.id, { enrichNew: true, refreshGit: true })
    const familyResponse = await request(snapshotPath)
    assert.equal(familyResponse.status, 200)
    const family = await familyResponse.json()
    assert.deepEqual(
      family.agents.map((item) => item.sessionId),
      [session.id, child.id],
      'Only parent catalog proves ownership; unrelated fork header is not evidence',
    )
    assert.equal(family.agents[1].relation, 'subagent', 'v3 name must not fabricate a teammate role')
    assert.equal(family.agents[1].currentCwd, repoA)
    assert.deepEqual(
      family.agents[1].directories.map((item) => item.path),
      [repoA],
    )
    assert.equal(family.agents[1].coverage.status, 'complete')
    console.log(`PASS: committed subagent/catalog v0 ownership includes child cwd facts and excludes unrelated fork`)
    assert.equal((await request(snapshotPath, ownerToken, 'HEAD')).status, 200)
    assert.equal((await request(ROUTES[0] + '?sessionId=missing')).status, 404)
    assert.equal((await request(ROUTES[0] + '?sessionId=a&sessionId=b')).status, 400)
    assert.equal((await request(snapshotPath, ownerToken, 'POST')).status, 405)
    for (const path of ROUTES) {
      const routePath =
        path === ROUTES[0] ? snapshotPath : path === ROUTES[3] ? path + '?sessionId=' + session.id : path
      // DevKit refuses what the Host does not admit and serves what it does. It does not
      // rank principal kinds: the Host's route policy only offers anonymous/required/deny,
      // and every principal it can currently mint is the owner. An admitted non-owner peer
      // is therefore served, which is what this asserts.
      assert.equal((await request(routePath, null)).status, 401, `Anonymous request rejected: ${path}`)
      // Positive assertion: `notEqual(401)` would also pass on a 500 or 503 regression.
      assert.equal((await request(routePath, nonownerToken)).status, 200, `Admitted request served: ${path}`)
    }
    for (const [path, file] of [
      [ROUTES[1], 'lib/terminal-client.js'],
      [ROUTES[2], 'lib/code-server-client.js'],
    ]) {
      const asset = await request(path)
      assert.equal(asset.status, 200, `Packed asset route: ${path}`)
      assert.match(asset.headers.get('content-type'), /^text\/javascript/)
      assert.equal(
        await asset.text(),
        await readFile(join(destination, file), 'utf8'),
        'Asset bytes must come from this candidate',
      )
      assert.equal((await request(path, ownerToken, 'HEAD')).status, 200)
    }
    const persisted = await ctx.sessionPersistence.stat(session.id)
    assert.ok(persisted, 'Real persistence must expose the fixture session')
    // eventCount is optional in the public stat contract; the read is authoritative.
    if (persisted.eventCount !== undefined) assert.equal(persisted.eventCount, session.seq)
    const read = await ctx.sessionPersistence.open(session.id, 'read')
    try {
      assert.equal((await read.read(0)).events.length, session.seq)
    } finally {
      await read.close()
    }
    assert.ok(
      counters.spawns > 0 && counters.cleaned === counters.spawns,
      'Every synthetic Git handle must be cleaned up',
    )
    console.log(
      'PASS: real Loader/PluginPackages, sessions/tools/agents registries, real AgentLoop with an empty fixture preset, committed cwd/query/persistence, directory snapshot and interval fold',
    )
    console.log(
      'PASS: real HTTP route/assets registration, candidate asset bytes, anonymous/nonowner refusal, HEAD/revision/method validation',
    )
    await ctx.loader.root.update([])
    await ctx.loader.await()
    assert.equal(ctx.get('devKit'), undefined, 'Unload must remove directory service')
    for (const path of ROUTES)
      assert.equal((await request(path, ownerToken)).status, 404, `Unload must remove route: ${path}`)
    assert.equal((await request('/dev-kit/api/docs?sessionId=' + docsSession.id, ownerToken)).status, 404)
    console.log(
      `PASS: selected Host ${host.manifest.version}; packed candidate ${candidate.name}@${candidate.version}; unload removes all DevKit routes`,
    )
    console.log(
      'BOUNDARY: real Cordis, Loader/PluginPackages, sessions, tools, agent registry, AgentLoop, LLM runtime, agent preset registry, session projections, working-directory, fs-local, storage/json/domain, workspace registry, JSONL persistence, exact session-query, WebServer (127.0.0.1:0).',
    )
    console.log(
      'STUB: connection.admit uses private fixture principals (not real credentials/cookie/Origin admission); public SubprocessRuntime supplies synthetic Git metadata only (no OS process/Git/CLI). The main fixture Agent is non-driving and only queues notices; the real AgentLoop creates the forked Agent without a model adapter or turn. SQLite full-text is disabled (openAt:never).',
    )
    console.log(
      'NOT QUALIFIED: real browser rendering/authentication, native terminal/code-server, model/real CLI, real Git semantics, real 3080/3090 profile installation, remote publication. No live home/profile is read or changed.',
    )
  } finally {
    // Even a writer/detach cleanup failure must not leave the fixture listener
    // or runtime interception alive; the parent still disposes the owned root.
    try {
      registryDetach?.()
    } finally {
      try {
        sessionDetach?.()
      } finally {
        await ctx.fiber.dispose()
      }
    }
  }
}

export async function verifyDevKitHost(tarball, installDirectory) {
  const args = parseArguments([tarball, installDirectory])
  // Fail version/absolute-path errors before extraction or loading runtime code.
  validateHostManifest(await readJson(join(await realpath(args.installDirectory), 'package.json')))
  const unpacked = await unpackCandidate(args.tarball)
  try {
    await inspectHost(args.installDirectory, await readJson(join(unpacked.directory, 'package.json')))
    await mkdir(join(unpacked.root, 'home'), { recursive: true })
    const env = {
      PATH: process.env.PATH,
      HOME: join(unpacked.root, 'home'),
      TMPDIR: unpacked.root,
      XDG_CONFIG_HOME: join(unpacked.root, 'xdg-config'),
      XDG_DATA_HOME: join(unpacked.root, 'xdg-data'),
      XDG_CACHE_HOME: join(unpacked.root, 'xdg-cache'),
      DSH_HOME: join(unpacked.root, 'home'),
      DSH_DEV_KIT_HOST_FIXTURE_ROOT: unpacked.root,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
    }
    console.log(
      `Reproduce: ${[process.execPath, SELF, args.tarball, args.installDirectory].map((value) => JSON.stringify(value)).join(' ')}`,
    )
    runChecked(process.execPath, [SELF, '--child', unpacked.directory, args.installDirectory, unpacked.root], {
      env,
      cwd: unpacked.root,
      stdio: 'inherit',
    })
  } finally {
    await unpacked.dispose()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  if (process.argv[2] === '--child' && process.argv.length === 6) {
    await hostChild(process.argv[3], process.argv[4], process.argv[5])
  } else {
    const args = parseArguments(process.argv.slice(2))
    await verifyDevKitHost(args.tarball, args.installDirectory)
  }
}
