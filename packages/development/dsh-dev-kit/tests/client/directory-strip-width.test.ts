// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const source = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../src/client/DirectoryStrip.module.css'),
  'utf8',
)
afterEach(() => {
  document.body.replaceChildren()
  document.head.querySelectorAll('style[data-strip-test]').forEach((style) => style.remove())
})

function strip(row: boolean) {
  const style = document.createElement('style')
  style.dataset.stripTest = ''
  style.textContent = source
  document.head.append(style)
  const parent = document.createElement('div')
  parent.style.width = '390px'
  const element = document.createElement('div')
  element.className = row ? 'strip stripRow' : 'strip'
  const button = document.createElement('button')
  button.className = 'stripButton'
  for (const className of ['repo', 'branch']) {
    const text = document.createElement('span')
    text.className = className
    text.textContent = 'text is kept complete in the DOM'
    button.append(text)
  }
  element.append(button)
  parent.append(element)
  document.body.append(parent)
  return { element, button }
}

// jsdom proves the stylesheet's cascade/geometry contract, not measured text layout.
// Real browser checks cover fit vs overflow at mobile widths with official Button.
it('lets the dedicated phone row use all available width including its side clearance', () => {
  const { element } = strip(true)
  const style = getComputedStyle(element)
  expect(style.width).toBe('100%')
  expect(style.maxWidth).toBe('100%')
  expect(style.boxSizing).toBe('border-box')
})
it('preserves the desktop share for the ambient performance/token row', () => {
  const { element } = strip(false)
  expect(getComputedStyle(element).maxWidth).toBe('45%')
  expect(getComputedStyle(element).width).not.toBe('100%')
})
it('keeps single-line ellipsis and button containment for genuinely overlong labels', () => {
  const { button } = strip(true)
  expect(getComputedStyle(button).maxWidth).toBe('100%')
  for (const text of button.querySelectorAll('span')) {
    const style = getComputedStyle(text)
    expect(style.overflow).toBe('hidden')
    expect(style.textOverflow).toBe('ellipsis')
    expect(style.whiteSpace).toBe('nowrap')
  }
})
