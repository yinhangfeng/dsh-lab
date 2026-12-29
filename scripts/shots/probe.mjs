#!/usr/bin/env node
/* 截图探针：打开 shots 实例、关掉欢迎说明，落地桌面与手机各一张，并打印可见文本。 */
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
if (!executablePath) throw new Error('no local Chrome for Testing found')

const url = process.argv[2]
if (!url) throw new Error('usage: probe.mjs <url with token>')

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })

async function open(viewport) {
  const page = await browser.newPage({ viewport, locale: 'zh-CN', deviceScaleFactor: 2 })
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(5000)
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.count()) {
    await cont.first().click()
    await page.waitForTimeout(1200)
  }
  return page
}

const desktop = await open({ width: 1440, height: 900 })
await desktop.screenshot({ path: '/tmp/shot-desktop.png' })
console.log('=== desktop text ===')
console.log((await desktop.locator('body').innerText()).slice(0, 1200))

const mobile = await open({ width: 390, height: 844 })
await mobile.screenshot({ path: '/tmp/shot-mobile.png' })

await browser.close()
