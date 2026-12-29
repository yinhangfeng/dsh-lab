#!/usr/bin/env node
/* 探针：手机布局下先截图，再列出可点按钮的 aria-label，找侧栏入口。 */
import { readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const cache = join(homedir(), '.cache/ms-playwright')
const executablePath = readdirSync(cache)
  .filter((entry) => entry.startsWith('chrome') || entry.startsWith('chromium-'))
  .flatMap((entry) =>
    ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((binary) => join(cache, entry, binary)),
  )
  .filter((candidate) => existsSync(candidate))
  .sort()
  .at(-1)

const url = process.argv[2]
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({
  viewport: { width: 390, height: 844 },
  locale: 'zh-CN',
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
})
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(4500)
for (let round = 0; round < 3; round++) {
  const dialogs = page.getByRole('dialog')
  if (!(await dialogs.count())) break
  let closed = false
  for (let index = 0; index < (await dialogs.count()); index++) {
    for (const name of ['关闭', '继续']) {
      const button = dialogs.nth(index).getByRole('button', { name })
      if (await button.count()) {
        await button.first().click()
        closed = true
        break
      }
    }
  }
  await page.waitForTimeout(700)
  if (!closed) break
}
await page.screenshot({ path: '/tmp/dbg-mobile.png' })
const buttons = await page.locator('button, [role=button]').evaluateAll((elements) =>
  elements.map((element) => ({
    label: element.getAttribute('aria-label') ?? '',
    text: (element.innerText ?? '').trim().slice(0, 20),
    visible: element.getBoundingClientRect().width > 0,
    testid: element.getAttribute('data-testid') ?? element.getAttribute('data-dev-kit') ?? '',
  })),
)
console.log(
  JSON.stringify(
    buttons.filter((item) => item.visible),
    null,
    0,
  ).slice(0, 3000),
)
await browser.close()
