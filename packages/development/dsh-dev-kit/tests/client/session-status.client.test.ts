import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { sessionStatusObservable, sessionStatusSourceOf } from '../../src/client/session-status.ts'

const statusSnapshot = (): Map<SessionId, { pendingInteraction?: unknown }> =>
  new Map([['session-a' as SessionId, { pendingInteraction: { kind: 'question' } }]])

function statusSource() {
  const snapshot = statusSnapshot()
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  }
}

describe('Session status source', () => {
  it('resolves the dotted uiSession.sessionStatus service without injecting the dotted name', async () => {
    const root = new Context()
    const status = statusSource()
    await root.plugin({
      name: 'ui-session',
      apply(ctx) {
        new (class extends Service {})(ctx, 'uiSession')
      },
    })
    await root.plugin({
      name: 'ui-session-status',
      apply(ctx) {
        Object.assign(new (class extends Service {})(ctx, 'uiSession.sessionStatus'), status)
      },
    })
    let dottedReadThrew = false
    let resolved: ReturnType<typeof sessionStatusSourceOf>
    await root.plugin({
      name: 'consumer',
      inject: ['uiSession'],
      apply(ctx) {
        // The regression this pins: Cordis refuses a dotted sub-service read through
        // `ctx.uiSession` unless the plugin injects the dotted name. `ctx.get` must be
        // used instead; the caught throw is what hid the missing status source before.
        try {
          void (ctx as unknown as { uiSession: { sessionStatus?: unknown } }).uiSession.sessionStatus
        } catch {
          dottedReadThrew = true
        }
        resolved = sessionStatusSourceOf(ctx)
      },
    })
    expect(dottedReadThrew).toBe(true)
    expect(resolved).toBeDefined()
    const observable = sessionStatusObservable(resolved)
    expect(observable.getSnapshot().get('session-a' as SessionId)?.pendingInteraction).toEqual({
      kind: 'question',
    })
  })

  it('falls back to the own-property shape for older Hosts and stays absent when neither exists', () => {
    const status = statusSource()
    expect(sessionStatusSourceOf({ uiSession: { sessionStatus: status } })).toBe(status)
    expect(sessionStatusSourceOf({ get: () => undefined, uiSession: { sessionStatus: status } })).toBe(status)
    const throwing = {
      get: () => undefined,
      uiSession: {
        get sessionStatus(): never {
          throw new Error('cannot get property "uiSession.sessionStatus" without inject')
        },
      },
    }
    expect(sessionStatusSourceOf(throwing)).toBeUndefined()
    expect(sessionStatusSourceOf({ get: () => undefined })).toBeUndefined()
    expect(sessionStatusObservable(undefined).getSnapshot().size).toBe(0)
  })
})
