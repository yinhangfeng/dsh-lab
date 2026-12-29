#!/usr/bin/env node
/* 在 shots 实例上生成 README 截图。用法：node scripts/shots/capture.mjs <url with token> [输出目录] [镜头名...] */
import { chromium } from 'playwright-core'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((entry) => entry.startsWith('chrome') || entry.startsWith('chromium-'))
  .flatMap((entry) =>
    ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((binary) => join(cache, entry, binary)),
  )
  .filter((candidate) => existsSync(candidate))
  .sort()
  .at(-1)
if (!executablePath) throw new Error('no local Chrome for Testing found')

const [url, outArg, ...only] = process.argv.slice(2)
if (!url) throw new Error('usage: capture.mjs <url with token> [out dir] [shot names]')
const out = resolve(outArg ?? '/tmp/shots')
mkdirSync(out, { recursive: true })

const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844 }

/** 弹窗与提示会挡住界面：逐个关掉，直到没有遮罩。 */
async function settle(page) {
  await page.waitForTimeout(3200)
  for (let round = 0; round < 3; round++) {
    const dialogs = page.getByRole('dialog')
    if (!(await dialogs.count())) return
    let closed = false
    for (let index = 0; index < (await dialogs.count()); index++) {
      const dialog = dialogs.nth(index)
      for (const name of ['关闭', '继续']) {
        const button = dialog.getByRole('button', { name })
        if (await button.count()) {
          await button.first().click()
          closed = true
          break
        }
      }
    }
    await page.waitForTimeout(700)
    if (!closed) return
  }
}

async function firstVisible(locator) {
  for (let index = 0; index < (await locator.count()); index++) {
    if (await locator.nth(index).isVisible()) return locator.nth(index)
  }
  throw new Error(`no visible match for ${String(locator)}`)
}

/** 侧栏列表会滚，打开会话前先切到「分类」页把目标行滚进视野。 */
async function openSession(page, title) {
  const tab = page.locator('[role=tab]', { hasText: '分类' }).first()
  if (await tab.count()) {
    await tab.click()
    await page.waitForTimeout(900)
  }
  const rows = page.getByText(title, { exact: true })
  let visible = false
  for (let index = 0; index < (await rows.count()); index++) {
    if (await rows.nth(index).isVisible()) visible = true
  }
  if (!visible) {
    // 没有归类的会话不在分类视图里，回到会话页签把工作区展开。
    await page.locator('[role=tab]', { hasText: '会话' }).first().click()
    await page.waitForTimeout(800)
    const workspace = page.getByRole('button', { name: /展开工作区/u }).last()
    if (await workspace.count()) {
      await workspace.click()
      await page.waitForTimeout(700)
    }
  }
  const row = await firstVisible(rows)
  await row.scrollIntoViewIfNeeded()
  await row.click()
  await page.waitForTimeout(2200)
  // 鼠标停在会话行上会浮出置顶/删除等按钮，截图里不要出现。
  await page.mouse.move(4, page.viewportSize().height - 4)
}

/** 手机布局把侧栏收进抽屉，需要先点开汉堡。 */
async function openDrawer(page) {
  const trigger = page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/u })
  const button = await firstVisible(trigger)
  await button.click()
  await page.waitForTimeout(1200)
}

async function openSettings(page, section = 'DevKit') {
  const direct = page.getByRole('button', { name: /^(设置|Settings)$/u })
  if (await direct.count()) await direct.first().click({ timeout: 15_000 })
  else {
    await page
      .getByRole('button', { name: /^(账号菜单|Account menu|更多|More)$/u })
      .last()
      .click()
    await page
      .getByText(/^(设置|Settings)$/u)
      .last()
      .click()
  }
  await page.waitForTimeout(1200)
  await page.getByText(section, { exact: true }).last().click({ timeout: 15_000 })
  await page.waitForTimeout(1000)
}

/** 展开一个 DevKit 设置分组（默认折叠，字段不在 DOM 里）。 */
async function expandGroup(page, key) {
  const group = page.locator(`[data-dev-kit-settings-group="${key}"]`).first()
  await group.waitFor({ state: 'visible', timeout: 15_000 })
  const toggle = group.locator('button[aria-expanded]').first()
  if ((await toggle.count()) && (await toggle.getAttribute('aria-expanded')) === 'false') {
    await toggle.click()
    await page.waitForTimeout(800)
  }
  await group.scrollIntoViewIfNeeded()
  await page.waitForTimeout(400)
  return group
}

async function shot(name, viewport, prepare, extra = {}) {
  if (only.length && !only.some((entry) => name.includes(entry))) return
  const page = await browser.newPage({ viewport, locale: 'zh-CN', deviceScaleFactor: 2, ...extra })
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await settle(page)
  await prepare(page)
  await page.waitForTimeout(700)
  const file = join(out, `${name}.png`)
  await page.screenshot({ path: file })
  console.log(`${name} → ${file}`)
  await page.close()
}

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })

