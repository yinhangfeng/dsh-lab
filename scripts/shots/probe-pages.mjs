import { chromium } from 'playwright-core'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
const cache = join(homedir(), '.cache/ms-playwright')
const exe = readdirSync(cache)
  .filter((e) => e.startsWith('chromium-') || e.startsWith('chrome'))
  .flatMap((e) => ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((b) => join(cache, e, b)))
  .sort()
  .at(-1)
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-ipv6'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const logs = []
page.on('console', (m) => logs.push(`${m.type()}: ${m.text().slice(0, 200)}`))
await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'load', timeout: 60000 })
await page.waitForTimeout(15000)
await page.screenshot({ path: '/tmp/pages-preview.png' })
console.log('TITLE', await page.title())
console.log('LOGS', logs.slice(-15).join('\n'))
await browser.close()
