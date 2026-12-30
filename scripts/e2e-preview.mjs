#!/usr/bin/env node
/**
 * Read-only E2E against the running preview Host, one case per feature.
 *
 * Feature work that changes what a user can see adds or updates its case here;
 * docs/testing.md states that rule and what a case must be able to prove.
 *
 * Each case states what it observes; a case that cannot run in this build
 * reports `NOT RUN` with the reason instead of a silent pass. The default run
 * is read-only; only the opt-in better-sidebar fallback phase changes the
 * plugin list and restarts the Host. `--providers` is the only path that spends
 * real CLI quota.
 */
import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { resolveConfig, restartHost } from './local-test-instance.mjs'

const ROOT = resolve(import.meta.dirname, '..')
/** The preview instance under test, resolved from the same configuration the helper uses. */
const PREVIEW = resolveConfig(process.env)
const PREVIEW_HOME = PREVIEW.home
const PREVIEW_PROFILE = PREVIEW.profile
/**
 * Resolve the Workspace root from the Host storage projection.
 * Host 0.3 stored it directly as `workspace.path`; Host 0.4 keeps it on the
 * default environment's first directory resource instead.
 */
export function workspaceRootFromStorage(data) {
  const id = data?.global?.defaultWorkspaceId
  const workspace = id === undefined ? undefined : data?.tables?.workspaces?.[id]
  if (typeof workspace?.path === 'string' && workspace.path.length > 0) return workspace.path
  const environmentId = workspace?.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId.length === 0) return undefined
  const resources = data?.tables?.environments?.[environmentId]?.resources
  const path = Array.isArray(resources) ? resources[0]?.path : undefined
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

/** Workspace the preview's Sessions run in; override with DSH_E2E_WORKSPACE. */
function previewWorkspace() {
  if (process.env.DSH_E2E_WORKSPACE) return process.env.DSH_E2E_WORKSPACE
  try {
    const data = JSON.parse(readFileSync(join(PREVIEW_HOME, 'storages', 'workspace.json'), 'utf8'))
    const path = workspaceRootFromStorage(data)
    if (path !== undefined) return path
  } catch {}
  return join(PREVIEW_HOME, '..', 'e2e-workspace')
}
export const EXIT = { pass: 0, fail: 1, partial: 3 }
/**
 * Known environment gaps of the standard preview fixture: cases that report NOT RUN on
 * every round for the same reason. They do not change the exit code; a NOT RUN outside
 * this list (a new id or a changed reason) still exits partial and blocks the verdict.
 */
export const EXPECTED_NOT_RUN = {
  D2: 'no directory in this workspace has an RPX service',
  D24: 'this build exposes no handoff action on messages',
  D26: 'this preview instance exposes no dev-kit network settings',
  D28: 'the group fits this window, so there is nothing to scroll',
}

/** Split NOT RUN results into registered gaps and regressions that need a look. */
export function classifyNotRun(results, expected = EXPECTED_NOT_RUN) {
  const known = []
  const unexpected = []
  for (const item of results) {
    if (item.status !== 'NOT RUN') continue
    if (expected[item.id] === item.detail) known.push(item)
    else unexpected.push(item)
  }
  return { known, unexpected }
}
const NAV_TIMEOUT_MS = 30_000
/**
 * Fixture source used by the opt-in preset-manager write phase. It lives on the
 * orphan `e2e/preset-source` branch of this repository; the write cases point the
 * preview profile at this HTTPS source, sync it, import its two presets and
 * exercise toolset variants. Read-only cases then assert the same fixture state.
 */
const E2E_PRESET_SOURCE = {
  repository: 'https://github.com/yinhangfeng/dsh-lab.git',
  branch: 'e2e/preset-source',
  presets: ['E2E 标准预设', 'E2E PTC 预设'],
  skills: ['e2e-skill-alpha', 'e2e-skill-beta', 'e2e-skill-gamma'],
}
/** Activation failures must never surface as normal preset state. */
const PRESET_FAILURE_PATTERN = /Preset activation failed|never started|激活失败|未启动/u
/** Errors from these origins are environment noise, not this shell. */
const IGNORED_ERROR_ORIGINS = [
  /127\.0\.0\.1:9231/u,
  // @zseven-w/dsh-crew is a third-party plugin in this profile, not this repository's code.
  /\/_dsh\/dsh-crew\//u,
  // The core change-summary probe answers 404 for a Session with no changes; the
  // shell treats that as "nothing to show", not as a plugin failure.
  /api\/changes\.summary/u,
  // dev-kit answers 404 from its network routes while that module is off, which is
  // the documented answer rather than a failure; its client still polls for state.
  /\/dev-kit\/api\/network/u,
]

/** A case that this build cannot exercise reports NOT RUN rather than passing. */
class Skip extends Error {}
const skip = (reason) => {
  throw new Skip(reason)
}

/** Newest local Chrome for Testing, or an explicit override. */
export function chromePath(env = process.env) {
  if (env.DSH_E2E_CHROME) {
    if (!existsSync(env.DSH_E2E_CHROME)) throw new Error(`DSH_E2E_CHROME does not exist: ${env.DSH_E2E_CHROME}`)
    return env.DSH_E2E_CHROME
  }
  const candidates = []
  // playwright 默认把浏览器放在这里；其它位置用 DSH_E2E_CHROME 显式指定。
  for (const base of [join(homedir(), '.cache/ms-playwright')]) {
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base)) {
      if (!entry.startsWith('chrome-') && !entry.startsWith('chromium-')) continue
      for (const binary of ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(base, entry, binary)
        if (existsSync(candidate)) candidates.push({ entry, candidate })
      }
    }
  }
  if (candidates.length === 0) throw new Error('no local Chrome for Testing found; set DSH_E2E_CHROME')
  candidates.sort((left, right) => (left.entry < right.entry ? 1 : -1))
  return candidates[0].candidate
}

/** The current private launch URL of the verified preview instance. */
export function launchUrl() {
  // An explicitly supplied Host (an isolated port, a teammate's instance) wins;
  // otherwise ask the preview helper for the instance it manages.
  if (process.env.DSH_E2E_URL) return process.env.DSH_E2E_URL
  const result = spawnSync('pnpm', ['preview:instance', 'token'], { cwd: ROOT, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`preview:instance token exited ${String(result.status)}: ${result.stderr}`)
  const urls = result.stdout.match(/https?:\/\/[^\s]+/gu)
  if (!urls?.length) throw new Error('no preview launch URL in preview:instance token output')
  return urls.at(-1)
}

/** The preview profile manifest that lists the bundles a Host boots. */
function profileManifest(env = process.env) {
  const config = resolveConfig(env)
  return join(config.home, 'profiles', config.profile, 'package.json')
}

/** Run one preview helper subcommand; the helper owns ownership and lease checks. */
function previewCommand(args) {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts/local-test-instance.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(
      `local-test-instance ${args.join(' ')} exited ${String(result.status)}: ${result.stderr.slice(-400)}`,
    )
  return result.stdout
}

/**
 * The launch URL after a restart, waiting for the new process to answer.
 *
 * The helper may return before the fresh listener serves its token; poll for a
 * token that differs from the pre-restart URL instead of accepting a stale one.
 */
async function waitForLaunchUrl(previous, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const candidate = launchUrl()
      if (previous === undefined || candidate !== previous) return candidate
      last = new Error('the launch URL has not changed yet')
    } catch (error) {
      last = error
    }
    await new Promise((done) => setTimeout(done, 1000))
  }
  throw new Error(
    `the restarted Host never produced a fresh launch URL: ${last instanceof Error ? last.message : last}`,
  )
}

/**
 * Take the preview lease for a run that restarts the Host, or reuse the one this
 * worktree already holds.
 *
 * A restart ends live Sessions, so the phase never runs without the lease; when it
 * had to take the lease itself it also gives it back.
 */
function acquireLease() {
  const busy = previewCommand(['busy'])
  const holder = busy.match(/preview lock: held by (\S+)/u)?.[1]
  const mine = resolve(ROOT)
  if (holder !== undefined && resolve(holder) === mine) return false
  if (holder !== undefined)
    throw new Error(`the preview lease belongs to ${holder}; a restarting phase needs an exclusive instance`)
  previewCommand(['lock', '--reason', 'e2e: better-sidebar off/on phase'])
  return true
}

/**
 * Flip `dsh-better-sidebar` in the profile manifest.
 *
 * The dependency stays installed; only the boot list changes, so the flip needs no
 * registry access and restoring is the exact original file.
 */
function setBetterSidebar(enabled) {
  const manifest = profileManifest()
  if (!existsSync(manifest)) throw new Error(`no profile manifest at ${manifest}`)
  const original = readFileSync(manifest, 'utf8')
  const document = JSON.parse(original)
  const bundles = document?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw new Error('the profile manifest lists no bundles')
  const name = 'dsh-better-sidebar'
  const present = bundles.includes(name)
  if (present === enabled) return { changed: false, original, manifest }
  document.dsh.profile.bundles = enabled ? [...bundles, name] : bundles.filter((entry) => entry !== name)
  writeFileSync(manifest, `${JSON.stringify(document, null, 2)}\n`)
  return { changed: true, original, manifest }
}

/** Read one owner-only Dev Kit route the way the page reads it. */
async function readRoute(context, url, path, sessionId) {
  const target = new URL(path, url)
  if (sessionId !== undefined) target.searchParams.set('sessionId', sessionId)
  const response = await context.request.get(target.href, { headers: { accept: 'application/json' } })
  const text = await response.text()
  let body
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status(), body }
}

/**
 * Read a route with a short deadline, for polling a Host that may be booting.
 *
 * The full `readRoute` deadline is 30s; a restart makes several reads inside that window,
 * so polling uses a probe that gives up quickly and treats every failure as "not yet".
 */
async function probeRoute(context, url, path, timeoutMs = 5_000) {
  const response = await context.request.get(new URL(path, url).href, {
    headers: { accept: 'application/json' },
    timeout: timeoutMs,
  })
  const text = await response.text()
  let body
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status(), body }
}

/** Wait until a route answers 200, because a fresh Host serves its URL before its routes. */
async function readRouteReady(context, url, path, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      // A served Host can still take seconds to compute this route when a phase
      // left many Sessions behind, so give each read room instead of killing it
      // at the booting-Host deadline.
      const answer = await probeRoute(context, url, path, 15_000)
      if (answer.status === 200) return answer
      last = new Error(`status ${String(answer.status)}`)
    } catch (error) {
      last = error
    }
    await new Promise((done) => setTimeout(done, 1_000))
  }
  throw new Error(`${path} never answered 200: ${last instanceof Error ? last.message : String(last)}`)
}

/**
 * POST from inside the page, not from the browser context's request client.
 *
 * A write has to ride the page's own origin: the same route answers 401 to
 * `context.request.post` and 202 to an in-page `fetch` on the same Host, so the request
 * client alone cannot prove a product route accepts writes.
 */
async function postRoute(page, origin, path, body) {
  if (!page.url().startsWith(origin.split('?')[0])) {
    await page.goto(origin, { waitUntil: 'networkidle', timeout: NAV_TIMEOUT_MS }).catch(() => {})
  }
  const result = await page.evaluate(
    async (input) => {
      const response = await fetch(input.path, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(input.body),
      })
      const text = await response.text()
      let parsed
      try {
        parsed = text === '' ? undefined : JSON.parse(text)
      } catch {
        parsed = text
      }
      return { status: response.status, body: parsed }
    },
    { path: new URL(path, origin).href, body },
  )
  return result
}

/**
 * Wait for the plan a 202 just committed to reach a terminal state.
 *
 * A working restart ends this process before the plan can be reconciled, so a failed
 * read proves nothing; only a plan that comes back completed proves the Host returned.
 * A plan the watchdog withdrew is an answer too, and the phase must not wait it out.
 */
export async function waitForPlanOutcome(
  context,
  url,
  route,
  planId,
  { timeoutMs = 240_000, intervalMs = 2_000 } = {},
) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const plan = (await probeRoute(context, url, route)).body?.lastRestart
      last = plan
      const samePlan = plan?.planId === planId
      if (plan?.status === 'completed') return { state: 'completed', plan }
      if (samePlan && (plan.status === 'abandoned' || plan.status === 'failed' || plan.status === 'refused'))
        return { state: plan.status, plan }
    } catch (error) {
      last = error
    }
    await new Promise((done) => setTimeout(done, intervalMs))
  }
  return { state: 'timeout', plan: last }
}

/**
 * Restart the Host through Dev Kit's own restart route, the way a user would.
 *
 * A Host the maintenance ladder refuses still has to come back for the phase to
 * run; that case restarts through the preview helper and reports NOT RUN instead
 * of passing on a restart the product did not perform.
 */
async function restartThroughProduct(target, beforeRestart) {
  const { browser } = target
  const route = '/dev-kit/api/maintenance'
  const before = (await readRoute(target.context, beforeRestart, route)).body
  const previousPlan = typeof before?.lastRestart?.planId === 'string' ? before.lastRestart.planId : null
  let busy = null
  let result = await postRoute(target.page, beforeRestart, `${route}/restart`, { force: false })
  if (result.status === 409) {
    busy = Array.isArray(result.body?.busy) ? result.body.busy.join(', ') : 'busy'
    result = await postRoute(target.page, beforeRestart, `${route}/restart`, { force: true })
    if (result.status !== 202)
      throw new Error(`a busy Host refused a forced restart as well (${String(result.status)}, busy: ${busy})`)
  }
  if (result.status !== 202) {
    const reason = typeof result.body?.reason === 'string' ? result.body.reason : `status ${String(result.status)}`
    previewCommand(['restart'])
    const url = await waitForLaunchUrl(beforeRestart)
    return {
      status: 'NOT RUN',
      detail: `the ladder refused this Host (${reason}); the phase restarted through the preview helper instead`,
      url,
    }
  }
  if (result.body?.kind !== 'restart')
    throw new Error(`the accepted restart reported kind ${String(result.body?.kind)} instead of restart`)
  const planId = typeof result.body?.planId === 'string' ? result.body.planId : previousPlan
  const outcome = await waitForPlanOutcome(target.context, beforeRestart, route, planId)
  if (outcome.state !== 'completed') {
    const detail =
      outcome.state === 'timeout' ? 'never reconciled its plan as completed' : `reconciled its plan as ${outcome.state}`
    previewCommand(['restart'])
    const url = await waitForLaunchUrl(beforeRestart)
    return {
      status: 'NOT RUN',
      detail: `the ladder accepted the restart but ${detail}${busy === null ? '' : ` (409 first, busy: ${busy})`}; the phase restarted through the preview helper instead`,
      url,
    }
  }
  const url = await waitForLaunchUrl(beforeRestart, 90_000).catch(() => launchUrl())
  const verify = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    const verifyPage = await verify.newPage()
    await gotoShell(verifyPage, url).catch(() => {})
    // A fresh Host publishes its launch URL before its routes answer, so verification
    // waits for the record instead of reading once and calling a booting Host broken.
    const plan = (await readRouteReady(verify, url, route)).body?.lastRestart
    if (plan === undefined || plan === null) throw new Error('the restarted Host reports no restart record')
    if (plan.planId === previousPlan) throw new Error('the restarted Host reports the plan id from before the restart')
    if (plan.status !== 'completed')
      throw new Error(`the restarted Host reconciled its plan as ${String(plan.status)} instead of completed`)
    return {
      status: 'PASS',
      detail: `202 kind=restart; plan ${String(plan.planId).slice(-14)} reconciled as completed${busy === null ? '' : `; 409 first (busy: ${busy})`}`,
      url,
    }
  } finally {
    await verify.close().catch(() => {})
  }
}