// 会话页：会话头的任务目录入口 → 停靠的任务目录树。
await shot('session-directories', DESKTOP, async (page) => {
  await openSession(page, '结算页弱网重复下单')
  await page.locator('[aria-label="任务目录"]').first().click()
  await page.waitForTimeout(1000)
  await page.mouse.move(4, 896)
})

// 会话组织：待处理页签（跨工作区的待处理会话清单与状态标记）。
await shot('session-attention', DESKTOP, async (page) => {
  const tab = page.locator('[role=tab]', { hasText: '待处理' }).first()
  await tab.click()
  await page.waitForTimeout(1200)
  await page.mouse.move(4, 896)
})

// 会话组织：分类侧栏 + 打开着的会话。
await shot('session-categories', DESKTOP, async (page) => {
  await openSession(page, 'webhook 位点回退导致重复扣款')
})

// 会话正文：一次带工具调用的完整往返。
await shot('session-conversation', DESKTOP, async (page) => {
  await openSession(page, '结算页弱网重复下单')
  const summary = page.getByText(/^已完成，用时/u).first()
  if (await summary.count()) {
    await summary.click()
    await page.waitForTimeout(900)
  }
  await page.mouse.move(4, 896)
})

// 转交：从一条消息打开弹窗，在目标名单里挑一条已有会话（直接发送因此可用）。
async function openHandoffDialog(page) {
  // 入口是消息操作条上的图标：先把鼠标停在消息上让整条操作浮出来。
  const body = await firstVisible(page.getByText(/^我建议先补一条/u)).catch(() => undefined)
  if (body) {
    await body.hover()
    await page.waitForTimeout(700)
  }
  const entry = await firstVisible(page.locator('[data-dev-kit="handoff-message-action"]'))
  await entry.scrollIntoViewIfNeeded()
  await entry.click()
  await page.waitForTimeout(1600)
  // 目标名单是弹窗内的单选列表（第一行固定是「新建会话」）：用搜索框筛出一条再选中，
  // 名单不必滚动，画面里既有筛选框也有选中的结果。
  const search = await firstVisible(page.locator('[data-dev-kit="handoff-target-roster"] input[type=search]')).catch(
    () => undefined,
  )
  if (search) {
    await search.fill('结算')
    await page.waitForTimeout(700)
  }
  const row = await firstVisible(
    page.locator('[data-dev-kit="handoff-target-list"] label', { hasText: /结算页弱网重复下单/u }),
  ).catch(() => undefined)
  if (row) {
    await row.click()
    await page.waitForTimeout(900)
  }
  await page.mouse.move(4, page.viewportSize().height - 4)
}

await shot('session-handoff', DESKTOP, async (page) => {
  await openSession(page, 'webhook 位点回退导致重复扣款')
  await openHandoffDialog(page)
})

// 节点网络：分类侧栏里展开「其他节点上的会话」，看另一台机器上的会话与 Fork 入口。
await shot('session-cross-node', DESKTOP, async (page) => {
  await openSession(page, 'webhook 位点回退导致重复扣款')
  const sections = page.getByText(/^其他节点上的会话$/u)
  for (let index = 0; index < (await sections.count()); index++) {
    const row = sections.nth(index)
    if (await row.isVisible()) {
      await row.click()
      await page.waitForTimeout(1200)
    }
  }
  const anchor = await firstVisible(sections)
  await anchor.scrollIntoViewIfNeeded()
  await page.waitForTimeout(500)
  await page.mouse.move(4, 896)
})

// 设置：DevKit 设置首页（能力清单与索引）。
await shot('settings-devkit', DESKTOP, async (page) => {
  await openSettings(page, 'DevKit')
})

// 设置：节点网络分组（网关 + 已加入的成员）。
await shot('settings-network', DESKTOP, async (page) => {
  await openSettings(page, 'DevKit')
  const group = await expandGroup(page, 'network')
  // 成员列表在分组底部，滚到那里，别让它被视口裁掉。
  const members = group.getByText(/^成员$/u).first()
  if (await members.count()) await members.scrollIntoViewIfNeeded()
  await page.waitForTimeout(600)
})

// 移动端：分类抽屉。
await shot(
  'mobile-sidebar',
  MOBILE,
  async (page) => {
    await openDrawer(page)
    const tab = page.locator('[role=tab]', { hasText: '分类' }).first()
    if (await tab.count()) {
      await tab.click()
      await page.waitForTimeout(1000)
    }
    await page.mouse.move(2, 840)
  },
  { isMobile: true, hasTouch: true },
)

// 移动端：会话正文与底部输入区。
await shot(
  'mobile-session',
  MOBILE,
  async (page) => {
    await openDrawer(page)
    await openSession(page, '结算页弱网重复下单')
    await page.mouse.move(2, 840)
  },
  { isMobile: true, hasTouch: true },
)

// 移动端：转交弹窗。
await shot(
  'mobile-handoff',
  MOBILE,
  async (page) => {
    await openDrawer(page)
    await openSession(page, 'webhook 位点回退导致重复扣款')
    await openHandoffDialog(page)
  },
  { isMobile: true, hasTouch: true },
)

await browser.close()
