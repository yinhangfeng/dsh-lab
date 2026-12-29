#!/usr/bin/env node
/** Isolated 3090 Host management. Importing this module never starts a Host. */
import { spawn, spawnSync } from 'node:child_process'
import {
  constants,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
} from 'node:fs'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireLock, describeLock, lockPath, readLock, refreshLock, releaseLock } from './preview-lock.mjs'
import { admittedBy, isDshDependency } from './host-compat-watch.mjs'

const require = createRequire(import.meta.url)
const { satisfies, valid, validRange } = require('semver')
const REPO = resolve(import.meta.dirname, '..')
const DEFAULT_INSTALL = '/tmp/dsh-lab-npm-runtime'

/** Accept an npm prefix, the installed package directory, or its lib/bin.js. */
export function resolveRuntime(env = {}, cwd = REPO) {
  if (env.DSH_SOURCE !== undefined) {
    if (!env.DSH_SOURCE.trim()) throw new Error('DSH_SOURCE must be a nonempty explicit source checkout')
    const root = resolve(cwd, env.DSH_SOURCE)
    return {
      mode: 'source',
      root,
      allowedCwds: [root],
      bin: join(root, 'apps/cli/lib/bin.js'),
      manifest: join(root, 'apps/cli/package.json'),
    }
  }
  const install = resolve(cwd, env.DSH_INSTALL ?? DEFAULT_INSTALL)
  const root = install.endsWith('/lib/bin.js')
    ? dirname(dirname(install))
    : install.endsWith('/@deepseek-ai/dsh')
      ? install
      : join(install, 'node_modules/@deepseek-ai/dsh')
  const prefix = root.endsWith('/node_modules/@deepseek-ai/dsh')
    ? root.slice(0, -'/node_modules/@deepseek-ai/dsh'.length)
    : undefined
  return {
    mode: 'install',
    root,
    allowedCwds: prefix ? [root, prefix] : [root],
    bin: join(root, 'lib/bin.js'),
    manifest: join(root, 'package.json'),
  }
}

export function resolvePublicUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('invalid test public URL')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[?#\\\s]/.test(value) ||
    url.port === '3080'
  )
    throw new Error('test public URL must be HTTP(S), credential/query/fragment-free and not live 3080')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function resolveConfig(env = {}, cwd = REPO) {
  const profile = env.DSH_TEST_PROFILE ?? 'preview'
  const port = env.DSH_TEST_PORT ?? '3090'
  const host = env.DSH_TEST_HOST ?? '127.0.0.1'
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(profile)) throw new Error('unsafe test profile name')
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || Number(port) === 3080)
    throw new Error('invalid test port; live 3080 is never permitted')
  if (!isIP(host) || host === '0.0.0.0' || host === '::') throw new Error('test Host must bind one explicit IP address')
  const publicUrl = resolvePublicUrl(env.DSH_TEST_PUBLIC_URL ?? 'http://127.0.0.1:3090/')
  const suppliedCert = env.DSH_TEST_TLS_CERT !== undefined
  const suppliedKey = env.DSH_TEST_TLS_KEY !== undefined
  if (suppliedCert !== suppliedKey || (suppliedCert && (!env.DSH_TEST_TLS_CERT || !env.DSH_TEST_TLS_KEY)))
    throw new Error('DSH_TEST_TLS_CERT and DSH_TEST_TLS_KEY must be supplied together as nonempty paths')
  const tls = suppliedCert || publicUrl.startsWith('https:')
  if (tls && publicUrl.startsWith('http:')) throw new Error('TLS certificate paths require an HTTPS public URL')
  // 公开仓不内置任何证书路径：HTTPS 且未提供证书时保持 undefined，由启动阶段报错。
  const tlsCert = tls && suppliedCert ? resolve(cwd, env.DSH_TEST_TLS_CERT) : undefined
  const tlsKey = tls && suppliedKey ? resolve(cwd, env.DSH_TEST_TLS_KEY) : undefined
  return {
    runtime: resolveRuntime(env, cwd),
    home: resolve(cwd, env.DSH_TEST_HOME ?? join(homedir(), '.dsh-preview')),
    profile,
    version: env.DSH_TEST_VERSION?.trim() || undefined,
    port: String(Number(port)),
    host,
    publicUrl,
    tlsCert,
    tlsKey,
    log: `/tmp/dsh-${profile}-${Number(port)}.log`,
  }
}

/** Native, bounded public CLI arguments; grants trust only to exact authorities. */
export function hostStartArgs(config) {
  const authorities = [...new Set([new URL(config.publicUrl).host, `localhost:${config.port}`])]
  return [
    config.runtime.bin,
    '--profile',
    config.profile,
    '--host',
    config.host,
    '--port',
    config.port,
    '--no-open',
    '--public-url',
    config.publicUrl,
    ...authorities.flatMap((authority) => ['--trusted-host', authority]),
    ...(config.tlsCert ? ['--tls-cert', config.tlsCert, '--tls-key', config.tlsKey] : []),
  ]
}

/** The user unit a service-managed preview instance runs under. */
export function unitName(port) {
  return `dsh-test-${port}.service`
}

/** Whether this session has a user manager that can own the instance. */
function userManagerAvailable() {
  const probe = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' })
  return probe.status === 0
}

/**
 * What the user manager knows about this instance's unit.
 *
 * A persistent unit file may already manage the port; a transient unit this helper
 * created earlier stays loaded after it stops, so both cases restart in place.
 */
function inspectUnit(port) {
  const unit = unitName(port)
  const shown = spawnSync('systemctl', ['--user', 'show', unit, '--property=LoadState', '--property=ActiveState'], {
    encoding: 'utf8',
  })
  if (shown.status !== 0) return { unit, known: false, active: false }
  const load = /LoadState=(\S+)/u.exec(shown.stdout)?.[1]
  const active = /ActiveState=(\S+)/u.exec(shown.stdout)?.[1]
  return { unit, known: load !== undefined && load !== 'not-found', active: active === 'active' }
}

/**
 * How a start should own the Host.
 *
 * A plain detached child inherits the caller's cgroup, so starting the instance from an
 * Agent session lands it inside that Agent's service; Dev Kit then reads that service as
 * the instance's own and restarts the wrong unit. Its own user unit keeps the instance
 * restartable by the user who owns it, and only a session without a user manager falls
 * back to a child process.
 */
export function launchPlan(unit, userManager) {
  if (unit.known) return unit.active ? 'already-running' : 'unit'
  return userManager ? 'unit' : 'child'
}

/** Validate paths only. Certificate and private-key contents are never read here. */
export function assertTlsFiles(config) {
  if (Boolean(config.tlsCert) !== Boolean(config.tlsKey)) throw new Error('TLS certificate/key paths must be paired')
  for (const path of [config.tlsCert, config.tlsKey].filter(Boolean)) {
    if (!existsSync(path) || !statSync(path).isFile())
      throw new Error(
        'TLS certificate/key file is missing; configure DSH_TEST_TLS_CERT/DSH_TEST_TLS_KEY or explicitly use an HTTP public URL',
      )
  }
}

const within = (child, parent) => child === parent || child.startsWith(parent === '/' ? '/' : parent + '/')

/**
 * Pure path gate: pass both lexical and realpath-resolved locations.
 * A preview home is either a child of /tmp or a dedicated sibling of the live
 * home (for example `~/.dsh-preview`), so a reboot cannot clear it.
 */