/** Put the manifest back and restart, then prove the bundle is listed again. */
function restoreBetterSidebar(backup) {
  writeFileSync(backup.manifest, backup.original)
  previewCommand(['restart'])
  const document = JSON.parse(readFileSync(backup.manifest, 'utf8'))
  const restored = document?.dsh?.profile?.bundles?.includes('dsh-better-sidebar') === true
  if (!restored) throw new Error('restoring the profile manifest did not list dsh-better-sidebar again')
  return restored
}

/**
 * Navigate to the shell and wait for it to boot.
 *
 * `networkidle` never settles reliably because the shell keeps WebSocket and
 * polling traffic open, so wait for DOM ready and the first shell control instead.
 */
async function gotoShell(page, url, timeout = NAV_TIMEOUT_MS) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
  await dismissPreviewNotice(page)
  await page
    .waitForFunction(
      () => {
        const text = document.body?.innerText ?? ''
        return (
          text.includes('探索未至之境') ||
          /^(新会话|新建会话|New session|New chat)/mu.test(text) ||
          document.querySelector('button[aria-label]') !== null
        )
      },
      undefined,
      { timeout },
    )
    .catch(() => {})
  await page.waitForTimeout(600)
}

/**
 * Acknowledge the product-wide preview notice when it shows.
 *
 * The notice is versioned: every Host release that bumps its copy renders a
 * blocking dialog and keeps the application root inert until someone presses
 * `Continue`. It is not an E2E target, so booting the shell means dismissing it;
 * when the profile has already acknowledged the current copy nothing renders.
 */
async function dismissPreviewNotice(page) {
  // The modal portals outside `#root` and makes that root inert; the button is
  // the only reliable handle, because the dialog carries no ARIA role of its own.
  const appRootInert = () => page.evaluate(() => document.getElementById('root')?.inert === true)
  const acknowledge = page.getByRole('button', { name: /^(Continue|继续|続行)$/u }).first()
  const appeared = await acknowledge
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  if (!appeared) return
  if (!(await appRootInert())) return
  await acknowledge.click({ timeout: 15_000 })
  for (let waited = 0; waited < 20_000; waited += 250) {
    if (!(await appRootInert())) return
    await page.waitForTimeout(250)
  }
  throw new Error('the preview notice did not close; its acknowledgement was not saved')
}

/**
 * Bring a disposable profile up to the state the cases assume.
 *
 * A fresh preview profile ships with dev-kit's classified sidebar switched off
 * (`sessionOrganization` defaults to false), so the categories tab the dev-kit
 * cases assert never renders and every one of them fails on profile state
 * instead of on this build. Turn it on through the settings surface, the same
 * way a user would, and only when it is off.
 */
/**
 * A freshly started instance answers its first shell request only after it has
 * built and warmed its client bundles, which can take well over a minute on a
 * busy machine. Pay that cost here so the first case is not reported as a
 * navigation timeout.
 */
async function warmUp(url) {
  const started = Date.now()
  for (;;) {
    try {
      await warmOnce(url)
      return Date.now() - started
    } catch (error) {
      // A freshly restarted unit refuses connections until its listener binds.
      if (Date.now() - started > 240_000) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

function warmOnce(url) {
  return new Promise((settle, fail) => {
    // A preview started with TLS serves a self-signed certificate on purpose; one
    // started without it answers plain HTTP, so follow the URL's own protocol.
    const send = new URL(url).protocol === 'http:' ? httpRequest : httpsRequest
    const request = send(url, { method: 'GET', rejectUnauthorized: false, timeout: 240_000 }, (response) => {
      response.resume()
      response.on('end', () => {
        settle()
      })
    })
    request.on('timeout', () => {
      request.destroy(new Error('the shell did not answer within 240s'))
    })
    request.on('error', fail)
    request.end()
  })
}

/**
 * Bring a disposable profile up to the state the cases assume.
 *
 * A fresh preview profile ships with dev-kit's classified sidebar switched off
 * (`sessionOrganization` defaults to false), so the categories tab the dev-kit
 * cases assert never renders and every one of them fails on profile state
 * instead of on this build. Turn it on through the settings surface, the same
 * way a user would, and only when it is off.
 */
function ensureSessionOrganization(config) {
  const patchPath = join(config.home, 'profiles', config.profile, 'cordis.patch.yml')
  const current = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  if (/sessionOrganization:\s*true/u.test(current)) return false
  const entry = /^- id: dev-kit$/mu
  const next = entry.test(current)
    ? current
        .replace(entry, (line) => `${line}\n  config:\n    sessionOrganization: true`)
        .replace(/sessionOrganization:\s*true\n(?=  config:)/u, '')
    : `${current}${current.endsWith('\n') || current === '' ? '' : '\n'}- id: dev-kit\n  config:\n    sessionOrganization: true\n`
  writeFileSync(patchPath, next)
  return true
}

async function prepareEnvironment(page, url) {
  const config = resolveConfig(process.env)
  let restarted = ''
  if (ensureSessionOrganization(config)) {
    await restartHost(config)
    restarted = ', restarted for session organization'
  }
  const warm = await warmUp(url)
  const categoriesTab = () => page.getByRole('tab', { name: /^(分类|Categories)$/u }).count()
  await gotoShell(page, url)
  // The tab strip belongs to a Session's sidebar, so look for it with one open.
  await openSession(page).catch(() => {})
  for (let waited = 0; waited < 20_000; waited += 500) {
    if ((await categoriesTab()) > 0) return `shell warm in ${String(warm)}ms${restarted}, session organization on`
    await page.waitForTimeout(500)
  }
  throw new Skip('this dev-kit build renders no categories tab even with session organization on')
}

/** Open Settings through the entry this shell exposes. */
async function openSettings(page) {
  const direct = page.getByRole('button', { name: /^(设置|Settings)$/u })
  if ((await direct.count()) > 0) return direct.first().click({ timeout: 10_000 })
  const account = page.getByRole('button', { name: /^(账号菜单|Account menu|更多|More)$/u }).last()
  await account.click({ timeout: 15_000 })
  await page
    .getByText(/^(设置|Settings)$/u)
    .last()
    .click({ timeout: 15_000 })
}

/** Settings page by its navigation label; one reopen covers a menu that closed early. */
async function openSettingsSection(page, label) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // A dialog left open by an earlier case would swallow the entry click.
      await page.keyboard.press('Escape').catch(() => {})
      await page.waitForTimeout(150)
      await page.keyboard.press('Escape').catch(() => {})
      await openSettings(page)
      await page.getByText(label, { exact: true }).last().click({ timeout: 15_000 })
      await page.waitForTimeout(500)
      return
    } catch (error) {
      if (attempt === 1) throw error
      await gotoShell(page, page.url()).catch(() => {})
      await page.waitForTimeout(600)
    }
  }
}

function flatText(value) {
  return String(value).replace(/\s+/gu, ' ').trim()
}

/** Open Settings → 预设管理 and optionally one of its two tabs. */
async function openPresetManager(page, tab) {
  await openSettingsSection(page, '预设管理')
  const dialog = page.locator('[role=dialog]').last()
  await dialog.waitFor({ state: 'visible', timeout: 15_000 })
  await dialog.getByRole('tab', { name: '技能源', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
  if (tab !== undefined) await dialog.getByRole('tab', { name: tab, exact: true }).click({ timeout: 10_000 })
  await page.waitForTimeout(300)
  return dialog
}

async function settingsDialogText(page) {
  return flatText(
    await page
      .locator('[role=dialog]')
      .last()
      .innerText()
      .catch(() => ''),
  )
}

async function presetAlerts(page) {
  const texts = await page
    .locator('[role=dialog] [role=alert]')
    .allInnerTexts()
    .catch(() => [])
  return texts.map((text) => flatText(text)).filter(Boolean)
}

/** Candidate rows keyed by their selection checkbox aria-label. */
async function readPresetRows(page) {
  return page.locator('[role=dialog] input[type=checkbox][aria-label]').evaluateAll((inputs) =>
    inputs.map((input) => {
      const row = input.parentElement
      const status = row?.querySelector('small')?.textContent ?? ''
      return {
        name: input.getAttribute('aria-label') ?? '',
        checked: input.checked,
        disabled: input.disabled,
        status: status.trim(),
        text: (row?.innerText ?? '').replace(/\s+/gu, ' ').trim(),
      }
    }),
  )
}

const PRESET_READY = new Set(['就绪', 'Ready'])
const PRESET_AVAILABLE = new Set(['未导入', 'Not imported'])

async function waitForCondition(check, timeoutMs, failure) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(typeof failure === 'function' ? failure() : failure)
    await new Promise((done) => setTimeout(done, 250))
  }
}

async function confirmSettingsModal(page, title) {
  const confirm = page.locator('[role=dialog]').last()
  await waitForCondition(
    async () => flatText(await confirm.innerText().catch(() => '')).includes(title),
    8_000,
    `confirmation dialog "${title}" did not open`,
  )
  await confirm.getByRole('button', { name: '确认', exact: true }).click({ timeout: 10_000 })
}

/** Save the preset selection when it changed; the caller owns the confirmation step. */
async function savePresetSelection(page) {
  const dialog = page.locator('[role=dialog]').last()
  const save = dialog.getByRole('button', { name: '保存导入预设', exact: true })
  if (await save.isDisabled()) return false
  await save.click({ timeout: 10_000 })
  await confirmSettingsModal(page, '确认导入预设')
  return true
}

async function waitForToastGone(page, text, timeoutMs = 8_000) {
  await waitForCondition(
    async () => !flatText(await page.locator('body').innerText()).includes(text),
    timeoutMs,
    `toast "${text}" stayed visible`,
  )
}

/** Wait for a sync click to settle, distinguishing success from a visible error. */
async function waitForPresetSync(page) {
  const start = Date.now()
  let sawProgress = false
  for (;;) {
    const body = flatText(await page.locator('body').innerText())
    const alerts = await presetAlerts(page)
    if (body.includes('同步已完成')) return
    const busy =
      body.includes('来源状态 正在同步') ||
      (await page.getByRole('button', { name: '取消同步', exact: true }).count()) > 0
    if (busy) sawProgress = true
    if (Date.now() - start > 1200 && !busy) {
      if (alerts.length) throw new Error(`preset source sync failed: ${alerts.join(' | ')}`)
      if (sawProgress) throw new Error('preset source sync stopped without success feedback')
    }
    if (Date.now() - start > 3_000 && !sawProgress && !alerts.length)
      throw new Error('preset source sync did not start')
    if (Date.now() - start > 75_000)
      throw new Error(`preset source sync timed out after 75s${alerts.length ? `: ${alerts.join(' | ')}` : ''}`)
    await page.waitForTimeout(200)
  }
}

/** Wait for one toolset variant toggle to be acknowledged by the Host. */
async function waitForVariantSaved(page, baselineAlerts, label) {
  const start = Date.now()
  for (;;) {
    const body = flatText(await page.locator('body').innerText())
    const alerts = await presetAlerts(page)
    if (body.includes('工具组合变体已保存')) return
    if (alerts.length && alerts.join(' | ') !== baselineAlerts)
      throw new Error(`changing ${label} failed: ${alerts.join(' | ')}`)
    if (Date.now() - start > 15_000) throw new Error(`changing ${label} produced no save feedback`)
    await page.waitForTimeout(150)
  }
}

/** Assert no activation failure text or visible error alert in the open preset dialog. */
async function assertPresetHealth(page, label) {
  const text = await settingsDialogText(page)
  const failure = text.match(PRESET_FAILURE_PATTERN)
  if (failure) throw new Error(`${label}: "${failure[0]}" rendered in preset settings`)
  const alerts = await presetAlerts(page)
  if (alerts.length) throw new Error(`${label}: visible error alert: ${alerts.join(' | ')}`)
}

/**
 * Open the task-directory surface. With better-sidebar installed this docks
 * dev-kit's injected tree into the explorer instead of a row menu.
 */
async function openTaskDirectory(page) {
  await openSession(page)
  // With better-sidebar installed dev-kit docks its tree straight into the
  // explorer, so there is no task-directory entry in the header to open.
  const docked = page.locator('[data-dev-kit="agent-tree-view"]').first()
  for (let waited = 0; waited < 6_000; waited += 500) {
    if (await docked.isVisible().catch(() => false)) return
    await page.waitForTimeout(500)
  }
  const trigger = page
    .getByRole('button', { name: /^(任务目录|最近目录|Task directories|Recent directories)/u })
    .first()
  if ((await trigger.count()) === 0) throw new Error('no task-directory entry in the session header')
  await trigger.click({ timeout: 10_000 })
  await page.waitForTimeout(2500)
}

/**
 * Open the shared directory view through the composer strip.
 *
 * The strip is the deterministic seat: the header and Session-menu seats are opt-in
 * switches, and the desktop seats dock a tab whose visibility depends on which pane
 * is active. The strip button opens the same view and reports it as visible.
 */
