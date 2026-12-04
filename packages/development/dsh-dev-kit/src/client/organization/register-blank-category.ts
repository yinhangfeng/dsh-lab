import type { Context } from '@deepseek-ai/cordis'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { OrganizationClientController } from '../../session-organization/types.ts'
import { BlankCategorySlot, type BlankCategoryIntent } from './BlankCategoryEntry.tsx'
import { createBlankCategoryApply } from './blank-category-apply.ts'
import { BlankCategoryHeroFrame } from './blank-category-hero.tsx'
import { BLANK_CATEGORY_COPY, BLANK_CATEGORY_NS } from './blank-category-locale.ts'
import type { OrganizationPresetsController } from './presets-controller.ts'

/** Reuses the organization module's cache, settings lifetime and acknowledged assignment writer. */
export function registerBlankCategoryEntry(
  ctx: Context,
  resources: { readonly controller: OrganizationClientController; readonly presets: OrganizationPresetsController },
): () => void {
  let stopped = false
  let generation = 0
  let input: SessionInputResolver | undefined
  let presetRemote: Pick<ClientRemote['agentPresets'], 'select'> | undefined
  const cleanups: (() => void)[] = []
  const listeners = new Set<() => void>()
  const lifecycle = {
    getSnapshot: () => generation,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const invalidate = () => {
    generation++
    for (const listener of Array.from(listeners)) listener()
  }
  const dispose = () => {
    if (stopped) return
    stopped = true
    generation++
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    listeners.clear()
  }
  try {
    cleanups.push(ctx.locale.register(BLANK_CATEGORY_NS, BLANK_CATEGORY_COPY))
    cleanups.push(ctx.on('connection/reset', invalidate))
    // Preset and draft abilities are optional: losing either must not remove manual classification.
    // The child fiber declares both service reads and is released when the organization module is off.
    if (typeof ctx.inject === 'function') {
      const fiber = ctx.inject(['conversation', 'remote.agentPresets'], (scope) => {
        const currentInput = scope.conversation.input
        const currentRemote = scope.remote.agentPresets
        input = currentInput
        presetRemote = currentRemote
        invalidate()
        scope.effect(
          () => () => {
            if (input === currentInput) input = undefined
            if (presetRemote === currentRemote) presetRemote = undefined
            if (!stopped) invalidate()
          },
          'dev-kit: blank category template abilities',
        )
      })
      cleanups.push(() => {
        void fiber.dispose()
      })
    }
    const createApply = (workspaceId: string, sessionId: string, intent: BlankCategoryIntent) => {
      const epoch = generation
      return createBlankCategoryApply(
        {
          organization: resources.controller,
          sessions: ctx.get?.('sessions') ?? ctx.sessions,
          input,
          getPresets: resources.presets.getSnapshot,
          getPresetRemote: () => presetRemote,
          current: () => !stopped && epoch === generation && intent.current(),
          signal: intent.signal,
        },
        workspaceId,
        sessionId,
      )
    }
    cleanups.push(
      ctx.slots.inject('conversation.hero.frame', () =>
        ctx.slots.register(
          { name: 'conversation.hero.frame', id: 'dev-kit:blank-category-scope', order: 20 },
          BlankCategoryHeroFrame,
        ),
      ),
    )
    // Wide screens reuse the hero's own Workspace row; narrow screens keep a line of their own.
    // Both seats render the same component, and the viewport gate keeps exactly one mounted.
    cleanups.push(
      ctx.slots.inject('conversation.hero.options', () =>
        ctx.slots.register(
          {
            name: 'conversation.hero.options',
            id: 'dev-kit:blank-category',
            order: 10,
            locale: BLANK_CATEGORY_NS,
            inject: () => ({ ...resources, createApply, lifecycle, placement: 'options' as const }),
          },
          BlankCategorySlot,
        ),
      ),
    )
    cleanups.push(
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'dev-kit:blank-category',
            order: 20,
            locale: BLANK_CATEGORY_NS,
            inject: () => ({ ...resources, createApply, lifecycle, placement: 'row' as const }),
          },
          BlankCategorySlot,
        ),
      ),
    )
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