export function assertSafeHomePaths(home, canonicalHome, canonicalTmp, liveHomes = [], protectedPaths = []) {
  const tmpChild = within(home, '/tmp') && home !== '/tmp'
  const dedicated = /(?:^|\/)\.dsh[-.][A-Za-z0-9._-]+$/.test(canonicalHome)
  if (!isAbsolute(home) || !isAbsolute(canonicalHome) || canonicalHome === canonicalTmp || !(tmpChild || dedicated)) {
    throw new Error(`refusing DSH_HOME that is neither a /tmp child nor a dedicated ~/.dsh-* directory: ${home}`)
  }
  for (const path of [...liveHomes, ...protectedPaths]) {
    if (within(canonicalHome, path) || within(path, canonicalHome))
      throw new Error(`refusing DSH_HOME overlapping a live/protected path: ${home}`)
  }
  return home
}

/** Resolve existing ancestors too: a missing child of a symlink is not isolated. */
export function canonicalPath(path) {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const parent = dirname(absolute)
    if (parent === absolute) throw error
    // A dangling symlink must not be treated as an ordinary missing directory.
    try {
      readlinkSync(absolute)
      throw new Error(`refusing dangling symlink at ${absolute}`)
    } catch (linkError) {
      if (linkError.code !== 'ENOENT' && linkError.code !== 'EINVAL') throw linkError
    }
    return join(canonicalPath(parent), absolute.slice(parent.length + (parent === '/' ? 0 : 1)))
  }
}

function assertIsolatedHome(config) {
  const liveHomes = [join(process.env.HOME ?? '/nonexistent-home', '.dsh')]
  if (process.env.DSH_HOME) liveHomes.push(resolve(process.env.DSH_HOME))
  assertSafeHomePaths(
    config.home,
    canonicalPath(config.home),
    canonicalPath('/tmp'),
    liveHomes.map(canonicalPath),
    [REPO, config.runtime.root].map(canonicalPath),
  )
  const profile = join(config.home, 'profiles', config.profile)
  for (const path of [profile, join(profile, 'package.json'), join(profile, 'node_modules')]) {
    if (!within(canonicalPath(path), canonicalPath(config.home)))
      throw new Error('refusing a profile/package-manager symlink outside the isolated home')
  }
}

/** Parse only exact local ports, retaining unknown-PID listeners as occupied. */
export function parseListeners(text, port) {
  const listeners = []
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields[0] !== 'LISTEN') continue
    const address = fields[3]
    if (!address?.endsWith(`:${port}`)) continue
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]))
    listeners.push({
      address: address.slice(0, -(String(port).length + 1)).replace(/^\[|\]$/g, ''),
      pids: [...new Set(pids)],
    })
  }
  return listeners
}

export function readFlag(argv, flag) {
  const matches = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) matches.push(argv[i + 1])
    else if (argv[i].startsWith(flag + '=')) matches.push(argv[i].slice(flag.length + 1))
  }
  return matches.length === 1 ? matches[0] : undefined
}

/** Pure ownership proof; no substring matching and no trust in log/PID files. */
export function assessOwnership(config, proc, listeners) {
  if (config.port === '3080') return { owned: false, reason: 'live 3080 is protected' }
  if (!proc) return { owned: false, reason: 'cannot inspect listener process' }
  const allPids = [...new Set(listeners.flatMap((item) => item.pids))]
  if (
    listeners.length === 0 ||
    listeners.some((item) => item.pids.length === 0 || item.address !== config.host) ||
    allPids.length !== 1 ||
    allPids[0] !== proc.pid
  )
    return { owned: false, reason: 'port/address ownership is not exclusive' }
  if (proc.argv[1] !== config.runtime.bin || !config.runtime.allowedCwds.includes(proc.cwd))
    return { owned: false, reason: 'runtime command/cwd differs from configured instance' }
  if (proc.home !== config.home) return { owned: false, reason: 'process DSH_HOME differs from configured instance' }
  if (
    readFlag(proc.argv, '--profile') !== config.profile ||
    readFlag(proc.argv, '--port') !== config.port ||
    readFlag(proc.argv, '--host') !== config.host
  )
    return { owned: false, reason: 'process profile/host/port differs from configured instance' }
  const cert = readFlag(proc.argv, '--tls-cert')
  const key = readFlag(proc.argv, '--tls-key')
  if (cert !== config.tlsCert || key !== config.tlsKey || readFlag(proc.argv, '--public-url') !== config.publicUrl)
    return { owned: false, reason: 'process TLS/public URL differs from configured instance' }
  return { owned: true, reason: 'verified command, cwd, home, profile, TLS/public URL and listener' }
}

let clockTicks
function processStartedAt(ticks) {
  if (clockTicks === undefined) {
    const result = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })
    if (result.error || result.status !== 0 || !(Number(result.stdout) > 0)) return undefined
    clockTicks = Number(result.stdout)
  }
  const boot = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]
  return boot ? (Number(boot) + Number(ticks) / clockTicks) * 1000 : undefined
}

function inspectProcess(pid) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
    // Only DSH_HOME is selected; never print or retain ambient credential entries.
    const home = readFileSync(`/proc/${pid}/environ`, 'utf8')
      .split('\0')
      .find((item) => item.startsWith('DSH_HOME='))
      ?.slice(9)
    const cwd = realpathSync(`/proc/${pid}/cwd`)
    const bin = argv[1] ? canonicalPath(resolve(cwd, argv[1])) : undefined
    if (bin) argv[1] = bin
    const started = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19]
    return {
      pid,
      argv,
      cwd,
      home: home ? canonicalPath(home) : undefined,
      started,
      startedAt: processStartedAt(started),
    }
  } catch {
    return undefined
  }
}

function normalizedConfig(config) {
  return {
    ...config,
    home: canonicalPath(config.home),
    runtime: {
      ...config.runtime,
      bin: canonicalPath(config.runtime.bin),
      root: canonicalPath(config.runtime.root),
      allowedCwds: config.runtime.allowedCwds.map(canonicalPath),
    },
  }
}

function observe(config) {
  const result = spawnSync('ss', ['-lntp'], { encoding: 'utf8' })
  if (result.error || result.status !== 0)
    throw new Error('cannot inspect listening sockets with ss; refusing lifecycle changes')
  const listeners = parseListeners(result.stdout, config.port)
  const pids = [...new Set(listeners.flatMap((item) => item.pids))]
  const proc = pids.length === 1 ? inspectProcess(pids[0]) : undefined
  return {
    listeners,
    proc,
    actualRuntime: observedRuntime(proc),
    ...assessOwnership(normalizedConfig(config), proc, listeners),
  }
}

function versionAt(manifest) {
  try {
    const version = JSON.parse(readFileSync(manifest, 'utf8')).version
    return typeof version === 'string' && valid(version) ? version : '(unknown)'
  } catch {
    return '(unavailable)'
  }
}

function observedRuntime(proc) {
  const bin = proc?.argv[1]
  if (!bin?.endsWith('/lib/bin.js')) return undefined
  const source = bin.endsWith('/apps/cli/lib/bin.js')
  return { bin, mode: source ? 'source' : 'install', version: versionAt(join(dirname(dirname(bin)), 'package.json')) }
}

