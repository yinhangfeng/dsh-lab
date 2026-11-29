/**
 * RPX 标记的尺寸契约在样式表里，而 jsdom 测试拿不到 CSS 文本（Vitest 默认
 * 不处理 CSS）。这里用 Node 侧静态断言锁住「按钮 24×16、字形 22×7」，
 * 避免以后又因 cap-height 校正把字标放大。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../../src/client/tree/agent-tree.module.css', import.meta.url), 'utf8')

describe('RPX wordmark sizing contract', () => {
  it('keeps the badge button at 24×16 without stretching the glyph', () => {
    expect(css.match(/\.rpxBadge \{[^}]+\}/)?.[0]).toMatch(/width: 24px;[\s\S]*height: 16px;/)
  })

  it('keeps the inline glyph at exactly 22×7 and prevents flex stretching', () => {
    const rule = css.match(/\.rpxBadge > svg \{[^}]+\}/)?.[0]
    expect(rule).toMatch(/width: 22px;[\s\S]*height: 7px;/)
    expect(rule).toMatch(/flex: none;/)
  })
})
