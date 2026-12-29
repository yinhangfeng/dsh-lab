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
page.on('console', (m) => console.log(`[${m.type()}]`, m.text().slice(0, 300)))
await page.addInitScript(() => {
  const Real = window.Worker
  window.Worker = class extends Real {
    constructor(...args) {
      super(...args)
      this.addEventListener('error', (e) => {
        console.log(
          'WORKER_ERR ' +
            JSON.stringify({
              m: e.message,
              f: e.filename,
              l: e.lineno,
              c: e.colno,
              err: String(e.error),
              stack: e.error && e.error.stack,
            }),
        )
      })
    }
  }
})
console.log('step: goto')
await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
console.log('step: loaded', await page.title())
await page.getByText('Built-in showcase').first().click()
console.log('step: picked')
await page.getByRole('button', { name: /start preview/i }).click()
await page.waitForTimeout(20000)
console.log('step: done', (await page.evaluate(() => document.body.innerText)).slice(0, 120).replace(/\n+/g, ' | '))
await browser.close()
