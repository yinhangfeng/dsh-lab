import { describe, expect, it } from 'vitest'
import { djb2Hash, itemSignature } from '../../src/client/outline/model/signature.ts'
import type { OutlineItem, OutlineNode } from '../../src/client/outline/model/types.ts'
import {
  buildTree,
  captureCollapseState,
  clearForceExpandedState,
  clearForceVisible,
  flattenVisible,
  markBookmarkedPaths,
  maxActualLevel,
  resolveVisibleActiveId,
  restoreCollapseState,
  revealPath,
} from '../../src/client/outline/model/outline-tree.ts'

function items(): OutlineItem[] {
  return [
    { id: 'u1', level: 0, text: '问题一', isUserQuery: true, userIndex: 0 },
    { id: 'h1', level: 2, text: '二', headingIndex: 0 },
    { id: 'h2', level: 3, text: '三', headingIndex: 1 },
    { id: 'u2', level: 0, text: '问题二', isUserQuery: true, userIndex: 1 },
    { id: 'h3', level: 2, text: '二之二', headingIndex: 2 },
  ]
}

function collect(nodes: readonly OutlineNode[], out: OutlineNode[] = []): OutlineNode[] {
  for (const node of nodes) {
    out.push(node)
    collect(node.children, out)
  }
  return out
}

describe('djb2 signature', () => {
  it('is deterministic and pads to eight hex digits', () => {
    expect(djb2Hash('x')).toBe(djb2Hash('x'))
    expect(djb2Hash('x')).toMatch(/^[0-9a-f]{8}$/)
    expect(djb2Hash('x')).not.toBe(djb2Hash('y'))
  })

  it('separates repeated headings by occurrence', () => {
    expect(itemSignature(2, '重复', 0)).not.toBe(itemSignature(2, '重复', 1))
    expect(itemSignature(2, '重复', 0)).toBe(itemSignature(2, '重复', 0))
  })
})

describe('buildTree', () => {
  it('nests headings under their question', () => {
    const tree = buildTree(items())
    expect(tree.map((node) => node.id)).toEqual(['u1', 'u2'])
    expect(tree[0]!.children.map((node) => node.id)).toEqual(['h1'])
    expect(tree[0]!.children[0]!.children.map((node) => node.id)).toEqual(['h2'])
    expect(tree[1]!.children.map((node) => node.id)).toEqual(['h3'])
  })

  it('assigns a stable flat index in document order', () => {
    expect(collect(buildTree(items())).map((node) => [node.id, node.index])).toEqual([
      ['u1', 0],
      ['h1', 1],
      ['h2', 2],
      ['u2', 3],
      ['h3', 4],
    ])
  })

  it('treats a leading heading without a question as a root', () => {
    const tree = buildTree([{ id: 'h', level: 2, text: '孤标题', headingIndex: 0 }])
    expect(tree).toHaveLength(1)
  })
})

describe('level helpers', () => {
  it('counts headings per level and reports the deepest level', () => {
    const list = items()
    expect(maxActualLevel(list)).toBe(3)
    expect(maxActualLevel([{ id: 'u', level: 0, text: 'q', isUserQuery: true }])).toBe(0)
  })
})

describe('flattenVisible', () => {
  it('collapses nodes whose children are all deeper than the display level', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 2)
    // u1 still shows its level-2 child; the level-3 grandchild is what collapses.
    expect(tree[0]!.collapsed).toBe(false)
    expect(tree[0]!.children[0]!.collapsed).toBe(true)
    const visible = flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: false })
    expect(visible.map((node) => node.id)).toEqual(['u1', 'h1', 'u2', 'h3'])
  })

  it('shows every level when the display level covers them', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 6)
    expect(
      flattenVisible(tree, { expandLevel: 6, searching: false, bookmarkMode: false }).map((node) => node.id),
    ).toEqual(['u1', 'h1', 'h2', 'u2', 'h3'])
  })
})

describe('collapse state round-trip', () => {
  it('restores saved collapsed flags by id and re-derives new nodes', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 2)
    const saved = captureCollapseState(tree)
    const rebuilt = buildTree(items())
    restoreCollapseState(rebuilt, saved, 6)
    expect(rebuilt[0]!.collapsed).toBe(false)
    expect(rebuilt[0]!.children[0]!.collapsed).toBe(true)
    const added = buildTree([...items(), { id: 'h4', level: 4, text: '新', headingIndex: 3 }])
    // A node with a saved record keeps that record regardless of the display level;
    // only nodes the record does not know are re-derived.
    restoreCollapseState(added, saved, 2)
    expect(added[0]!.children[0]!.collapsed).toBe(true)
    // h4 (level 4) appends under the last level-2 heading, not under h1.
    expect(collect(added).find((node) => node.id === 'h4')!.level).toBe(4)
  })
})

describe('reveal and active resolution', () => {
  it('reveals a nested target through its ancestors', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 2)
    expect(
      flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: false }).map((n) => n.id),
    ).not.toContain('h2')
    const target = collect(tree).find((node) => node.id === 'h2')!
    expect(revealPath(tree, target.index)).toBe(true)
    expect(flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: false }).map((n) => n.id)).toContain(
      'h2',
    )
    clearForceVisible(tree, 2)
    expect(tree[0]!.children[0]!.forceVisible).toBe(false)
  })

  it('falls back to the nearest visible ancestor for the reading highlight', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 2)
    const visible = flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: false })
    expect(resolveVisibleActiveId('h2', tree, visible)).toBe('h1')
    expect(resolveVisibleActiveId('missing', tree, visible)).toBeNull()
    expect(resolveVisibleActiveId(null, tree, visible)).toBeNull()
  })
})

describe('bookmark filtering', () => {
  it('marks bookmark paths and keeps them visible during bookmark mode', () => {
    const tree = buildTree(items())
    clearForceExpandedState(tree, 2)
    expect(markBookmarkedPaths(tree, new Set(['h2']))).toBe(true)
    expect(tree[0]!.hasBookmarkedDescendant).toBe(true)
    // Bookmark mode filters rows but does not expand a collapsed ancestor.
    const visible = flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: true })
    expect(visible.map((node) => node.id)).toEqual(['u1', 'h1'])
  })

  it('reports no bookmark path when the set is empty', () => {
    const tree = buildTree(items())
    expect(markBookmarkedPaths(tree, new Set())).toBe(false)
    expect(flattenVisible(tree, { expandLevel: 2, searching: false, bookmarkMode: true })).toEqual([])
  })
})
