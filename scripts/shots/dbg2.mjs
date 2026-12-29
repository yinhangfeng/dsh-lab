import { chromium } from 'playwright-core'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((e) => e.startsWith('chrome') || e.startsWith('chromium-'))
  .flatMap((e) => ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((b) => join(cache, e, b)))
  .filter((c) => existsSync(c))
  .sort()
  .at(-1)
const url = process.argv[2]
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(5000)
const dialogs = page.getByRole('dialog')
console.log('dialogs', await dialogs.count())
for (let i = 0; i < (await dialogs.count()); i++) {
  const d = dialogs.nth(i)
  console.log('--- dialog', i, JSON.stringify((await d.innerText()).slice(0, 80)))
  const buttons = d.locator('button')
  for (let j = 0; j < (await buttons.count()); j++) {
    const b = buttons.nth(j)
    console.log(
      '   btn',
      j,
      JSON.stringify(await b.getAttribute('aria-label')),
      JSON.stringify((await b.innerText()).slice(0, 20)),
      JSON.stringify(await b.getAttribute('class')),
    )
  }
}
await browser.close()
