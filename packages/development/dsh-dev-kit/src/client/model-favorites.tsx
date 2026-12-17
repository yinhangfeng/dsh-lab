/** 常用模型 rows: the component and the slot registration that fills the model menu. */
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  Button,
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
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
  t: (
    key:
      | 'favoritesTitle'
      | 'favoritesSelectFailed'
      | 'favoritesSessionInUse'
      | 'favoritesRemoveLabel'
      | 'favoritesRemoveConfirmAria'
      | 'favoritesRemoveConfirm'
      | 'favoritesRemoveCancel'
      | 'favoritesRemoveAction'
      | 'favoritesRemoving'
      | 'favoritesRemoveFailed',
  ) => string
}

export type FavoriteRowsProps = PropsRuntime<'conversation.input.model.options'> & FavoriteRowInjected

export type FavoriteRowProps = FavoriteRowsProps & { index: number }

/**
 * The ranking as one scrollable block under the fixed root cells.
 *
 * The menu card caps its height and is a flex column; keeping every rank as a direct
 * child lets a full ranking shrink the shipped 模型/推理等级 cells. One child that
 * scrolls its own rows leaves those cells at their 34px height.
 */
export function ModelFavorites(props: FavoriteRowsProps) {
  return (
    <div className={css.list}>
      {Array.from({ length: FAVORITE_ROWS }, (_, index) => (
        <ModelFavoriteRow key={index} {...props} index={index} />
      ))}
    </div>
  )
}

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
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [failed, setFailed] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const removeRef = useRef<HTMLButtonElement>(null)
  const selectRef = useRef<HTMLButtonElement>(null)
  const focusAfter = useRef<'remove' | 'select' | undefined>(undefined)
  // The menu mounts these rows when it opens, so opening it is the refresh trigger.
  useEffect(() => {
    if (enabled) void props.store.refresh()
  }, [enabled, props.store])
  const visible = visibleFavorites(directory, favorites)
  const favorite = visible[props.index]
  const favoriteKey = favorite === undefined ? '' : `${favorite.provider}\0${favorite.model}`
  const favoriteKeyRef = useRef(favoriteKey)
  favoriteKeyRef.current = favoriteKey
  // A slot is reused for the next rank after a removal or a refresh: never carry
  // another model's confirmation into it.
  useEffect(() => {
    setConfirming(false)
    setRemoving(false)
    setFailed(false)
  }, [favoriteKey])
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus()
      return
    }
    const target = focusAfter.current
    focusAfter.current = undefined
    if (target === 'remove') removeRef.current?.focus()
    else if (target === 'select') selectRef.current?.focus()
  }, [confirming])
  // The switch only hides the rows; the Host also stops counting and serving them.
  if (!enabled || favorite === undefined) return null
  const name = favoriteModelName(directory, favorite)
  const selected = favoriteSelected(directory, favorite)
  const startRemoval = () => {
    setFailed(false)
    setConfirming(true)
  }
  const cancelRemoval = () => {
    if (removing) return
    focusAfter.current = 'remove'
    setConfirming(false)
  }
  const confirmRemoval = async () => {
    if (removing) return
    const attempted = favoriteKey
    setRemoving(true)
    setFailed(false)
    const removed = await props.store.remove(favorite.provider, favorite.model)
    // A refresh may have moved another model into this slot while the request ran.
    if (favoriteKeyRef.current !== attempted) return
    setRemoving(false)
    if (removed) {
      focusAfter.current = 'select'
      setConfirming(false)
    } else {
      setFailed(true)
    }
  }
  return (
    <>
      {props.index === 0 && (
        <div className={css.title} aria-hidden="true">
          {props.t('favoritesTitle')}
        </div>
      )}
      {confirming ? (
        <div className={css.confirm} role="group" aria-label={props.t('favoritesRemoveConfirmAria')}>
          <span className={css.confirmName}>{name}</span>
          <span className={css.confirmHint}>{props.t('favoritesRemoveConfirm')}</span>
          <div className={css.confirmActions}>
            <Button
              ref={cancelRef}
              variant="ghost"
              size="sm"
              className={css.confirmButton}
              role="menuitem"
              disabled={removing}
              onClick={cancelRemoval}
            >
              {props.t('favoritesRemoveCancel')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={css.confirmButton}
              role="menuitem"
              disabled={removing}
              onClick={() => void confirmRemoval()}
            >
              {props.t(removing ? 'favoritesRemoving' : 'favoritesRemoveAction')}
            </Button>
          </div>
          {failed && (
            <span className={css.error} role="alert">
              {props.t('favoritesRemoveFailed')}
            </span>
          )}
        </div>
      ) : (
        <div className={css.item}>
          <button
            ref={selectRef}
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
          <Tooltip label={props.t('favoritesRemoveLabel')} side="left" portal delayMs={300}>
            <Button
              ref={removeRef}
              variant="ghost"
              size="sm"
              className={css.remove}
              role="menuitem"
              aria-label={props.t('favoritesRemoveLabel')}
              icon={<IconCloseOutlineRegular size={14} />}
              disabled={props.locked}
              onClick={startRemoval}
            />
          </Tooltip>
        </div>
      )}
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
      yield scope.slots.register(
        {
          name: 'conversation.input.model.options',
          id: 'dev-kit:favorites',
          order: 20,
          label: () => mount.t('favoritesTitle'),
        },
        (props: PropsRuntime<'conversation.input.model.options'>) =>
          h(ModelFavorites, {
            ...props,
            store: mount.store,
            form: mount.form,
            t: mount.t,
            readDirectory: () => directory(props.sessionId)?.store.getSnapshot() ?? EMPTY_STATE,
            subscribeDirectory: (listener) => directory(props.sessionId)?.store.subscribe(listener) ?? (() => {}),
            select: (selection) => directory(props.sessionId)?.select(selection) ?? Promise.resolve(undefined),
          }),
      )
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