export function extractLaunchUrl(text, config, redacted = false) {
  const lines = text.split('\n').filter((line) => line.startsWith('dsh web: http'))
  const line = lines.at(-1)?.slice('dsh web: '.length).trim()
  if (!line) return undefined
  let url
  try {
    url = new URL(line)
  } catch {
    return undefined
  }
  const target = new URL(config.publicUrl)
  const backendHost = config.host.includes(':') ? `[${config.host}]` : config.host
  const backend = new URL(`${config.tlsCert ? 'https' : 'http'}://${backendHost}:${config.port}/`)
  const isAdvertised = url.origin === target.origin && url.pathname === target.pathname
  const isBackend = url.origin === backend.origin && url.pathname === '/'
  const tokens = url.searchParams.getAll('token')
  if (
    (!isAdvertised && !isBackend) ||
    url.username ||
    url.password ||
    url.hash ||
    tokens.length !== 1 ||
    !tokens[0] ||
    [...url.searchParams.keys()].some((key) => key !== 'token')
  )
    return undefined
  target.searchParams.set('token', redacted ? 'REDACTED' : tokens[0])
  return target.href
}

export function isCurrentLaunchLog(startedAt, modifiedAt) {
  return Number.isFinite(startedAt) && Number.isFinite(modifiedAt) && modifiedAt >= startedAt
}

function readToken(config, redacted, proc) {
  if (existsSync(config.log)) {
    if (canonicalPath(config.log) !== config.log) throw new Error('refusing a symlinked instance log')
    // A helper log older than the running process belongs to a previous launch; the
    // service-managed Host that owns the port now writes to the journal, so fall through
    // to it instead of reporting that no launch URL exists.
    if (!proc || isCurrentLaunchLog(proc.startedAt, statSync(config.log).mtimeMs))
      return extractLaunchUrl(readFileSync(config.log, 'utf8'), config, redacted)
  }
  // A service-managed Host writes to the journal, not to the helper's log file.
  const unit = `dsh-test-${config.port}.service`
  const journal = spawnSync('journalctl', ['--user', '-u', unit, '-n', '200', '--no-pager', '-o', 'cat'], {
    encoding: 'utf8',
  })
  if (journal.status !== 0 || !journal.stdout) return undefined
  return extractLaunchUrl(journal.stdout, config, redacted)
}

export function statusLines(config, observation, version, launchUrl) {
  const actual = observation.actualRuntime
  const lines = [
    `host:    ${config.host}:${config.port}`,
    `public:  ${config.publicUrl}`,
    `tls:     ${config.tlsCert ? 'enabled (certificate/key paths configured)' : 'disabled (explicit HTTP)'}`,
    `mode:    ${config.runtime.mode}`,
    `runtime: ${config.runtime.root}`,
    `bin:     ${config.runtime.bin}`,
    `version: ${version}`,
    `home:    ${config.home}`,
    `profile: ${config.profile}`,
    `pid:     ${observation.listeners.length === 0 ? '(not running)' : (observation.proc?.pid ?? '(unknown)')}`,
    `owner:   ${observation.listeners.length === 0 ? '(none)' : `${observation.owned ? 'owned' : 'UNOWNED'} — ${observation.reason}`}`,
  ]
  if (observation.proc) {
    lines.push(
      `actual:  ${actual?.mode ?? '(unknown)'} ${actual?.version ?? '(unknown)'}; bin=${actual?.bin ?? '(unknown)'}; cwd=${observation.proc.cwd}; home=${observation.proc.home ?? '(unknown)'}`,
    )
    lines.push(
      `args:    profile=${readFlag(observation.proc.argv, '--profile') ?? '(unknown)'} host=${readFlag(observation.proc.argv, '--host') ?? '(unknown)'} port=${readFlag(observation.proc.argv, '--port') ?? '(unknown)'}`,
    )
  }
  if (observation.owned && launchUrl) {
    const safe = new URL(launchUrl)
    safe.search = '?token=REDACTED'
    safe.hash = ''
    lines.push(`url:     ${safe.href}`)
  }
  return lines
}

function printStatus(config) {
  assertIsolatedHome(config)
  const observation = observe(config)
  const token = observation.owned ? readToken(config, true, observation.proc) : undefined
  console.log(statusLines(config, observation, versionAt(config.runtime.manifest), token).join('\n'))
}

function run(config, command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    cwd: config.runtime.root,
    env: { ...process.env, DSH_HOME: config.home },
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${String(result.status)}`)
}

function ensureRuntime(config) {
  if (existsSync(config.runtime.bin) && valid(versionAt(config.runtime.manifest))) return
  if (config.runtime.mode === 'source')
    throw new Error(`no built source Host at ${config.runtime.bin}; explicitly build that DSH_SOURCE checkout first`)
  throw new Error(
    `no installed npm Host at ${config.runtime.bin}; run \`pnpm preview:instance provision [--version <version|dist-tag>]\`, or set DSH_INSTALL to an existing prefix`,
  )
}

/** The npm that ships beside the running Node, so an nvm install is not shadowed by PATH. */
function npmBinary() {
  const beside = join(dirname(process.execPath), 'npm')
  return existsSync(beside) ? beside : 'npm'
}