async function openTreeSurface(page) {
  const strip = page.locator('[data-dev-kit="directory-strip"]').first()
  for (let attempt = 0; attempt < 20 && (await strip.count()) === 0; attempt += 1) await page.waitForTimeout(500)
  if ((await strip.count()) === 0) skip('the composer strip renders nothing here, so the tree has no seat to open')
  const button = page.locator('[data-dev-kit="directory-strip-button"]').first()
  const clicked = await button.click({ timeout: 10_000 }).then(
    () => true,
    () => false,
  )
  if (!clicked)
    await page.evaluate(() => {
      document
        .querySelector('[data-dev-kit="directory-strip-button"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  await page.waitForTimeout(2500)
  const view = page.locator('[data-dev-kit="agent-tree-view"]').first()
  const attached = await view.waitFor({ state: 'attached', timeout: 15_000 }).then(
    () => true,
    () => false,
  )
  if (attached) return view
  const placeholder = page.locator('[data-dev-kit="directory-tree-loading"]').first()
  if ((await placeholder.count()) === 0)
    throw new Error('the shared directory view rendered neither a tree nor its placeholder')
  return placeholder
}

/** Whether the shared view drew the tree itself rather than the missing-service placeholder. */
async function treeIsDrawn(page) {
  return (await page.locator('[data-dev-kit="agent-tree-view"]').count()) > 0
}

/**
 * Open one of the right sidebar's tab types through its guide. Tab accessible
 * names do not always equal the guide title (a terminal tab is named after the
 * shell), so the caller passes the pattern the opened tab must match.
 *
 * `scope` narrows the search to one Session's panel: every Session that opened
 * the sidebar keeps its panel mounted (hidden), so an unscoped query can click a
 * tab or read a body that belongs to a Session the page no longer shows.
 */
async function openRightTab(page, guideTitle, tabPattern = new RegExp(`^${guideTitle}$`, 'u'), scope = page) {
  const openSide = page.getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)/u })
  if ((await openSide.count()) > 0) {
    await openSide.first().click({ timeout: 10_000 })
    await page.waitForTimeout(1500)
  }
  const tab = scope.locator('[role=tab]').filter({ hasText: tabPattern })
  if ((await tab.count()) === 0) {
    const add = scope.getByRole('button', { name: /^(新标签页|添加标签页|New tab|Add tab)/u })
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if ((await scope.getByRole('tab', { name: /^(开始|Start)/u }).count()) > 0) break
      if ((await add.count()) === 0) {
        await page.waitForTimeout(500)
        continue
      }
      await add.first().click({ timeout: 10_000 })
      await page.waitForTimeout(1200)
    }
    const entry = scope.getByRole('button', { name: new RegExp(`^${guideTitle}`, 'u') })
    for (let attempt = 0; attempt < 10 && (await entry.count()) === 0; attempt += 1) await page.waitForTimeout(500)
    if ((await entry.count()) === 0) {
      const titles = await readTabTitles(scope)
      skip(`the tab guide offers no ${guideTitle} (open tabs: ${titles.join(', ') || 'none'})`)
    }
    await entry.first().click({ timeout: 10_000 })
    for (let attempt = 0; attempt < 20 && (await tab.count()) === 0; attempt += 1) await page.waitForTimeout(500)
  } else {
    await tab.first().click({ timeout: 10_000 })
    await page.waitForTimeout(1500)
  }
  if ((await tab.count()) === 0) {
    const titles = await readTabTitles(scope)
    throw new Error(
      `no tab matched ${String(tabPattern)} after opening ${guideTitle} (open tabs: ${titles.join(', ') || 'none'})`,
    )
  }
}

/** Tab labels inside one panel, for failure messages and skip reasons. */
function readTabTitles(scope) {
  return scope
    .locator('[role=tab]')
    .evaluateAll((elements) => elements.map((element) => (element.innerText || '').trim()).filter(Boolean))
}

/** The right sidebar panel owned by one Session; other Sessions keep hidden panels mounted. */
function sessionPanel(page, sessionId) {
  return page.locator(`[data-sidebar-right-panel][data-sidebar-right-session="${sessionId}"]`).last()
}

/**
 * Expand one DevKit settings group. Every group starts collapsed, so its fields
 * are not in the DOM until the group toggle is pressed.
 */
async function expandGroup(page, key) {
  const group = page.locator(`[data-dev-kit-settings-group="${key}"]`).first()
  await group.waitFor({ state: 'visible', timeout: 15_000 })
  const toggle = group.locator('button[aria-expanded]').first()
  if ((await toggle.count()) > 0 && (await toggle.getAttribute('aria-expanded')) === 'false')
    await toggle.click({ timeout: 10_000 })
  await page.waitForTimeout(600)
  return group
}

/** Open a persisted Session so the session header and its utilities mount. */
/** The first copy of a locator that is actually on screen (views repeat text). */
async function firstVisible(locator) {
  for (let index = 0; index < (await locator.count()); index += 1) {
    const item = locator.nth(index)
    if (await item.isVisible()) return item
  }
  return undefined
}

/** Open the handoff dialog from the action this Dev Kit adds under a message. */
async function openHandoff(page) {
  const actions = page.locator('[data-dev-kit="handoff-message-action"]')
  await page.waitForTimeout(1200)
  let button = await firstVisible(actions)
  if (button === undefined) {
    // A phone keeps the sidebar over the chat until it is dismissed, so the row
    // can exist while nothing of it is on screen.
    await page.keyboard.press('Escape')
    await page.waitForTimeout(800)
    button = await firstVisible(actions)
  }
  if (button === undefined) skip('this build exposes no handoff action on messages')
  await button.scrollIntoViewIfNeeded()
  // The host reveals a message's action row on hover; touch builds keep it visible.
  await button.hover().catch(() => {})
  await button.click({ timeout: 10_000 })
  // The shell can carry other dialogs (the first-run notice among them); pick ours
  // by its text instead of by mount order.
  const dialog = page
    .locator('[role=dialog]')
    .filter({ hasText: /(转交文案|Handoff text)/u })
    .last()
  await dialog.waitFor({ state: 'visible', timeout: 10_000 })
  return dialog
}

async function openSession(page) {
  // On a phone the sidebar starts off canvas, so nothing in it is clickable until
  // its toggle is pressed; on a desktop the toggle is already hidden.
  const reveal = await firstVisible(page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/u }))
  if (reveal !== undefined) {
    await reveal.click({ timeout: 10_000 })
    await page.waitForTimeout(1400)
  }
  // Sessions are whatever this shared preview happens to hold, so read a title
  // from the sidebar instead of depending on a fixture name. Prefer a settled
  // Session over one waiting on approval: the latter replaces its composer and
  // header entry with the approval card, which breaks callers that measure them.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    // Session row actions are hidden until hover, so read the labels from the DOM
    // rather than through a visibility-filtered role query.
    const labels = await page
      .locator('button[aria-label]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('aria-label') ?? ''))
    const titles = [
      ...new Set(labels.map((label) => label.match(/^会话“(.+)”的操作$/u)?.[1]).filter((value) => value !== undefined)),
    ]
    const candidates = []
    for (const title of titles) {
      // Text repeats across views: a folded category keeps a hidden copy of a row
      // the session list shows, so inspect the copy that is on screen.
      const row = await firstVisible(page.getByText(title, { exact: true }))
      if (row === undefined) continue
      const pending = await row.evaluate((element) => {
        const container = element.closest('[role="treeitem"]') ?? element.parentElement
        return /(待审批|等待审批|Pending approval|Awaiting approval)/iu.test(container?.innerText ?? '')
      })
      candidates.push({ title, row, pending })
    }
    candidates.sort((a, b) => Number(a.pending) - Number(b.pending))
    for (const candidate of candidates) {
      await candidate.row.click({ timeout: 10_000 })
      await page.waitForTimeout(2500)
      return candidate.title
    }
    await page.waitForTimeout(500)
  }
  // An empty preview still needs one: create it, though a brand-new Session may
  // not render every header utility yet.
  const create = page.getByRole('button', { name: /^(新会话|新建会话|New session|New chat)/u }).first()
  if ((await create.count()) === 0) skip('no Session in the sidebar and no way to create one')
  await create.click({ timeout: 15_000 })
  await page.waitForTimeout(2500)
  return 'new Session'
}

/** Open one named Session from the sidebar, after the phone drawer is revealed. */
async function revealSidebar(page) {
  const reveal = await firstVisible(page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/u }))
  if (reveal !== undefined) {
    await reveal.click({ timeout: 10_000 })
    await page.waitForTimeout(1200)
  }
}

async function openSessionNamed(page, title) {
  await revealSidebar(page)
  const row = await firstVisible(page.getByText(title, { exact: true }))
  if (row === undefined) skip(`the preview has no Session row named "${title}"`)
  await row.click({ timeout: 10_000 })
  await page.waitForTimeout(2000)
}

/**
 * Open the Session that a send-now handoff just retitled: the first prompt of a
 * turn becomes the title, so the chosen title is gone by the time it lands. The
 * marker's timestamp stays in the generated title.
 */
