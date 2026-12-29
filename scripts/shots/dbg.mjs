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
  await page.waitForTimeout(900)
  if (!closed) break
}
const cats = page.locator('[role=tab]', { hasText: '分类' })
console.log('cat count', await cats.count())
for (let i = 0; i < (await cats.count()); i++)
  console.log(
    ' tab',
    i,
    await cats.nth(i).getAttribute('id'),
    await cats.nth(i).getAttribute('aria-selected'),
    await cats.nth(i).isVisible(),
  )
await cats.first().click()
await page.waitForTimeout(1500)
const rows = page.getByText('结算页弱网重复下单', { exact: true })
const n = await rows.count()
console.log('matches', n)
for (let i = 0; i < n; i++)
  console.log(i, 'visible', await rows.nth(i).isVisible(), 'box', JSON.stringify(await rows.nth(i).boundingBox()))
await rows.nth(1).click()
await page.waitForTimeout(3000)
const step = page.getByText(/已完成，用时/u).first()
if (await step.count()) {
  await step.click()
  await page.waitForTimeout(1200)
}
await page.screenshot({ path: '/tmp/dbg-session.png' })
console.log('=== session text ===')
console.log((await page.locator('body').innerText()).slice(0, 1500))
await page.screenshot({ path: '/tmp/dbg-cat.png' })
const html = await page.evaluate(() => {
  const el = [...document.querySelectorAll('span')].find((s) => s.textContent === '结算页弱网重复下单')
  let node = el,
    out = []
  for (let i = 0; i < 8 && node; i++) {
    out.push({
      tag: node.tagName,
      cls: (node.className || '').toString().slice(0, 60),
      rect: node.getBoundingClientRect?.().toJSON?.(),
    })
    node = node.parentElement
  }
  return out
})
console.log(JSON.stringify(html, null, 1).slice(0, 2000))
await browser.close()
