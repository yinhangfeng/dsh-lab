/** 常用模型 rows: the component and the slot registration that fills the model menu. */
import { createElement as h, useEffect, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { IconCheckOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { useMenuConfig, type ViewConfig } from './settings.tsx'
import {
  FAVORITE_ROWS,
  favoriteModelName,
  favoriteSelected,
  favoriteSelection,
  visibleFavorites,
} from './model-favorites-model.ts'
import type { FavoritesStore } from './model-favorites-store.ts'
import css from './model-favorites.module.css'

/** Data and callbacks the rows receive from the registration layer. */
export interface FavoriteRowInjected {
  index: number
  store: FavoritesStore
  /** The DevKit settings form, so the module switch hides these rows without a reload. */
  form: ConfigForm<ViewConfig> | undefined
  /** Snapshot and subscription of the Session's model directory (names + current model). */
  readDirectory: () => ModelDirectoryState
  subscribeDirectory: (listener: () => void) => () => void
  /** Apply one selection through the picker's own path. */
  select: (selection: {
    provider: string
    model: string
    reasoningEffort?: string
  }) => Promise<RemoteResult<void> | undefined>
  t: (key: 'favoritesTitle' | 'favoritesSelectFailed' | 'favoritesSessionInUse') => string
}

export type FavoriteRowProps = PropsRuntime<'conversation.input.model.options'> & FavoriteRowInjected

/**
 * One favorite as a menu row.
 *
 * A menu opens on the root pane, where the shipped cells sit, so these rows land
 * directly under “模型” and “推理等级”. The first row carries the section caption;
 * a rank with no entry (or a list that could not be read) renders nothing at all,
 * which is what keeps an empty ranking from leaving blank space in the menu.
 */
export function ModelFavoriteRow(props: FavoriteRowProps) {
  const favorites = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  const directory = useSyncExternalStore(props.subscribeDirectory, props.readDirectory)
  const config = useMenuConfig(props.form)
  const enabled = config.value?.modelFavorites !== false
  // The menu mounts these rows when it opens, so opening it is the refresh trigger.
  useEffect(() => {
    if (enabled) void props.store.refresh()
  }, [enabled, props.store])
  // The switch only hides the rows; the Host also stops counting and serving them.
  if (!enabled) return null
  const visible = visibleFavorites(directory, favorites)
  const favorite = visible[props.index]
  if (favorite === undefined) return null
  const name = favoriteModelName(directory, favorite)
  const selected = favoriteSelected(directory, favorite)
  return (
    <>
      {props.index === 0 && (
        <div className={css.title} aria-hidden="true">
          {props.t('favoritesTitle')}
        </div>
      )}
      <button
        type="button"
        role="menuitem"
        className={css.row}
        disabled={props.locked}
        title={favorite.provider}
        onClick={() => {
          void (async () => {
            const result = await props.select(favoriteSelection(directory, favorite))
            if (result === undefined) return
            if (result.ok) {
              props.dismiss()
              return
            }
            // The Host's own reason is the only useful part of a rejected switch.
            const message =
              result.error.code === 'session/writer-held'
                ? props.t('favoritesSessionInUse')
                : `${props.t('favoritesSelectFailed')} ${result.error.message}`
            props.reportFailure(message)
          })()
        }}
      >
        <span className={css.name}>{name}</span>
        {selected && <IconCheckOutlineRegular className={css.check} size={14} />}
      </button>
    </>
  )
}

/** What the rows need from the client context, resolved once per Session. */
export interface ModelFavoritesMount {
  store: FavoritesStore
  form: ConfigForm<ViewConfig> | undefined
  t: FavoriteRowInjected['t']
}

/**
 * Fill the model menu's option slot with the ranking.
 *
 * The slot is declared by the model seat, so it is injected rather than registered
 * directly: without that plugin there is no menu to fill. The directory service is
 * optional for the same reason — a Host without model selection never declares the
 * slot, so this registration simply never runs.
 *
 * @param ctx - client context with the slot registry.
 * @param mount - the shared ranking store and the plugin's translator.
 */
export function registerModelFavorites(ctx: Context, mount: ModelFavoritesMount): void {
  ctx.inject(['slots', 'modelDirectories'], (scope) => {
    /** The Session's directory, or undefined when the service does not hold that Session. */
    const directory = (sessionId: SessionId) => {
      try {
        return scope.modelDirectories.directoryFor(sessionId)
      } catch {
        return undefined
      }
    }
    scope.slots.inject('conversation.input.model.options', function* () {
      for (let index = 0; index < FAVORITE_ROWS; index += 1) {
        yield scope.slots.register(
          {
            name: 'conversation.input.model.options',
            id: `dev-kit:favorites:${index}`,
            order: 20 + index,
            label: () => mount.t('favoritesTitle'),
          },
          (props: PropsRuntime<'conversation.input.model.options'>) =>
            h(ModelFavoriteRow, {
              ...props,
              index,
              store: mount.store,
              form: mount.form,
              t: mount.t,
              readDirectory: () => directory(props.sessionId)?.store.getSnapshot() ?? EMPTY_STATE,
              subscribeDirectory: (listener) => directory(props.sessionId)?.store.subscribe(listener) ?? (() => {}),
              select: (selection) => directory(props.sessionId)?.select(selection) ?? Promise.resolve(undefined),
            }),
        )
      }
    })
  })
}

/** A Session the directory service does not hold (an addressed subagent) renders nothing. */
const EMPTY_STATE: ModelDirectoryState = {
  current: null,
  routable: null,
  groups: [],
  failures: [],
  status: 'idle',
  pending: null,
  error: null,
}
