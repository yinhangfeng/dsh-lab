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
  if (m.type() === 'error') logs.push(`error: ${m.text().slice(0, 300)}`)
})
page.on('pageerror', (e) => logs.push(`pageerror: ${String(e).slice(0, 300)}`))

await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
await page.getByText('Built-in showcase').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
mkdirSync('/tmp/preview-check', { recursive: true })

for (const wait of [15000, 15000, 15000, 15000]) {
  await page.waitForTimeout(wait)
  const snap = await page.evaluate(() => ({
    text: (document.body.innerText || '').slice(0, 400),
    devkit: !!document.querySelector('[data-dev-kit-settings-group], [data-dev-kit], [data-dsh-dev-kit]'),
    plugins: (document.body.innerText.match(/Loading plugins|plugin/gi) || []).length,
  }))
  console.log(
    '--- after wait',
    wait,
    '| devkit:',
    snap.devkit,
    '| head:',
    snap.text.replace(/\n+/g, ' | ').slice(0, 220),
  )
  if (snap.text.includes('Sessions') || snap.text.includes('会话') || snap.text.includes('Settings')) break
}
await page.screenshot({ path: '/tmp/preview-check/preview.png' })
console.log('final text:', (await page.evaluate(() => document.body.innerText)).slice(0, 500).replace(/\n+/g, ' | '))
console.log('errors:', logs.slice(0, 8))
await browser.close()
