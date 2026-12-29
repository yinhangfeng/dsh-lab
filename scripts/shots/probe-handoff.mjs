#!/usr/bin/env node
/* 探针：重做后的转交——hover 消息条 → 点图标 → 弹窗，逐张截图看结构。 */
import { readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((entry) => entry.startsWith('chrome') || entry.startsWith('chromium-'))
  .flatMap((entry) =>
    ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((binary) => join(cache, entry, binary)),
  )
  .filter((candidate) => existsSync(candidate))
  .sort()
  .at(-1)

const [url, mode = 'desktop', sessionTitle = 'webhook 位点回退导致重复扣款'] = process.argv.slice(2)
const mobile = mode === 'mobile'
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({
  viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
  locale: 'zh-CN',
  deviceScaleFactor: 2,
  ...(mobile ? { isMobile: true, hasTouch: true } : {}),
})
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(4200)
for (let round = 0; round < 3; round++) {
  const dialogs = page.getByRole('dialog')
  if (!(await dialogs.count())) break
  let closed = false
  for (let index = 0; index < (await dialogs.count()); index++) {
    for (const name of ['关闭', '继续']) {
      const button = dialogs.nth(index).getByRole('button', { name })
      if (await button.count()) {
        await button.first().click()
        closed = true
        break
      }
    }
  }
  await page.waitForTimeout(600)
  if (!closed) break
}

async function visible(locator) {
  for (let index = 0; index < (await locator.count()); index++) {
    if (await locator.nth(index).isVisible()) return locator.nth(index)
  }
  return undefined
}

if (mobile) {
  const open = await visible(page.getByRole('button', { name: /^打开侧边栏$/u }))
  await open.click()
  await page.waitForTimeout(1000)
}
const tab = page.locator('[role=tab]', { hasText: '分类' }).first()
if (await tab.count()) {
  await tab.click()
  await page.waitForTimeout(900)
}
const row = await visible(page.getByText(sessionTitle, { exact: true }))
await row.scrollIntoViewIfNeeded()
await row.click()
await page.waitForTimeout(2400)

// 悬停到助手消息上，让消息条的操作图标浮出来。
const bubble = await visible(page.getByText(/^我建议先补一条/u))
if (bubble) {
  await bubble.hover()
  await page.waitForTimeout(800)
}
await page.screenshot({ path: `/tmp/dbg-handoff2-${mode}-a-hover.png` })

const action = await visible(page.locator('[data-dev-kit="handoff-message-action"]'))
console.log('action found:', action !== undefined)
if (action) {
  await action.click()
  await page.waitForTimeout(1600)
  await page.screenshot({ path: `/tmp/dbg-handoff2-${mode}-b-dialog.png` })

  const existing = await visible(page.getByText(/^已有(会话)?$/u))
  if (existing) {
    await existing.click()
    await page.waitForTimeout(1400)
    await page.screenshot({ path: `/tmp/dbg-handoff2-${mode}-c-existing.png` })
  }

  const picker = await visible(page.locator('[data-dev-kit="handoff-target-picker"] button'))
  if (picker) {
    await picker.click()
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `/tmp/dbg-handoff2-${mode}-d-picker.png` })
    const options = await page
      .locator('[role=option]')
      .evaluateAll((items) => items.map((item) => (item.textContent ?? '').trim()))
    console.log('options:', JSON.stringify(options))
  }
}
await browser.close()
