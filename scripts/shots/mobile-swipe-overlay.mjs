/* 把「右滑打开侧栏」的手势图标叠到手机中间态截图上，输出几个候选。用法：node scripts/shots/mobile-swipe-overlay.mjs <base png> <out dir> */
import { chromium } from 'playwright-core'
import { existsSync, readFileSync, readdirSync, mkdirSync } from 'node:fs'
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

const [base, outArg] = process.argv.slice(2)
if (!base) throw new Error('usage: mobile-swipe-overlay.mjs <base png> [out dir]')
const out = resolve(outArg ?? '/tmp/overlay')
mkdirSync(out, { recursive: true })

const path = readFileSync('/tmp/overlay/path.txt', 'utf8').trim()
// setContent 的页面没有来源，file:// 的 <img> 会被拦，背景图直接内联成 data URI。
const baseUri = `data:image/png;base64,${readFileSync(resolve(base)).toString('base64')}`
const glyph = (size, fill) =>
  `<svg width="${size}" height="${size}" viewBox="0 -960 960 960" fill="${fill}"><path d="${path}"/></svg>`

/** 图标落在手指经过的横线上，缩放在抽屉右缘的暗色区域里。 */
const HINT_STYLE = 'position:absolute;left:300px;top:420px;transform:translate(-50%,-50%)'

const PILL =
  "position:absolute;left:14px;top:420px;transform:translateY(-50%);display:flex;align-items:center;gap:9px;padding:11px 16px 11px 13px;border-radius:999px;background:rgba(255,255,255,.96);box-shadow:0 8px 24px rgba(0,0,0,.24);font:500 13px/1 -apple-system,'Noto Sans CJK SC',sans-serif;color:#1b1b1f;white-space:nowrap;width:max-content"

const variants = {
  // 柔光版
  soft: `<div style="position:absolute;left:207px;top:420px;transform:translate(-50%,-50%)">
        <div style="position:absolute;left:50%;top:50%;width:168px;height:168px;transform:translate(-50%,-50%);border-radius:50%;background:radial-gradient(circle,rgba(255,255,255,.99) 0%,rgba(255,255,255,.92) 50%,rgba(255,255,255,0) 78%)"></div>
        <div style="position:relative">${glyph(68, 'rgba(24,26,32,.86)')}</div>
      </div>`,
  // 实心圆盘版：内侧完全遮住正文，边缘靠大模糊收干净
  disc: `<div style="position:absolute;left:207px;top:420px;transform:translate(-50%,-50%);width:126px;height:126px;border-radius:50%;background:rgba(255,255,255,.97);box-shadow:0 6px 26px rgba(15,20,30,.14);display:flex;align-items:center;justify-content:center">
        ${glyph(64, 'rgba(24,26,32,.86)')}
      </div>`,
}

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
for (const [name, markup] of Object.entries(variants)) {
  await page.setContent(
    `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:390px;height:844px;overflow:hidden}
     .shot{position:absolute;inset:0;width:390px;height:844px}</style>
     <img class="shot" src="${baseUri}">${markup}`,
    { waitUntil: 'load' },
  )
  await page.waitForTimeout(300)
  const file = join(out, `${name}.png`)
  await page.screenshot({ path: file })
  console.log(`${name} → ${file}`)
}
await browser.close()
