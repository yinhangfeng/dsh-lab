import { chromium } from 'playwright-core'
import { existsSync, readdirSync, mkdirSync } from 'node:fs'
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
const proxyServer = process.env.SHOTS_PROXY_URL
const context = await browser.newContext({
  ...(proxyServer ? { proxy: { server: proxyServer, bypass: '127.0.0.1,localhost' } } : {}),
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
})
const page = await context.newPage()
const errs = []
page.on('pageerror', (e) => errs.push(String(e).slice(0, 160)))
page.on('console', (m) => {
  if (m.type() === 'error') errs.push(m.text().slice(0, 160))
})
await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
await page.getByText('Built-in showcase').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
for (let i = 0; i < 8; i++) {
  await page.waitForTimeout(10000)
  const t = (await page.evaluate(() => document.body.innerText)).replace(/\n+/g, ' | ').slice(0, 200)
  console.log(`[${i}]`, t)
  if (!/Loading plugins|Failed to load/.test(t)) break
}
mkdirSync('/tmp/preview-check', { recursive: true })
await page.screenshot({ path: '/tmp/preview-check/preview-proxy.png' })
console.log('errors:', errs.slice(0, 5))
await browser.close()
