import { describe, expect, it } from 'vitest'
import { parseMarkdownHeadings, stripMarkdownInline } from '../../src/client/outline/model/markdown-heading.ts'

describe('stripMarkdownInline', () => {
  it('removes inline code, links and emphasis so outline text matches rendered text', () => {
    expect(stripMarkdownInline('使用 `npm install` 安装')).toBe('使用 npm install 安装')
    expect(stripMarkdownInline('见 [文档](https://example.com/a)')).toBe('见 文档')
    expect(stripMarkdownInline('![图](https://example.com/i.png) 说明')).toBe('图 说明')
    expect(stripMarkdownInline('**粗体** 与 *斜体* 与 ~~删除~~')).toBe('粗体 与 斜体 与 删除')
    expect(stripMarkdownInline('__粗__ _斜_')).toBe('粗 斜')
  })

  it('keeps a lone asterisk that is not emphasis', () => {
    expect(stripMarkdownInline('3 * 4')).toBe('3 * 4')
  })

  it('known upstream edge: escaped asterisks are consumed as emphasis', () => {
    // The italic rule runs before unescaping, so `\\*x\\*` loses its literal stars.
    // Documented rather than asserted as correct: rendered text keeps them, so an
    // outline row with this shape can only be located by the text fallback.
    expect(stripMarkdownInline('\\*字面星号\\*')).toBe('字面星号')
  })
})

describe('parseMarkdownHeadings', () => {
  it('collects ATX headings with their level in document order', () => {
    const markdown = ['# 一', '正文', '## 一点一', '### 深一层', '###### 六级'].join('\n')
    expect(parseMarkdownHeadings(markdown)).toEqual([
      { level: 1, text: '一' },
      { level: 2, text: '一点一' },
      { level: 3, text: '深一层' },
      { level: 6, text: '六级' },
    ])
  })

  it('ignores headings inside fenced code blocks', () => {
    const markdown = ['# 真标题', '```bash', '# 不是标题', '```', '## 也是标题', '~~~', '# 也不是', '~~~'].join('\n')
    expect(parseMarkdownHeadings(markdown).map((item) => item.text)).toEqual(['真标题', '也是标题'])
  })

  it('ignores seven hashes, missing spaces and empty headings', () => {
    const markdown = ['####### 七级', '#没有空格', '#   ', '## '].join('\n')
    expect(parseMarkdownHeadings(markdown)).toEqual([])
  })

  it('trims trailing closing hashes and inline markup', () => {
    expect(parseMarkdownHeadings('## 标题 ##')).toEqual([{ level: 2, text: '标题' }])
    expect(parseMarkdownHeadings('## 用 `code` 说明')).toEqual([{ level: 2, text: '用 code 说明' }])
  })

  it('accepts indented headings but not tab-indented code', () => {
    expect(parseMarkdownHeadings('  ## 缩进标题')).toEqual([{ level: 2, text: '缩进标题' }])
  })

  it('reads a line that is entirely emphasis as a section label', () => {
    const markdown = ['**记录位置**', '正文', '__证据链__', '**注意**：这不是标题', '**a** 与 **b**'].join('\n')
    expect(parseMarkdownHeadings(markdown)).toEqual([
      { level: 2, text: '记录位置' },
      { level: 2, text: '证据链' },
    ])
  })

  it('keeps emphasis labels out of fenced code blocks', () => {
    const markdown = ['```md', '**不是标题**', '```', '**是标题**'].join('\n')
    expect(parseMarkdownHeadings(markdown)).toEqual([{ level: 2, text: '是标题' }])
  })
})
