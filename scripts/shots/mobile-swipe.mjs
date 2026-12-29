/* 手机端「右滑打开侧栏」的过程截图。用法：node scripts/shots/mobile-swipe.mjs <url with token> [输出目录] */
import { chromium } from 'playwright-core'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((entry) => entry.startsWith('chrome') || entry.startsWith('chromium-'))
  .flatMap((entry) =>
    ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((binary) => join(cache, entry, binary)),
  )
  .filter((candidate) => existsSync(candidate))
  .sort()
  .at(-1)
if (!executablePath) throw new Error('no local Chrome for Testing found')

const [url, outArg] = process.argv.slice(2)
if (!url) throw new Error('usage: mobile-swipe.mjs <url with token> [out dir]')
const out = resolve(outArg ?? '/tmp/shots-swipe')
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({
  viewport: { width: 390, height: 844 },
  locale: 'zh-CN',
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
})

async function settle() {
  await page.waitForTimeout(3200)
  const dialogs = page.getByRole('dialog')
  if (!(await dialogs.count())) return
  for (let index = 0; index < (await dialogs.count()); index++) {
    const button = dialogs.nth(index).getByRole('button', { name: '关闭' })
    if (await button.count()) await button.first().click()
  }
  await page.waitForTimeout(700)
}

async function firstVisible(locator) {
  for (let index = 0; index < (await locator.count()); index++) {
    if (await locator.nth(index).isVisible()) return locator.nth(index)
  }
  throw new Error(`no visible match for ${String(locator)}`)
}

/** 从边缘往右拖：拖到 halfway 时先截图，再拖完、抬起，落到完全打开的抽屉。 */
async function swipeOpen({ y = 420, stops = [70, 120, 180, 240, 270, 300, 320], final = 345 }) {
  const cdp = await page.context().newCDPSession(page)
  const point = (x) => [{ x, y, radiusX: 3, radiusY: 3, force: 1, id: 1 }]
  // 手势要求按下点落在 x >= DRAG_EDGE_PX(24) 且小于屏宽一半，从 4 起手会被直接拒掉。
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(30) })
  for (const x of stops) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x) })
    await page.waitForTimeout(90)
    await page.screenshot({ path: join(out, `swipe-${x}.png`) })
    console.log(`swipe@${x} → ${join(out, `swipe-${x}.png`)}`)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(final) })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(900)
  await page.mouse.move(772, 20) // 停在抽屉右侧的遮罩上，避免行悬停浮出操作按钮
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(out, 'swipe-open.png') })
  console.log(`swipe-open → ${join(out, 'swipe-open.png')}`)
}

await page.goto(url, { waitUntil: 'domcontentloaded' })
await settle()

// 先打开侧栏、切到「分类」、进一个会话，再回到会话页做这个手势。
await (await firstVisible(page.getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/u }))).click()
await page.waitForTimeout(1200)
const tab = page.locator('[role=tab]', { hasText: '分类' }).first()
if (await tab.count()) {
  await tab.click()
  await page.waitForTimeout(900)
}
await (await firstVisible(page.getByText('结算页弱网重复下单', { exact: true }))).click()
await page.waitForTimeout(2200)
await page.mouse.move(772, 20)
await page.waitForTimeout(500)

await swipeOpen({})

await browser.close()
