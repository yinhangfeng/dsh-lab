import { describe, expect, it } from 'vitest'
import { agentRowFilter } from '../../src/client/tree/filter.ts'

const ROOT = '/w'
const used = [`${ROOT}/alpha`, `${ROOT}/beta`]

describe('Agent file tree row filter', () => {
  it('keeps the used checkouts and the ancestors that reach them', () => {
    const keep = agentRowFilter(used)!
    expect(keep(`${ROOT}/alpha`, true)).toBe(true)
    expect(keep(`${ROOT}/beta`, true)).toBe(true)
    // The workspace root is an ancestor of both, so the tree can still show them.
    expect(keep(ROOT, true)).toBe(true)
  })

  it('hides directories the task never used, including ones beside them', () => {
    const keep = agentRowFilter(used)!
    expect(keep(`${ROOT}/gamma`, true)).toBe(false)
    expect(keep(`${ROOT}/alpha/nested`, true)).toBe(true)
  })

  it('hides files that sit outside every used checkout', () => {
    const keep = agentRowFilter(used)!
    expect(keep(`${ROOT}/notes.md`, false)).toBe(false)
    expect(keep(`${ROOT}/alpha/README.md`, false)).toBe(true)
  })

  it('drops a root that merely contains another, so the workspace root cannot admit everything', () => {
    // The workspace root is a checkout itself and is normally in the set. Without
    // narrowing, "inside a used checkout" would be true for every sibling.
    const keep = agentRowFilter([ROOT, `${ROOT}/alpha`])!
    expect(keep(`${ROOT}/gamma`, true)).toBe(false)
    expect(keep(`${ROOT}/alpha`, true)).toBe(true)
  })

  it('shows everything when no checkout is known yet', () => {
    expect(agentRowFilter([])).toBeUndefined()
    expect(agentRowFilter(['', 'not-absolute'])).toBeUndefined()
  })
})
