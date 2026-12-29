#!/usr/bin/env node
/* 打开 shots 实例里的一个演示会话，落地截图并打印页面结构。用于对齐会话页选择器。 */
import { chromium } from 'playwright-core'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((entry) => entry.startsWith('chrome') || entry.startsWith('chromium-'))
  .flatMap((entry) =>
    ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((binary) => join(cache, entry, binary)),
  )
  .filter((candidate) => existsSync(candidate))
  .sort()
  .at(-1)

const url = process.argv[2]
const title = process.argv[3] ?? '结算页弱网重复下单'
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', deviceScaleFactor: 2 })
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(4000)

// 欢迎说明与未登录提示都会挡住界面：逐个弹窗点关闭，直到没有遮罩。
for (let round = 0; round < 3; round++) {
  const dialogs = page.getByRole('dialog')
  if (!(await dialogs.count())) break
  let closed = false
  for (let index = 0; index < (await dialogs.count()); index++) {
    const dialog = dialogs.nth(index)
    const close = dialog.getByRole('button', { name: '关闭' })
    const proceed = dialog.getByRole('button', { name: '继续' })
    if (await close.count()) {
      await close.first().click()
      closed = true
    } else if (await proceed.count()) {
      await proceed.first().click()
      closed = true
    }
  }
  await page.waitForTimeout(900)
  if (!closed) break
}

const categories = page.getByRole('tab', { name: '分类' })
if (await categories.count()) await categories.first().click()
await page.waitForTimeout(1200)
const row = page.getByText(title, { exact: true }).first()
await row.scrollIntoViewIfNeeded()
await page.waitForTimeout(500)
await row.click()
await page.waitForTimeout(3500)
await page.screenshot({ path: '/tmp/shot-session.png' })
console.log('=== session page ===')
console.log((await page.locator('body').innerText()).slice(0, 2500))
await browser.close()
