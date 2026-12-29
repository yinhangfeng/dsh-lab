#!/usr/bin/env node
/* 探针：展开「其他节点上的会话」，看跨节点会话列表里到底有什么。 */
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

const url = process.argv[2]
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', deviceScaleFactor: 2 })
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(4000)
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

const tab = page.locator('[role=tab]', { hasText: '分类' }).first()
if (await tab.count()) {
  await tab.click()
  await page.waitForTimeout(1000)
}

const others = page.getByText(/^其他节点上的会话$/u)
console.log('sections:', await others.count())
for (let index = 0; index < (await others.count()); index++) {
  const row = others.nth(index)
  if (!(await row.isVisible())) continue
  await row.click()
  await page.waitForTimeout(1500)
}

const text = await page.locator('body').innerText()
const lines = text
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
const start = lines.findIndex((line) => line.includes('其他节点上的会话'))
console.log(lines.slice(start, start + 30).join(' | '))
await page.screenshot({ path: '/tmp/dbg-crossnode.png' })
await browser.close()
