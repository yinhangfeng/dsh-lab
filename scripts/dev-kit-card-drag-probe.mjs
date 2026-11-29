/**
 * Probe the phone side-surface drags on a running Host, in the order a phone uses them.
 *
 * Each step answers the same two questions — did the drag own the surface (`data-dev-kit-drag`
 * and the offset variable), and did the surface actually move with it — and then checks the
 * state the release left behind. The last step is the arbitration rule: a press that starts
 * vertically must not open anything even if it turns sideways afterwards.
 *
 * Touch goes through CDP: `Input.dispatchTouchEvent` is the same start/move/end sequence a
 * finger produces, which is the thing under test.
 *
 *   node scripts/dev-kit-card-drag-probe.mjs --url '<preview url with token>' [--headless]
 */
import { chromium } from 'playwright-core'

const CHROME = '/home/yinhangfeng/.agent-browser/browsers/chrome-157.0.8103.38/chrome'
const VIEWPORT = { width: 390, height: 844 }

const STATE = () => {
  const html = document.documentElement
  const panel = document.querySelector('[data-sidebar-right-panel]')
  const frame = document.querySelector('[data-sidebar-drawer]')
  const drawer = document.querySelector('[data-sidebar-mask] + div')
  const dock = document.querySelector("[data-sidebar-right-panel] [data-dockkit-host='dock']")
  return {
    drag: html.getAttribute('data-dev-kit-drag'),
    // The drag writes the surface inline; the root carries no custom property.
    rootVariable: html.style.getPropertyValue('--dev-kit-drag-x'),
    inlineTransform: drawer ? drawer.style.transform : null,
    cardInline: dock ? { transform: dock.style.transform, visibility: dock.style.visibility } : null,
    // Must read 'none' while a drag owns the surface: an eased value would restart the
    // frame's 0.3s animation on every frame, which is what a trailing surface feels like.
    inlineTransition: drawer ? drawer.style.transition : null,
    at: performance.now(),
    drawerOpen: frame ? !frame.hasAttribute('data-sidebar-collapsed') : null,
    drawerTransform: drawer ? getComputedStyle(drawer).transform : null,
    cardOpen: panel ? panel.hasAttribute('data-sidebar-right-open') : null,
    cardTransform: dock ? getComputedStyle(dock).transform : null,
    sheets: Array.from(document.styleSheets).filter((sheet) => {
      try {
        return Array.from(sheet.cssRules).some((rule) => rule.cssText.includes('data-dev-kit-drag'))
      } catch {
        return false
      }
    }).length,
  }
}

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, item, index, all) => {
    if (item.startsWith('--'))
      pairs.push([item.slice(2), all[index + 1]?.startsWith('--') === false ? all[index + 1] : true])
    return pairs
  }, []),
)
if (typeof args.url !== 'string') {
  console.error('usage: node scripts/dev-kit-card-drag-probe.mjs --url <url> [--headless]')
  process.exit(64)
}

const browser = await chromium.launch({ executablePath: CHROME, headless: args.headless === true })
const context = await browser.newContext({
  viewport: VIEWPORT,
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  ignoreHTTPSErrors: true,
})
let page = await context.newPage()
let cdp = await context.newCDPSession(page)

const touch = (type, x, y) =>
  cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' ? [] : [{ x, y, radiusX: 8, radiusY: 8, force: 1 }],
  })

/** Press, travel in steps, sample while the finger is still down, then release. */
async function swipe({ from, dx, dy = 0, steps = 8, first }) {
  await touch('touchStart', from.x, from.y)
  const samples = []
  // `first` is the phase that decides the axis: a press that starts vertically must
  // never become a horizontal drag, so it is delivered before any sideways travel.
  if (first !== undefined) {
    for (let step = 1; step <= 4; step++) {
      await touch('touchMove', from.x, from.y + (first * step) / 4)
      await page.waitForTimeout(25)
      samples.push(await page.evaluate(STATE))
    }
  }
  for (let step = 1; step <= steps; step++) {
    await touch('touchMove', from.x + (dx * step) / steps, from.y + dy + (dy * step) / steps)
    await page.waitForTimeout(25)
    samples.push(await page.evaluate(STATE))
  }
  await touch('touchEnd', 0, 0)
  await page.waitForTimeout(500)
  return samples
}

const report = {}
try {
  await page.goto(args.url, { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)
  report.sheets = (await page.evaluate(STATE)).sheets
  report.start = await page.evaluate(STATE)

  const run = async (name, gesture, prepare) => {
    // A fresh page per scenario, so one gesture's state cannot flatter the next.
    await page.close()
    page = await context.newPage()
    cdp = await context.newCDPSession(page)
    await page.goto(args.url, { waitUntil: 'networkidle' })
    await page.waitForTimeout(1200)
    if (prepare !== undefined) {
      await prepare()
      await page.waitForTimeout(500)
    }
    const before = await page.evaluate(STATE)
    const samples = await swipe(gesture)
    const after = await page.evaluate(STATE)
    report[name] = {
      before: { drawerOpen: before.drawerOpen, cardOpen: before.cardOpen },
      owned: samples.map((sample) => sample.drag).filter(Boolean),
      offsets: samples.map((sample) => sample.inlineTransform).filter(Boolean),
      transforms: samples.map((sample) => (name.startsWith('drawer') ? sample.drawerTransform : sample.cardTransform)),
      transitions: [...new Set(samples.map((sample) => sample.inlineTransition))],
      cardInline: samples.map((sample) => sample.cardInline),
      frames: samples.slice(1).map((sample, index) => Math.round(sample.at - samples[index].at)),
      after: { drawerOpen: after.drawerOpen, cardOpen: after.cardOpen },
    }
  }

  const openDrawer = () => swipe({ from: { x: 80, y: 400 }, dx: 240 })
  const openCard = () => swipe({ from: { x: 340, y: 400 }, dx: -240 })
  await run('drawer-open', { from: { x: 80, y: 400 }, dx: 220 })
  await run('drawer-close', { from: { x: 200, y: 400 }, dx: -220 }, openDrawer)
  await run('card-open', { from: { x: 340, y: 400 }, dx: -220 })
  // The card mounts on its first open; the second open is the one that can follow.
  await run('card-open-again', { from: { x: 340, y: 400 }, dx: -220 }, async () => {
    await swipe({ from: { x: 340, y: 400 }, dx: -240 })
    await swipe({ from: { x: 200, y: 400 }, dx: 240 })
  })
  await run('card-close', { from: { x: 200, y: 400 }, dx: 220 }, openCard)
  // Arbitration: down first, right afterwards. Nothing may open.
  await run('axis-lock', { from: { x: 80, y: 300 }, dx: 200, first: 90 })
} finally {
  console.log(JSON.stringify(report, null, 2))
  await browser.close()
}
