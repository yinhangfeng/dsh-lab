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
await page.waitForTimeout(1000)
const rows = page.getByText('结算页弱网重复下单', { exact: true })
for (let i = 0; i < (await rows.count()); i++)
  if (await rows.nth(i).isVisible()) {
    await rows.nth(i).click()
    break
  }
await page.waitForTimeout(2500)
const info = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('[aria-label]')) {
    const label = el.getAttribute('aria-label') || ''
    if (!/任务目录|目录|工作目录/.test(label)) continue
    const rect = el.getBoundingClientRect()
    out.push({
      tag: el.tagName,
      label,
      cls: (el.className || '').toString().slice(0, 60),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    })
  }
  return out
})
console.log(JSON.stringify(info, null, 1))
await browser.close()
