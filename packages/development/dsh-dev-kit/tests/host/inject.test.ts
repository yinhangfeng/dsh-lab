import { describe, expect, it } from 'vitest'
import { inject } from '../../src/index.js'

/**
 * Guard against the failure that took the whole plugin down on 3090: reading a
 * Cordis service that was never declared in `inject` throws at activation, so
 * every route the plugin owns disappears.
 *
 * These are the services `apply()` reaches through `ctx.<name>`; optional
 * capabilities must go through `ctx.get('<name>')` instead of being listed here.
 */
const ACCESSED_AS_PROPERTY = [
  'sessions',
  'agents',
  'tools',
  'fs',
  'subprocess',
  'storage',
  'sessionQuery',
  'sessionPersistence',
  'webServer',
  'connection',
]

describe('plugin inject contract', () => {
  it('declares every service read as a context property', () => {
    for (const name of ACCESSED_AS_PROPERTY) expect(inject, `missing inject: ${name}`).toContain(name)
  })

  it('keeps the workspace registry optional', () => {
    // The docs viewer reads it through ctx.get(): a Host without the workspace
    // registry still resolves a Session through its header cwd.
    expect(inject).not.toContain('workspaceRegistry')
  })

  it('declares the skill registry that the convention skill needs', () => {
    expect(inject).toContain('skills')
  })
})
