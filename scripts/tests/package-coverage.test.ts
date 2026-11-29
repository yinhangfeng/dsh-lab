import { describe, expect, it } from 'vitest'
import { PUBLISHED_PACKAGES, workspacePackages } from '../verify-packages.mjs'

describe('static package gate coverage', () => {
  it('lists every non-private workspace package', async () => {
    const workspace = await workspacePackages()
    expect([...PUBLISHED_PACKAGES].sort()).toEqual(workspace)
  })
})
