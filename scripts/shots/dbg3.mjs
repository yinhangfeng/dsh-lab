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
await page.locator('[role=tab]', { hasText: '分类' }).first().click()
await page.waitForTimeout(1200)
const rows = page.getByText('结算页弱网重复下单', { exact: true })
for (let i = 0; i < (await rows.count()); i++)
  if (await rows.nth(i).isVisible()) {
    await rows.nth(i).click()
    break
  }
await page.waitForTimeout(3000)
const buttons = await page.evaluate(() =>
  [...document.querySelectorAll('button')]
    .map((b) => ({
      label: b.getAttribute('aria-label'),
      title: b.getAttribute('title'),
      text: (b.innerText || '').slice(0, 24),
      cls: (b.className || '').toString().slice(0, 40),
    }))
    .slice(0, 40),
)
console.log(JSON.stringify(buttons, null, 0).slice(0, 3000))
console.log('=== header texts ===')
console.log(
  await page.evaluate(() => {
    const h = document.querySelector('header') || document.body
    return h.innerText.slice(0, 500)
  }),
)
await browser.close()
