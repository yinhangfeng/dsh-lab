import { chromium } from 'playwright-core'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((e) => e.startsWith('chrome') || e.startsWith('chromium-'))
  .flatMap((e) => ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((b) => join(cache, e, b)))
  .filter(existsSync)
  .sort()
  .at(-1)

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const all = []
page.on('console', (m) => all.push(`[${m.type()}] ${m.text().slice(0, 400)}`))
page.on('pageerror', (e) => all.push(`[pageerror] ${String(e).slice(0, 400)}`))
page.on('worker', (w) => {
  all.push(`[worker] ${w.url().slice(-60)}`)
  w.on('close', () => all.push('[worker closed]'))
})
page.on('response', (r) => {
  const u = r.url()
  if (r.status() >= 400 || /preview\/(worker|chunk|.*\.wasm)/.test(u)) all.push(`[http ${r.status()}] ${u.slice(-70)}`)
})
await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
await page.getByText('Built-in showcase').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
await page.waitForTimeout(25000)
console.log(all.slice(0, 40).join('\n'))
await browser.close()
