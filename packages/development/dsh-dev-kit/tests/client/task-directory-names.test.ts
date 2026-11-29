import { describe, expect, it } from 'vitest'
import { text } from '../../src/client/locale.ts'

describe('task directory naming', () => {
  it.each([
    ['zh', '任务目录', '仅任务目录', '最近使用的目录'],
    ['en', 'Task directories', 'Task directories only', 'Most recently used directory'],
  ] as const)(
    'keeps entry, title, tab and filter names consistent in %s without relabeling the MRU marker',
    (locale, name, only, recent) => {
      const labels = text[locale]
      expect(labels.title).toBe(name)
      expect(labels.stripAria).toBe(name)
      expect(labels.agentTreeTitle).toBe(name)
      expect(labels.agentTreeFilterRecent).toBe(name)
      expect(labels.agentTreeFilterLabel).toBe(only)
      expect(labels.agentTreeRecentHint).toBe(recent)
      expect(labels.agentTreeFilterAll).toBe(locale === 'zh' ? '全部目录' : 'All directories')
    },
  )
})
