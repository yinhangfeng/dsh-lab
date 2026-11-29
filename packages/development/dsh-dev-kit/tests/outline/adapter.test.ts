import { describe, expect, it, vi } from 'vitest'
import {
  chatSource,
  legacyOf,
  type ChatSnapshotLike,
  type UiConversationLike,
} from '../../src/client/outline/dsh-contract.ts'
import { buildOutlineItems } from '../../src/client/outline/outline-source.ts'

function snapshot(nodes: unknown[], partial: unknown = null): ChatSnapshotLike {
  return { legacy: { nodes, partial } } as ChatSnapshotLike
}

const assistant = (text: string) => ({ kind: 'assistant', blocks: [{ kind: 'text', text }, { kind: 'tool-call' }] })
const user = (text: string) => ({ kind: 'user', content: [{ type: 'text', text }] })

describe('rc.5 chat adapter', () => {
  it('reads the chat target for a known session', () => {
    const source = { getSnapshot: () => undefined, subscribe: () => () => {} }
    const target = vi.fn(() => source)
    const binding = vi.fn(() => ({ target }))
    const uiConversation = { binding } as unknown as UiConversationLike
    expect(chatSource(uiConversation, 'session-1')).toBe(source)
    expect(binding).toHaveBeenCalledWith('session-1')
    expect(target).toHaveBeenCalledWith('chat')
  })

  it('returns undefined without a service or session and swallows binding races', () => {
    expect(chatSource(undefined, 'session-1')).toBeUndefined()
    expect(chatSource({ binding: vi.fn() } as unknown as UiConversationLike, undefined)).toBeUndefined()
    const throwing = {
      binding: () => {
        throw new Error('unknown session')
      },
    } as unknown as UiConversationLike
    expect(chatSource(throwing, 'gone')).toBeUndefined()
  })

  it('treats a missing legacy slice as empty', () => {
    expect(legacyOf(undefined)).toEqual({})
    expect(legacyOf({})).toEqual({})
  })
})

describe('buildOutlineItems on the rc.5 snapshot', () => {
  it('lists questions and assistant headings in document order', () => {
    const items = buildOutlineItems(
      snapshot([
        user('先看仓库关系'),
        assistant('## 关系\n正文\n### 细节'),
        { kind: 'tool-call' },
        user('再看 skills'),
        assistant('## 结构'),
      ]),
    )
    expect(items.map((item) => [item.level, item.text, item.isUserQuery === true])).toEqual([
      [0, '先看仓库关系', true],
      [2, '关系', false],
      [3, '细节', false],
      [0, '再看 skills', true],
      [2, '结构', false],
    ])
    expect(items.filter((item) => item.isUserQuery).map((item) => item.userIndex)).toEqual([0, 1])
    expect(items.filter((item) => !item.isUserQuery).map((item) => item.headingIndex)).toEqual([0, 1, 2])
  })

  it('uses only the first line of a question and marks long ones truncated', () => {
    const long = `${'长'.repeat(120)}\n第二行`
    const [item] = buildOutlineItems(snapshot([user(long)]))
    expect(item!.text).toHaveLength(80)
    expect(item!.isTruncated).toBe(true)
    expect(item!.text).not.toContain('第二行')
  })

  it('keeps the whole question for the hover text, not just the summary line', () => {
    const [item] = buildOutlineItems(snapshot([user('第一行\n第二行\n第三行')]))
    expect(item!.text).toBe('第一行')
    expect(item!.fullText).toBe('第一行\n第二行\n第三行')
  })

  it('skips an image placeholder line and summarises the text after it', () => {
    const [item] = buildOutlineItems(
      snapshot([user('[Image "shot.png" transcribed by the vision bridge]\n然后大纲需要优化一下')]),
    )
    expect(item!.text).toBe('然后大纲需要优化一下')
    // The placeholder is metadata, not something to show on hover either.
    expect(item!.fullText).toBe('然后大纲需要优化一下')
    expect(item!.isImageOnly).toBeUndefined()
  })

  it('recognises the Chinese placeholder wording too', () => {
    const [item] = buildOutlineItems(snapshot([user('[图片「截图.png」已由视觉桥转写]\n看看这个布局')]))
    expect(item!.text).toBe('看看这个布局')
  })

  it('lists emphasis section labels from a reply, below the question that owns them', () => {
    // Most replies are sectioned with `**label**`, not `#`, so an ATX-only parser left them
    // with no outline at all. The label sits at level 2, under the question's level 0.
    const items = buildOutlineItems(snapshot([user('问题'), assistant('**记录位置**\n正文\n**证据链**')]))
    expect(items.map((item) => [item.level, item.text])).toEqual([
      [0, '问题'],
      [2, '记录位置'],
      [2, '证据链'],
    ])
  })

  it('prefers the typed question over the bridge transcription block', () => {
    // The bridge appends its own block: marker first, `[Original: …]` last, the reader's
    // words in a later block. Summarising the first block would show the description.
    const [item] = buildOutlineItems(
      snapshot([
        {
          kind: 'user',
          content: [
            { type: 'image' },
            {
              type: 'text',
              text: '[Image "shot.png" transcribed by the vision bridge]\n\nA dark-mode settings screen in Chinese.\n\n[Original: /tmp/shot.jpg — ask describe_image for detail]',
            },
            { type: 'text', text: '自动分类的选辅助模型下拉框没法点击。' },
          ],
        },
      ]),
    )
    expect(item!.text).toBe('自动分类的选辅助模型下拉框没法点击。')
    expect(item!.fullText).toBe('自动分类的选辅助模型下拉框没法点击。')
    expect(item!.isImageOnly).toBeUndefined()
  })

  it('treats a lone transcription block as an image-only question', () => {
    const [item] = buildOutlineItems(
      snapshot([
        {
          kind: 'user',
          content: [
            { type: 'image' },
            {
              type: 'text',
              text: '[Image "shot.png" transcribed by the vision bridge]\n\nA dark-mode settings screen.\n\n[Original: /tmp/shot.jpg — ask describe_image for detail]',
            },
          ],
        },
      ]),
    )
    expect(item!.isImageOnly).toBe(true)
    expect(item!.text).toBe('')
  })

  it('marks a question that is only an image instead of showing the placeholder', () => {
    const [item] = buildOutlineItems(
      snapshot([user('[image transcribed by the vision bridge — see the description that follows]')]),
    )
    expect(item!.isImageOnly).toBe(true)
    expect(item!.text).toBe('')
    expect(item!.fullText).toBeUndefined()
    // Still listed: it is a real message the reader can jump to.
    expect(item!.isUserQuery).toBe(true)
  })

  it('skips empty questions and non-text blocks', () => {
    expect(
      buildOutlineItems(
        snapshot([{ kind: 'user', content: [{ type: 'image' }] }, user('   '), assistant('没有标题的回复')]),
      ),
    ).toEqual([])
  })

  it('marks headings from the streaming partial as streaming', () => {
    const items = buildOutlineItems(snapshot([user('问题')], { blocks: [{ kind: 'text', text: '## 生成中' }] }))
    expect(items.map((item) => [item.text, item.streaming === true])).toEqual([
      ['问题', false],
      ['生成中', true],
    ])
  })

  it('returns nothing before the chat target materializes', () => {
    expect(buildOutlineItems(undefined)).toEqual([])
    expect(buildOutlineItems({})).toEqual([])
  })
})
