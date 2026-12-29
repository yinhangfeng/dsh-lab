import { chromium } from 'playwright-core'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
const cache = join(homedir(), '.cache/ms-playwright')
const exe = readdirSync(cache)
  .filter((e) => e.startsWith('chromium-') || e.startsWith('chrome'))
  .flatMap((e) => ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome'].map((b) => join(cache, e, b)))
  .sort()
  .at(-1)
const [url] = process.argv.slice(2)
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(3500)
for (let r = 0; r < 3; r++) {
  const d = page.getByRole('dialog')
  for (let i = 0; i < (await d.count()); i++) {
    for (const n of ['关闭', '继续']) {
      const b = d.nth(i).getByRole('button', { name: n })
      if (await b.count()) {
        await b.first().click()
        break
      }
    }
  }
  await page.waitForTimeout(600)
}
const direct = page.getByRole('button', { name: /^(设置|Settings)$/ })
if (await direct.count()) await direct.first().click()
else {
  await page
    .getByRole('button', { name: /^(账号菜单|Account menu|更多|More)$/ })
    .last()
    .click()
  await page
    .getByText(/^(设置|Settings)$/)
    .last()
    .click()
}
await page.waitForTimeout(1200)
await page.getByText('DevKit', { exact: true }).last().click()
await page.waitForTimeout(1200)
const groups = await page.$$eval('[data-dev-kit-settings-group]', (els) =>
  els.map((e) => ({
    key: e.getAttribute('data-dev-kit-settings-group'),
    text: e.innerText.split('\n').filter(Boolean).slice(0, 2).join(' | '),
  })),
)
console.log(JSON.stringify(groups, null, 1))
await browser.close()
