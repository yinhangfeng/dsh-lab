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
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
const logs = []
page.on('console', (m) => {
  if (m.type() === 'error') logs.push(m.text().slice(0, 200))
})
page.on('pageerror', (e) => logs.push(`pageerror: ${String(e).slice(0, 200)}`))

await page.route('**/*', async (route) => {
  const response = await route.fetch()
  const body = await response.body()
  const headers = { ...response.headers() }
  delete headers['content-encoding']
  delete headers['content-length']
  await route.fulfill({
    status: response.status(),
    headers: {
      ...headers,
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'cross-origin',
    },
    body,
  })
})

await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
console.log(
  'isolated:',
  await page.evaluate(() => self.crossOriginIsolated),
  'SAB:',
  await page.evaluate(() => typeof SharedArrayBuffer),
)
await page.getByText('Built-in showcase').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(10000)
  const t = await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ').slice(0, 300))
  console.log(`[${i}]`, t)
  if (!/Failed to load plugins|Loading plugins/.test(t)) break
}
mkdirSync('/tmp/preview-check', { recursive: true })
await page.screenshot({ path: '/tmp/preview-check/preview-coi.png' })
console.log('errors:', logs.slice(0, 6))
await browser.close()
