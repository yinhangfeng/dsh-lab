import { describe, expect, it } from 'vitest'
import {
  ORGANIZATION_FOLDS_KEY,
  readOrganizationFolds,
  updateOrganizationFolds,
  withCategoryFolded,
  withWorkspaceExpanded,
  writeOrganizationFolds,
} from '../src/client/organization/fold-preference.ts'

function storage(initial?: string) {
  let value = initial
  return {
    getItem: () => value ?? null,
    setItem: (_key: string, next: string) => {
      value = next
    },
    read: () => value,
  }
}

describe('browser-local fold preference', () => {
  it('reads nothing from an empty, corrupt or unavailable store', () => {
    expect(readOrganizationFolds(storage())).toEqual({ workspaces: {}, categories: {} })
    expect(readOrganizationFolds(storage('not json'))).toEqual({ workspaces: {}, categories: {} })
    expect(readOrganizationFolds(storage('[]'))).toEqual({ workspaces: {}, categories: {} })
    expect(readOrganizationFolds(undefined)).toEqual({ workspaces: {}, categories: {} })
    expect(
      readOrganizationFolds({
        getItem: () => {
          throw new Error('blocked')
        },
      }),
    ).toEqual({ workspaces: {}, categories: {} })
  })

  it('drops entries that are not explicit booleans', () => {
    const store = storage(
      JSON.stringify({
        workspaces: { ws: false, other: 'yes', '': true },
        categories: { 'task-set:g': true, uncategorized: null },
      }),
    )
    expect(readOrganizationFolds(store)).toEqual({ workspaces: { ws: false }, categories: { 'task-set:g': true } })
  })

  it('merges one side without dropping what another Workspace stored', () => {
    const base = { workspaces: { other: false }, categories: { 'task-set:g': true } }
    expect(withWorkspaceExpanded(base, 'ws', true)).toEqual({
      workspaces: { other: false, ws: true },
      categories: { 'task-set:g': true },
    })
    expect(withCategoryFolded(base, 'uncategorized', false)).toEqual({
      workspaces: { other: false },
      categories: { 'task-set:g': true, uncategorized: false },
    })
  })

  it('round-trips through storage and survives a blocked write', () => {
    const store = storage()
    const folds = withCategoryFolded(withWorkspaceExpanded({ workspaces: {}, categories: {} }, 'ws', false), 'x', true)
    writeOrganizationFolds(folds, store)
    expect(readOrganizationFolds(store)).toEqual(folds)
    expect(() =>
      writeOrganizationFolds(folds, {
        setItem: () => {
          throw new Error('quota')
        },
      }),
    ).not.toThrow()
    expect(ORGANIZATION_FOLDS_KEY).toBe('dev-kit.session-organization.folds.v1')
  })

  it('merges one scoped update without dropping another scope from storage', () => {
    const store = storage(
      JSON.stringify({ workspaces: { 'remote:mac:workspace:ws': false }, categories: { 'task-set:g': true } }),
    )
    updateOrganizationFolds((folds) => withCategoryFolded(folds, 'remote:mac:category:ws:none', true), store)
    expect(readOrganizationFolds(store)).toEqual({
      workspaces: { 'remote:mac:workspace:ws': false },
      categories: { 'task-set:g': true, 'remote:mac:category:ws:none': true },
    })
  })
})
