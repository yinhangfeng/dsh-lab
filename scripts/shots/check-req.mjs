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
const page = await browser.newPage()
const seen = []
page.on('requestfinished', async (r) => {
  const res = await r.response()
  if (res && /preview/.test(r.url()))
    seen.push(`${res.status()} ${r.url().replace('https://yinhangfeng.github.io/dsh-lab', '')}`)
})
page.on('requestfailed', (r) => {
  if (/preview/.test(r.url()))
    seen.push(`FAIL ${r.failure()?.errorText} ${r.url().replace('https://yinhangfeng.github.io/dsh-lab', '')}`)
})
await page.goto(process.argv[2] ?? 'https://yinhangfeng.github.io/dsh-lab/', {
  waitUntil: 'domcontentloaded',
  timeout: 90000,
})
await page.getByText('Empty environment').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
await page.waitForTimeout(20000)
console.log(seen.slice(0, 25).join('\n'))
await browser.close()
