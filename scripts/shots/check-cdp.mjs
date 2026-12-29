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
const page = await browser.newPage()
const cdp = await page.context().newCDPSession(page)
await cdp.send('Runtime.enable')
await cdp.send('Log.enable')
await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
cdp.on('Runtime.exceptionThrown', (e) => console.log('EXC', JSON.stringify(e.exceptionDetails).slice(0, 600)))
cdp.on('Log.entryAdded', (e) => console.log('LOG', JSON.stringify(e.entry).slice(0, 300)))
cdp.on('Runtime.consoleAPICalled', (e) => {
  const t = (e.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ')
  if (/error|fail|worker/i.test(t)) console.log('CONSOLE', t.slice(0, 300))
})
await page.goto('https://yinhangfeng.github.io/dsh-lab/', { waitUntil: 'domcontentloaded', timeout: 90000 })
await page.getByText('Built-in showcase').first().click()
await page.getByRole('button', { name: /start preview/i }).click()
await page.waitForTimeout(25000)
console.log('final:', (await page.evaluate(() => document.body.innerText)).replace(/\n+/g, ' | ').slice(0, 200))
await browser.close()