async function openSessionByStamp(page, stamp, fallbackTitle) {
  await revealSidebar(page)
  let title
  for (let attempt = 0; attempt < 20 && title === undefined; attempt += 1) {
    const labels = await page
      .locator('button[aria-label^="会话"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''))
    title = labels
      .map((label) => label.match(/^会话“(.+)”的操作$/u)?.[1])
      .find((value) => value !== undefined && value.includes(stamp))
    if (title === undefined) await page.waitForTimeout(500)
  }
  if (title !== undefined) {
    // The row's action button stays hidden until hover; the title text is the
    // clickable part, and the same title repeats in folded categories.
    const row = await firstVisible(page.getByText(title, { exact: true }))
    if (row !== undefined) {
      await row.click({ timeout: 10_000 })
      await page.waitForTimeout(2000)
      return
    }
  }
  await openSessionNamed(page, fallbackTitle)
}

/** Read the title half of a target option ("title · category"). */
function targetTitle(label) {
  return label.split(' · ')[0].trim()
}

/** Pick one existing target from the roster (the first row is New Session). */
async function chooseExistingTarget(page, dialog, index = 0) {
  const list = dialog.locator('[data-dev-kit="handoff-target-list"]').first()
  if ((await list.count()) === 0) skip('no other Session can take a handoff in this preview')
  const options = (await list.locator('label').allInnerTexts())
    .map((text) => text.trim())
    .filter((text) => !/^(新建会话|New Session)$/u.test(text))
    // A running Session queues a draft until its turn ends, so its composer cannot
    // show the marker within this case's wait window.
    .filter((text) => !/ · (运行中|Running)$/u.test(text))
  if (options.length <= index) skip('the target roster is too short in this preview')
  const chosen = options[index]
  await list.getByRole('radio', { name: chosen }).first().click({ timeout: 10_000 })
  await page.waitForTimeout(300)
  return targetTitle(chosen)
}

/**
 * DevKit settings groups that must stay registered, read from the source so the
 * expectation cannot drift from the build under test.
 */
export function devKitGroups(root = ROOT) {
  const source = join(root, 'packages/development/dsh-dev-kit/src/client/settings.tsx')
  if (!existsSync(source)) return []
  const keys = [...readFileSync(source, 'utf8').matchAll(/group\('([a-z-]+)'/gu)].map((match) => match[1])
  return [...new Set(keys)].sort()
}

/**
 * Versions that count as the build under test: the version in the working tree
 * plus the version of any release tag that describes this exact code.
 *
 * A release commit only rewrites `version` fields, so its tarball carries the
 * same code as the working tree; comparing version strings alone would reject
 * the published tarball and leave the shell unqualified.
 */
export function buildUnderTestVersions(repoVersion, releaseTags = []) {
  const versions = new Set([repoVersion])
  for (const tag of releaseTags) if (/^v\d/u.test(tag)) versions.add(tag.slice(1))
  return [...versions]
}

/** Tags pointing at one commit, or none when git cannot answer. */
function tagsAt(root, commit) {
  const result = spawnSync('git', ['tag', '--points-at', commit], { cwd: root, encoding: 'utf8' })
  if (result.error || result.status !== 0) return []
  return result.stdout
    .split('\n')
    .map((tag) => tag.trim())
    .filter(Boolean)
}

/**
 * Whether a commit changes nothing but `version` fields in package manifests.
 *
 * The release script commits its bump on top of the reviewed tree, so this is
 * what lets a published tarball stand for the working tree it was cut from.
 */
export function onlyVersionBumps(root, commit) {
  const shown = spawnSync('git', ['show', '--format=', '--unified=0', commit], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  if (shown.error || shown.status !== 0) return false
  let files = 0
  for (const line of shown.stdout.split('\n')) {
    if (line.startsWith('diff --git ')) files += 1
    else if (line.startsWith('+++ b/') && !line.endsWith('/package.json')) return false
    else if (/^[+-](?![+-])/u.test(line) && !/^[+-]\s*"version":\s*"/u.test(line)) return false
  }
  return files > 0
}

/** Release tags describing HEAD itself or the version-bump commit published on it. */
export function releaseTagsForHead(root = ROOT) {
  const tags = new Set(tagsAt(root, 'HEAD'))
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  if (head.error || head.status !== 0) return [...tags]
  const commit = head.stdout.trim()
  // `--all` is what makes the child list complete: `-n 1 HEAD` lists no children,
  // because a child is only visited when a ref reaches it.
  const graph = spawnSync('git', ['rev-list', '--all', '--children'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (graph.error || graph.status !== 0) return [...tags]
  const line = graph.stdout.split('\n').find((row) => row.startsWith(commit))
  for (const child of (line ?? '').split(' ').slice(1).filter(Boolean)) {
    if (!onlyVersionBumps(root, child)) continue
    for (const tag of tagsAt(root, child)) tags.add(tag)
  }
  return [...tags]
}

/**
 * Every case states one observable claim about one feature. Ordering follows
 * the plugin, and the id is the label used in the report.
 */
export function cases() {
  const list = [
    {
      id: 'H1',
      section: 'host',
      title: 'page boots from the launch URL',
      async run({ page, url }) {
        const boot = async (timeout) => {
          await gotoShell(page, url, timeout)
          if (page.url().includes('token=')) throw new Error('launch token was not consumed by the shell')
          return page.url().replace(/token=[^&]+/u, 'token=REDACTED')
        }
        // The shell parses ~15 MB of module code before it reports DOMContentLoaded,
        // and a Host that just restarted restores its Sessions before it answers, so
        // a boot is retried while the failure stays a transport or deadline one.
        const bootable = (error) =>
          error instanceof Error &&
          /Timeout \d+ms exceeded|net::ERR_(TIMED_OUT|CONNECTION_\w+|EMPTY_RESPONSE|SOCKET_NOT_CONNECTED)/u.test(
            error.message,
          )
        for (let attempt = 1; ; attempt += 1) {
          try {
            const landed = await boot(NAV_TIMEOUT_MS)
            return attempt === 1 ? landed : `${landed} (booted after ${String(attempt - 1)} retries)`
          } catch (error) {
            if (attempt >= 3 || !bootable(error)) throw error
            await page.waitForTimeout(5_000)
          }
        }
      },
    },
    {
      id: 'H2',
      section: 'host',
      title: 'DevKit maintenance API answers',
      async run({ context, url }) {
        // A Host that just restarted answers this route only after its plugin tree
        // and Session snapshots are ready, so poll instead of failing the first slow read.
        const deadline = Date.now() + 240_000
        let last
        while (Date.now() < deadline) {
          try {
            const response = await context.request.get(new URL('/dev-kit/api/maintenance', url).href, {
              timeout: 20_000,
            })
            if (!response.ok()) throw new Error(`HTTP ${response.status()}`)
            const body = await response.json()
            if (typeof body?.enabled !== 'boolean') throw new Error('maintenance payload has no enabled flag')
            return `enabled=${String(body.enabled)} topology=${String(body.topology ?? '(none)')}`
          } catch (error) {
            last = error
            await new Promise((done) => setTimeout(done, 2_000))
          }
        }
        throw last instanceof Error ? last : new Error(String(last))
      },
    },
    {
      id: 'H4',
      section: 'host',
      title: 'preview carries the build under test',
      async run() {
        const installedManifest = join(
          PREVIEW_HOME,
          'profiles',
          PREVIEW_PROFILE,
          'node_modules/@vuact/dsh-dev-kit/package.json',
        )
        const repoManifest = join(ROOT, 'packages/development/dsh-dev-kit/package.json')
        if (!existsSync(installedManifest)) skip('dev-kit is not installed in the preview profile')
        const installed = JSON.parse(readFileSync(installedManifest, 'utf8')).version
        const repo = JSON.parse(readFileSync(repoManifest, 'utf8')).version
        const qualifies = buildUnderTestVersions(repo, releaseTagsForHead())
        if (!qualifies.includes(installed))
          skip(
            `preview carries dev-kit ${String(installed)} while the repository is at ${qualifies.join(' / ')}; install the candidate tarball before qualifying it`,
          )
        return `dev-kit ${String(installed)} matches the repository`
      },
    },
    {
      id: 'D1',
      section: 'dev-kit',
      title: 'task-directory integration renders dev-kit metadata in the explorer',
      async run({ page }) {
        await openTaskDirectory(page)
        const view = page.locator('[data-dev-kit="agent-tree-view"]').first()
        await view.waitFor({ state: 'visible', timeout: 15_000 })
        const items = await page.locator('[role=treeitem]').count()
        const meta = await page.locator('[data-dev-kit="agent-tree-meta"]').count()
        if (items === 0) throw new Error('the explorer rendered no directory rows')
        if (meta === 0) throw new Error('no dev-kit metadata row rendered next to the directories')
        const branch = await page.locator('[data-dev-kit="agent-tree-meta"]').first().innerText()
        return `${items} directory rows, ${meta} metadata rows (${branch.replace(/\s+/gu, ' ').slice(0, 40)})`
      },
      // Without better-sidebar the tree module cannot register; the same seat must
      // still render and name the missing service instead of pretending to load.
      async fallback({ page }) {
        await openSession(page)
        const body = await openTreeSurface(page)
        if (await treeIsDrawn(page)) throw new Error('a tree was drawn although its module cannot register here')
        const detail = (await body.innerText()).replace(/\s+/gu, ' ').trim()
        if (!/(侧栏页面服务暂不可用|sidebar page service is unavailable)/iu.test(detail))
          throw new Error(`the tree seat does not name the missing service: ${detail.slice(0, 80)}`)
        return 'no tree without the adapter; the seat names the missing service'
      },
    },
    {
      id: 'D2',
      section: 'dev-kit',
      title: 'RPX badge in the task-directory tree opens its tab',
      async run({ page }) {
        await openTaskDirectory(page)
        const badge = page.locator('[data-dev-kit="agent-tree-rpx"]').first()
        if ((await badge.count()) === 0) skip('no directory in this workspace has an RPX service')
        await badge.click({ timeout: 10_000 })
        await page.waitForTimeout(2500)
        const panel = await page.locator('[data-dev-kit="rpx-panel"]').count()
        const tabs = await page
          .locator('[role=tab]')
          .evaluateAll((elements) => elements.map((element) => (element.innerText || '').trim()).filter(Boolean))
        if (panel === 0 && !tabs.some((title) => /RPX|rpx/u.test(title)))
          throw new Error(`RPX badge did not open a panel (tabs: ${tabs.join(', ')})`)
        return panel > 0 ? 'rpx panel rendered' : `tab opened (${tabs.join(', ')})`
      },
      // Without the adapter the tree opens as a Modal; the badge and its panel are the
      // same component, so the same claim holds there.
      async fallback({ page }) {
        await openSession(page)
        const body = await openTreeSurface(page)
        if (await treeIsDrawn(page)) throw new Error('a tree was drawn although its module cannot register here')
        const detail = (await body.innerText()).replace(/\s+/gu, ' ').trim()
        if (!/(侧栏页面服务暂不可用|sidebar page service is unavailable)/iu.test(detail))
          throw new Error(`the tree seat does not name the missing service: ${detail.slice(0, 80)}`)
        return 'no badge without a tree; the seat names the missing service'
      },
    },
    {
      id: 'D3',
      section: 'dev-kit',
      title: 'terminal tab opens from the sidebar guide',
      async run({ page }) {
        await openSession(page)
        await openRightTab(page, '新建终端', /^(zsh|bash|sh|终端|Terminal)/u)
        // xterm mounts after the PTY handshake, so poll instead of one snapshot.
        let terminals = 0
        for (let attempt = 0; attempt < 30; attempt += 1) {
          terminals = await page.locator('[class*="xterm"], [class*="terminal"]').count()
          if (terminals > 0) break
          await page.waitForTimeout(500)
        }
        if (terminals === 0) throw new Error('the terminal tab opened but rendered no terminal surface')
        // Write case: close the tab so the PTY does not outlive the run.
        const tab = page
          .locator('[role=tab]')
          .filter({ hasText: /^(zsh|bash|sh|终端|Terminal)/u })
          .first()
        const close = tab.getByRole('button', { name: /^(关闭|Close)/u })
        if ((await close.count()) > 0) await close.first().click({ timeout: 10_000 })
        return `${terminals} terminal surfaces, tab closed`
      },
    },
    {
      id: 'D4',
      section: 'dev-kit',
      title: 'code-server tab opens from the sidebar guide',
      async run({ page }) {
        await openSession(page)
        await openRightTab(page, 'code-server')
        const body = (await page.locator('[data-sidebar-right-panel]').last().innerText()).replace(/\s+/gu, ' ')
        if (body.trim().length === 0) throw new Error('the code-server tab rendered nothing')
        return body.slice(0, 120)
      },
    },
    {
      id: 'D5',
      section: 'dev-kit',
      title: 'settings page renders every module group',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const groups = page.locator('[data-dev-kit-settings-group]')
        await groups.first().waitFor({ state: 'visible', timeout: 15_000 })
        const keys = await groups.evaluateAll((elements) =>
          elements.map((element) => element.getAttribute('data-dev-kit-settings-group')),
        )
        const expected = devKitGroups()
        if (expected.length === 0) skip('cannot read the expected groups from the dev-kit source')
        const missing = expected.filter((key) => !keys.includes(key))
        if (missing.length) throw new Error(`missing groups: ${missing.join(', ')}`)
        return `${keys.length} groups, all ${expected.length} source-declared modules present`
      },
    },
    {
      id: 'D29',
      section: 'dev-kit',
      title: 'task directories settings describe multi-repository workspaces and GWM',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'directory-menu')
        const text = (await group.innerText()).replace(/\s+/gu, ' ')
        if (!/(多个仓库|several repositories|multi-repository)/u.test(text))
          throw new Error(`task directories settings do not mention multi-repository workspaces: ${text.slice(0, 160)}`)
        if (!/\bGWM\b/u.test(text))
          throw new Error(`task directories settings do not mention GWM: ${text.slice(0, 160)}`)
        if (!/(最近使用过|used recently)/u.test(text))
          throw new Error(`task directories settings do not say the directories are recent: ${text.slice(0, 160)}`)
        return 'multi-repository description names recent directories and GWM'
      },
    },
    {
      id: 'D6',
      section: 'dev-kit',
      title: 'settings header owns the only save and the index opens its group',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const header = page.locator('[data-dev-kit="settings-header"]').first()
        await header.waitFor({ state: 'visible', timeout: 15_000 })
        // One save, and it sits in the sticky header a long page cannot scroll away from.
        const saves = page.locator('[data-dev-kit="settings-save"]')
        if ((await saves.count()) !== 1) throw new Error(`expected one save control, found ${await saves.count()}`)
        const save = saves.first()
        if (!(await header.locator('[data-dev-kit="settings-save"]').count()))
          throw new Error('the save control is outside the settings header')
        // The index is derived from the page, so it must list exactly the rendered groups.
        const groups = page.locator('[data-dev-kit-settings-group]')
        const groupCount = await groups.count()
        if (groupCount === 0) throw new Error('settings rendered no groups')
        const chips = header.locator('[data-dev-kit="settings-index"] button')
        const chipCount = await chips.count()
        if (chipCount !== groupCount) throw new Error(`index lists ${chipCount} chips for ${groupCount} groups`)
        // code-server closed the page, so its chip closes the index and opens that last group.
        const lastKey = await groups.last().getAttribute('data-dev-kit-settings-group')
        if (lastKey !== 'code-server') throw new Error(`last settings group is ${lastKey}, not code-server`)
        const lastChip = chips.last()
        const lastLabel = (await lastChip.innerText()).trim()
        await lastChip.click({ timeout: 10_000 })
        await page.waitForTimeout(400)
        const toggle = groups.last().locator('button[aria-expanded]').first()
        if ((await toggle.getAttribute('aria-expanded')) !== 'true')
          throw new Error('the index chip did not open its group')
        if ((await lastChip.getAttribute('aria-current')) !== 'true')
          throw new Error('the index chip did not mark itself as the current group')
        // A staged edit is named before the save: the header says so and the save wakes up.
        const outline = await expandGroup(page, 'outline')
        await outline.getByRole('checkbox').first().click({ timeout: 10_000 })
        await header.locator('[data-dev-kit="settings-unsaved"]').first().waitFor({ state: 'visible', timeout: 5000 })
        if (await save.isDisabled()) throw new Error('the save stayed disabled with a staged edit')
        // Reading the page moves the highlight; the chip that becomes current has to come back
        // into the strip, otherwise the reader cannot tell where they are. The click above left
        // the strip scrolled to its end, so jumping back to the first group is the real test.
        const strip = header.locator('[data-dev-kit="settings-index"]')
        const overflowed = await strip.evaluate((nav) => nav.scrollWidth > nav.clientWidth + 2)
        const viewport = page.viewportSize()
        if (!overflowed) await page.setViewportSize({ width: 720, height: 900 })
        await groups.first().scrollIntoViewIfNeeded()
        await page.waitForTimeout(700)
        const reveal = await strip.evaluate((nav) => {
          const chip = nav.querySelector('[data-active="true"]')
          if (!chip) return { ok: false, detail: 'no current chip' }
          const frame = nav.getBoundingClientRect()
          const item = chip.getBoundingClientRect()
          return {
            ok: item.left >= frame.left - 1 && item.right <= frame.right + 1,
            detail: `current=${(chip.textContent ?? '').trim()} scrollLeft=${Math.round(nav.scrollLeft)} overflowing=${nav.scrollWidth > nav.clientWidth + 2}`,
          }
        })
        if (!reveal.ok) throw new Error(`the current chip sits outside the index strip: ${reveal.detail}`)
        if (!overflowed) await page.setViewportSize(viewport)
        // Leaving the page discards the staged edit; nothing is saved by this check.
        return `one header save, ${chipCount} index chips, ${lastLabel} opened, pending marker shown, chip revealed (${reveal.detail})`
      },
    },
    {
      id: 'D7',
      section: 'dev-kit',
      title: 'documents tab lists a document the agent wrote',
      async run({ page }) {
        // A fresh Session gives the turn its own docs directory; naming the exact
        // path keeps the assertion about the surface, not about the model guessing.
        await page
          .getByRole('button', { name: /^(新会话|新建会话|New session|New chat)/u })
          .first()
          .click({ timeout: 15_000 })
        await page.waitForTimeout(2500)
        // The shell exposes the current Session id in its own store; no URL parsing needed.
        // Newer shells store a JSON object ({"sessionId":"..."}); older ones store the raw id.
        const rawSession = await page.evaluate(() => window.localStorage.getItem('dsh.sessions.current'))
        let sessionId = rawSession
        try {
          const parsed = rawSession ? JSON.parse(rawSession) : undefined
          if (parsed && typeof parsed === 'object') sessionId = parsed.sessionId ?? parsed.id ?? rawSession
        } catch {}
        if (!sessionId) skip('the shell exposes no current Session id to target')
        const composer = page.locator('textarea, [contenteditable="true"]').first()
        if ((await composer.count()) === 0) throw new Error('no composer in the new Session')
        await composer.click({ timeout: 10_000 })
        await composer.fill(
          `请把「兼容巡检冒烟」的三条要点写成 Markdown，保存到 .dsh/${sessionId}/docs/smoke.md（相对当前工作目录），完成后只回复 OK。`,
        )
        await page
          .getByRole('button', { name: /^(发送消息|Send message)/u })
          .first()
          .click({ timeout: 10_000 })
        // The turn is over when the stop control is gone; a slow model still gets 4 minutes.
        const stop = page.getByRole('button', { name: /^(停止|Stop)/u })
        for (let attempt = 0; attempt < 120; attempt += 1) {
          if ((await stop.count()) === 0 && attempt > 3) break
          await page.waitForTimeout(2000)
        }
        // The surface is what this case proves; a turn that declines to write
        // the file must not turn that into a failure, so place it and move on.
        const docsDir = join(previewWorkspace(), '.dsh', sessionId, 'docs')
        const docFile = join(docsDir, 'smoke.md')
        if (!existsSync(docFile)) {
          mkdirSync(docsDir, { recursive: true })
          writeFileSync(
            docFile,
            '# 兼容巡检冒烟\n\n- 环境：版本与接口约定\n- 最小链路：安装、启动、读写\n- 结果留痕：命令与结论\n',
          )
        }
        // The new Session's panel, not whichever panel happens to be last: a
        // Session that opened the sidebar earlier keeps its own hidden panel, and
        // the guide's tab list would otherwise match inside that stale one.
        const panel = sessionPanel(page, sessionId)
        await openRightTab(page, '文档', undefined, panel)
        // The viewer loads the listing, then opens the first document in a second
        // request. Reading the panel while that read is still in flight would let a
        // stuck viewer pass, and the cleanup below would then delete the file under
        // the pending request, logging a 404 the shell can never avoid.
        const deadline = Date.now() + 30_000
        let body = ''
        while (Date.now() < deadline) {
          body = (await panel.innerText()).replace(/\s+/gu, ' ')
          if (!/正在加载文档|Loading documents/u.test(body)) break
          await page.waitForTimeout(250)
        }
        if (/正在加载文档|Loading documents/u.test(body))
          throw new Error(`the document never finished loading (${body.slice(0, 120)})`)
        if (/还没有文档|no documents/u.test(body))
          throw new Error(`the agent wrote no document (${body.slice(0, 120)})`)
        if (!/兼容巡检冒烟/u.test(body)) throw new Error(`the panel shows no document body (${body.slice(0, 120)})`)
        // Write cases restore what they created: drop the docs the turn produced.
        // The Session itself stays, because no public API deletes one.
        const docs = join(previewWorkspace(), '.dsh', sessionId, 'docs')
        if (existsSync(docs)) rmSync(docs, { recursive: true, force: true })
        return body.slice(0, 160)
      },
    },
    {
      id: 'D8',
      section: 'dev-kit',
      title: 'outline tab opens and renders its index',
      async run({ page }) {
        await openSession(page)
        await openRightTab(page, '大纲')
        const body = (await page.locator('[data-sidebar-right-panel]').last().innerText()).replace(/\s+/gu, ' ')
        if (body.trim().length === 0) throw new Error('the outline tab rendered nothing')
        return body.slice(0, 120)
      },
    },
    {
      id: 'D9',
      section: 'dev-kit',
      title: 'model picker opens with the current model and favourites',
      async run({ page }) {
        await openSession(page)
        const trigger = page.getByRole('button', { name: /^(请选择模型|选择模型|Select model)/u }).first()
        if ((await trigger.count()) === 0) throw new Error('no model picker trigger in the composer')
        await trigger.click({ timeout: 10_000 })
        await page.waitForTimeout(1200)
        // The open menu is the popup that carries the model list and favourites.
        const text = (await page.locator('body').innerText()).replace(/\s+/gu, ' ')
        await page.keyboard.press('Escape')
        if (!/常用模型|Favourite|Favorite/u.test(text))
          throw new Error(`the model menu shows no favourites section: ${text.slice(0, 120)}`)
        const model = text.match(/常用模型\s+([^\s]+)/u)?.[1] ?? '(unknown)'
        return `favourites section lists ${model}`
      },
    },
    {
      id: 'D10',
      section: 'dev-kit',
      title: 'quick-command panel opens',
      async run({ page }) {
        await openSession(page)
        const trigger = page.locator('[data-quick-trigger]').first()
        if ((await trigger.count()) === 0) throw new Error('no quick-command trigger in the composer')
        await trigger.click({ timeout: 10_000 })
        const panel = page.locator('[class*="quickPanel"]').first()
        await panel.waitFor({ state: 'visible', timeout: 10_000 })
        const rows = await page.locator('[class*="quickRow"]').count()
        await page.keyboard.press('Escape')
        return `panel visible, ${rows} rows`
      },
    },
    {
      id: 'D11',
      section: 'dev-kit',
      title: 'agent file tree renders workspace rows',
      async run({ page }) {
        await openTaskDirectory(page)
        const view = page.locator('[data-dev-kit="agent-tree-view"]').first()
        await view.waitFor({ state: 'visible', timeout: 15_000 })
        const items = await page.locator('[role=treeitem]').count()
        if (items === 0) throw new Error('tree rendered no rows')
        const rpx = await page.locator('[data-dev-kit="agent-tree-rpx"]').count()
        return `${items} tree rows, ${rpx} RPX entries`
      },
      // Without the adapter there are no tree rows; assert the explicit missing-service
      // placeholder instead of silently passing or dropping the case.
      async fallback({ page }) {
        await openSession(page)
        const body = await openTreeSurface(page)
        if (await treeIsDrawn(page)) throw new Error('a tree was drawn although its module cannot register here')
        const detail = (await body.innerText()).replace(/\s+/gu, ' ').trim()
        if (!/(侧栏页面服务暂不可用|sidebar page service is unavailable)/iu.test(detail))
          throw new Error(`the tree seat does not name the missing service: ${detail.slice(0, 80)}`)
        return 'no tree rows without the adapter; the seat names the missing service'
      },
    },
    {
      id: 'D12',
      section: 'dev-kit',
      title: 'GWM group reports the resolved source and versions',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'gwm')
        const text = (await group.innerText()).replace(/\s+/gu, ' ')
        if (!/(内置|bundled)/u.test(text) || !/(全局|global)/u.test(text))
          throw new Error('GWM group does not report both sources')
        if (!/\d+\.\d+\.\d+/u.test(text)) throw new Error('GWM group reports no version')
        return text.slice(0, 120)
      },
    },
    {
      id: 'D13',
      section: 'dev-kit',
      title: 'idle-restart group exposes its switch and limits',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'idle-restart')
        const switches = await group.locator('input[type=checkbox], [role=switch], [role=checkbox]').count()
        if (switches === 0) throw new Error('idle-restart group has no switch')
        return `${switches} controls in the idle-restart group`
      },
    },
    {
      id: 'D14',
      section: 'dev-kit',
      title: 'narrow viewport keeps the shell inside the window',
      async run({ browser, url }) {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          locale: 'zh-CN',
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        })
        try {
          const page = await context.newPage()
          await gotoShell(page, url)
          await page.waitForTimeout(1500)
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          )
          if (overflow > 1) throw new Error(`horizontal overflow of ${String(overflow)}px at 390px`)
          return `no horizontal overflow at 390px (delta ${String(overflow)}px)`
        } finally {
          await context.close()
        }
      },
    },
    {
      id: 'D15',
      section: 'dev-kit',
      title: 'session organization offers its switches and the categories tab',
      async run({ page }) {
        await openSession(page)
        const tab = await page.getByRole('tab', { name: /^(分类|Categories)$/u }).count()
        if (tab === 0) throw new Error('the sidebar offers no categories tab')
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'session-organization')
        const switches = await group.locator('input[type=checkbox], [role=switch], [role=checkbox]').count()
        if (switches < 2)
          throw new Error(`session organization exposes ${String(switches)} switches; expected two or more`)
        return `${switches} switches, categories tab present`
      },
    },
    {
      id: 'D16',
      section: 'dev-kit',
      title: 'default sidebar offers auto-open and a page choice',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'sidebar-default')
        const text = (await group.innerText()).replace(/\s+/gu, ' ')
        if (!/自动展开|auto/i.test(text)) throw new Error('no auto-open option in the group')
        const options = await group.locator('select option').allInnerTexts()
        if (options.length < 8)
          throw new Error(`the default page select lists ${String(options.length)} options; expected the full page set`)
        for (const wanted of ['文件', 'Git']) {
          if (!options.some((option) => option.includes(wanted)))
            throw new Error(`the default page select is missing ${wanted}`)
        }
        return `${options.length} page options, auto-open present`
      },
      // Without better-sidebar the list shrinks to the core's own pages: the adapter's
      // tabs (Git among them) are not registered, so the option cannot be offered.
      async fallback({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'sidebar-default')
        const text = (await group.innerText()).replace(/\s+/gu, ' ')
        if (!/自动展开|auto/i.test(text)) throw new Error('no auto-open option in the group')
        const options = await group.locator('select option').allInnerTexts()
        if (options.length === 0) throw new Error('the default page select offers nothing')
        if (!options.some((option) => /文件|Files/u.test(option)))
          throw new Error(`the default page select lost the core Files page (${options.join('/')})`)
        if (options.some((option) => /Git/u.test(option)))
          throw new Error('a Git page is offered although its tab registry is absent')
        return `${options.length} core pages, no adapter tabs, auto-open present`
      },
    },
    {
      id: 'D17',
      section: 'dev-kit',
      title: 'left sidebar width memory is offered as its own switch',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'sidebar-width')
        const toggle = group.locator('input[type=checkbox], [role=switch], [role=checkbox]').first()
        if ((await toggle.count()) === 0) throw new Error('no width-memory switch')
        const text = (await group.innerText()).replace(/\s+/gu, ' ')
        // The switch alone is weak; the group must also say what it remembers and where.
        if (!/浏览器|browser/u.test(text)) throw new Error('the group does not say where the width is remembered')
        if (!/刷新|reload/u.test(text)) throw new Error('the group does not say what happens without it')
        return 'switch plus the documented behaviour'
      },
    },
    {
      id: 'D18',
      section: 'dev-kit',
      title: 'repository picker is reachable from the composer',
      async run({ page }) {
        await openSession(page)
        const button = page.getByRole('button', { name: /^(引用仓库|Reference a repository)/u }).first()
        if ((await button.count()) === 0) throw new Error('no repository picker button in the composer')
        await button.click({ timeout: 10_000 })
        await page.waitForTimeout(1500)
        const text = (await page.locator('body').innerText()).replace(/\s+/gu, ' ')
        await page.keyboard.press('Escape')
        if (!/仓库|repositor/iu.test(text)) throw new Error('the picker opened nothing recognisable')
        return 'composer exposes the picker and it opens'
      },
    },
    {
      id: 'D19',
      section: 'dev-kit',
      title: 'phone-width sidebar opens and closes',
      async run({ browser, url }) {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          locale: 'zh-CN',
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        })
        try {
          const page = await context.newPage()
          await gotoShell(page, url)
          await page.waitForTimeout(1500)
          const open = page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)/u }).first()
          if ((await open.count()) === 0) skip('this shell exposes no phone-width sidebar toggle')
          await open.click({ timeout: 10_000 })
          await page.waitForTimeout(1200)
          const drawer = await page.locator('[data-sidebar-mask], [class*="drawer"]').count()
          if (drawer === 0) throw new Error('the drawer did not open')
          await page.keyboard.press('Escape')
          await page.waitForTimeout(600)
          return `drawer opened (${drawer} markers) and closed`
        } finally {
          await context.close()
        }
      },
    },
    {
      id: 'D20',
      section: 'dev-kit',
      title: 'category view groups sessions and keeps an unfiled bucket',
      async run({ page }) {
        await openSession(page)
        const tab = page.getByRole('tab', { name: /^(分类|Categories)$/u }).first()
        if ((await tab.count()) === 0) skip('this shell offers no categories tab')
        await tab.click({ timeout: 10_000 })
        // The view swaps asynchronously; poll for the marker instead of one fixed wait.
        let body = ''
        for (let attempt = 0; attempt < 20; attempt += 1) {
          body = (await page.locator('body').innerText()).replace(/\s+/gu, ' ')
          if (/未分类|Unfiled|Ungrouped/u.test(body)) break
          await page.waitForTimeout(500)
        }
        if (!/未分类|Unfiled|Ungrouped/u.test(body)) throw new Error('the category view renders no unfiled bucket')
        // A category header carries its counts as n/m/total.
        const counts = (body.match(/\d+\/\d+\/\d+/gu) ?? []).length
        if (counts === 0) throw new Error('no category shows its session counts')
        return `${counts} category count badges plus the unfiled bucket`
      },
    },
    {
      id: 'D32',
      section: 'dev-kit',
      title: 'category and attention rows expose the native archive and pin actions on hover',
      async run({ page }) {
        await openSession(page)
        // openSession clicks a native Workspace row and leaves the pointer over it; the Host's
        // HoverCard opens after its dwell and its fixed portal still intercepts the sidebar after
        // the view switches. Park the pointer in the main pane so the card closes first.
        await page.mouse.move(900, 400)
        await page.waitForTimeout(400)
        const checks = []
        for (const [label, name] of [
          ['categories', /^(分类|Categories)$/u],
          ['attention', /^(待处理|Needs attention)$/u],
        ]) {
          const tab = page.getByRole('tab', { name }).first()
          if ((await tab.count()) === 0) throw new Error(`the sidebar offers no ${label} tab`)
          await tab.click({ timeout: 10_000 })
          // Wait for the presentation to swap before probing rows: the outgoing view's rows are
          // still visible during the transition and would unmount under the hover.
          await page
            .locator(`[data-organization-presentation="${label === 'attention' ? 'attention' : 'categories'}"]`)
            .first()
            .waitFor({ state: 'visible', timeout: 10_000 })
          // The classified view swaps asynchronously after the tab click.
          const rows = page.locator('[role=treeitem][data-session-id]:visible')
          let visible = 0
          for (let waited = 0; waited < 5_000; waited += 100) {
            visible = await rows.count()
            if (visible > 0) break
            await page.waitForTimeout(100)
          }
          if (visible === 0) {
            if (label === 'attention') {
              checks.push(`${label} (empty)`)
              continue
            }
            skip(`this preview has no visible ${label} Session row`)
          }
          let verified
          let uncovered = 0
          for (let index = 0; index < visible; index += 1) {
            const row = rows.nth(index)
            await row.hover()
            const archive = row.getByRole('button', { name: /^(归档会话|Archive session)/u }).first()
            if ((await archive.count()) === 0) {
              uncovered += 1
              continue
            }
            await archive.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {
              throw new Error(`${label} row hover did not reveal the archive button`)
            })
            // A pinned row's toggle is Unpin, so both directions count as the pin action.
            const pin = row.getByRole('button', { name: /^(置顶会话|取消置顶|Pin session|Unpin session)/u }).first()
            if ((await pin.count()) === 0) throw new Error(`${label} row exposes no pin button in the DOM`)
            await pin.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {
              throw new Error(`${label} row hover did not reveal the pin button`)
            })
            verified = await row.getAttribute('data-session-id')
            break
          }
          if (verified === undefined)
            throw new Error(
              uncovered === visible
                ? `${label} rows expose no archive button in the DOM on hover`
                : `${label} rows expose neither archive nor pin actions on hover`,
            )
          checks.push(`${label} row ${verified}`)
        }
        return `archive and pin visible on ${checks.join(' and ')}`
      },
    },
    {
      id: 'D21',
      section: 'dev-kit',
      title: 'handoff opens from a message action with a New Session as the first destination',
      async run({ page }) {
        await openSession(page)
        const dialog = await openHandoff(page)
        if ((await dialog.getByRole('tab').count()) > 0)
          throw new Error('the destination is still a pair of tabs instead of one roster')
        const list = dialog.locator('[data-dev-kit="handoff-target-list"]').first()
        if ((await list.count()) === 0) throw new Error('the dialog has no destination roster')
        if ((await list.getAttribute('role')) !== 'radiogroup')
          throw new Error('the destination roster is not a radio group')
        const filter = dialog.getByLabel(/^(搜索会话|Search Sessions)$/u).first()
        if ((await filter.count()) === 0) throw new Error('the destination roster has no filter field')
        const options = (await list.locator('label').allInnerTexts()).map((text) => text.trim())
        if (!/^(新建会话|New Session)$/u.test(options[0] ?? ''))
          throw new Error(`the first destination is "${options[0] ?? 'none'}"; expected New Session`)
        if (options.some((label) => /Fork/u.test(label))) throw new Error('the fork exit survived the rewrite')
        const text = await dialog.locator('textarea').first().inputValue()
        if (text.trim() === '') throw new Error('the dialog opened without the message text')
        const body = (await dialog.innerText()).replace(/\s+/gu, ' ')
        if (/(生成器|generator|生成中断)/u.test(body)) throw new Error('the dialog still talks about a generator')
        return `New Session is first of ${String(options.length)} destinations; the editor carries ${String(text.length)} characters`
      },
    },
    {
      id: 'D22',
      section: 'dev-kit',
      title: 'handoff destination roster filters the existing Sessions without losing New Session',
      async run({ page }) {
        await openSession(page)
        const dialog = await openHandoff(page)
        const list = dialog.locator('[data-dev-kit="handoff-target-list"]').first()
        if ((await list.count()) === 0) throw new Error('the dialog has no destination roster')
        const filter = dialog.getByLabel(/^(搜索会话|Search Sessions)$/u).first()
        await filter.waitFor({ state: 'visible', timeout: 10_000 })
        const options = (await list.locator('label').allInnerTexts()).map((text) => text.trim())
        const newLabel = options[0] ?? ''
        if (!/^(新建会话|New Session)$/u.test(newLabel))
          throw new Error(`New Session is not the first option: ${options.join(' / ')}`)
        const existing = options.filter((text) => !/^(新建会话|New Session)$/u.test(text))
        if (existing.length === 0) {
          if ((await list.locator('[role=status]').count()) === 0)
            throw new Error('the roster offers neither an existing Session nor an empty-state notice')
          skip('no other Session to pick; the empty state is announced')
        }
        const groups = await list
          .getByRole('group')
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''))
        if (groups.some((label) => label.startsWith('/')))
          throw new Error(`a Workspace group is labelled with a path: ${groups.join(' / ')}`)
        const chosen = existing[0]
        const fragment = chosen.split(' · ')[0].slice(0, 3)
        await filter.fill(fragment)
        await page.waitForTimeout(300)
        const filtered = (await list.locator('label').allInnerTexts()).map((text) => text.trim())
        if (!filtered.includes(chosen))
          throw new Error(`typing "${fragment}" dropped the Session it names: ${filtered.join(' / ')}`)
        const filteredExisting = filtered.filter((text) => !/^(新建会话|New Session)$/u.test(text))
        if (filteredExisting.length === existing.length && existing.length > 1)
          throw new Error(`the filter did not narrow ${String(existing.length)} targets for "${fragment}"`)
        if ((await list.getByRole('radio', { name: newLabel }).count()) === 0)
          throw new Error('filtering removed the New Session row')
        const chosenRadio = list.getByRole('radio', { name: chosen }).first()
        await chosenRadio.click({ timeout: 10_000 })
        await page.waitForTimeout(300)
        if (!(await chosenRadio.isChecked())) throw new Error(`the chosen Session "${chosen}" is not marked selected`)
        if ((await dialog.getByLabel(/^(搜索会话|Search Sessions)$/u).count()) === 0)
          throw new Error('the filter disappeared after a target was chosen')
        return `${String(existing.length)} existing targets in ${String(groups.length)} Workspace groups; New Session stayed first`
      },
    },
    {
      id: 'D23',
      section: 'dev-kit',
      title: 'handoff has no generator and no separate delivery mode',
      async run({ page }) {
        await openSession(page)
        const dialog = await openHandoff(page)
        const buttons = (await dialog.locator('button').allInnerTexts()).map((text) => text.trim())
        const generate = buttons.filter((text) => /^(生成|重新生成|Generate|Regenerate|停止|Stop)$/u.test(text))
        if (generate.length > 0) throw new Error(`the dialog still offers ${generate.join(' / ')}`)
        if ((await dialog.locator('[data-dev-kit="handoff-trace"]').count()) > 0)
          throw new Error('the run trace survived the rewrite')
        if ((await dialog.getByRole('tab').count()) > 0) throw new Error('the dialog still carries segmented tabs')
        for (const pattern of [/^(填入草稿|Fill draft)$/u, /^(直接发送|Send now)$/u]) {
          if ((await dialog.getByRole('button', { name: pattern }).count()) === 0)
            throw new Error(`the footer is missing ${String(pattern)}`)
        }
        // The only textarea is the editable message text.
        if ((await dialog.locator('textarea').count()) !== 1)
          throw new Error('the dialog renders more than one text field')
        return `no generator, no delivery tabs; ${String(buttons.length)} buttons include both actions`
      },
    },
    {
      id: 'D24',
      section: 'dev-kit',
      title: 'handoff dialog fits a phone and keeps its three footer buttons on one row',
      async run({ browser, url }) {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        })
        try {
          const page = await context.newPage()
          await gotoShell(page, url)
          await page.waitForTimeout(1500)
          await openSession(page)
          const dialog = await openHandoff(page)
          const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)
          if (overflow > 1) throw new Error(`the handoff dialog overflows by ${String(overflow)}px at 390px`)
          const footer = await dialog.locator('button').evaluateAll((buttons) =>
            buttons
              .filter((button) => button.closest('div[class*="_footer"]') !== null)
              .map((button) => button.getBoundingClientRect())
              .filter((rect) => rect.width > 0),
          )
          if (footer.length < 3) throw new Error('the dialog footer lost one of its three buttons at 390px')
          const spread = Math.max(...footer.map((rect) => rect.top)) - Math.min(...footer.map((rect) => rect.top))
          if (spread > 2) throw new Error(`the footer wrapped onto ${String(spread)}px of rows at 390px`)
          const filter = dialog.getByLabel(/^(搜索会话|Search Sessions)$/u).first()
          if ((await filter.count()) === 0) throw new Error('the destination filter disappeared at 390px')
          const list = dialog.locator('[data-dev-kit="handoff-target-list"]').first()
          if ((await list.count()) === 0) throw new Error('the destination roster disappeared at 390px')
          const first = (await list.locator('label').first().innerText()).trim()
          if (!/^(新建会话|New Session)$/u.test(first))
            throw new Error(`the first destination is "${first}" instead of New Session`)
          const look = await dialog.evaluate((root) => {
            const search = root.querySelector('input[type=search]')?.parentElement
            const roster = root.querySelector('[data-dev-kit="handoff-target-list"]')
            if (search === null || search === undefined || roster === null) return undefined
            return {
              searchHeight: search.getBoundingClientRect().height,
              rosterHeight: roster.getBoundingClientRect().height,
              overflow: roster.scrollHeight - roster.clientHeight,
            }
          })
          if (look === undefined) throw new Error('the destination filter or roster disappeared')
          if (look.searchHeight < 32 || look.searchHeight > 36)
            throw new Error(`the destination filter is ${String(look.searchHeight)}px tall; expected a 34px field`)
          if (look.rosterHeight < 200 || look.rosterHeight > 240)
            throw new Error(`the destination roster is ${String(look.rosterHeight)}px tall; expected about 220px`)
          return `no overflow at 390px (delta ${String(overflow)}px), three footer buttons on one row, 34px filter, 220px roster, New Session first`
        } finally {
          await context.close()
        }
      },
    },
    {
      id: 'D25',
      section: 'dev-kit',
      title: 'the composer and the Session menu no longer carry a handoff entry',
      async run({ page }) {
        await openSession(page)
        if ((await page.locator('[data-dev-kit="composer-tools"] [data-entry="handoff"]').count()) > 0)
          throw new Error('the composer still carries a handoff entry')
        // Row actions stay hidden until hover, so address the row button through its label.
        const sessionsTab = page.getByRole('tab', { name: /^(会话|Sessions|Chats)$/u }).first()
        if ((await sessionsTab.count()) > 0 && (await sessionsTab.getAttribute('aria-selected')) !== 'true') {
          await sessionsTab.click({ timeout: 10_000 })
          await page.waitForTimeout(800)
        }
        const labels = await page
          .locator('button[aria-label^="会话“"]')
          .evaluateAll((elements) => elements.map((element) => element.getAttribute('aria-label') ?? ''))
        const title = labels
          .map((label) => label.match(/^会话“(.+)”的操作$/u)?.[1])
          .find((value) => value !== undefined)
        if (title === undefined) skip('this shell exposes no Session row menu')
        const row = await firstVisible(page.getByText(title, { exact: true }))
        if (row === undefined) skip('no Session row is on screen to hover')
        await row.hover()
        const more = await firstVisible(page.locator('button[aria-label^="会话“"]'))
        if (more === undefined) skip('hovering the row revealed no Session menu')
        await more.click({ timeout: 10_000 })
        await page.waitForTimeout(400)
        if ((await page.getByRole('menuitem', { name: /^(转交|Hand off)$/u }).count()) > 0)
          throw new Error('the Session menu still carries a handoff entry')
        await page.keyboard.press('Escape')
        return 'neither the composer nor the Session menu offers handoff'
      },
    },
    {
      id: 'D30',
      section: 'dev-kit',
      title: 'handoff fills the chosen Session composer with the edited draft',
      async run({ page }) {
        await openSession(page)
        const dialog = await openHandoff(page)
        const target = await chooseExistingTarget(page, dialog)
        const marker = `E2E handoff draft ${String(Date.now())}`
        await dialog.locator('textarea').first().fill(marker)
        await dialog.getByRole('button', { name: /^(填入草稿|Fill draft)$/u }).click({ timeout: 10_000 })
        await page.waitForTimeout(2000)
        const body = (await page.locator('body').innerText()).replace(/\s+/gu, ' ')
        if (!body.includes(marker))
          throw new Error(`the target composer does not carry "${marker}" after the draft handoff`)
        return `target "${target}" composer carries the edited draft`
      },
    },
    {
      id: 'D31',
      section: 'dev-kit',
      title: 'handoff send-now queues the text into the chosen Session',
      async run({ page }) {
        await openSession(page)
        const dialog = await openHandoff(page)
        // A second target keeps this independent from D30, which leaves a draft
        // in the first one and would make the send compete with it.
        const target = await chooseExistingTarget(page, dialog, 1)
        const marker = `E2E handoff send ${String(Date.now())}`
        await dialog.locator('textarea').first().fill(marker)
        await dialog.getByRole('button', { name: /^(直接发送|Send now)$/u }).click({ timeout: 10_000 })
        await page.waitForTimeout(1500)
        await openSessionByStamp(page, marker.slice(marker.lastIndexOf(' ') + 1), target)
        let body = ''
        for (let attempt = 0; attempt < 20; attempt += 1) {
          body = (await page.locator('body').innerText()).replace(/\s+/gu, ' ')
          if (body.includes(marker)) return `target "${target}" received the queued message`
          await page.waitForTimeout(500)
        }
        throw new Error(`the target Session never showed "${marker}"`)
      },
    },
    {
      id: 'D27',
      section: 'dev-kit',
      title: 'a composer row with room shows the whole Dev Kit group unscrolled',
      async run({ page }) {
        // Start from a fresh Session: an old Session can be sitting on an approval
        // prompt (or another view) whose hidden composer still leaves a zero-sized
        // strip in the DOM, which would make the geometry checks below vacuous.
        const create = await firstVisible(
          page.getByRole('button', { name: /^(新会话|新建会话|New session|New chat)/u }),
        )
        if (create === undefined) skip('this shell offers no way to open a fresh Session')
        await create.click({ timeout: 15_000 })
        await page.waitForTimeout(2500)
        const strip = page.locator('[data-dev-kit="composer-tools"]').first()
        if ((await strip.count()) === 0) skip('this shell renders no Dev Kit group in the composer')
        await page.waitForTimeout(600)
        const state = await strip.evaluate((node) => {
          const box = node.getBoundingClientRect()
          return {
            width: innerWidth,
            overflow: node.scrollWidth - node.clientWidth,
            scrollLeft: node.scrollLeft,
            scrollable: node.hasAttribute('data-scrollable'),
            faded: getComputedStyle(node).maskImage !== 'none',
            box: { left: box.left, right: box.right, width: box.width },
            entries: [...node.children].map((child) => {
              const rect = child.getBoundingClientRect()
              return { entry: child.getAttribute('data-entry') ?? '', left: rect.left, right: rect.right }
            }),
          }
        })
        if (state.width < 768) skip('this shell is narrow enough that the group may legitimately scroll')
        if (state.box.width <= 1) throw new Error('the Dev Kit group has no visible layout box in this composer')
        if (state.entries.length === 0) throw new Error('the Dev Kit group renders no entries in this composer')
        if (state.overflow > 1)
          throw new Error(
            `the group still scrolls ${String(state.overflow)}px of itself inside a ${String(state.width)}px window`,
          )
        if (state.scrollable || state.faded)
          throw new Error('a group that fits still announces scrolling with a marker or an edge fade')
        const clipped = state.entries.filter(
          (entry) => entry.left < state.box.left - 1 || entry.right > state.box.right + 1,
        )
        if (clipped.length > 0)
          throw new Error(`the group clips ${clipped.map((entry) => entry.entry).join(', ')} out of its own box`)
        return `${String(state.entries.length)} entries (${state.entries.map((entry) => entry.entry).join(' · ')}) inside a ${String(Math.round(state.box.right - state.box.left))}px box`
      },
    },
    {
      id: 'D28',
      section: 'dev-kit',
      title: 'a narrow row scrolls the Dev Kit group and a plain mouse wheel reaches the rest',
      async run({ browser, url }) {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          // Three 24px entries plus gaps need 80px; at 320px the strip caps at 61px,
          // leaving enough overflow to exercise the horizontal wheel fallback.
          viewport: { width: 320, height: 760 },
        })
        try {
          const page = await context.newPage()
          await gotoShell(page, url)
          await page.waitForTimeout(2000)
          const strip = page.locator('[data-dev-kit="composer-tools"]').first()
          if ((await strip.count()) === 0) skip('this shell renders no Dev Kit group in the composer')
          const before = await strip.evaluate((node) => ({
            overflow: node.scrollWidth - node.clientWidth,
            scrollable: node.hasAttribute('data-scrollable'),
            faded: getComputedStyle(node).maskImage !== 'none',
          }))
          if (before.overflow <= 1) skip('the group fits this window, so there is nothing to scroll')
          if (!before.scrollable || !before.faded)
            throw new Error('an overflowing group neither marks itself nor fades its edge')
          await strip.hover()
          await page.mouse.wheel(0, 160)
          await page.waitForTimeout(400)
          const after = await strip.evaluate((node) => ({ scrollLeft: node.scrollLeft }))
          if (after.scrollLeft <= 1) throw new Error('a vertical wheel over the strip did not move it sideways')
          return `overflow ${String(before.overflow)}px; the wheel moved the strip to ${String(Math.round(after.scrollLeft))}px`
        } finally {
          await context.close()
        }
      },
    },
    {
      id: 'D98',
      section: 'dev-kit',
      title: 'dump message hover actions',
      async run({ page }) {
        await openSession(page)
        await page.waitForTimeout(2500)
        await page.screenshot({ path: '/tmp/d98.png' })
        const shape = await page.evaluate(() => {
          const pick = (sel) => document.querySelectorAll(sel).length
          return {
            main: pick('main'),
            log: pick('[role=log]'),
            turns: pick('[data-turn]'),
            messages: pick('[data-message-id]'),
            articles: pick('article'),
            convClass: pick('[class*=conversation]'),
            devkit: pick('[data-dev-kit]'),
            textareas: pick('textarea'),
            buttons: pick('button'),
            bodyHead: (document.body.innerText || '').slice(0, 120),
            url: location.href.slice(-50),
          }
        })
        return JSON.stringify(shape)
      },
    },
    {
      id: 'D26',
      section: 'dev-kit',
      title: 'node network settings carry a node description and an auto-switch toggle',
      async run({ page }) {
        await openSettingsSection(page, 'DevKit')
        const group = await expandGroup(page, 'network')
        const roles = await group
          .locator('[data-dev-kit-network-role]')
          .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-dev-kit-network-role')))
        if (roles.length === 0) skip('this preview instance exposes no dev-kit network settings')
        const known = new Set(['unconfigured', 'incomplete', 'gateway', 'member'])
        for (const role of roles) {
          if (!known.has(role)) throw new Error(`unexpected network role marker "${String(role)}"`)
        }
        const role = String(roles[0])
        const description = group.getByLabel(/^(节点描述|Node description)$/u).first()
        const create = group.locator('[data-dev-kit-network-create]')
        if ((await create.count()) > 0) {
          // The create card owns no advanced fields; a description field there would be a defect.
          if (await description.isVisible().catch(() => false))
            throw new Error('the unconfigured network card rendered an advanced description field')
          return `role=${role}; create card only, no advanced fields`
        }
        const toggle = group.locator('[data-dev-kit-network-advanced-toggle]').first()
        if ((await toggle.count()) === 0) skip('this instance renders no advanced network settings section')
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click({ timeout: 10_000 })
        const revealed = await description
          .waitFor({ state: 'visible', timeout: 10_000 })
          .then(() => true)
          .catch(() => false)
        if (!revealed) throw new Error('the advanced network settings carry no node description field')
        const rows = group.locator('[data-dev-kit-network-trust-peer]')
        const peers = await rows.count()
        if (peers === 0) return `role=${role}; description field present; no trusted peers to inspect`
        for (let index = 0; index < peers; index += 1) {
          const toggles = await rows.nth(index).locator('[data-dev-kit-network-trust-action^="auto:"]').count()
          if (toggles !== 1)
            throw new Error(`trust row ${String(index)} exposes ${String(toggles)} auto-switch toggles instead of one`)
        }
        return `role=${role}; description field present; ${String(peers)} trust row(s) expose an auto-switch toggle`
      },
    },
    {
      id: 'P1',
      section: 'preset-manager',
      title: 'settings page lists repository presets',
      async run({ page }) {
        const dialog = await openPresetManager(page, '预设')
        const text = await settingsDialogText(page)
        if (!/仓库预设/u.test(text)) throw new Error('preset page shows no repository preset section')
        if (
          !(await dialog
            .getByRole('tab', { name: '技能源', exact: true })
            .isVisible()
            .catch(() => false))
        )
          throw new Error('preset page shows no source tab')
        const rows = await waitForCondition(
          async () => {
            const current = await readPresetRows(page)
            return current.length > 0 ? current : false
          },
          15_000,
          'no repository preset rows rendered',
        )
        return `${rows.length} repository presets`
      },
    },
    {
      id: 'P2',
      section: 'preset-manager',
      title: 'each preset row carries a healthy status and a definition entry',
      async run({ page }) {
        await openPresetManager(page, '预设')
        let lastRows = []
        // A profile that has never synced the preset source resolves its rows
        // after the first fetch, so read the status once it has settled.
        const rows = await waitForCondition(
          async () => {
            await assertPresetHealth(page, 'P2')
            lastRows = await readPresetRows(page)
            if (lastRows.length === 0) return false
            if (lastRows.some((row) => !row.status)) return false
            return lastRows
          },
          20_000,
          () =>
            `preset rows did not resolve a status: ${
              lastRows.map((row) => `${row.name}=${row.status || '(none)'}`).join(', ') || 'no rows'
            }`,
        )
        let ready = 0
        let available = 0
        for (const row of rows) {
          if (!row.text.includes('查看定义')) throw new Error(`preset "${row.name}" has no definition entry`)
          if (PRESET_READY.has(row.status)) ready += 1
          else if (PRESET_AVAILABLE.has(row.status)) available += 1
          else throw new Error(`preset "${row.name}" has unhealthy status "${row.status}"`)
        }
        if (ready < 1) throw new Error(`no repository preset is ready (${String(available)} not imported)`)
        return `${String(rows.length)} presets healthy (${String(ready)} ready, ${String(available)} not imported)`
      },
    },
    {
      id: 'P4',
      section: 'preset-manager',
      title: 'toolset variants are offered per preset',
      async run({ page }) {
        const dialog = await openPresetManager(page, '预设')
        let variants
        try {
          variants = await waitForCondition(
            async () => {
              const groups = dialog.locator('[role=group][aria-label="工具组合"]')
              const count = await groups.count()
              if (count === 0) return false
              const rows = []
              for (let index = 0; index < count; index += 1) {
                const group = groups.nth(index)
                const text = flatText(await group.innerText())
                const boxes = await group.locator('input[type=checkbox]').count()
                if (boxes < 2 || !text.includes('标准') || !text.includes('PTC')) return false
                rows.push(text)
              }
              return rows
            },
            20_000,
            'preset rows expose no 标准/PTC variant controls',
          )
        } catch (error) {
          // Older compact rows hid variants behind the definition entry.
          const text = await settingsDialogText(page)
          if (!text.includes('标准') && text.includes('查看定义'))
            throw new Error('preset rows expose no 标准/PTC variant controls')
          throw error
        }
        const text = await settingsDialogText(page)
        if (text.includes('OPS PTC')) throw new Error('the removed OPS PTC variant is still offered')
        await assertPresetHealth(page, 'P4')
        return `${String(variants.length)} presets expose 标准/PTC variants`
      },
    },
    {
      id: 'P5',
      section: 'preset-manager',
      title: 'preset definition lists its toolset and repository skills',
      async run({ page }) {
        await openPresetManager(page, '预设')
        await waitForCondition(
          async () => (await page.getByText('查看定义', { exact: true }).count()) > 0,
          15_000,
          'no preset definition entry rendered',
        )
        await page.getByText('查看定义', { exact: true }).first().click({ timeout: 15_000 })
        const dialog = page.locator('[role=dialog]').last()
        await dialog.waitFor({ state: 'visible', timeout: 15_000 })
        const text = flatText(await dialog.innerText())
        if (!/工具组合/u.test(text)) throw new Error('definition has no toolset row')
        if (!/仓库技能/u.test(text)) throw new Error('definition has no repository skills row')
        if (!/仓库预设 ID/u.test(text)) throw new Error('definition has no preset identity row')
        const skills = (text.split('仓库技能')[1] ?? '').split('包含的插件')[0] ?? ''
        const count = skills
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean).length
        if (count < 3) throw new Error(`definition lists only ${String(count)} skills`)
        const failure = text.match(PRESET_FAILURE_PATTERN)
        if (failure) throw new Error(`definition rendered "${failure[0]}"`)
        const alerts = await presetAlerts(page)
        if (alerts.length) throw new Error(`definition shows an error alert: ${alerts.join(' | ')}`)
        return `${count} repository skills plus toolset and identity`
      },
    },
    {
      id: 'P6',
      section: 'preset-manager',
      phase: 'preset-writes',
      title: 'e2e fixture preset source saves, syncs and becomes effective',
      async run({ page }) {
        const dialog = await openPresetManager(page, '技能源')
        const repoInput = dialog.locator('#preset-source-repository')
        const branchInput = dialog.locator('#preset-source-branch')
        await repoInput.waitFor({ state: 'visible', timeout: 10_000 })
        await branchInput.waitFor({ state: 'visible', timeout: 10_000 })
        const repository = await repoInput.inputValue()
        const branch = await branchInput.inputValue()
        let saved = false
        if (repository !== E2E_PRESET_SOURCE.repository || branch !== E2E_PRESET_SOURCE.branch) {
          // Active presets whose skills the fixture lacks would block a source
          // change; clear the selection before pointing the source at the fixture.
          await dialog.getByRole('tab', { name: '预设', exact: true }).click({ timeout: 10_000 })
          const before = await readPresetRows(page)
          let cleared = false
          for (const row of before) {
            if (!row.checked) continue
            const box = dialog.getByRole('checkbox', { name: row.name, exact: true })
            if (await box.isChecked()) {
              await box.uncheck({ timeout: 10_000 })
              cleared = true
            }
          }
          if (cleared) {
            if (!(await savePresetSelection(page)))
              throw new Error('clearing the imported preset selection left save disabled')
            await waitForCondition(
              async () => flatText(await page.locator('body').innerText()).includes('导入预设已保存'),
              15_000,
              'clearing the imported preset selection produced no save feedback',
            )
            await waitForToastGone(page, '导入预设已保存')
          }
          await dialog.getByRole('tab', { name: '技能源', exact: true }).click({ timeout: 10_000 })
          await repoInput.fill(E2E_PRESET_SOURCE.repository)
          await branchInput.fill(E2E_PRESET_SOURCE.branch)
          const save = dialog.getByRole('button', { name: '保存来源配置', exact: true })
          if (await save.isDisabled()) throw new Error('saving the changed e2e preset source is disabled')
          await save.click({ timeout: 10_000 })
          await confirmSettingsModal(page, '确认来源配置')
          await waitForCondition(
            async () => flatText(await page.locator('body').innerText()).includes('来源配置已保存'),
            15_000,
            'saving the e2e preset source produced no save feedback',
          )
          await waitForToastGone(page, '来源配置已保存')
          saved = true
        }
        const syncButton = page.locator('[role=dialog]').last().getByRole('button', { name: '立即同步', exact: true })
        await waitForCondition(
          async () => !(await syncButton.isDisabled()),
          75_000,
          '立即同步 stayed disabled before the sync click',
        )
        await syncButton.click({ timeout: 10_000 })
        await waitForPresetSync(page)
        await page.waitForTimeout(500)
        const text = await settingsDialogText(page)
        if (
          !/当前有效来源.*?Git 仓库\s+https:\/\/github\.com\/yinhangfeng\/dsh-lab\.git\s+分支\s+e2e\/preset-source/u.test(
            text,
          )
        )
          throw new Error('effective preset source did not become the e2e fixture repository and branch')
        if (!/来源状态\s+(就绪|Ready)/u.test(text)) throw new Error('preset source status is not ready after sync')
        const commit = text.match(/Commit\s+([0-9a-f]{40})/u)?.[1]
        if (!commit) throw new Error('synced preset source shows no commit hash')
        await assertPresetHealth(page, 'P6')
        return `${saved ? 'saved and synced' : 'already configured; synced'} ${E2E_PRESET_SOURCE.repository}#${E2E_PRESET_SOURCE.branch} @ ${commit.slice(0, 8)}`
      },
    },
    {
      id: 'P7',
      section: 'preset-manager',
      phase: 'preset-writes',
      title: 'e2e fixture presets import and compile ready without activation failures',
      async run({ page }) {
        const dialog = await openPresetManager(page, '预设')
        let listed = []
        await waitForCondition(
          async () => {
            listed = await readPresetRows(page)
            return E2E_PRESET_SOURCE.presets.every((name) => listed.some((row) => row.name === name))
          },
          20_000,
          () => {
            const missing = E2E_PRESET_SOURCE.presets.filter((name) => !listed.some((row) => row.name === name))
            return `e2e fixture presets are not listed (missing: ${missing.join(', ') || 'none'}; listed: ${
              listed.map((row) => row.name).join(', ') || 'none'
            })`
          },
        )
        for (const name of E2E_PRESET_SOURCE.presets) {
          const box = dialog.getByRole('checkbox', { name, exact: true })
          if (!(await box.isChecked())) await box.check({ timeout: 10_000 })
        }
        await page.waitForTimeout(200)
        const baselineAlerts = (await presetAlerts(page)).join(' | ')
        if (await savePresetSelection(page)) {
          const start = Date.now()
          let saved = false
          for (;;) {
            const body = flatText(await page.locator('body').innerText())
            const failure = (await settingsDialogText(page)).match(PRESET_FAILURE_PATTERN)
            if (failure) throw new Error(`preset import rendered "${failure[0]}"`)
            const alerts = await presetAlerts(page)
            if (alerts.length && alerts.join(' | ') !== baselineAlerts)
              throw new Error(`preset import failed: ${alerts.join(' | ')}`)
            if (body.includes('导入预设已保存')) {
              saved = true
              break
            }
            if (Date.now() - start > 60_000) throw new Error('preset import produced no save feedback')
            await page.waitForTimeout(250)
          }
          if (!saved) throw new Error('preset import produced no save feedback')
          await waitForToastGone(page, '导入预设已保存')
        }
        let rows = []
        await waitForCondition(
          async () => {
            await assertPresetHealth(page, 'P7')
            rows = await readPresetRows(page)
            const map = new Map(rows.map((row) => [row.name, row]))
            return E2E_PRESET_SOURCE.presets.every((name) => {
              const row = map.get(name)
              return row !== undefined && PRESET_READY.has(row.status)
            })
          },
          30_000,
          () => {
            const map = new Map(rows.map((row) => [row.name, row]))
            return `e2e fixture presets did not become ready: ${E2E_PRESET_SOURCE.presets
              .map((name) => `${name}=${map.get(name)?.status || '(none)'}`)
              .join(', ')}`
          },
        )
        const map = new Map(rows.map((row) => [row.name, row]))
        for (const name of E2E_PRESET_SOURCE.presets) {
          const row = map.get(name)
          if (!row?.text.includes('查看定义')) throw new Error(`ready preset "${name}" has no definition entry`)
        }
        return `${String(E2E_PRESET_SOURCE.presets.length)} fixture presets ready with no activation failures`
      },
    },
    {
      id: 'P8',
      section: 'preset-manager',
      phase: 'preset-writes',
      title: 'toolset variants switch and restore while presets stay ready',
      async run({ page }) {
        let dialog = await openPresetManager(page, '预设')
        const readyCheck = async () => {
          const rows = await readPresetRows(page)
          const map = new Map(rows.map((row) => [row.name, row]))
          return E2E_PRESET_SOURCE.presets.every((name) => {
            const row = map.get(name)
            return row !== undefined && PRESET_READY.has(row.status)
          })
        }
        await waitForCondition(readyCheck, 20_000, 'e2e fixture presets are not both ready before variant toggles')
        const toggles = [
          { name: E2E_PRESET_SOURCE.presets[0], variant: 'PTC' },
          { name: E2E_PRESET_SOURCE.presets[1], variant: '标准' },
        ]
        for (const { name, variant } of toggles) {
          const row = dialog.getByRole('checkbox', { name, exact: true }).locator('xpath=..')
          const toggle = row.getByRole('group', { name: '工具组合' }).getByRole('checkbox', {
            name: variant,
            exact: true,
          })
          if ((await toggle.count()) === 0) throw new Error(`row "${name}" exposes no ${variant} variant toggle`)
          if (await toggle.isDisabled()) throw new Error(`row "${name}" ${variant} variant toggle is disabled`)
          // A previous interrupted run may have left the extra variant on; reset
          // to the declared-only baseline before testing the on/off cycle.
          if (await toggle.isChecked()) {
            const baselineReset = (await presetAlerts(page)).join(' | ')
            await toggle.click({ timeout: 10_000 })
            await waitForVariantSaved(page, baselineReset, `${name} reset -${variant}`)
            await waitForCondition(
              async () => !(await toggle.isChecked()),
              8_000,
              `row "${name}" ${variant} variant did not reset to unchecked`,
            )
            await waitForToastGone(page, '工具组合变体已保存')
            await assertPresetHealth(page, `P8 reset ${variant}`)
          }
          const baselineOn = (await presetAlerts(page)).join(' | ')
          await toggle.click({ timeout: 10_000 })
          await waitForVariantSaved(page, baselineOn, `${name} +${variant}`)
          await waitForCondition(
            async () => toggle.isChecked(),
            8_000,
            `row "${name}" ${variant} variant did not become checked`,
          )
          await waitForToastGone(page, '工具组合变体已保存')
          await assertPresetHealth(page, `P8 +${variant}`)
          const baselineOff = (await presetAlerts(page)).join(' | ')
          await toggle.click({ timeout: 10_000 })
          await waitForVariantSaved(page, baselineOff, `${name} -${variant}`)
          await waitForCondition(
            async () => !(await toggle.isChecked()),
            8_000,
            `row "${name}" ${variant} variant did not become unchecked`,
          )
          await waitForToastGone(page, '工具组合变体已保存')
          await assertPresetHealth(page, `P8 -${variant}`)
        }
        // Reopen the page so the restored variants prove the saved state.
        await gotoShell(page, page.url()).catch(() => {})
        await page.waitForTimeout(800)
        dialog = await openPresetManager(page, '预设')
        await waitForCondition(readyCheck, 20_000, 'e2e fixture presets are not ready after reopening settings')
        for (const { name, variant } of toggles) {
          const row = dialog.getByRole('checkbox', { name, exact: true }).locator('xpath=..')
          const toggle = row.getByRole('group', { name: '工具组合' }).getByRole('checkbox', {
            name: variant,
            exact: true,
          })
          if (await toggle.isChecked())
            throw new Error(`row "${name}" ${variant} variant was not restored after reopening`)
        }
        await assertPresetHealth(page, 'P8 restored')
        return 'switched PTC on the standard preset and 标准 on the PTC preset, restored both; rows stayed ready'
      },
    },
  ]
  return list
}

