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
const logs = []
page.on('console', (m) => {
  if (m.type() === 'error') logs.push(m.text().slice(0, 160))
})
page.on('pageerror', (e) => logs.push(`pageerror: ${String(e).slice(0, 160)}`))
await page.goto('http://127.0.0.1:4321/dsh-play/preview.html', { waitUntil: 'domcontentloaded', timeout: 60000 })
await page.waitForTimeout(3000)
console.log('initial:', (await page.evaluate(() => document.body.innerText)).slice(0, 200).replace(/\n+/g, ' | '))
const showcase = page.getByText('Built-in showcase').first()
if (await showcase.count()) {
  await showcase.click()
  await page.getByRole('button', { name: /start preview/i }).click()
}
for (let i = 0; i < 5; i++) {
  await page.waitForTimeout(10000)
  const t = (await page.evaluate(() => document.body.innerText)).replace(/\n+/g, ' | ').slice(0, 240)
  console.log(`[${i}]`, t)
  if (!/Loading plugins|Failed to load/.test(t) && t.length > 40) break
}
console.log('errors:', logs.slice(0, 5))
await browser.close()
