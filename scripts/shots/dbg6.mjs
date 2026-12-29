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
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', deviceScaleFactor: 2 })
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(5000)
for (let round = 0; round < 3; round++) {
  const dialogs = page.getByRole('dialog')
  if (!(await dialogs.count())) break
  let closed = false
  for (let i = 0; i < (await dialogs.count()); i++) {
    const close = dialogs.nth(i).getByRole('button', { name: '关闭' })
    if (await close.count()) {
      await close.first().click()
      closed = true
    }
  }
  await page.waitForTimeout(800)
  if (!closed) break
}
const labels = await page.evaluate(() =>
  [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).filter((l) => /目录/.test(l)),
)
console.log('labels', JSON.stringify(labels))
const chip = page.locator('[aria-label*="目录"]').last()
console.log('chip count', await page.locator('[aria-label*="目录"]').count())
await chip.click()
await page.waitForTimeout(1200)
await page.screenshot({ path: '/tmp/dbg-newdir.png' })
console.log((await page.locator('body').innerText()).slice(0, 900))
await browser.close()
