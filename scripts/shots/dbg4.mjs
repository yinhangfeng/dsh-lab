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
const found = await page.evaluate(() => {
  const hits = []
  for (const el of document.querySelectorAll('button,[role=button],a')) {
    const text = (el.innerText || '').trim()
    const label = el.getAttribute('aria-label') || ''
    if (!/acme|目录|checkout|feat\//i.test(text + ' ' + label)) continue
    const rect = el.getBoundingClientRect()
    hits.push({
      text: text.slice(0, 40),
      label: label.slice(0, 40),
      cls: (el.className || '').toString().slice(0, 50),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
    })
  }
  return hits
})
console.log(JSON.stringify(found, null, 1).slice(0, 3000))
await browser.close()