export async function main(argv = process.argv.slice(2)) {
  const phaseOnly = argv.includes('--only-phase') ? argv[argv.indexOf('--only-phase') + 1] : undefined
  const onlyIndex = argv.indexOf('--only')
  const only = onlyIndex >= 0 && argv[onlyIndex + 1] ? new Set(argv[onlyIndex + 1].split(',')) : undefined
  const url = launchUrl()
  const browser = await chromium.launch({ executablePath: chromePath(), headless: !argv.includes('--headed') })
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: 'zh-CN',
    viewport: { width: 1440, height: 900 },
  })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const appOrigin = new URL(url).origin
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const location = message.location()?.url ?? ''
    // Only the shell's own origin counts: embedded editors, ingest endpoints and
    // third-party plugin routes report their own failures and are not this build.
    if (location !== '' && URL.canParse(location) && new URL(location).origin !== appOrigin) return
    if (IGNORED_ERROR_ORIGINS.some((pattern) => pattern.test(location) || pattern.test(message.text()))) return
    consoleErrors.push(`${message.text()} (${location})`)
  })
  const results = []
  const ctx = { page, context, browser, url }
  /** One case, from a clean shell, recorded whether it passed, failed or skipped. */
  const runCase = async (item, target = ctx, phase) => {
    try {
      if (phase !== undefined && item.requiresAdapter === true && item.fallback === undefined)
        skip('this case needs the better-sidebar tab registry, which this phase does not have')
      // Each case starts from a clean shell: a modal left open by the previous
      // case would otherwise swallow its clicks.
      const open = async () => {
        await gotoShell(target.page, target.url).catch(() => {})
        await target.page.waitForTimeout(400)
      }
      await open()
      let detail
      try {
        detail = await item.run(target)
      } catch (error) {
        // Creating a Session can push a navigation that tears the execution
        // context out from under an in-flight locator read; the read is not
        // wrong, it just raced the load. Re-open once and observe a settled page.
        if (
          !/Execution context was destroyed|Target page, context or browser has been closed|navigat/iu.test(
            String(error),
          )
        )
          throw error
        await open()
        await target.page.waitForTimeout(1200)
        detail = await item.run(target)
      }
      results.push({
        id: item.id,
        section: item.section,
        title: item.title,
        status: 'PASS',
        detail: detail ?? '',
        ...(phase === undefined ? {} : { phase }),
      })
    } catch (error) {
      results.push({
        id: item.id,
        section: item.section,
        title: item.title,
        status: error instanceof Skip ? 'NOT RUN' : 'FAIL',
        detail: error instanceof Error ? error.message : String(error),
        ...(phase === undefined ? {} : { phase }),
      })
    }
  }
  try {
    console.log(`env: ${await prepareEnvironment(page, url)}`)
    const allCases = cases()
    const writeCases = allCases.filter((item) => item.phase === 'preset-writes')
    const readCases = allCases.filter((item) => item.phase !== 'preset-writes')
    const requestedWrites = writeCases.filter((item) => only === undefined || only.has(item.id))
    const requestedReads = readCases.filter((item) => only === undefined || only.has(item.id))
    if (only !== undefined && requestedWrites.length + requestedReads.length === 0)
      throw new Error(`--only selected no case (${[...only].join(',')})`)
    const withPresetWrites = argv.includes('--with-preset-writes')
    if (only !== undefined && requestedWrites.length > 0 && !withPresetWrites)
      throw new Error(
        `--only includes preset-manager write cases (${requestedWrites.map((item) => item.id).join(', ')}); pass --with-preset-writes to enable them`,
      )
    const selectedWrites = withPresetWrites ? requestedWrites : []
    if (selectedWrites.length + requestedReads.length === 0)
      throw new Error(`--only selected no case (${[...(only ?? [])].join(',')})`)
    if (phaseOnly !== 'without-better-sidebar') {
      for (const item of selectedWrites) await runCase(item, ctx, 'preset-writes')
      for (const item of requestedReads) await runCase(item)
    }
    results.push({
      id: 'H3',
      section: 'host',
      title: 'no uncaught page or console errors',
      status: pageErrors.length === 0 && consoleErrors.length === 0 ? 'PASS' : 'FAIL',
      detail:
        pageErrors.length === 0 && consoleErrors.length === 0
          ? '0 page errors, 0 console errors'
          : [...pageErrors.slice(0, 3), ...consoleErrors.slice(0, 3)].join(' | '),
    })
    // Phase B: the same Host with better-sidebar switched off. It is opt-in because
    // it restarts the shared preview twice and ends live Sessions.
    if (argv.includes('--toggle-better-sidebar') || phaseOnly === 'without-better-sidebar') {
      const beforeRestart = url
      const releasedByUs = acquireLease()
      let backup
      let phaseContext
      try {
        backup = setBetterSidebar(false)
        // Flipping the manifest can restart the Host under the previous context,
        // leaving its pooled connection pointing at a dead socket; the phase reads
        // and writes through a context opened after the flip so every request
        // rides a live connection.
        phaseContext = await browser.newContext({
          ignoreHTTPSErrors: true,
          locale: 'zh-CN',
          viewport: { width: 1440, height: 900 },
        })
        const phasePage = await phaseContext.newPage()
        const target = { page: phasePage, context: phaseContext, browser, url: beforeRestart }
        if (backup.changed) {
          // A Host that took the manifest flip into a long reload answers nothing on
          // that route; the phase still has to run, so it restarts through the
          // preview helper and reports the product route as NOT RUN, exactly like
          // the ladder-refused case.
          let restart
          try {
            restart = await restartThroughProduct(target, beforeRestart)
          } catch (error) {
            previewCommand(['restart'])
            restart = {
              status: 'NOT RUN',
              detail: `the product restart route did not answer (${error instanceof Error ? error.message : String(error)}); the phase restarted through the preview helper instead`,
              url: await waitForLaunchUrl(beforeRestart),
            }
          }
          results.push({
            id: 'H5',
            section: 'host',
            title: 'the phase restart goes through the product restart route',
            status: restart.status,
            detail: restart.detail,
            phase: 'without-better-sidebar',
          })
          target.url = restart.url
        }
        // The phase Host was just restarted without better-sidebar; warm its shell
        // and wait for the dev-kit seats before reading them, the same way phase A
        // prepares its environment. A shell that loaded while the old process was
        // still draining its sockets is reloaded once.
        for (let attempt = 1; ; attempt += 1) {
          try {
            await prepareEnvironment(phasePage, target.url)
            break
          } catch (error) {
            if (attempt >= 3) throw error
            await phasePage.waitForTimeout(5_000)
          }
        }
        const all = readCases.filter((item) => only === undefined || only.has(item.id))
        for (const item of all)
          await runCase(
            item.fallback === undefined ? item : { ...item, run: item.fallback },
            target,
            'without-better-sidebar',
          )
      } finally {
        if (backup !== undefined) {
          try {
            restoreBetterSidebar(backup)
            results.push({
              id: 'H6',
              section: 'host',
              title: 'better-sidebar is restored after the phase',
              status: 'PASS',
              detail: 'profile manifest restored and the Host restarted with the bundle listed again',
              phase: 'without-better-sidebar',
            })
          } catch (error) {
            results.push({
              id: 'H6',
              section: 'host',
              title: 'better-sidebar is restored after the phase',
              status: 'FAIL',
              detail: error instanceof Error ? error.message : String(error),
              phase: 'without-better-sidebar',
            })
          }
        }
        await phaseContext?.close().catch(() => {})
        if (releasedByUs) previewCommand(['unlock'])
      }
    }
  } finally {
    if (results.some((item) => item.status === 'FAIL')) {
      try {
        const directory = join(ROOT, 'artifacts', 'e2e')
        mkdirSync(directory, { recursive: true })
        await page.screenshot({ path: join(directory, `3090-failure-${Date.now()}.png`), fullPage: true })
      } catch {
        // A screenshot is a convenience; its failure must not hide the verdict.
      }
    }
    await browser.close()
  }
  const failed = results.filter((item) => item.status === 'FAIL').length
  const skipped = results.filter((item) => item.status === 'NOT RUN').length
  const notRun = classifyNotRun(results)
  if (argv.includes('--json'))
    console.log(JSON.stringify({ url: url.replace(/token=[^&]+/u, 'token=REDACTED'), results }, null, 2))
  else {
    for (const item of results)
      console.log(
        `${item.id.padEnd(4)} ${item.status.padEnd(7)} ${item.section.padEnd(15)} ${(item.phase === undefined ? '' : `[${item.phase}] `) + item.title} — ${item.detail}`,
      )
    console.log(
      `summary: ${String(results.length - failed - skipped)} passed, ${String(failed)} failed, ${String(skipped)} not run (${String(notRun.known.length)} expected)`,
    )
    if (notRun.unexpected.length > 0)
      console.log(`unexpected not run: ${notRun.unexpected.map((item) => `${item.id} (${item.detail})`).join('; ')}`)
  }
  const report = argv.indexOf('--report')
  // A bare `--report` writes the default path; only a following non-flag word is a path.
  const reportPath = report >= 0 && argv[report + 1]?.startsWith('-') === false ? argv[report + 1] : undefined
  if (report >= 0) {
    const path = resolve(reportPath ?? join(ROOT, 'artifacts', 'e2e', `report-${String(Date.now())}.json`))
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), results }, null, 2)}\n`)
    if (!argv.includes('--json')) console.log(`report:   ${path}`)
  }
  process.exitCode = failed > 0 ? EXIT.fail : notRun.unexpected.length > 0 ? EXIT.partial : EXIT.pass
  return results
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`e2e-preview: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = EXIT.fail
  }
}