/** Exact, script-free npm install of one release or dist-tag into the configured prefix. */
export function provisionHostArgs(config, spec = 'latest', registry = 'https://registry.npmjs.org') {
  if (!valid(spec) && !/^[a-z][a-z0-9-]*$/u.test(spec)) throw new Error('invalid DSH version or dist-tag')
  if (!/^https?:\/\//u.test(registry)) throw new Error('registry must be an HTTP(S) URL')
  return [
    'install',
    '--prefix',
    installPrefix(config),
    '--save-exact',
    `@deepseek-ai/dsh@${spec}`,
    '--registry',
    registry,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ]
}

/** Install DSH into an empty prefix and report the exact version that landed. */
function provisionRuntime(config, spec = 'latest') {
  if (config.runtime.mode !== 'install')
    throw new Error(`no built source Host at ${config.runtime.bin}; explicitly build that DSH_SOURCE checkout first`)
  const prefix = installPrefix(config)
  mkdirSync(prefix, { recursive: true })
  console.log(`runtime: installing @deepseek-ai/dsh@${spec} into ${prefix}`)
  const result = spawnSync(npmBinary(), provisionHostArgs(config, spec), { cwd: prefix, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`installing @deepseek-ai/dsh@${spec} exited ${String(result.status)}; nothing was started`)
  if (!existsSync(config.runtime.bin))
    throw new Error(`install reported success but ${config.runtime.bin} is missing; nothing was started`)
  const installed = versionAt(config.runtime.manifest)
  if (!valid(installed))
    throw new Error(`installed manifest at ${config.runtime.manifest} has no valid version; nothing was started`)
  console.log(`runtime: installed dsh ${installed}`)
  return installed
}

function ensureProfile(config) {
  if (existsSync(join(config.home, 'profiles', config.profile, 'package.json'))) return
  mkdirSync(config.home, { recursive: true })
  assertIsolatedHome(config)
  run(
    config,
    process.execPath,
    [config.runtime.bin, '--profile', config.profile, '--from-default-profile', 'web', '--dump-config'],
    { stdio: 'ignore' },
  )
  console.log(`initialized profile ${config.profile} under ${config.home}`)
}

/** Observe file events for readiness; the timer is a deadline, not a sleep loop. */
function awaitLaunch(config, child) {
  return new Promise((resolveReady, reject) => {
    const watcher = watch(config.log, check)
    const timeout = setTimeout(() => finish(new Error(`instance did not become ready; see ${config.log}`)), 60_000)
    const onError = () => finish(new Error(`instance failed to launch; see ${config.log}`))
    child.once('error', onError)
    child.once('exit', onError)
    watcher.once('error', onError)
    function finish(error) {
      clearTimeout(timeout)
      watcher.close()
      child.removeListener('error', onError)
      child.removeListener('exit', onError)
      if (error) reject(error)
      else resolveReady()
    }
    function check() {
      try {
        if (readToken(config) === undefined) return
        const state = observe(config)
        if (state.owned && state.proc?.pid === child.pid) finish()
      } catch (error) {
        finish(error)
      }
    }
    check()
  })
}

/** Launch the Host under its own user unit and wait for it to own the port. */
async function startUnderUnit(config, unit) {
  const name = unit.known ? unit.unit : unitName(config.port)
  if (unit.known) {
    const cleared = spawnSync('systemctl', ['--user', 'reset-failed', name], { encoding: 'utf8' })
    if (cleared.error) throw cleared.error
  }
  const launch = unit.known
    ? spawnSync('systemctl', ['--user', 'start', name], { encoding: 'utf8' })
    : spawnSync(
        'systemd-run',
        [
          '--user',
          '--unit',
          name,
          '--description',
          `DSH preview instance on ${config.host}:${config.port}`,
          '--working-directory',
          config.runtime.root,
          `--setenv=DSH_HOME=${config.home}`,
          `--setenv=PATH=${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
          process.execPath,
          ...hostStartArgs(config),
        ],
        { encoding: 'utf8' },
      )
  if (launch.error) throw launch.error
  if (launch.status !== 0)
    throw new Error(`starting ${name} exited ${String(launch.status)}: ${(launch.stderr ?? '').trim().slice(-400)}`)
  await awaitUnitLaunch(config, name)
}

/** Wait for a unit-launched Host to own the port and publish its launch URL. */
async function awaitUnitLaunch(config, name) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const state = observe(config)
    if (state.owned && readToken(config, false, state.proc) !== undefined) return
    const active = spawnSync('systemctl', ['--user', 'is-active', name], { encoding: 'utf8' })
    if (active.stdout?.trim() === 'failed')
      throw new Error(`${name} failed to start; inspect journalctl --user -u ${name}`)
    await delay(500)
  }
  throw new Error(`${name} never served ${config.port}; see journalctl --user -u ${name}`)
}

async function start(config) {
  assertIsolatedHome(config)
  if (!existsSync(config.runtime.bin) || !valid(versionAt(config.runtime.manifest)))
    provisionRuntime(config, config.version ?? 'latest')
  assertTlsFiles(config)
  const existing = observe(config)
  if (existing.listeners.length) {
    if (!existing.owned)
      throw new Error(
        `port ${config.port} is occupied by an unowned process: ${existing.reason}; use status and the correct runtime configuration`,
      )
    console.log(`already running (pid ${existing.proc.pid})`)
    return printStatus(config)
  }
  const unit = inspectUnit(config.port)
  const plan = launchPlan(unit, userManagerAvailable())
  if (plan === 'already-running') {
    console.log(`already running under ${unit.unit}`)
    return printStatus(config)
  }
  ensureProfile(config)
  // Recheck after potentially slow profile initialization; never adopt a new occupant.
  if (observe(config).listeners.length) throw new Error(`port ${config.port} became occupied before launch`)
  if (plan === 'unit') {
    await startUnderUnit(config, unit)
    return printStatus(config)
  }
  const fd = openSync(
    config.log,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  )
  let child
  try {
    child = spawn(process.execPath, hostStartArgs(config), {
      cwd: config.runtime.root,
      env: { ...process.env, DSH_HOME: config.home },
      detached: true,
      stdio: ['ignore', fd, fd],
    })
  } finally {
    closeSync(fd)
  }
  try {
    await awaitLaunch(config, child)
  } finally {
    child.unref()
  }
  printStatus(config)
}

async function stop(config) {
  assertIsolatedHome(config)
  const existing = observe(config)
  if (!existing.listeners.length) return console.log(`nothing listening on ${config.port}`)
  if (!existing.owned) throw new Error(`refusing to stop an unowned listener on ${config.port}: ${existing.reason}`)
  // Fresh proc and socket proof immediately before signaling also checks PID reuse.
  const current = observe(config)
  if (!current.owned || current.proc?.pid !== existing.proc.pid || current.proc.started !== existing.proc.started)
    throw new Error('listener ownership changed before stop; refusing signal')
  const unit = inspectUnit(config.port)
  if (unit.active) {
    const stopped = spawnSync('systemctl', ['--user', 'stop', unit.unit], { stdio: 'inherit' })
    if (stopped.error || stopped.status !== 0)
      throw new Error(`systemctl --user stop ${unit.unit} failed; inspect the unit before retrying`)
  } else {
    process.kill(current.proc.pid, 'SIGTERM')
  }
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const state = observe(config)
    if (!state.listeners.length) return console.log(`stopped pid ${current.proc.pid}`)
    if (!state.owned || state.proc?.pid !== current.proc.pid || state.proc.started !== current.proc.started)
      throw new Error('port ownership changed during stop; no further signal sent')
    await delay(250)
  }
  throw new Error(`pid ${current.proc.pid} still listening on ${config.port}; no escalation sent`)
}

/** Fail incompatibility before any profile/package-manager mutation. */
export function assertPluginCompatibility(pkg, runtimeVersion) {
  if (typeof pkg.name !== 'string' || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(pkg.name) || !valid(pkg.version))
    throw new Error('invalid tarball package name/version')
  if (!valid(runtimeVersion)) throw new Error('cannot determine exact Host version; refusing plugin install')
  const requirements = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => isDshDependency(name))
  if (pkg.engines?.dsh !== undefined) requirements.unshift(['engines.dsh', pkg.engines.dsh])
  for (const [name, range] of requirements) {
    if (typeof range !== 'string' || !validRange(range) || !satisfies(runtimeVersion, range))
      throw new Error(
        `${pkg.name}@${pkg.version} requires dsh ${String(range)} (${name}), configured Host is ${runtimeVersion}; no version exemption granted (exact approval required); existing plugins were not removed`,
      )
  }
}

export function pluginInstallArgs(config, tarball) {
  // Do not remove first or bypass the package manager's safety flags. A rebuilt
  // same-version artifact may be skipped: publish a new version rather than force.
  return [config.runtime.bin, 'plugin', '--profile', config.profile, 'add', tarball]
}

function installPackage(config, tarball) {
  assertIsolatedHome(config)
  ensureRuntime(config)
  const unpacked = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  })
  if (unpacked.error || unpacked.status !== 0)
    throw new Error('cannot read the named plugin tarball manifest; existing plugins were not removed')
  let pkg
  try {
    pkg = JSON.parse(unpacked.stdout)
  } catch {
    throw new Error('invalid plugin tarball manifest')
  }
  assertPluginCompatibility(pkg, versionAt(config.runtime.manifest))
  ensureProfile(config)
  const result = spawnSync(process.execPath, pluginInstallArgs(config, tarball), {
    cwd: config.runtime.root,
    env: { ...process.env, DSH_HOME: config.home },
    stdio: 'inherit',
  })
  if (result.error || result.status !== 0)
    throw new Error(
      `plugin install failed for ${pkg.name}@${pkg.version}; no remove-first or version exemption was performed. The package manager may have changed profile state; inspect status before retrying`,
    )
  console.log(
    `installed ${pkg.name}@${pkg.version} on dsh ${versionAt(config.runtime.manifest)} (package-manager success only; verify actual Host loading separately)`,
  )
}

/** npm prefix of the independent installation; a source checkout has none. */
function installPrefix(config) {
  const suffix = '/node_modules/@deepseek-ai/dsh'
  if (config.runtime.mode !== 'install' || !config.runtime.root.endsWith(suffix))
    throw new Error('host upgrade requires the independent npm installation, not a source checkout')
  return config.runtime.root.slice(0, -suffix.length)
}

/** Exact, script-free npm install of one DSH release into the configured prefix. */
export function hostUpgradeArgs(config, version, registry = 'https://registry.npmjs.org') {
  if (!valid(version)) throw new Error(`invalid DSH version: ${version}`)
  if (!/^https?:\/\//u.test(registry)) throw new Error('registry must be an HTTP(S) URL')
  return [
    'install',
    '--prefix',
    installPrefix(config),
    '--save-exact',
    `@deepseek-ai/dsh@${version}`,
    '--registry',
    registry,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ]
}

/** Profile dependencies as name to installed spec, the rollback record. */
function profileDeps(config) {
  try {
    const manifest = JSON.parse(readFileSync(join(config.home, 'profiles', config.profile, 'package.json'), 'utf8'))
    return { ...manifest.dependencies }
  } catch {
    return {}
  }
}

/** Installed profile plugins with the DSH requirements the Host enforces at startup. */
export function installedPlugins(config) {
  const profileDir = join(config.home, 'profiles', config.profile)
  const rows = []
  for (const [name, spec] of Object.entries(profileDeps(config))) {
    let pkg
    try {
      pkg = JSON.parse(readFileSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'))
    } catch {
      continue
    }
    const peers = Object.fromEntries(Object.entries(pkg.peerDependencies ?? {}).filter(([dep]) => isDshDependency(dep)))
    rows.push({ name, spec, version: pkg.version, enginesDsh: pkg.engines?.dsh, peers })
  }
  return rows
}

/** DSH's rule: an empty or invalid range is unmet; prereleases inside the range count. */
/** DSH's rule, shared with the detector so the two cannot drift apart. */
const admits = admittedBy

/**
 * Registry that owns a package name. Everything comes from npmjs by default;
 * a caller can point selected scopes at a private registry with
 * `DSH_PREVIEW_PRIVATE_SCOPES`（逗号分隔）与 `DSH_PREVIEW_PRIVATE_REGISTRY`.
 */
const PRIVATE_SCOPES = (process.env.DSH_PREVIEW_PRIVATE_SCOPES ?? '').split(',').filter(Boolean)
const PRIVATE_REGISTRY = process.env.DSH_PREVIEW_PRIVATE_REGISTRY ?? 'https://registry.npmjs.org'

export function registryFor(name, override) {
  if (override !== undefined) return override
  return PRIVATE_SCOPES.some((scope) => name.startsWith(scope)) ? PRIVATE_REGISTRY : 'https://registry.npmjs.org'
}

/** Whether one published manifest admits the target Host, using the Host's own rule. */
function manifestAdmits(manifest, version) {
  const enginesDsh = manifest?.engines?.dsh
  if (enginesDsh !== undefined) return admits(version, enginesDsh)
  for (const [requirement, range] of Object.entries(manifest?.peerDependencies ?? {})) {
    if (!isDshDependency(requirement)) continue
    if (!admits(version, range)) return false
  }
  return true
}

/**
 * Highest published version of a plugin whose own manifest admits the target
 * Host. `undefined` means the registry has no release for that Host yet.
 */
export async function newestAdmitting(name, version, { registry, fetchImpl = fetch } = {}) {
  const base = registryFor(name, registry).replace(/\/+$/u, '')
  const url = `${base}/${name.replace('/', '%2F')}`
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`registry responded ${response.status} for ${url}`)
  const body = await response.json()
  const versions = Object.keys(body?.versions ?? {}).filter((candidate) => valid(candidate))
  const admitting = versions
    .filter((candidate) => manifestAdmits(body.versions[candidate], version))
    .sort((left, right) => (satisfies(left, `<=${right}`, { includePrerelease: true }) ? 1 : -1))
  return admitting[0]
}

/** Plugins whose declared requirements exclude the target release, mirroring the Host's own rule. */
export function incompatiblePlugins(plugins, version) {
  const rows = []
  for (const plugin of plugins) {
    const unmet = []
    if (plugin.enginesDsh !== undefined) {
      if (!admits(version, plugin.enginesDsh))
        unmet.push({ requirement: 'engines.dsh', range: String(plugin.enginesDsh) })
    } else {
      for (const [requirement, range] of Object.entries(plugin.peers ?? {})) {
        if (!isDshDependency(requirement)) continue
        if (!admits(version, range)) unmet.push({ requirement, range })
      }
    }
    if (unmet.length) rows.push({ ...plugin, unmet })
  }
  return rows
}

/** Install one exact DSH release into the configured npm prefix. */
function npmInstallHost(config, version, registry) {
  const result = spawnSync(npmBinary(), hostUpgradeArgs(config, version, registry), {
    cwd: installPrefix(config),
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm install exited ${String(result.status)} for dsh ${version}`)
  const installed = versionAt(config.runtime.manifest)
  if (installed !== version) throw new Error(`installed runtime reports ${installed}, expected ${version}`)
}

/** Re-add the recorded profile specs whose installed spec changed during the upgrade. */
function restoreProfilePlugins(config, snapshot) {
  const current = profileDeps(config)
  for (const [name, spec] of Object.entries(snapshot)) {
    if (current[name] === spec) continue
    const result = spawnSync(
      process.execPath,
      [config.runtime.bin, 'plugin', '--profile', config.profile, 'add', spec],
      {
        cwd: config.runtime.root,
        env: { ...process.env, DSH_HOME: config.home },
        stdio: 'inherit',
      },
    )
    if (result.error || result.status !== 0)
      console.error(`warning: could not restore ${name}@${spec}; reinstall it before relying on this profile`)
    else console.log(`restored ${name} (${spec})`)
  }
}

/** Restart the service-managed unit, or the helper-owned instance when no unit owns the port. */
export async function restartHost(config) {
  const unit = inspectUnit(config.port)
  const verb = unit.active ? 'restart' : 'start'
  if (unit.active || unit.known) {
    const restarted = spawnSync('systemctl', ['--user', verb, unit.unit], { stdio: 'inherit' })
    if (restarted.error || restarted.status !== 0)
      throw new Error(`systemctl --user ${verb} ${unit.unit} failed; inspect the unit before retrying`)
    // `systemctl restart` returns once the job finishes, which for Type=simple is before
    // the Host listens; report the instance ready instead of racing the next command.
    await awaitUnitLaunch(config, unit.unit)
    return
  }
  const state = observe(config)
  if (state.listeners.length) {
    if (!state.owned) throw new Error(`port ${config.port} is owned by another process: ${state.reason}`)
    await stop(config)
  }
  await start(config)
}

/** Wait until the verified Host reports the exact runtime version. */
async function awaitHostVersion(config, version) {
  const deadline = Date.now() + 120_000
  let state = observe(config)
  while (Date.now() < deadline) {
    if (state.owned && state.actualRuntime?.version === version) return state
    await delay(1_000)
    state = observe(config)
  }
  throw new Error(
    `Host did not report dsh ${version} within 120s (owned=${String(state.owned)}, actual=${state.actualRuntime?.version ?? '(unknown)'}); inspect the journal`,
  )
}

/** Profile dependency spec changes between the pre-upgrade record and the current manifest. */
export function profileDependencyChanges(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((left, right) =>
    left.localeCompare(right),
  )
  return names
    .filter((name) => before[name] !== after[name])
    .map((name) => ({ name, from: before[name] ?? null, to: after[name] ?? null }))
}

/** Plugin names an upgrade must not resolve from a registry: explicit --replace plus local --plugin builds. */
export function localPluginNames(manifests, replace = []) {
  return new Set([...replace, ...manifests.map((pkg) => pkg.name)])
}

/**
 * Upgrade the preview runtime, replace the plugins the runbook rebuilt, and
 * prove the Host owns the port on the exact version. Any failure rolls the
 * runtime and the touched plugin specs back to the recorded previous state.
 */
async function upgradeHost(config, version, { registry, plugins = [], replace = [], pluginRegistry }) {
  assertIsolatedHome(config)
  if (!valid(version)) throw new Error(`invalid DSH version: ${version}`)
  const supplied = plugins.map((tarball) => tarballManifest(resolve(tarball)))
  const replaced = localPluginNames(supplied, replace)
  const present = existsSync(config.runtime.bin) ? versionAt(config.runtime.manifest) : undefined
  const previous = valid(present) ? present : undefined
  if (previous === undefined) provisionRuntime(config, version)
  if (previous === version) {
    console.log(`already dsh ${version}; no upgrade performed`)
    const state = observe(config)
    if (state.owned && state.proc) await reconcilePresetSource(config, state.proc)
    return
  }
  const incompatible = incompatiblePlugins(installedPlugins(config), version)
  // A plugin we rebuild ourselves arrives as a tarball or is named in --replace;
  // a --plugin tarball counts as replaced without repeating its name in --replace.
  // Anything else is upgraded from its own registry when a release admits the target.
  const upgrades = []
  const unresolvable = []
  for (const row of incompatible) {
    if (replaced.has(row.name)) continue
    const newest = await newestAdmitting(row.name, version, { registry: pluginRegistry })
    if (newest === undefined) unresolvable.push(row)
    else if (newest !== row.version) upgrades.push({ name: row.name, from: row.version, to: newest })
  }
  if (unresolvable.length)
    throw new Error(
      `dsh ${version} is excluded by installed plugins with no release that admits it: ${unresolvable
        .map(
          (row) =>
            `${row.name}@${row.version} (${row.unmet.map((item) => `${item.requirement} ${item.range}`).join(', ')})`,
        )
        .join(
          '; ',
        )}. Supply a compatible build with --plugin, name it in --replace to drop it, or wait for its publisher; nothing was changed`,
    )
  const snapshot = profileDeps(config)
  console.log(`runtime: dsh ${previous ?? '(none)'} -> ${version} (${installPrefix(config)})`)
  try {
    // The runtime install is inside the rollback scope: a failure here leaves the
    // prefix on a half-written version, which the catch below repairs.
    if (previous !== undefined) npmInstallHost(config, version, registry)
    for (const upgrade of upgrades) {
      console.log(`plugin:  ${upgrade.name} ${upgrade.from} -> ${upgrade.to}`)
      const result = spawnSync(
        process.execPath,
        [config.runtime.bin, 'plugin', '--profile', config.profile, 'add', `${upgrade.name}@${upgrade.to}`],
        { cwd: config.runtime.root, env: { ...process.env, DSH_HOME: config.home }, stdio: 'inherit' },
      )
      if (result.error) throw result.error
      if (result.status !== 0)
        throw new Error(`upgrading ${upgrade.name} to ${upgrade.to} exited ${String(result.status)}`)
    }
    for (const tarball of plugins) installPackage(config, resolve(tarball))
    await restartHost(config)
    await awaitHostVersion(config, version)
  } catch (error) {
    if (previous === undefined)
      throw new Error(
        `provisioning dsh ${version} failed: ${error instanceof Error ? error.message : String(error)}; nothing was rolled back`,
      )
    console.error(
      `upgrade failed after installing dsh ${version}: ${error instanceof Error ? error.message : String(error)}`,
    )
    console.error(`rolling back to dsh ${previous}`)
    npmInstallHost(config, previous, registry)
    restoreProfilePlugins(config, snapshot)
    await restartHost(config)
    await awaitHostVersion(config, previous)
    throw new Error(`upgrade to dsh ${version} failed and was rolled back to ${previous}`)
  }
  for (const change of profileDependencyChanges(snapshot, profileDeps(config)))
    console.log(`profile: ${change.name} ${change.from ?? '(absent)'} -> ${change.to ?? '(removed)'}`)
  const state = observe(config)
  if (state.owned && state.proc) await reconcilePresetSource(config, state.proc)
  console.log(`upgraded: dsh ${version}; rollback is \`pnpm local:instance upgrade-host ${previous}\``)
}

/** Show the shared lease without taking it. */
function printPreviewLock(config) {
  const lock = readLock(lockPath(config.profile))
  console.log(`preview lock: ${describeLock(lock)}`)
}

/** Activity heuristics for a parallel agent: terminal children and recent session writes. */
function printActivity(config) {
  const state = observe(config)
  if (!state.owned) {
    console.log('activity: no verified running instance')
    return
  }
  const children = spawnSync('ps', ['-o', 'pid,etime,cmd', '--ppid', String(state.proc.pid)], { encoding: 'utf8' })
  const lines = children.status === 0 ? children.stdout.trim().split('\n').slice(1) : []
  const shells = lines.filter((line) => /(?:^|\/)(?:zsh|bash|sh)(?:\s|$)/u.test(line))
  console.log(`activity: ${lines.length} child process(es), ${shells.length} shell(s)`)
  const sessions = join(config.home, 'sessions')
  const recent = spawnSync('find', [sessions, '-type', 'f', '-newermt', '-10 minutes'], { encoding: 'utf8' })
  const writes = recent.status === 0 ? recent.stdout.trim().split('\n').filter(Boolean).length : 0
  console.log(`activity: ${writes} session file(s) written in the last 10 minutes`)
}

/** Host asset routes each package serves, mapped to the lib files they must match. */
export const ASSET_ROUTES = {
  '@vuact/dsh-dev-kit': [
    ['/dev-kit/assets/terminal.js', 'lib/terminal-client.js'],
    ['/dev-kit/assets/code-server.js', 'lib/code-server-client.js'],
    ['/dev-kit/assets/outline.js', 'lib/outline-client.js'],
    ['/dev-kit/assets/session-docs.js', 'lib/session-docs-client.js'],
  ],
}

/** Read the manifest inside a tarball without unpacking it. */
export function tarballManifest(tarball) {
  const unpacked = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  })
  if (unpacked.error || unpacked.status !== 0) throw new Error(`cannot read the tarball manifest: ${tarball}`)
  const pkg = JSON.parse(unpacked.stdout)
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string')
    throw new Error('tarball manifest lacks name/version')
  return { name: pkg.name, version: pkg.version }
}

/** Exchange the private launch URL for the session cookie the Host expects. */
function authCookie(config, tokenUrl) {
  if (!tokenUrl) return undefined
  const response = spawnSync('curl', ['-sk', '-D', '-', '-o', '/dev/null', tokenUrl], { encoding: 'utf8' })
  if (response.error || response.status !== 0) return undefined
  const cookies = response.stdout
    .split(/\r?\n/u)
    .filter((line) => /^set-cookie:/iu.test(line))
    .map((line) =>
      line
        .slice(line.indexOf(':') + 1)
        .split(';')[0]
        .trim(),
    )
    .filter(Boolean)
  return cookies.length > 0 ? cookies.join('; ') : undefined
}

/** Decode one Host /api Remote response envelope; HTTP failures become explicit errors. */
export function parseRpcResponse(status, text) {
  if (status === 404)
    return {
      ok: false,
      status,
      error: { code: 'endpoint-unavailable', message: 'the Host does not serve this endpoint' },
    }
  if (status === 401)
    return { ok: false, status, error: { code: 'unauthorized', message: 'the Host rejected the launch session' } }
  if (status !== 200)
    return { ok: false, status, error: { code: `http-${status}`, message: String(text).trim().slice(0, 200) } }
  let envelope
  try {
    envelope = JSON.parse(text)
  } catch {
    return { ok: false, status, error: { code: 'invalid-response', message: 'the response is not JSON' } }
  }
  const result = envelope?.result
  if (result?.ok === true) return { ok: true, status, value: result.value }
  return {
    ok: false,
    status,
    error: result?.error ?? { code: 'invalid-response', message: 'no RPC result in response' },
  }
}

/** One JSON RPC call on the Host's /api channel, authenticated with the launch cookie. */
function hostRpc(config, proc, endpoint, args = {}) {
  const token = readToken(config, false, proc)
  const cookie = token ? authCookie(config, token) : undefined
  if (!cookie)
    return { ok: false, status: 0, error: { code: 'no-session', message: 'no current launch token for the Host' } }
  const url = `${config.publicUrl.replace(/\/$/u, '')}/api/${endpoint}`
  const payload = JSON.stringify({ type: 'client-request', rpcId: endpoint, method: endpoint, payload: { args } })
  const response = spawnSync(
    'curl',
    [
      '-sk',
      '-X',
      'POST',
      '-H',
      `cookie: ${cookie}`,
      '-H',
      'content-type: application/json',
      '--data-binary',
      payload,
      '--max-time',
      '120',
      '-w',
      '\n%{http_code}',
      url,
    ],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  )
  if (response.error || response.status !== 0)
    return {
      ok: false,
      status: 0,
      error: {
        code: 'unreachable',
        message: response.error?.message ?? `curl exited ${String(response.status)}`,
      },
    }
  const output = response.stdout ?? ''
  const split = output.lastIndexOf('\n')
  if (split < 0)
    return { ok: false, status: 0, error: { code: 'invalid-response', message: 'curl produced no HTTP status' } }
  return parseRpcResponse(Number(output.slice(split + 1).trim()), output.slice(0, split))
}

const PRESET_MANAGER_PLUGIN = '@vuact/dsh-preset-manager'

/** presetSource/view, retried while a freshly restarted Host is still bringing its /api routes up. */
async function presetSourceView(config, proc) {
  let last
  for (let attempt = 0; attempt < 20; attempt++) {
    last = hostRpc(config, proc, 'presetSource/view', {})
    if (last.ok) return last
    const code = last.error?.code
    if (code !== 'unreachable' && code !== 'no-session' && code !== 'unauthorized' && code !== 'endpoint-unavailable')
      return last
    if (attempt < 19) await delay(1_000)
  }
  return last
}

/**
 * Rebuild a stale preset-source snapshot on the preview Host.
 *
 * preset-manager's engineHash covers the files it ships, so upgrading or rebuilding the
 * plugin changes the hash and leaves the cached snapshot marked stale ("Retained
 * historical snapshot; synchronize to validate current skill roots and preset source").
 * Until someone clicks 立即同步 in settings, preset cases fail E2E. Trigger the same
 * Remote sync through the Host's /api channel instead of driving the settings page.
 */
async function reconcilePresetSource(config, proc) {
  if (!installedPlugins(config).some((row) => row.name === PRESET_MANAGER_PLUGIN)) {
    console.log(`preset source: skipped (profile has no ${PRESET_MANAGER_PLUGIN})`)
    return { state: 'skipped' }
  }
  try {
    const view = await presetSourceView(config, proc)
    if (!view.ok) {
      if (view.error?.code === 'endpoint-unavailable') {
        console.log('preset source: skipped (Host serves no presetSource endpoint)')
        return { state: 'skipped' }
      }
      console.log(
        `preset source: warning: cannot read status (${view.error?.code ?? 'error'}: ${view.error?.message ?? 'unknown'})`,
      )
      return { state: 'error' }
    }
    const status = view.value?.status ?? {}
    if (status.state === 'ready') {
      console.log('preset source: ready')
      return { state: 'ready' }
    }
    const message = String(status.error?.message ?? '')
    if (status.state !== 'stale' || !/historical snapshot/iu.test(message)) {
      console.log(
        `preset source: ${String(status.state ?? 'unknown')} — left untouched${message ? ` (${message})` : ''}`,
      )
      return { state: 'untouched' }
    }
    console.log(`preset source: stale snapshot (${message}); synchronizing`)
    const sync = hostRpc(config, proc, 'presetSource/sync', { request: {} })
    if (!sync.ok) {
      console.log(
        `preset source: warning: sync failed (${sync.error?.code ?? 'error'}: ${sync.error?.message ?? 'unknown'}); resynchronize from settings before E2E`,
      )
      return { state: 'stale' }
    }
    const latest = await presetSourceView(config, proc)
    const latestStatus = latest.ok ? (latest.value?.status ?? {}) : {}
    if (latestStatus.state === 'ready') {
      console.log(
        `preset source: resynchronized (commit ${String(latestStatus.commit ?? '').slice(0, 8) || 'unknown'})`,
      )
      return { state: 'resynchronized' }
    }
    console.log(
      `preset source: warning: still ${String(latestStatus.state ?? 'unknown')} after sync; resynchronize from settings before E2E`,
    )
    return { state: 'stale' }
  } catch (error) {
    console.log(`preset source: warning: ${error instanceof Error ? error.message : String(error)}`)
    return { state: 'error' }
  }
}

/** Compare served asset bytes with the installed files for packages that expose routes. */
export async function compareAssets({ base, routes, installedRoot, fetchBytes }) {
  const results = []
  for (const [route, file] of routes) {
    const served = await fetchBytes(`${base}${route}`)
    let expected
    try {
      expected = readFileSync(join(installedRoot, file))
    } catch {
      results.push({ route, file, status: 'missing-installed' })
      continue
    }
    if (served === undefined) results.push({ route, file, status: 'unreachable' })
    else if (Buffer.compare(served, expected) === 0) results.push({ route, file, status: 'match' })
    else results.push({ route, file, status: 'mismatch' })
  }
  return results
}

/**
 * One-command verification: lease, install, wait for the Host, compare served bytes.
 * The browser check stays manual; this only proves the Host serves the new build.
 */
async function verify(config, tarball, env, worktree, { keepLock = false } = {}) {
  const { name, version } = tarballManifest(tarball)
  const lock = await acquireLock({
    profile: config.profile,
    worktree,
    reason: `verify ${name}@${version}`,
    allowForce: env.DSH_PREVIEW_FORCE_LOCK === '1',
    waitMs: 10 * 60_000,
  })
  console.log(`lock:    ${lock.refreshed ? 'refreshed' : 'acquired'} (${name}@${version})`)
  let failed = false
  try {
    const before = observe(config)
    installPackage(config, tarball)
    console.log(`install: ${name}@${version}`)
    let state = observe(config)
    for (let attempt = 0; attempt < 30 && !state.owned; attempt++) {
      await delay(1_000)
      state = observe(config)
    }
    if (!state.owned) {
      console.log('host:    NOT OWNED — inspect `local:instance status --redacted`')
      failed = true
    } else {
      const restarted = before.owned && before.proc?.pid !== state.proc?.pid
      console.log(
        `host:    owned pid=${state.proc.pid} (${restarted ? `restarted from ${before.proc?.pid}` : 'same process'})`,
      )
    }
    const routes = ASSET_ROUTES[name] ?? []
    if (routes.length === 0) {
      console.log('assets:  NOT RUN — this package exposes no Host asset routes; check the browser')
    } else {
      const installedRoot = join(config.home, 'profiles', config.profile, 'node_modules', ...name.split('/'))
      // The Host may still be restarting after the install, so the token and bytes can lag.
      let results = []
      for (let attempt = 0; attempt < 15; attempt++) {
        const token = readToken(config, false, state.proc)
        const cookie = token ? authCookie(config, token) : undefined
        results = await compareAssets({
          base: config.publicUrl.replace(/\/$/u, ''),
          routes,
          installedRoot,
          // The preview uses a development certificate; curl is the transport that already trusts it.
          fetchBytes: async (url) => {
            if (!cookie) return undefined
            const response = spawnSync('curl', ['-sk', '-H', `cookie: ${cookie}`, '--fail', url], {
              maxBuffer: 8 * 1024 * 1024,
            })
            return response.status === 0 && response.stdout ? response.stdout : undefined
          },
        })
        if (results.every((result) => result.status === 'match')) break
        await delay(1_000)
      }
      for (const result of results) {
        console.log(`assets:  ${result.status.padEnd(17)} ${result.route} ↔ ${result.file}`)
        if (result.status !== 'match') failed = true
      }
    }
    console.log('browser: NOT RUN — open the preview URL and check the affected UI')
  } finally {
    if (keepLock) console.log('lock:    kept (--keep-lock)')
    else {
      releaseLock({ profile: config.profile, worktree })
      console.log('lock:    released')
    }
  }
  return failed ? 1 : 0
}

async function reset(config) {
  // Validate the resolved absolute target before stop and again before deletion.
  assertIsolatedHome(config)
  const target = resolve(config.home)
  const canonical = canonicalPath(target)
  await stop(config)
  assertIsolatedHome(config)
  if (canonicalPath(target) !== canonical) throw new Error('reset target changed; refusing deletion')
  console.log(`reset: removing verified isolated absolute target ${target} (realpath ${canonical})`)
  rmSync(target, { recursive: true, force: true })
  await start(config)
}

/** Identity used for preview leases: the checkout that is asking for the Host. */
export function worktreeRoot(cwd = REPO) {
  const found = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' })
  return found.status === 0 && found.stdout.trim() ? realpathSync(found.stdout.trim()) : realpathSync(cwd)
}

function previewLockOptions(config, env, worktree) {
  return { profile: config.profile, worktree, allowForce: env.DSH_PREVIEW_FORCE_LOCK === '1' }
}

/** Mutating commands must hold this worktree's lease; the lease TTL is refreshed as a heartbeat. */
function requirePreviewLock(config, env, worktree) {
  try {
    refreshLock({ profile: config.profile, worktree })
  } catch (error) {
    throw new Error(
      `${error.message} (mutating commands run under one lease: lock → install/restart → browser check → unlock)`,
    )
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const redacted = argv.includes('--redacted')
  const args = argv.filter((arg) => arg !== '--redacted')
  const config = resolveConfig(env)
  switch (args[0]) {
    case 'start':
      requirePreviewLock(config, env, worktreeRoot())
      await start(config)
      break
    case 'provision': {
      requirePreviewLock(config, env, worktreeRoot())
      const explicit = readFlag(args, '--version') ?? config.version
      const installed = existsSync(config.runtime.bin) ? versionAt(config.runtime.manifest) : undefined
      if (explicit === undefined && valid(installed))
        console.log(`runtime: dsh ${installed} already installed at ${installPrefix(config)}`)
      else provisionRuntime(config, explicit ?? 'latest')
      ensureProfile(config)
      printStatus(config)
      break
    }
    case 'stop':
      requirePreviewLock(config, env, worktreeRoot())
      await stop(config)
      break
    case 'restart':
      // Restarting ends live Sessions, so it takes the same lease as stop/start.
      requirePreviewLock(config, env, worktreeRoot())
      await restartHost(config)
      printStatus(config)
      break
    case 'status':
      printStatus(config)
      printPreviewLock(config)
      break
    case 'lock': {
      const worktree = worktreeRoot()
      const reason = readFlag(args, '--reason') ?? 'preview work'
      const ttlMinutes = Number(readFlag(args, '--ttl') ?? '30')
      const waitMinutes = Number(readFlag(args, '--wait') ?? '10')
      if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) throw new Error('--ttl must be a positive number of minutes')
      if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error('--wait must be zero or more minutes')
      const result = await acquireLock({
        ...previewLockOptions(config, env, worktree),
        worktree,
        reason,
        ttlMs: ttlMinutes * 60_000,
        waitMs: waitMinutes * 60_000,
        force: args.includes('--force'),
      })
      if (result.forcedFrom)
        console.error(
          `warning: forced the preview lock away from ${result.forcedFrom.worktree} (${result.forcedFrom.reason})`,
        )
      console.log(
        `${result.refreshed ? 'refreshed' : 'acquired'} preview lock for ${worktree} until ${new Date(Date.now() + ttlMinutes * 60_000).toISOString()}`,
      )
      break
    }
    case 'unlock': {
      const released = releaseLock({ profile: config.profile, worktree: worktreeRoot() })
      console.log(released ? 'preview lock released' : 'no preview lock to release')
      break
    }
    case 'busy':
      printPreviewLock(config)
      printActivity(config)
      break
    case 'token': {
      assertIsolatedHome(config)
      const state = observe(config)
      if (!state.owned)
        throw new Error(`no verified running instance on ${config.port}; refusing a stale/unowned launch token`)
      const token = readToken(config, redacted, state.proc)
      if (!token) throw new Error(`no current launch URL in ${config.log}; start the instance first`)
      console.log(token)
      break
    }
    case 'verify': {
      if (!args[1]) throw new Error('usage: local-test-instance verify <tarball> [--keep-lock]')
      const code = await verify(config, resolve(args[1]), env, worktreeRoot(), {
        keepLock: args.includes('--keep-lock'),
      })
      if (code !== 0) process.exitCode = code
      break
    }
    case 'upgrade-host': {
      if (!args[1] || args[1].startsWith('--'))
        throw new Error(
          'usage: local-test-instance upgrade-host <version> [--registry <url>] [--plugin-registry <url>] [--plugin <tarball>] [--replace <name>]',
        )
      requirePreviewLock(config, env, worktreeRoot())
      const plugins = []
      const replace = []
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '--plugin' && args[index + 1]) plugins.push(args[index + 1])
        if (args[index] === '--replace' && args[index + 1]) replace.push(args[index + 1])
      }
      await upgradeHost(config, args[1], {
        registry: readFlag(args, '--registry') ?? 'https://registry.npmjs.org',
        plugins,
        replace,
        pluginRegistry: readFlag(args, '--plugin-registry'),
      })
      break
    }
    case 'reconcile-presets': {
      requirePreviewLock(config, env, worktreeRoot())
      const state = observe(config)
      if (!state.owned || !state.proc)
        throw new Error(`no verified running instance on ${config.port}; start the preview instance first`)
      const result = await reconcilePresetSource(config, state.proc)
      if (result.state === 'stale' || result.state === 'error') process.exitCode = 1
      break
    }
    case 'install':
      if (!args[1]) throw new Error('usage: local-test-instance install <tarball>')
      requirePreviewLock(config, env, worktreeRoot())
      installPackage(config, resolve(args[1]))
      break
    case 'reset':
      requirePreviewLock(config, env, worktreeRoot())
      await reset(config)
      break
    default:
      throw new Error(
        'usage: local-test-instance <lock|unlock|busy|start|stop|restart|status|token|verify <tarball>|install <tarball>|upgrade-host <version>|reconcile-presets|reset> [--redacted]',
      )
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`local-test-instance: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
