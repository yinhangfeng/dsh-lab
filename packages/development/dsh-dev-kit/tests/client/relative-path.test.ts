import { describe, expect, it } from 'vitest'
import { loadClient } from './harness.ts'

describe('display-only workspace-relative paths', () => {
  it('shortens child, nested and outside paths without changing absolute inputs', async () => {
    const { client } = await loadClient(),
      relative = client.relativeWorkspacePath
    expect(relative('/data/work/repo@task', '/data/work')).toBe('repo@task')
    expect(relative('/data/work/group/repo/', '/data/work/')).toBe('group/repo')
    expect(relative('/data/sibling/repo', '/data/work')).toBe('../sibling/repo')
    expect(relative('/data/work', '/data/work')).toBe('.')
    expect(relative('/data/workspace', '/data/work')).toBe('../workspace')
    expect(relative('/work/name\\literal', '/work')).toBe('name\\literal')
    expect(relative('/DATA/work/repo', '/data/work')).toBe('../../DATA/work/repo')
    expect(relative('/data/work/repo', null)).toBe('/data/work/repo')
  })
  it('supports Windows drives and UNC roots without inventing cross-volume relative paths', async () => {
    const { client } = await loadClient(),
      relative = client.relativeWorkspacePath
    expect(relative('C:\\Work\\repo', 'c:\\work')).toBe('repo')
    expect(relative('C:\\other\\repo', 'C:\\Work')).toBe('../other/repo')
    expect(relative('D:\\repo', 'C:\\Work')).toBe('D:\\repo')
    expect(relative('\\\\server\\share\\work\\repo', '\\\\server\\share\\work')).toBe('repo')
    expect(relative('\\\\other\\share\\repo', '\\\\server\\share\\work')).toBe('\\\\other\\share\\repo')
  })
})
