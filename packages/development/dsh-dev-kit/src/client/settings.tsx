/**
 * Dev Kit settings: the value model, validation and the settings panel itself.
 *
 * Every field is read through the Host's ConfigForm snapshot; the panel only submits
 * the fields the user actually edited.
 */
import * as React from 'react'
import { element as h } from './element.ts'
import css from './Menu.module.css'
import { SearchableModelPicker } from './organization/SearchableModelPicker.tsx'
import {
  Button,
  Checkbox,
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCopyOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  SettingsValueField,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { gwmStatusText, gwmStatusView, type GwmStatusView } from './gwm-status.ts'
import { fallbackText, type LocaleKey, type Translate } from './locale.ts'
import { lastRestartLine } from './maintenance-format.ts'
import { hostUrl } from './directory-store.ts'
import { readExpandedGroups, writeExpandedGroups } from './settings-expansion.ts'
import {
  SESSION_ORGANIZATION_MODEL_ROUTES,
  SESSION_ORGANIZATION_MODEL_LIMITS,
  validSessionOrganizationModelId,
  type SessionOrganizationModelConfig,
} from '../session-organization/config-policy.js'
import type { NetworkConfig } from '../network/types.js'
import { formatInvite, parseInvite, NetworkInviteError } from '../network/invite.js'
import {
  NETWORK_SETTING_PATHS,
  generateJoinKey,
  generateNetworkId,
  isNetworkSettingKey,
  networkSettingValue,
  networkSettingsErrors,
  networkSettingsValues,
  validJoinKey,
  validNetworkBaseUrl,
  validNetworkId,
  type NetworkSettingsValues,
} from './network-settings.ts'
import { sharedNetworkStore, useNetworkDiagnostics } from './network-store.ts'

/** Placeholder snapshot while the Host form is unavailable; never a fabricated value. */
const EMPTY_FORM = Object.freeze({
  status: 'unavailable' as const,
  value: undefined,
  writable: false,
  base: undefined,
  user: undefined,
  revision: undefined,
})

export function useMenuConfig<T>(form: ConfigForm<T> | undefined): ConfigFormSnapshot<T> {
  return React.useSyncExternalStore(
    React.useCallback((listener) => form?.subscribe(listener) ?? (() => undefined), [form]),
    React.useCallback(() => form?.getSnapshot() ?? EMPTY_FORM, [form]),
  )
}

export interface CodeSettings {
  origin?: string
  port?: number
  basePath?: string
}
export interface IdleTimingSettings {
  kind?: string
  time?: string
  weekdays?: number[]
  expression?: string
  everySeconds?: number
  at?: string
  afterSeconds?: number
  timeZone?: string
}
export interface IdleRestartSettings {
  enabled?: boolean
  dryRun?: boolean
  method?: string
  timing?: IdleTimingSettings
  windowMinutes?: number
  graceMinutes?: number
  checkIntervalMinutes?: number
  cooldownMinutes?: number
  skipIfScheduledWithinMinutes?: number
  restartDelaySeconds?: number
  oncePerDay?: boolean
  countJobsAsBusy?: boolean
  countTerminalsAsBusy?: boolean
  allowUnknownSupervisor?: boolean
  holdMaintenance?: boolean
}
export interface GwmSettings {
  enabled?: boolean
  source?: string
  globalExecutable?: string
}
export interface RpxSettings {
  enabled?: boolean
  stateDirectory?: string
  /** 空表示按 PATH 查找；非空必须是绝对路径。 */
  executable?: string
}
/** 默认侧栏：右栏自己展开，以及展开时落在哪个页面。 */
export interface SidebarDefaultSettings {
  enabled?: boolean
  autoOpen?: boolean
  /** 注册表里的 kind；空串表示保留 Host 的引导页。 */
  tab?: string
}
/** 一个可以在开始页打开的页面，来自 tab 注册表的引导入口。 */
export interface SidebarPageOption {
  kind: string
  title: string
}
export interface ViewConfig {
  menuInHeader?: boolean
  menuInSessionMenu?: boolean
  menuInComposer?: boolean
  workspaceOnly?: boolean
  agentFileTree?: boolean
  showTerminalAction?: boolean
  showCodeServerAction?: boolean
  /** Right-panel tab for code-server; on unless the profile turns it off. */
  codeServerSidebarTab?: boolean
  /** Conversation View tab for code-server; opt-in because it joins every Session's strip. */
  codeServerView?: boolean
  codeServer?: CodeSettings
  network?: NetworkConfig
  idleRestart?: IdleRestartSettings
  gwm?: GwmSettings
  rpx?: RpxSettings
  sidebarDefault?: SidebarDefaultSettings
  sidebarWidthMemory?: boolean
  /** Draw the official session list in a minimal shell instead of DevKit's sidebar shell. */
  officialSidebar?: boolean
  /** Hide the native Sessions tab from the view strip; display only, the list stays mounted. */
  hideSessionTab?: boolean
  directoryMenu?: boolean
  gitStatus?: boolean
  agentMarkers?: boolean
  quickCommands?: boolean
  sessionDocs?: boolean
  docsSkill?: boolean
  outline?: boolean
  repositories?: boolean
  /** Session handoff entry, dialog and delivery. */
  handoff?: boolean
  modelFavorites?: boolean
  modelFavoritesCount?: number
  mobileNav?: boolean
  mobileDrawerWidth?: boolean
  mobileSideCardClose?: boolean
  questionJump?: boolean
  turnRail?: boolean
  sessionOrganization?: boolean
  sessionOrganizationDetails?: boolean
  sessionOrganizationAutomatic?: boolean
  sessionOrganizationAllowCreate?: boolean
  sessionOrganizationModel?: Partial<SessionOrganizationModelConfig>
}
export interface SettingsValues extends NetworkSettingsValues {
  menuInHeader: boolean
  menuInSessionMenu: boolean
  menuInComposer: boolean
  workspaceOnly: boolean
  agentFileTree: boolean
  showTerminalAction: boolean
  showCodeServerAction: boolean
  codeServerSidebarTab: boolean
  codeServerView: boolean
  codeOrigin: string
  codePort: string
  codeBasePath: string
  gwmEnabled: boolean
  gwmSource: string
  gwmGlobalExecutable: string
  rpxEnabled: boolean
  rpxStateDirectory: string
  idleEnabled: boolean
  idleDryRun: boolean
  idleMethod: string
  idleKind: string
  idleTime: string
  idleWeekdays: string
  idleExpression: string
  idleEverySeconds: string
  idleAt: string
  idleAfterSeconds: string
  idleTimingZone: string
  idleWindowMinutes: string
  idleGrace: string
  idleInterval: string
  idleCooldown: string
  idleScheduleLead: string
  idleDelay: string
  idleOncePerDay: boolean
  idleCountJobs: boolean
  idleCountTerminals: boolean
  idleAllowUnknown: boolean
  idleHold: boolean
  directoryMenu: boolean
  gitStatus: boolean
  agentMarkers: boolean
  quickCommands: boolean
  sessionDocs: boolean
  docsSkill: boolean
  outline: boolean
  repositories: boolean
  handoff: boolean
  modelFavorites: boolean
  modelFavoritesCount: string
  mobileNav: boolean
  mobileDrawerWidth: boolean
  mobileSideCardClose: boolean
  questionJump: boolean
  turnRail: boolean
  sidebarDefaultEnabled: boolean
  sidebarDefaultAutoOpen: boolean
  sidebarDefaultTab: string
  sidebarWidthMemory: boolean
  officialSidebar: boolean
  hideSessionTab: boolean
  sessionOrganization: boolean
  sessionOrganizationDetails: boolean
  sessionOrganizationAutomatic: boolean
  sessionOrganizationAllowCreate: boolean
  sessionOrganizationRoute: string
  sessionOrganizationProvider: string
  sessionOrganizationModel: string
  sessionOrganizationMaxInputBytes: string
  sessionOrganizationMaxOutputBytes: string
  sessionOrganizationMaxOutputTokens: string
  sessionOrganizationTimeoutMs: string
  sessionOrganizationTitleMaxLength: string
}
/** Root-owned advertised choices; this leaf has no model service or Session Context. */
export interface AdditionalModelChoice {
  readonly provider: string
  readonly model: string
  readonly label: string
}
export interface SettingsProps {
  form?: ConfigForm<ViewConfig> | undefined
  legacyForm?: ConfigForm<CodeSettings> | undefined
  /** False when better-sidebar is absent: the Agent file tree tab cannot register. */
  hasBetterSidebar?: boolean
  /** The pages the start page can open, in registry order; absent hides the picker. */
  sidebarPages?: readonly SidebarPageOption[] | undefined
  /** Read-only catalog supplied by the public Client root; never a primary-model selector. */
  additionalModelChoices?: readonly AdditionalModelChoice[]
  /**
   * Where that catalog stands right now, so an empty list can say *why* it is empty.
   * Without it the page can only report "unavailable", which is what a request still in
   * flight looks like too.
   */
  catalogStatus?: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed' | undefined
  /** Asks for the catalog again; the way out of a failed load that never retries itself. */
  onRetryCatalog?: (() => void) | undefined
  t?: Translate
}

export function settingsValues(
  config: ViewConfig | undefined,
  legacyCode: CodeSettings | undefined,
  selectedOrganizationRoute?: string,
): SettingsValues {
  const code = config?.codeServer ?? legacyCode
  // Defaults mirror the Host schema so an unset row shows what actually runs.
  const idle = config?.idleRestart
  const organization = config?.sessionOrganizationModel
  const organizationRoute = selectedOrganizationRoute ?? organization?.route ?? 'session'
  const limits = SESSION_ORGANIZATION_MODEL_LIMITS
  return {
    menuInHeader: config?.menuInHeader === true,
    menuInSessionMenu: config?.menuInSessionMenu === true,
    menuInComposer: config?.menuInComposer !== false,
    // Only the workspace's own checkouts by default: a Session reaches other
    // repositories whenever it reads or runs something there.
    workspaceOnly: config?.workspaceOnly !== false,
    agentFileTree: config?.agentFileTree !== false,
    showTerminalAction: config?.showTerminalAction !== false,
    showCodeServerAction: config?.showCodeServerAction !== false,
    codeServerSidebarTab: config?.codeServerSidebarTab !== false,
    codeServerView: config?.codeServerView === true,
    ...networkSettingsValues(config?.network),
    codeOrigin: code?.origin ?? '',
    codePort: String(code?.port ?? 8080),
    codeBasePath: code?.basePath ?? '/',
    gwmEnabled: config?.gwm?.enabled !== false,
    gwmSource: config?.gwm?.source === 'global' ? 'global' : 'builtin',
    gwmGlobalExecutable: config?.gwm?.globalExecutable ?? '',
    rpxEnabled: config?.rpx?.enabled !== false,
    rpxStateDirectory: config?.rpx?.stateDirectory ?? '',
    idleEnabled: idle?.enabled === true,
    idleDryRun: idle?.dryRun !== false,
    idleMethod: idle?.method ?? 'auto',
    // Defaults mirror the Host schema: daily 02:00, 120-minute retry window.
    idleKind: idle?.timing?.kind ?? 'daily',
    idleTime: idle?.timing?.time ?? '02:00',
    idleWeekdays: (idle?.timing?.weekdays ?? []).join(','),
    idleExpression: idle?.timing?.expression ?? '',
    idleEverySeconds: String(idle?.timing?.everySeconds ?? 86_400),
    idleAt: idle?.timing?.at ?? '',
    idleAfterSeconds: String(idle?.timing?.afterSeconds ?? 3600),
    idleTimingZone: idle?.timing?.timeZone ?? '',
    idleWindowMinutes: String(idle?.windowMinutes ?? 120),
    idleGrace: String(idle?.graceMinutes ?? 10),
    idleInterval: String(idle?.checkIntervalMinutes ?? 5),
    idleCooldown: String(idle?.cooldownMinutes ?? 30),
    idleScheduleLead: String(idle?.skipIfScheduledWithinMinutes ?? 15),
    idleDelay: String(idle?.restartDelaySeconds ?? 0),
    idleOncePerDay: idle?.oncePerDay !== false,
    idleCountJobs: idle?.countJobsAsBusy !== false,
    idleCountTerminals: idle?.countTerminalsAsBusy !== false,
    idleAllowUnknown: idle?.allowUnknownSupervisor === true,
    idleHold: idle?.holdMaintenance !== false,
    directoryMenu: config?.directoryMenu !== false,
    gitStatus: config?.gitStatus !== false,
    agentMarkers: config?.agentMarkers !== false,
    quickCommands: config?.quickCommands !== false,
    sessionDocs: config?.sessionDocs !== false,
    docsSkill: config?.docsSkill !== false,
    outline: config?.outline !== false,
    repositories: config?.repositories !== false,
    handoff: config?.handoff !== false,
    modelFavorites: config?.modelFavorites !== false,
    modelFavoritesCount: String(config?.modelFavoritesCount ?? DEFAULT_FAVORITE_COUNT),
    mobileNav: config?.mobileNav !== false,
    mobileDrawerWidth: config?.mobileDrawerWidth !== false,
    mobileSideCardClose: config?.mobileSideCardClose !== false,
    questionJump: config?.questionJump !== false,
    turnRail: config?.turnRail !== false,
    // Off by default: expanding the column narrows the conversation, so it is a
    // choice the user makes rather than something an upgrade turns on.
    sidebarDefaultEnabled: config?.sidebarDefault?.enabled === true,
    sidebarDefaultAutoOpen: config?.sidebarDefault?.autoOpen !== false,
    sidebarDefaultTab: config?.sidebarDefault?.tab ?? '',
    sidebarWidthMemory: config?.sidebarWidthMemory === true,
    officialSidebar: config?.officialSidebar === true,
    hideSessionTab: config?.hideSessionTab === true,
    sessionOrganization: config?.sessionOrganization === true,
    sessionOrganizationDetails: config?.sessionOrganizationDetails === true,
    sessionOrganizationAutomatic: config?.sessionOrganizationAutomatic === true,
    sessionOrganizationAllowCreate: config?.sessionOrganizationAllowCreate === true,
    sessionOrganizationRoute: organizationRoute,
    // Dormant overrides are preserved in the Host document, but not read by session mode.
    sessionOrganizationProvider: organizationRoute === 'explicit' ? (organization?.provider ?? '') : '',
    sessionOrganizationModel: organizationRoute === 'explicit' ? (organization?.model ?? '') : '',
    sessionOrganizationMaxInputBytes: String(organization?.maxInputBytes ?? limits.maxInputBytes.default),
    sessionOrganizationMaxOutputBytes: String(organization?.maxOutputBytes ?? limits.maxOutputBytes.default),
    sessionOrganizationMaxOutputTokens: String(organization?.maxOutputTokens ?? limits.maxOutputTokens.default),
    sessionOrganizationTimeoutMs: String(organization?.timeoutMs ?? limits.timeoutMs.default),
    sessionOrganizationTitleMaxLength: String(organization?.titleMaxLength ?? limits.titleMaxLength.default),
  }
}
export type SettingsKey = keyof SettingsValues
export type SettingsErrors = Partial<Record<SettingsKey, LocaleKey>>
export const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
export const RESTART_METHODS = ['auto', 'systemd', 'execve', 'exit', 'off']

/** Same seven authority types as Host Schedule. */
export const TIMING_KINDS = ['daily', 'weekly', 'cron', 'rrule', 'every', 'at', 'after']
/** A manual restart is accepted immediately; these bound how long the page waits for it. */
const RESTART_RECOVERY_INTERVAL_MS = 1_000
const RESTART_RECOVERY_ATTEMPTS = 60
/** While a deferred restart is armed the page mirrors the Host's wait state instead of guessing. */
const WAIT_WATCH_INTERVAL_MS = 2_000
/** Element id of one settings group; the index scrolls and the observer reads it. */
const groupElementId = (key: string): string => `dev-kit-settings-group-${key}`

/** The nearest ancestor that actually scrolls, for observers that must follow its viewport. */
const scrollParent = (element: HTMLElement | null): HTMLElement | null => {
  let node = element?.parentElement ?? null
  while (node !== null) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node
    node = node.parentElement
  }
  return null
}
// The dropdowns and the validators read one vocabulary, so they cannot drift apart.
export const METHOD_OPTIONS = RESTART_METHODS.map((method) => ({ value: method, label: method }))
export const KIND_OPTIONS = TIMING_KINDS.map((kind) => ({ value: kind, label: kind }))
/** The offered favorite counts; the dropdown and the validator read this one list. */
export const FAVORITE_COUNTS = ['3', '5', '8'] as const
/** What the menu shows until a choice is saved; the Host schema carries the same default. */
export const DEFAULT_FAVORITE_COUNT = '8'
export const FAVORITE_COUNT_OPTIONS = FAVORITE_COUNTS.map((count) => ({ value: count, label: count }))
export const NUMBER_LIMITS: Partial<Record<SettingsKey, [number, number]>> = {
  idleGrace: [0, 1440],
  idleInterval: [1, 120],
  idleCooldown: [0, 1440],
  idleScheduleLead: [0, 1440],
  idleDelay: [0, 300],
  idleEverySeconds: [60, 31_536_000],
  idleAfterSeconds: [0, 31_536_000],
  idleWindowMinutes: [0, 1440],
  ...Object.fromEntries(
    Object.entries(SESSION_ORGANIZATION_MODEL_LIMITS).map(([key, limit]) => [
      `sessionOrganization${key[0]!.toUpperCase()}${key.slice(1)}`,
      [limit.min, limit.max],
    ]),
  ),
}
/** Only edited leaves are validated, so an untouched default never blocks an unrelated save. */
export function settingsErrors(
  value: SettingsValues,
  edited: ReadonlySet<string>,
  additionalModelChoices: readonly AdditionalModelChoice[] = [],
): SettingsErrors {
  const errors: SettingsErrors = {}
  if (edited.has('codeOrigin') || edited.has('codePort') || edited.has('codeBasePath')) {
    Object.assign(errors, connectionErrors(value))
  }
  if (edited.has('idleKind') && !TIMING_KINDS.includes(value.idleKind)) errors.idleKind = 'invalidKind'
  if (edited.has('gwmSource') && value.gwmSource !== 'builtin' && value.gwmSource !== 'global')
    errors.gwmSource = 'invalidGwmSource'
  if (
    edited.has('gwmGlobalExecutable') &&
    value.gwmGlobalExecutable !== '' &&
    !value.gwmGlobalExecutable.startsWith('/')
  )
    errors.gwmGlobalExecutable = 'invalidGwmExecutable'
  // Keep this POSIX path rule in sync with rpx/config.ts, but never import that
  // Node-only module into the browser bundle. Only a truly empty path means default.
  if (
    edited.has('rpxStateDirectory') &&
    (typeof value.rpxStateDirectory !== 'string' ||
      (value.rpxStateDirectory !== '' && !value.rpxStateDirectory.startsWith('/')) ||
      value.rpxStateDirectory.length > 4096 ||
      // eslint-disable-next-line no-control-regex -- unsafe local paths must not be saved.
      /[\x00-\x1f\x7f-\x9f]/.test(value.rpxStateDirectory))
  )
    errors.rpxStateDirectory = 'invalidRpxStateDirectory'
  const kind = value.idleKind
  if ((edited.has('idleTime') || edited.has('idleKind')) && (kind === 'daily' || kind === 'weekly')) {
    if (!CLOCK.test(value.idleTime)) errors.idleTime = 'invalidTime'
  }
  if ((edited.has('idleWeekdays') || edited.has('idleKind')) && kind === 'weekly') {
    const days = value.idleWeekdays.split(',').map((part) => Number(part.trim()))
    const valid =
      days.length > 0 &&
      days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) &&
      new Set(days).size === days.length
    if (!valid) errors.idleWeekdays = 'invalidWeekdays'
  }
  if ((edited.has('idleExpression') || edited.has('idleKind')) && (kind === 'cron' || kind === 'rrule')) {
    if (value.idleExpression.trim() === '') errors.idleExpression = 'invalidExpression'
  }
  if ((edited.has('idleAt') || edited.has('idleKind')) && kind === 'at') {
    if (!Number.isFinite(Date.parse(value.idleAt))) errors.idleAt = 'invalidAt'
  }
  if (edited.has('idleTimingZone') && value.idleTimingZone !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value.idleTimingZone })
    } catch {
      errors.idleTimingZone = 'invalidZone'
    }
  }
  if (edited.has('idleMethod') && !RESTART_METHODS.includes(value.idleMethod)) errors.idleMethod = 'invalidMethod'
  if (edited.has('modelFavoritesCount') && !(FAVORITE_COUNTS as readonly string[]).includes(value.modelFavoritesCount))
    errors.modelFavoritesCount = 'invalidFavoritesCount'
  Object.assign(errors, networkSettingsErrors(value, edited))
  const organizationModelEdited = [...edited].some(
    (key) =>
      key.startsWith('sessionOrganization') &&
      ![
        'sessionOrganization',
        'sessionOrganizationDetails',
        'sessionOrganizationAutomatic',
        'sessionOrganizationAllowCreate',
      ].includes(key),
  )
  const organizationActivating =
    (edited.has('sessionOrganization') && value.sessionOrganization) ||
    (edited.has('sessionOrganizationAutomatic') && value.sessionOrganizationAutomatic)
  if (value.sessionOrganization && (organizationModelEdited || organizationActivating)) {
    if (!(SESSION_ORGANIZATION_MODEL_ROUTES as readonly string[]).includes(value.sessionOrganizationRoute))
      errors.sessionOrganizationRoute = 'invalidOrganizationRoute'
    if (
      value.sessionOrganizationRoute === 'explicit' &&
      !additionalModelChoices.some(
        (choice) =>
          validSessionOrganizationModelId(choice.provider) &&
          validSessionOrganizationModelId(choice.model) &&
          choice.provider === value.sessionOrganizationProvider &&
          choice.model === value.sessionOrganizationModel,
      )
    )
      errors.sessionOrganizationModel = 'invalidOrganizationModel'
  }
  for (const [key, [min, max]] of Object.entries(NUMBER_LIMITS) as Array<[SettingsKey, [number, number]]>) {
    if (!edited.has(key)) continue
    const raw = value[key]
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      errors[key] = 'invalidNumber'
    }
  }
  return errors
}
export function connectionErrors(
  value: SettingsValues,
): Partial<Record<'codeOrigin' | 'codePort' | 'codeBasePath', LocaleKey>> {
  const errors: Partial<Record<'codeOrigin' | 'codePort' | 'codeBasePath', LocaleKey>> = {}
  if (
    typeof value.codeOrigin !== 'string' ||
    (value.codeOrigin !== '' &&
      (() => {
        if (!/^https?:\/\/[^/?#\\\s@]+\/?$/.test(value.codeOrigin)) return true
        try {
          const u = new URL(value.codeOrigin)
          return !u.hostname || !!u.username || !!u.password || !!u.search || !!u.hash || u.pathname !== '/'
        } catch {
          return true
        }
      })())
  )
    errors.codeOrigin = 'invalidOrigin'
  if (
    !/^\d+$/.test(value.codePort) ||
    !Number.isSafeInteger(Number(value.codePort)) ||
    Number(value.codePort) < 1 ||
    Number(value.codePort) > 65535
  )
    errors.codePort = 'invalidPort'
  // Same strict public mount-path grammar as the launcher; do not send credentials or URLs in paths.
  if (
    typeof value.codeBasePath !== 'string' ||
    !value.codeBasePath.startsWith('/') ||
    value.codeBasePath.length > 4096 ||
    // eslint-disable-next-line no-control-regex -- intentionally reject unsafe control bytes.
    /[\x00-\x20\x7f\\?#%]/.test(value.codeBasePath) ||
    (value.codeBasePath !== '/' &&
      value.codeBasePath
        .replace(/\/$/, '')
        .slice(1)
        .split('/')
        .some((part) => !part || part === '.' || part === '..'))
  )
    errors.codeBasePath = 'invalidBasePath'
  return errors
}
/** Subset of the Host snapshot this form needs; anything else is ignored. */
interface MaintenanceView {
  topology: string | null
  wouldRestartVia: string | null
  idle: { idle: boolean; reasons: string[] } | null
  /** Live work a deferred restart would wait for; present even while the schedule is off. */
  drain: { drained: boolean; reasons: string[] } | null
  /** A manual restart armed to follow running work, or null when none is waiting. */
  wait: { armedAt: string; action: string; busy: string[] } | null
  lastRestart: { planId: string; startedAt: string; status: string } | null
}
/** Protocol tokens the Host reports as busy reasons, rendered through the plugin locale. */
const REASON_LABELS: Record<string, LocaleKey> = {
  'agent-running': 'reasonAgentRunning',
  'jobs-running': 'reasonJobsRunning',
  'terminals-live': 'reasonTerminalsLive',
  'schedule-imminent': 'reasonScheduleImminent',
}
/**
 * Render busy reasons for a person.
 *
 * The Host names what is busy with protocol tokens so no caller owns the vocabulary; a token
 * this build does not know still shows through instead of disappearing.
 */
export function reasonText(t: Translate, reasons: readonly string[]): string {
  return reasons
    .map((reason) => {
      const label = Object.hasOwn(REASON_LABELS, reason) ? REASON_LABELS[reason] : undefined
      return label === undefined ? reason : t(label)
    })
    .join(' · ')
}
export function maintenanceView(value: unknown): MaintenanceView | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const source = value as Record<string, unknown>
  const idle = source.idle
  const drain = source.drain
  const wait = source.wait
  const reasons = (input: unknown): string[] =>
    Array.isArray(input) ? (input.filter((entry) => typeof entry === 'string') as string[]) : []
  return {
    topology: typeof source.topology === 'string' ? source.topology : null,
    wouldRestartVia: typeof source.wouldRestartVia === 'string' ? source.wouldRestartVia : null,
    idle:
      typeof idle === 'object' && idle !== null
        ? {
            idle: (idle as { idle?: unknown }).idle === true,
            reasons: reasons((idle as { reasons?: unknown }).reasons),
          }
        : null,
    drain:
      typeof drain === 'object' && drain !== null
        ? {
            drained: (drain as { drained?: unknown }).drained === true,
            reasons: reasons((drain as { reasons?: unknown }).reasons),
          }
        : null,
    wait:
      typeof wait === 'object' && wait !== null
        ? {
            armedAt:
              typeof (wait as { armedAt?: unknown }).armedAt === 'string' ? (wait as { armedAt: string }).armedAt : '',
            action:
              typeof (wait as { action?: unknown }).action === 'string' ? (wait as { action: string }).action : '',
            busy: reasons((wait as { busy?: unknown }).busy),
          }
        : null,
    lastRestart:
      typeof source.lastRestart === 'object' && source.lastRestart !== null
        ? (source.lastRestart as MaintenanceView['lastRestart'])
        : null,
  }
}
/**
 * Ask the Host to restart.
 * @param request - `force` accepts interrupting running work; `wait` defers the restart to the
 * end of that work and reports `waiting` instead of `accepted`.
 * @returns `accepted` when the Host is going down now, `waiting` when a deferred restart is
 * armed, `busy` with what is running when it refused, otherwise the refusal it reported.
 */
export async function requestHostRestart(
  request: { force: boolean; wait?: boolean },
  fetchImpl: typeof fetch = (...args) => window.fetch(...args),
  route: () => string = () => hostUrl('dev-kit/api/maintenance/restart'),
): Promise<
  | { status: 'accepted' }
  | { status: 'waiting' }
  | { status: 'busy'; reason: string; busy: string[]; waitable: boolean }
  | { status: 'refused' | 'failed'; reason: string }
> {
  let response: Response
  try {
    response = await fetchImpl(route(), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: request.force, wait: request.wait === true }),
    })
  } catch {
    return { status: 'failed', reason: 'transport' }
  }
  if (response.status === 202) {
    const body = await response.json().catch(() => undefined)
    const kind = typeof body === 'object' && body !== null ? (body as { kind?: unknown }).kind : undefined
    return { status: kind === 'waiting' ? 'waiting' : 'accepted' }
  }
  const body = await response.json().catch(() => undefined)
  const field = (name: string): unknown =>
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined
  const code = field('code')
  const reason = field('reason')
  if (response.status === 409 || code === 'busy') {
    // The refusal names what is running, so the dialog can offer the wait without guessing from
    // a possibly stale snapshot.
    const busy = field('busy')
    return {
      status: 'busy',
      reason: typeof reason === 'string' ? reason : 'busy',
      busy: Array.isArray(busy) ? (busy.filter((entry) => typeof entry === 'string') as string[]) : [],
      waitable: field('waitable') === true,
    }
  }
  if (code === 'refused' || code === 'config')
    return { status: 'refused', reason: typeof reason === 'string' ? reason : 'refused' }
  return { status: 'failed', reason: 'failed' }
}
/**
 * Withdraw an armed deferred restart.
 *
 * Idempotent on the Host, so a stale page that cancels a wait which already fired gets
 * `idle` rather than an error it would have to explain.
 * @returns `cancelled` when a wait was withdrawn, `idle` when none was armed.
 */
export async function cancelHostRestart(
  fetchImpl: typeof fetch = (...args) => window.fetch(...args),
  route: () => string = () => hostUrl('dev-kit/api/maintenance/restart/cancel'),
): Promise<'cancelled' | 'idle' | 'failed'> {
  let response: Response
  try {
    response = await fetchImpl(route(), { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
  } catch {
    return 'failed'
  }
  if (!response.ok) return 'failed'
  const body = await response.json().catch(() => undefined)
  const cancelled = typeof body === 'object' && body !== null ? (body as { cancelled?: unknown }).cancelled : undefined
  return cancelled === true ? 'cancelled' : 'idle'
}
export const SETTINGS_PATHS: Record<SettingsKey, string[]> = {
  menuInHeader: ['menuInHeader'],
  menuInSessionMenu: ['menuInSessionMenu'],
  menuInComposer: ['menuInComposer'],
  workspaceOnly: ['workspaceOnly'],
  agentFileTree: ['agentFileTree'],
  showTerminalAction: ['showTerminalAction'],
  showCodeServerAction: ['showCodeServerAction'],
  codeServerSidebarTab: ['codeServerSidebarTab'],
  codeServerView: ['codeServerView'],
  codeOrigin: ['codeServer', 'origin'],
  codePort: ['codeServer', 'port'],
  codeBasePath: ['codeServer', 'basePath'],
  ...NETWORK_SETTING_PATHS,
  gwmEnabled: ['gwm', 'enabled'],
  gwmSource: ['gwm', 'source'],
  gwmGlobalExecutable: ['gwm', 'globalExecutable'],
  rpxEnabled: ['rpx', 'enabled'],
  rpxStateDirectory: ['rpx', 'stateDirectory'],
  idleEnabled: ['idleRestart', 'enabled'],
  idleDryRun: ['idleRestart', 'dryRun'],
  idleMethod: ['idleRestart', 'method'],
  idleKind: ['idleRestart', 'timing', 'kind'],
  idleTime: ['idleRestart', 'timing', 'time'],
  idleWeekdays: ['idleRestart', 'timing', 'weekdays'],
  idleExpression: ['idleRestart', 'timing', 'expression'],
  idleEverySeconds: ['idleRestart', 'timing', 'everySeconds'],
  idleAt: ['idleRestart', 'timing', 'at'],
  idleAfterSeconds: ['idleRestart', 'timing', 'afterSeconds'],
  idleTimingZone: ['idleRestart', 'timing', 'timeZone'],
  idleWindowMinutes: ['idleRestart', 'windowMinutes'],
  idleGrace: ['idleRestart', 'graceMinutes'],
  idleInterval: ['idleRestart', 'checkIntervalMinutes'],
  idleCooldown: ['idleRestart', 'cooldownMinutes'],
  idleScheduleLead: ['idleRestart', 'skipIfScheduledWithinMinutes'],
  idleDelay: ['idleRestart', 'restartDelaySeconds'],
  idleOncePerDay: ['idleRestart', 'oncePerDay'],
  idleCountJobs: ['idleRestart', 'countJobsAsBusy'],
  idleCountTerminals: ['idleRestart', 'countTerminalsAsBusy'],
  idleAllowUnknown: ['idleRestart', 'allowUnknownSupervisor'],
  idleHold: ['idleRestart', 'holdMaintenance'],
  directoryMenu: ['directoryMenu'],
  gitStatus: ['gitStatus'],
  agentMarkers: ['agentMarkers'],
  quickCommands: ['quickCommands'],
  sessionDocs: ['sessionDocs'],
  docsSkill: ['docsSkill'],
  outline: ['outline'],
  repositories: ['repositories'],
  handoff: ['handoff'],
  modelFavorites: ['modelFavorites'],
  modelFavoritesCount: ['modelFavoritesCount'],
  mobileNav: ['mobileNav'],
  mobileDrawerWidth: ['mobileDrawerWidth'],
  mobileSideCardClose: ['mobileSideCardClose'],
  questionJump: ['questionJump'],
  turnRail: ['turnRail'],
  sidebarDefaultEnabled: ['sidebarDefault', 'enabled'],
  sidebarDefaultAutoOpen: ['sidebarDefault', 'autoOpen'],
  sidebarDefaultTab: ['sidebarDefault', 'tab'],
  sidebarWidthMemory: ['sidebarWidthMemory'],
  officialSidebar: ['officialSidebar'],
  hideSessionTab: ['hideSessionTab'],
  sessionOrganization: ['sessionOrganization'],
  sessionOrganizationDetails: ['sessionOrganizationDetails'],
  sessionOrganizationAutomatic: ['sessionOrganizationAutomatic'],
  sessionOrganizationAllowCreate: ['sessionOrganizationAllowCreate'],
  sessionOrganizationRoute: ['sessionOrganizationModel', 'route'],
  sessionOrganizationProvider: ['sessionOrganizationModel', 'provider'],
  sessionOrganizationModel: ['sessionOrganizationModel', 'model'],
  sessionOrganizationMaxInputBytes: ['sessionOrganizationModel', 'maxInputBytes'],
  sessionOrganizationMaxOutputBytes: ['sessionOrganizationModel', 'maxOutputBytes'],
  sessionOrganizationMaxOutputTokens: ['sessionOrganizationModel', 'maxOutputTokens'],
  sessionOrganizationTimeoutMs: ['sessionOrganizationModel', 'timeoutMs'],
  sessionOrganizationTitleMaxLength: ['sessionOrganizationModel', 'titleMaxLength'],
}
export const NUMERIC_SETTINGS = new Set<SettingsKey>([
  'codePort',
  'networkGatewayPort',
  'idleGrace',
  'idleInterval',
  'idleCooldown',
  'idleScheduleLead',
  'idleDelay',
  'modelFavoritesCount',
  'sessionOrganizationMaxInputBytes',
  'sessionOrganizationMaxOutputBytes',
  'sessionOrganizationMaxOutputTokens',
  'sessionOrganizationTimeoutMs',
  'sessionOrganizationTitleMaxLength',
])
/** Compare two staged values, including the structured network rows. */
function sameSettingValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((item, index) => sameSettingValue(item, right[index]))
  if (
    typeof left === 'object' &&
    left !== null &&
    !Array.isArray(left) &&
    typeof right === 'object' &&
    right !== null &&
    !Array.isArray(right)
  ) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.hasOwn(right, key) &&
          sameSettingValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
      )
    )
  }
  return false
}
export function settingsOperations(
  draft: Partial<SettingsValues>,
  cleared: ReadonlySet<SettingsKey> = new Set(),
): SettingsPathOpView[] {
  const operations: SettingsPathOpView[] = []
  for (const key of Object.keys(SETTINGS_PATHS) as Array<keyof SettingsValues>) {
    if (cleared.has(key)) {
      // A cleared field is a real edit: saving lets it re-inherit the composition layer.
      if (Object.hasOwn(draft, key)) continue
      operations.push({ op: 'unset', path: SETTINGS_PATHS[key] })
      continue
    }
    if (!Object.hasOwn(draft, key)) continue
    const value = draft[key]
    if (value === undefined) throw new Error('invalid-setting')
    const serialized = isNetworkSettingKey(key)
      ? networkSettingValue(key, value)
      : key === 'idleWeekdays'
        ? String(value)
            .split(',')
            .map((part) => Number(part.trim()))
            .filter((day) => Number.isInteger(day))
        : NUMERIC_SETTINGS.has(key)
          ? Number(value)
          : (value as string | number | boolean)
    operations.push({ op: 'set', path: SETTINGS_PATHS[key], value: serialized })
  }
  return operations
}
/** Read-only GWM status line; a Host without the route simply reports unavailable. */
export function gwmStatusLine(t: Translate) {
  const [status, setStatus] = React.useState<GwmStatusView | undefined>()
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    let live = true
    void Promise.resolve(window.fetch(hostUrl('dev-kit/api/gwm'), { credentials: 'same-origin', cache: 'no-store' }))
      .then((response) => (response?.ok ? response.json() : undefined))
      .then((body) => {
        if (!live) return
        const view = gwmStatusView(body)
        if (view) setStatus(view)
        else setFailed(true)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [])
  if (failed) return h('small', { role: 'status' }, t('gwmStatusUnavailable'))
  if (!status) return null
  return h('small', { 'data-dev-kit': 'gwm-status' }, gwmStatusText(status, t))
}
/** Read-only automatic-classification state; a switched-on but idle mode must say why. */
/**
 * A component, not a hook call in disguise: it is mounted conditionally, and calling a
 * hook-bearing function inline would change the parent's hook order.
 */
export function OrganizationStatusLine({ t }: { readonly t: Translate }) {
  const [status, setStatus] = React.useState<
    { available: boolean; automaticReady: boolean; reason?: string } | undefined
  >()
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    let live = true
    // A test harness or an embedded host may have no fetch, or no routable location.
    // Either is "unavailable", never a render failure.
    if (typeof window.fetch !== 'function') {
      setFailed(true)
      return
    }
    let route: string
    try {
      route = hostUrl('dev-kit/api/session-organization/status')
    } catch {
      setFailed(true)
      return
    }
    void Promise.resolve(window.fetch(route, { credentials: 'same-origin', cache: 'no-store' }))
      .then((response) => (response?.ok ? response.json() : undefined))
      .then((body) => {
        if (!live) return
        if (body && typeof body === 'object' && typeof body.available === 'boolean')
          setStatus({
            available: body.available,
            automaticReady: body.automaticReady === true,
            ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          })
        else setFailed(true)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [])
  if (failed) return h('small', { role: 'status' }, t('organizationStatusUnavailable'))
  if (!status) return null
  // Nothing to explain while automatic generation owns the title provider.
  if (status.automaticReady)
    return h('small', { 'data-dev-kit': 'organization-status' }, t('organizationAutomaticReady'))
  const key =
    status.reason === 'title-provider-conflict'
      ? 'organizationStatusConflict'
      : status.reason === 'automatic-off'
        ? 'organizationStatusOff'
        : status.available
          ? 'organizationStatusIdle'
          : 'organizationStatusDisabled'
  return h('small', { 'data-dev-kit': 'organization-status', role: 'status' }, t(key))
}
export function DevKitSettings({
  form,
  legacyForm,
  hasBetterSidebar = true,
  sidebarPages = [],
  additionalModelChoices = [],
  catalogStatus,
  onRetryCatalog,
  t = fallbackText,
}: SettingsProps) {
  const snapshot = useMenuConfig(form),
    legacy = useMenuConfig(legacyForm)
  const [draft, setDraft] = React.useState<Partial<SettingsValues>>({}),
    [cleared, setCleared] = React.useState<ReadonlySet<SettingsKey>>(new Set()),
    [saving, setSaving] = React.useState(false),
    [result, setResult] = React.useState<'' | 'saved' | 'saveFailed'>(''),
    // Groups start collapsed: one group per module makes the page long before anything is open.
    [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => readExpandedGroups()),
    /** The index entry that matches the group being read; neither state nor a saved value. */
    [activeGroup, setActiveGroup] = React.useState<string>(),
    [indexEdges, setIndexEdges] = React.useState({ start: false, end: false })
  const pageRef = React.useRef<HTMLElement | null>(null),
    frameRef = React.useRef<HTMLDivElement | null>(null),
    indexRef = React.useRef<HTMLElement | null>(null)
  const toggleGroup = (key: string): void => {
    // The updater form keeps two toggles in one tick from overwriting each other.
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  // Persist after the commit rather than inside the updater: the preference is written once per
  // change, and a refused write only costs the memory of it.
  React.useEffect(() => {
    writeExpandedGroups(expanded)
  }, [expanded])
  /**
   * The index is a table of contents, not a filter: it opens the chosen group and brings its
   * header to the top of the scroll column. The scroll waits one tick because the group's body
   * mounts with this state update, and the heading must clear the sticky frame.
   */
  const goToGroup = (key: string): void => {
    setActiveGroup(key)
    setExpanded((previous) => (previous.has(key) ? previous : new Set(previous).add(key)))
    window.setTimeout(() => {
      document.getElementById(groupElementId(key))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    }, 0)
  }
  // Where the groups scroll (the settings options column, or the plugin page) is the observer's
  // root, and the frame publishes its height so a jumped-to heading lands under it rather than
  // behind it. The height changes with wrapping, so it is measured instead of guessed in CSS.
  React.useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const publish = (): void => {
      pageRef.current?.style.setProperty('--devkit-settings-sticky', `${frame.offsetHeight}px`)
    }
    publish()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(publish)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [snapshot.status])
  const live = React.useRef(true),
    revision = React.useRef<number>()
  React.useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const base = snapshot.base as ViewConfig | undefined
  const selectedRoute = cleared.has('sessionOrganizationRoute')
    ? (base?.sessionOrganizationModel?.route ?? 'session')
    : (draft.sessionOrganizationRoute ?? snapshot.value?.sessionOrganizationModel?.route ?? 'session')
  const inherited = settingsValues(base, legacy.value, selectedRoute)
  const accepted = settingsValues(snapshot.value, legacy.value, selectedRoute)
  const resetValues: Partial<SettingsValues> = {}
  for (const key of cleared) Object.assign(resetValues, { [key]: inherited[key] })
  const value = { ...accepted, ...resetValues, ...draft },
    changed = Object.keys(draft).length > 0 || cleared.size > 0
  const edited = new Set([...Object.keys(draft), ...cleared])
  const errors = settingsErrors(value, edited, additionalModelChoices),
    disabled = saving || snapshot.status !== 'ready' || !snapshot.writable
  /** The header save: off until an edit is stageable, and off again while one is refused. */
  const saveBlocked = disabled || !changed || Object.keys(errors).length > 0
  const networkStore = React.useMemo(() => sharedNetworkStore(), [])
  const networkDiagnosticsSnapshot = useNetworkDiagnostics(networkStore, value.networkEnabled)
  const [networkActionError, setNetworkActionError] = React.useState<LocaleKey>()
  const [networkInviteInput, setNetworkInviteInput] = React.useState('')
  const [networkInviteCopied, setNetworkInviteCopied] = React.useState(false)
  const [networkAdvancedOpen, setNetworkAdvancedOpen] = React.useState(false)
  const [networkLeaveConfirming, setNetworkLeaveConfirming] = React.useState(false)
  /** Whether the user layer itself carries this leaf; that presence, not a value, marks it overridden. */
  const userCarries = (path: readonly string[]): boolean => {
    let node: unknown = snapshot.user
    for (const key of path) {
      if (!node || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, key)) return false
      node = (node as Record<string, unknown>)[key]
    }
    return true
  }
  const changeFields = (patch: Partial<SettingsValues>): void => {
    if (disabled) return
    if (!changed) revision.current = snapshot.revision
    setResult('')
    const nextCleared = new Set(cleared),
      nextDraft = { ...draft }
    for (const key of Object.keys(patch) as SettingsKey[]) {
      nextCleared.delete(key)
      // Returning a control to its accepted value cancels that leaf's edit. An input
      // event alone must not rewrite the profile or freeze an inherited default.
      // Route projection controls dormant reads, not the saved comparison baseline.
      const acceptedValue =
        key === 'sessionOrganizationRoute'
          ? (snapshot.value?.sessionOrganizationModel?.route ?? 'session')
          : accepted[key]
      if (sameSettingValue(patch[key], acceptedValue)) delete nextDraft[key]
      else Object.assign(nextDraft, { [key]: patch[key] })
    }
    setCleared(nextCleared)
    setDraft(nextDraft)
  }
  const change = <K extends keyof SettingsValues>(key: K, next: SettingsValues[K]): void =>
    changeFields({ [key]: next })
  /** Stage a clear so saving lets the field re-inherit the composition layer. */
  const clearFields = (keys: readonly SettingsKey[]): void => {
    if (disabled) return
    if (!changed) revision.current = snapshot.revision
    setResult('')
    const nextCleared = new Set(cleared),
      next = { ...draft }
    for (const key of keys) {
      nextCleared.add(key)
      delete next[key]
    }
    setCleared(nextCleared)
    setDraft(next)
  }
  const clearField = (key: SettingsKey): void => clearFields([key])
  const discard = () => {
    setDraft({})
    setCleared(new Set())
    setResult('')
    revision.current = undefined
  }
  const save = async () => {
    if (!form || disabled || !changed || Object.keys(errors).length) return
    setSaving(true)
    setResult('')
    try {
      // Patch only edited leaves, fenced to the first edit. Never rewrite unrelated settings.
      const accepted = await form.mutate(settingsOperations(draft, cleared), revision.current)
      if (live.current) {
        if (accepted) {
          setDraft({})
          setCleared(new Set())
          revision.current = undefined
          setResult('saved')
        } else setResult('saveFailed')
      }
    } catch {
      if (live.current) setResult('saveFailed')
    } finally {
      if (live.current) setSaving(false)
    }
  }
  /**
   * Explicit restart control. It ignores the window and `dryRun` on purpose — the click is
   * the decision — but never bypasses a ladder refusal. Running work turns the confirmation into
   * a choice: interrupt it now, or let it finish and restart right after. The second option is a
   * wait the Host holds and this page can withdraw while it is armed.
   */
  const restartNow = () => {
    const [confirming, setConfirming] = React.useState(false)
    const [busy, setBusy] = React.useState<
      'accepted' | 'sending' | 'failed' | 'refused' | 'busy' | 'done' | undefined
    >()
    const [detail, setDetail] = React.useState('')
    const [status, setStatus] = React.useState<MaintenanceView | undefined>()
    const live = React.useRef(true)
    const poll = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    /** Whether this page is still mirroring an armed wait; a cancel clears it before asking. */
    const watching = React.useRef(false)
    const readStatus = (): Promise<unknown> =>
      Promise.resolve(
        window.fetch(hostUrl('dev-kit/api/maintenance'), { credentials: 'same-origin', cache: 'no-store' }),
      ).then((response) => (response?.ok ? response.json() : undefined))
    const refreshStatus = (): Promise<void> =>
      readStatus()
        .then((body) => {
          if (live.current) setStatus(maintenanceView(body))
        })
        .catch(() => undefined)
    React.useEffect(() => {
      live.current = true
      // A Host without this route (older build) simply leaves the control unclassified.
      void readStatus()
        .then((body) => {
          if (!live.current) return
          const view = maintenanceView(body)
          setStatus(view)
          // A wait armed before this page loaded is still running on the Host; mirror it here.
          if (view?.wait) {
            baseline.current = view.lastRestart?.planId ?? null
            watching.current = true
            watchWait()
          }
        })
        .catch(() => undefined)
      return () => {
        live.current = false
        watching.current = false
        if (poll.current !== undefined) clearTimeout(poll.current)
      }
    }, [])
    /**
     * What the confirmation dialog reports as running.
     *
     * Seeded from the Host's live `drain` verdict, then replaced by the refusal payload: only the
     * 409 knows about work a wait cannot outlive, such as an open terminal.
     */
    const [busyReasons, setBusyReasons] = React.useState<string[]>([])
    const [waitable, setWaitable] = React.useState(false)
    const running = busyReasons.length > 0
    const armed = status?.wait ?? null
    /** The plan committed before this wait was armed; a different one means the wait fired. */
    const baseline = React.useRef<string | null>(null)
    /**
     * Wait for the new process to answer again.
     *
     * The click already succeeded once the Host answers 202; the page never reloads, so this
     * poll is the only signal that the restart completed. Without it the control would sit on
     * "Restarting…" forever, which reads as "the button did nothing".
     */
    const awaitRecovery = (attempt = 0): void => {
      if (!live.current) return
      poll.current = setTimeout(() => {
        void readStatus()
          .then((body) => {
            if (!live.current) return
            const view = maintenanceView(body)
            if (view === undefined) {
              if (attempt + 1 >= RESTART_RECOVERY_ATTEMPTS) {
                setBusy('failed')
                setDetail('no-answer')
                return
              }
              awaitRecovery(attempt + 1)
              return
            }
            setStatus(view)
            setBusy('done')
            setDetail('')
          })
          .catch(() => {
            if (!live.current) return
            if (attempt + 1 >= RESTART_RECOVERY_ATTEMPTS) {
              setBusy('failed')
              setDetail('no-answer')
              return
            }
            awaitRecovery(attempt + 1)
          })
      }, RESTART_RECOVERY_INTERVAL_MS)
    }
    /**
     * Follow an armed wait until it ends.
     *
     * The wait belongs to the Host, not to this page: it survives a reload and ends there, so the
     * page only mirrors it. It ends two ways, and they must not look alike: a committed restart
     * (a new plan id) is the success path `awaitRecovery` already waits out, while a wait that
     * simply vanished was dropped — the ladder refused it, or the plan could not be written —
     * and claiming "the Host restarted" there would be a lie.
     */
    const watchWait = (): void => {
      if (!live.current || !watching.current) return
      poll.current = setTimeout(() => {
        void readStatus()
          .then((body) => {
            if (!live.current || !watching.current) return
            const view = maintenanceView(body)
            if (view === undefined) {
              setBusy('accepted')
              awaitRecovery()
              return
            }
            setStatus(view)
            if (view.wait !== null) {
              watchWait()
              return
            }
            if ((view.lastRestart?.planId ?? null) === baseline.current) {
              watching.current = false
              setBusy('failed')
              setDetail('wait-dropped')
              return
            }
            setBusy('accepted')
            awaitRecovery()
          })
          .catch(() => {
            if (!live.current || !watching.current) return
            setBusy('accepted')
            awaitRecovery()
          })
      }, WAIT_WATCH_INTERVAL_MS)
    }
    /** Withdraw the armed wait; the Host answers idempotently, so a stale page cannot get stuck. */
    const withdraw = async (): Promise<void> => {
      setBusy('sending')
      setDetail('')
      // Stop mirroring before the Host answers: a cancelled wait and a fired one both disappear
      // from the status, and only this page knows which of the two just happened.
      watching.current = false
      if (poll.current !== undefined) clearTimeout(poll.current)
      const result = await cancelHostRestart()
      if (!live.current) return
      setBusy(undefined)
      if (result === 'failed') {
        setDetail('cancel-failed')
        watching.current = true
        watchWait()
        return
      }
      await refreshStatus()
    }
    const send = async (mode: 'now' | 'wait'): Promise<void> => {
      setBusy('sending')
      setDetail('')
      const result = await requestHostRestart({ force: mode === 'now' && running, wait: mode === 'wait' })
      if (!live.current) return
      if (result.status === 'busy') {
        // The refusal is authoritative: keep the dialog open with what is actually running, so
        // the wait is reachable even when the snapshot was stale or the schedule is off.
        setBusy(undefined)
        setBusyReasons(result.busy.length > 0 ? result.busy : [result.reason])
        setWaitable(result.waitable)
        return
      }
      // Close the dialog immediately: leaving it open would look frozen while the Host is down.
      setConfirming(false)
      if (result.status === 'accepted') {
        setBusy('accepted')
        awaitRecovery()
        return
      }
      if (result.status === 'waiting') {
        // Armed on the Host from here on; the control becomes a cancel while it holds.
        setBusy(undefined)
        baseline.current = status?.lastRestart?.planId ?? null
        watching.current = true
        await refreshStatus()
        watchWait()
        return
      }
      setBusy(result.status)
      setDetail(result.reason)
    }
    return h(
      'div',
      { key: 'idle-restart-now', className: css.settingsField, 'data-dev-kit': 'restart-now' },
      h(
        'div',
        { className: css.quickActions },
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            // A manual restart is an explicit request: the schedule switch does not gate it.
            // While a wait is armed the button reports that state instead of offering a second
            // meaning for the same click; withdrawing the wait has its own control.
            disabled: disabled || busy === 'sending' || busy === 'accepted' || armed !== null,
            onClick: () => {
              setDetail('')
              setBusy(undefined)
              // Seed from the Host's live verdict; anything a wait cannot outlive — an open
              // terminal, an imminent delivery — only shows up in the refusal, which the dialog
              // then adopts.
              setBusyReasons(status?.drain && !status.drain.drained ? status.drain.reasons : [])
              setWaitable(status?.drain ? !status.drain.drained : false)
              setConfirming(true)
            },
          },
          t(
            busy === 'accepted'
              ? 'restarting'
              : busy === 'done'
                ? 'restartDone'
                : armed !== null
                  ? 'restartWaiting'
                  : 'restartNow',
          ),
        ),
        armed === null
          ? null
          : h(
              Button,
              {
                variant: 'ghost',
                size: 'sm',
                disabled: disabled || busy === 'sending' || busy === 'accepted',
                onClick: () => void withdraw(),
              },
              t('restartWaitCancel'),
            ),
      ),
      armed === null
        ? null
        : h(
            'small',
            { role: 'status', 'data-dev-kit': 'restart-wait' },
            t('restartWaitArmed').replace('{reasons}', reasonText(t, armed.busy) || '—'),
          ),
      h(
        'small',
        null,
        status?.wouldRestartVia ? t('restartAction').replace('{action}', status.wouldRestartVia) : t('restartUnknown'),
      ),
      // The schedule answers "when will it restart"; this answers "did it ever". A Host that
      // reports no journal keeps the line at "no restart recorded yet" rather than hiding it.
      status
        ? h('small', { 'data-dev-kit': 'restart-last' }, lastRestartLine(t, status.lastRestart, value.idleTimingZone))
        : null,
      busy === 'done' ? h('small', { role: 'status', className: css.settingsSaved }, t('restartRecovered')) : null,
      detail
        ? h(
            'small',
            { role: 'alert', className: css.settingsError },
            detail === 'no-answer'
              ? t('restartNoAnswer')
              : detail === 'cancel-failed'
                ? t('restartWaitCancelFailed')
                : detail === 'wait-dropped'
                  ? t('restartWaitDropped')
                  : t('restartFailed').replace('{reason}', detail),
          )
        : null,
      confirming
        ? h(
            Modal,
            {
              open: true,
              onClose: () => setConfirming(false),
              title: t('restartConfirmTitle'),
              headless: true,
              className: css.directoryDialog,
            },
            [
              h('div', { key: 'heading', className: css.dialogHeading }, h('h2', null, t('restartConfirmTitle'))),
              h('p', null, t(running ? 'restartConfirmBusyBody' : 'restartConfirmBody')),
              status?.topology ? h('p', null, `${t('restartTopology')}: ${status.topology}`) : null,
              running ? h('p', { role: 'alert' }, `${t('restartBusy')}: ${reasonText(t, busyReasons)}`) : null,
              h(
                'div',
                { key: 'actions', className: css.quickActions },
                h(
                  Button,
                  { variant: 'ghost', size: 'sm', disabled: busy === 'sending', onClick: () => setConfirming(false) },
                  t('restartCancel'),
                ),
                // Offered only when waiting can actually end: turns and jobs finish, an open
                // terminal does not, so waiting on one would silently never restart.
                waitable
                  ? h(
                      Button,
                      { variant: 'ghost', size: 'sm', disabled: busy === 'sending', onClick: () => void send('wait') },
                      t('restartWait'),
                    )
                  : null,
                h(
                  Button,
                  { variant: 'primary', size: 'sm', disabled: busy === 'sending', onClick: () => void send('now') },
                  t(running ? 'restartAnyway' : 'restartConfirm'),
                ),
              ),
            ],
          )
        : null,
    )
  }
  // A missing better-sidebar is invisible otherwise: the tab never registers and
  // nothing else changes, so the switch would look broken. Say it here instead.
  const missingSidebarWarning = (key: string) =>
    h(
      'p',
      { key, className: css.settingsWarning, role: 'status', 'data-dev-kit': 'agent-tree-missing-sidebar' },
      t('agentTreeMissingSidebar'),
    )
  /**
   * Whether a group's own options carry a draft the save would refuse. The field helpers key
   * each control by its settings key, so a direct child is matched by that key; the nested
   * sub-blocks declare the keys they own instead, because their fields are not direct children.
   */
  const optionsHoldError = (options: React.ReactNode[]): boolean =>
    Object.keys(errors).length > 0 &&
    options.some((option) => {
      if (!React.isValidElement(option)) return false
      if (typeof option.key === 'string' && option.key in errors) return true
      const nested = (option.props as Record<string, unknown>)['data-dev-kit-error-fields']
      return typeof nested === 'string' && nested.split(' ').some((field) => field in errors)
    })
  /**
   * One feature module: a disclosure header that always shows its switch, and the module's
   * own options behind it.
   *
   * Every group opens with its switch, so the first child stays in the header: a collapsed
   * page still turns any module on or off, and only the options need the extra click. A group
   * holding an invalid draft opens itself — a hidden field that blocks the save would
   * otherwise leave a disabled button with no visible reason.
   */
  // The index reads the groups as they are declared: one descriptor per group, pushed by the
  // same helper that builds the section, so the two orders cannot drift apart.
  const indexItems: { key: string; label: string }[] = []
  const group = (key: string, title: LocaleKey, help: LocaleKey, children: React.ReactNode[]) => {
    const [moduleSwitch, ...options] = children
    const open = expanded.has(key) || optionsHoldError(options)
    indexItems.push({ key, label: t(title) })
    const bodyId = `dev-kit-group-${key}`
    return h(
      'section',
      {
        key,
        id: groupElementId(key),
        className: css.settingsGroup,
        'data-dev-kit-settings-group': key,
        'data-dev-kit-group-open': open ? 'true' : 'false',
        'aria-label': t(title),
      },
      h(
        'div',
        { className: css.settingsGroupHeader },
        h(
          'h3',
          null,
          h(
            'button',
            {
              type: 'button',
              className: css.settingsGroupToggle,
              'aria-expanded': open,
              'aria-controls': open ? bodyId : undefined,
              onClick: () => toggleGroup(key),
            },
            h(
              'span',
              { className: css.settingsGroupChevron, 'aria-hidden': 'true' },
              h(IconChevronRightOutlineRegular, { size: 12 }),
            ),
            t(title),
          ),
        ),
        moduleSwitch,
      ),
      open ? h('div', { id: bodyId, className: css.settingsGroupBody }, h('p', null, t(help)), ...options) : null,
    )
  }
  type CheckKey =
    | 'menuInHeader'
    | 'menuInSessionMenu'
    | 'menuInComposer'
    | 'workspaceOnly'
    | 'agentFileTree'
    | 'showTerminalAction'
    | 'showCodeServerAction'
    | 'codeServerSidebarTab'
    | 'codeServerView'
    | 'directoryMenu'
    | 'gitStatus'
    | 'agentMarkers'
    | 'quickCommands'
    | 'sessionDocs'
    | 'docsSkill'
    | 'outline'
    | 'repositories'
    | 'handoff'
    | 'modelFavorites'
    | 'mobileNav'
    | 'mobileDrawerWidth'
    | 'mobileSideCardClose'
    | 'questionJump'
    | 'turnRail'
    | 'sidebarDefaultEnabled'
    | 'sidebarDefaultAutoOpen'
    | 'sidebarWidthMemory'
    | 'officialSidebar'
    | 'hideSessionTab'
    | 'networkEnabled'
    | 'sessionOrganization'
    | 'sessionOrganizationDetails'
    | 'sessionOrganizationAutomatic'
    | 'sessionOrganizationAllowCreate'
  type FieldKey =
    | 'codeOrigin'
    | 'codePort'
    | 'codeBasePath'
    | 'networkDisplayName'
    | 'networkDescription'
    | 'networkGatewayUrl'
    | 'networkNetworkId'
    | 'networkJoinKey'
    | 'networkGatewayBindHost'
    | 'networkGatewayPort'
    | 'gwmGlobalExecutable'
    | 'rpxStateDirectory'
    | 'idleMethod'
    | 'idleKind'
    | 'idleTime'
    | 'idleWeekdays'
    | 'idleExpression'
    | 'idleEverySeconds'
    | 'idleAt'
    | 'idleAfterSeconds'
    | 'idleTimingZone'
    | 'idleWindowMinutes'
    | 'idleGrace'
    | 'idleInterval'
    | 'idleCooldown'
    | 'idleScheduleLead'
    | 'idleDelay'
    | 'sessionOrganizationMaxInputBytes'
    | 'sessionOrganizationMaxOutputBytes'
    | 'sessionOrganizationMaxOutputTokens'
    | 'sessionOrganizationTimeoutMs'
    | 'sessionOrganizationTitleMaxLength'
  // `inactive` greys out a sub-option whose module switch is off, without dropping its saved value.
  const check = (key: CheckKey, label: LocaleKey, inactive = false) =>
    h(Checkbox, {
      key,
      checked: value[key],
      disabled: disabled || inactive,
      label: t(label),
      onChange: (next) => change(key, next),
    })
  const toggle = (key: keyof SettingsValues & string, label: LocaleKey, inactive = false) =>
    h(Checkbox, {
      key,
      checked: value[key] as boolean,
      disabled: disabled || inactive,
      label: t(label),
      onChange: (next) => change(key, next),
    })
  /**
   * One value field, drawn by the official control: it owns the label, the hint,
   * the invalid message and the reset-to-default affordance, so this panel only
   * supplies the staged text and what the save would do with it.
   */
  const field = (
    key: FieldKey,
    label: LocaleKey,
    help: LocaleKey,
    placeholder: string,
    extra: Pick<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'min' | 'max' | 'step'> = {},
    inactive = false,
  ) =>
    h(SettingsValueField, {
      key,
      id: `dev-kit-${key}`,
      label: t(label),
      hint: t(help),
      text: value[key],
      overridden: userCarries(SETTINGS_PATHS[key]),
      invalid: !!errors[key],
      overriddenLabel: t('fieldOverridden'),
      resetLabel: t('fieldReset'),
      invalidLabel: errors[key] ? t(errors[key]) : '',
      disabled: disabled || inactive || (key === 'codePort' && value.codeOrigin !== ''),
      numeric: extra.type === 'number',
      placeholder,
      onEdit: (text: string) => change(key, text),
      onReset: () => clearField(key),
    })
  /**
   * A finite choice is a dropdown, never free text.
   *
   * primitives ship no select control, so this is a local field: a native
   * `<select>` keeps type-ahead, keyboard and mobile pickers for long lists
   * such as the IANA zones, styled with the same tokens as the other fields.
   */
  const selectField = (
    key:
      | 'idleMethod'
      | 'idleKind'
      | 'idleTimingZone'
      | 'modelFavoritesCount'
      | 'sidebarDefaultTab'
      | 'sessionOrganizationRoute',
    label: LocaleKey,
    help: LocaleKey,
    options: ReadonlyArray<{ value: string; label: string }>,
    inactive = false,
  ) =>
    h(
      'label',
      { key, className: css.settingsField },
      h('span', null, t(label)),
      h(
        'select',
        {
          className: css.settingsSelect,
          value: value[key],
          disabled: disabled || inactive,
          'aria-label': t(label),
          'aria-invalid': !!errors[key] || undefined,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => change(key, event.currentTarget.value),
        },
        key === 'sessionOrganizationRoute' && !options.some((option) => option.value === value[key])
          ? h(
              'option',
              { value: value[key], disabled: true },
              t('organizationUnknownChoice').replace('{value}', value[key]),
            )
          : null,
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      ),
      h('small', null, t(help)),
      errors[key] ? h('small', { role: 'alert', className: css.settingsError }, t(errors[key])) : null,
      key === 'sessionOrganizationRoute' && userCarries(SETTINGS_PATHS[key])
        ? h(
            Button,
            { variant: 'ghost', size: 'sm', disabled: disabled || inactive, onClick: () => clearField(key) },
            t('fieldReset'),
          )
        : null,
    )
  // Pair identities in one selection. No provider/model input accepts arbitrary text,
  // and this leaf neither loads catalogs nor invokes a model selection service.
  const modelChoiceKey = (provider: string, model: string): string => JSON.stringify([provider, model])
  const choices = [
    ...new Map(
      additionalModelChoices
        .filter(
          (choice) => validSessionOrganizationModelId(choice.provider) && validSessionOrganizationModelId(choice.model),
        )
        .map((choice) => [modelChoiceKey(choice.provider, choice.model), choice]),
    ).values(),
  ]
  const organizationModelField = () => {
    const selected = modelChoiceKey(value.sessionOrganizationProvider, value.sessionOrganizationModel)
    const known = choices.some((choice) => modelChoiceKey(choice.provider, choice.model) === selected)
    const inactive = !value.sessionOrganization
    return h(
      'div',
      { key: 'organization-model-choice', className: css.settingsField },
      h('label', { htmlFor: 'dev-kit-organization-model-choice' }, t('organizationModelChoice')),
      h(SearchableModelPicker, {
        id: 'dev-kit-organization-model-choice',
        label: t('organizationModelChoice'),
        value: selected,
        disabled: disabled || inactive || choices.length === 0,
        invalid: !known,
        fallbackLabel:
          value.sessionOrganizationProvider || value.sessionOrganizationModel
            ? t('organizationUnknownChoice').replace('{value}', selected)
            : t('organizationChooseModel'),
        searchPlaceholder: t('organizationModelSearch'),
        emptyText: t('organizationModelNoMatch'),
        options: choices.map((choice) => ({
          id: modelChoiceKey(choice.provider, choice.model),
          label: choice.label,
          detail: `${choice.provider} / ${choice.model}`,
          searchText: `${choice.label} ${choice.provider} ${choice.model}`,
        })),
        onSelect: (id: string) => {
          const choice = choices.find((item) => modelChoiceKey(item.provider, item.model) === id)
          if (choice)
            changeFields({ sessionOrganizationProvider: choice.provider, sessionOrganizationModel: choice.model })
        },
      }),
      h('small', null, t('organizationModelChoiceHelp')),
      // An empty catalog has three different causes and one way out. Naming the cause
      // matters: "unavailable" while the request is still in flight reads as a dead end,
      // and a failed load never retries itself, so the retry is the only recovery.
      choices.length === 0
        ? h(
            'div',
            { key: 'organization-catalog-state', className: css.settingsField },
            h(
              'small',
              { role: 'status', 'data-dev-kit': 'organization-catalog-state' },
              t(catalogStatus === 'loading' ? 'organizationCatalogLoading' : 'organizationCatalogUnavailable'),
            ),
            onRetryCatalog !== undefined && catalogStatus !== 'loading'
              ? h(
                  Button,
                  { variant: 'ghost', size: 'sm', disabled: disabled, onClick: () => onRetryCatalog() },
                  t('organizationCatalogRetry'),
                )
              : null,
          )
        : null,
      // The red line means "your saved pair is gone from the catalog". With no catalog at
      // all it would blame the reader for a choice they were never offered.
      !known && choices.length > 0
        ? h('small', { role: 'alert', className: css.settingsError }, t('invalidOrganizationModel'))
        : null,
      userCarries(SETTINGS_PATHS.sessionOrganizationProvider) || userCarries(SETTINGS_PATHS.sessionOrganizationModel)
        ? h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              disabled: disabled || inactive,
              onClick: () => clearFields(['sessionOrganizationProvider', 'sessionOrganizationModel']),
            },
            t('fieldReset'),
          )
        : null,
    )
  }
  const weekdays = value.idleWeekdays === '' ? [] : value.idleWeekdays.split(',').map((part) => Number(part))
  const weekdayField = () =>
    h(
      'div',
      { key: 'idleWeekdays', className: css.settingsField, role: 'group', 'aria-label': t('idleWeekdays') },
      h('span', null, t('idleWeekdays')),
      h(
        'div',
        { className: css.weekdayRow },
        [1, 2, 3, 4, 5, 6, 7].map((day) =>
          h(Checkbox, {
            key: day,
            checked: weekdays.includes(day),
            disabled: disabled || !value.idleEnabled,
            label: t(`weekday${day}` as LocaleKey),
            onChange: (next: boolean) => {
              const picked = new Set(weekdays.filter((item) => Number.isInteger(item)))
              if (next) picked.add(day)
              else picked.delete(day)
              change('idleWeekdays', [...picked].sort((left, right) => left - right).join(','))
            },
          }),
        ),
      ),
      h('small', null, t('idleWeekdaysHelp')),
      errors.idleWeekdays ? h('small', { role: 'alert', className: css.settingsError }, t(errors.idleWeekdays)) : null,
    )
  const timeZoneOptions = (() => {
    const zones: string[] =
      typeof Intl.supportedValuesOf === 'function' ? (Intl.supportedValuesOf('timeZone') as string[]) : []
    const options = [{ value: '', label: t('timeZoneHost') }, ...zones.map((zone) => ({ value: zone, label: zone }))]
    // Never drop a saved zone the runtime no longer lists.
    if (value.idleTimingZone !== '' && !zones.includes(value.idleTimingZone))
      options.push({ value: value.idleTimingZone, label: value.idleTimingZone })
    return options
  })()
  const kind = value.idleKind
  /**
   * The start page's own entry list is the one vocabulary the picker and the
   * runtime share: a kind outside it never opens, so the guide is the fallback.
   * A saved kind the runtime no longer lists stays selectable — dropping it would
   * rewrite the row the moment the page opened.
   */
  const sidebarTabOptions = (() => {
    const options = [{ value: '', label: t('sidebarDefaultTabGuide') }]
    const known = new Set<string>()
    for (const page of sidebarPages) {
      if (page.kind === '' || known.has(page.kind)) continue
      known.add(page.kind)
      options.push({ value: page.kind, label: page.title })
    }
    if (value.sidebarDefaultTab !== '' && !known.has(value.sidebarDefaultTab))
      options.push({
        value: value.sidebarDefaultTab,
        label: value.sidebarDefaultTab + t('sidebarDefaultTabMissing'),
      })
    return options
  })()
  const networkInputDisabled = disabled || !value.networkEnabled
  const networkIdValue = value.networkNetworkId.trim()
  const networkJoinKeyValue = value.networkJoinKey.trim()
  const networkGatewayUrlValue = value.networkGatewayUrl.trim()
  const networkConfigured =
    value.networkEnabled &&
    networkIdValue !== '' &&
    networkJoinKeyValue !== '' &&
    (value.networkRole === 'gateway' || networkGatewayUrlValue !== '')
  const networkUnconfigured =
    value.networkEnabled &&
    !networkConfigured &&
    networkIdValue === '' &&
    networkJoinKeyValue === '' &&
    networkGatewayUrlValue === ''
  const networkIncomplete = value.networkEnabled && !networkConfigured && !networkUnconfigured
  const networkGatewayView = networkConfigured && value.networkRole === 'gateway'
  const networkMemberView = networkConfigured && value.networkRole === 'member'
  const networkDiagnostics = networkDiagnosticsSnapshot.diagnostics
  const networkGateway = networkDiagnostics?.gateway
  const networkClient = networkDiagnostics?.client
  const networkMembers = networkGateway?.members ?? []
  const networkPeers = networkDiagnostics?.peers ?? []
  let networkInvite = ''
  if (networkGatewayView) {
    if (networkGateway?.invite) networkInvite = networkGateway.invite
    else if (networkGateway?.url && validNetworkId(networkIdValue) && validJoinKey(networkJoinKeyValue)) {
      try {
        networkInvite = formatInvite(networkGateway.url, networkIdValue, networkJoinKeyValue)
      } catch {
        networkInvite = ''
      }
    }
  }
  const networkEffectiveAdvertise = networkGateway?.url ?? ''
  const networkErrorKey = (code: string): LocaleKey => {
    switch (code) {
      case 'invalid-request':
        return 'networkReasonInvalidRequest'
      case 'unavailable':
        return 'networkReasonUnavailable'
      case 'disabled':
        return 'networkReasonDisabled'
      case 'network-id-invalid':
        return 'networkReasonNetworkIdInvalid'
      case 'join-key-invalid':
        return 'networkReasonJoinKeyInvalid'
      case 'gateway-invalid':
        return 'networkReasonGatewayInvalid'
      case 'network-incomplete':
        return 'networkReasonNetworkIncomplete'
      case 'node-unknown':
        return 'networkReasonNodeUnknown'
      case 'node-offline':
        return 'networkReasonNodeOffline'
      case 'peer-incompatible':
        return 'networkReasonPeerIncompatible'
      case 'peer-untrusted':
        return 'networkReasonPeerUntrusted'
      default:
        return 'networkActionFailed'
    }
  }
  const networkApply = async (patch: Partial<SettingsValues>): Promise<boolean> => {
    if (!form || disabled) return false
    setSaving(true)
    setResult('')
    setNetworkActionError(undefined)
    try {
      const accepted = await form.mutate(settingsOperations(patch), revision.current ?? snapshot.revision)
      if (live.current) {
        if (accepted) {
          setDraft({})
          setCleared(new Set())
          revision.current = undefined
          setResult('saved')
          networkStore.refreshDiagnostics()
        } else setResult('saveFailed')
      }
      return accepted === true
    } catch {
      if (live.current) setResult('saveFailed')
      return false
    } finally {
      if (live.current) setSaving(false)
    }
  }
  const networkAdminPost = async (route: string, body: Record<string, unknown>): Promise<void> => {
    if (disabled) return
    setNetworkActionError(undefined)
    try {
      const response = await window.fetch(hostUrl(route), {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const code =
          typeof payload === 'object' && payload !== null && !Array.isArray(payload)
            ? String((payload as { error?: unknown }).error ?? 'unavailable')
            : 'unavailable'
        if (live.current) setNetworkActionError(networkErrorKey(code))
        return
      }
      networkStore.refreshDiagnostics()
    } catch {
      if (live.current) setNetworkActionError('networkActionFailed')
    }
  }
  const networkCreate = (): void => {
    if (disabled) return
    const networkId = validNetworkId(networkIdValue) ? networkIdValue : generateNetworkId()
    const joinKey = validJoinKey(networkJoinKeyValue) ? networkJoinKeyValue : generateJoinKey()
    void networkApply({
      networkEnabled: true,
      networkRole: 'gateway',
      networkNetworkId: networkId,
      networkJoinKey: joinKey,
      networkGatewayUrl: '',
    })
  }
  const networkJoin = (): void => {
    if (disabled) return
    let parsed
    try {
      parsed = parseInvite(networkInviteInput)
    } catch (error) {
      const code = error instanceof NetworkInviteError ? error.code : 'invite-invalid'
      setNetworkActionError(
        code === 'invite-network-invalid'
          ? 'networkInviteNetworkInvalid'
          : code === 'invite-join-key-invalid'
            ? 'networkInviteJoinKeyInvalid'
            : 'networkInviteInvalid',
      )
      return
    }
    if (!validNetworkBaseUrl(parsed.gatewayUrl) || !validNetworkId(parsed.networkId) || !validJoinKey(parsed.joinKey)) {
      setNetworkActionError('networkInviteInvalid')
      return
    }
    void networkApply({
      networkEnabled: true,
      networkRole: 'member',
      networkGatewayUrl: parsed.gatewayUrl,
      networkNetworkId: parsed.networkId,
      networkJoinKey: parsed.joinKey,
    }).then((saved) => {
      if (live.current && saved) setNetworkInviteInput('')
    })
  }
  const confirmNetworkLeave = (): void => {
    if (disabled) return
    setNetworkLeaveConfirming(false)
    void networkApply({
      networkEnabled: false,
      networkRole: 'member',
      networkGatewayUrl: '',
      networkNetworkId: '',
      networkJoinKey: '',
    })
  }
  const copyNetworkInvite = async (): Promise<void> => {
    if (networkInvite === '') return
    try {
      await globalThis.navigator.clipboard.writeText(networkInvite)
      if (live.current) setNetworkInviteCopied(true)
    } catch {
      if (live.current) setNetworkInviteCopied(false)
    }
  }
  const networkJoinControls = () =>
    h(
      'div',
      { key: 'network-join', className: css.networkJoin, 'data-dev-kit-network-join': true },
      h('h4', null, t('networkJoinTitle')),
      h(
        'label',
        { className: css.settingsField },
        h('span', null, t('networkInviteInput')),
        h('input', {
          id: 'dev-kit-network-invite-input',
          className: css.settingsInput,
          type: 'text',
          value: networkInviteInput,
          placeholder: 'dsh-net://gateway.example:39871/<networkId>#<joinKey>',
          disabled,
          'aria-label': t('networkInviteInput'),
          'data-dev-kit-network-invite-input': true,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
            setNetworkInviteInput(event.currentTarget.value)
            setNetworkActionError(undefined)
          },
        }),
      ),
      h(
        'div',
        { className: css.networkRowActions },
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            disabled: disabled || networkInviteInput.trim() === '',
            'data-dev-kit-network-join-submit': true,
            onClick: networkJoin,
          },
          t('networkJoinAction'),
        ),
      ),
    )
  const networkActionErrorNode = networkActionError
    ? h(
        'p',
        { role: 'alert', className: css.settingsError, 'data-dev-kit-network-action-error': true },
        t(networkActionError),
      )
    : null
  const networkMemberActionButtons = (member: { nodeId: string; state: string }, isSelf: boolean) => {
    if (isSelf) return []
    const buttons: React.ReactNode[] = []
    if (member.state === 'pending' || member.state === 'paused') {
      buttons.push(
        h(
          Button,
          {
            key: 'approve',
            variant: 'primary',
            size: 'sm',
            disabled,
            'data-dev-kit-network-member-action': `approve:${member.nodeId}`,
            onClick: () =>
              void networkAdminPost('dev-kit/api/network/gateway/members', {
                action: 'approve',
                nodeId: member.nodeId,
              }),
          },
          member.state === 'pending' ? t('networkApproveAction') : t('networkResumeAction'),
        ),
      )
    }
    if (member.state === 'authorized') {
      buttons.push(
        h(
          Button,
          {
            key: 'pause',
            variant: 'ghost',
            size: 'sm',
            disabled,
            'data-dev-kit-network-member-action': `pause:${member.nodeId}`,
            onClick: () =>
              void networkAdminPost('dev-kit/api/network/gateway/members', {
                action: 'pause',
                nodeId: member.nodeId,
              }),
          },
          t('networkPauseAction'),
        ),
      )
    }
    if (member.state !== 'revoked') {
      buttons.push(
        h(
          Button,
          {
            key: 'revoke',
            variant: 'ghost',
            size: 'sm',
            disabled,
            'data-dev-kit-network-member-action': `revoke:${member.nodeId}`,
            onClick: () =>
              void networkAdminPost('dev-kit/api/network/gateway/members', {
                action: 'revoke',
                nodeId: member.nodeId,
              }),
          },
          t('networkRevokeAction'),
        ),
      )
    }
    buttons.push(
      h(
        Button,
        {
          key: 'remove',
          variant: 'ghost',
          size: 'sm',
          disabled,
          'data-dev-kit-network-member-action': `remove:${member.nodeId}`,
          onClick: () =>
            void networkAdminPost('dev-kit/api/network/gateway/members', {
              action: 'remove',
              nodeId: member.nodeId,
            }),
        },
        t('networkRemoveAction'),
      ),
    )
    return buttons
  }
  const networkTrustSection = () => {
    if (networkPeers.length === 0) return null
    return h(
      'div',
      { key: 'network-trust', className: css.networkSubsection, 'data-dev-kit-network-trust': true },
      h('h4', null, t('networkTrustTitle')),
      h(
        'ul',
        { className: css.networkList },
        networkPeers.map((peer) =>
          h(
            'li',
            { key: peer.nodeId, className: css.networkListItem, 'data-dev-kit-network-trust-peer': peer.nodeId },
            h(
              'div',
              { className: css.networkListMain },
              h(
                'div',
                { className: css.networkListTitle },
                h('strong', null, peer.name || peer.nodeId),
                h('span', { className: css.networkId }, `(${peer.nodeId})`),
              ),
              peer.description ? h('p', { className: css.networkPeerDescription }, peer.description) : null,
              h(
                'div',
                { className: css.networkItemMeta },
                h(
                  'span',
                  { className: css.networkBadge, 'data-trust-state': peer.trustState },
                  t(`networkTrustState_${peer.trustState}` as LocaleKey),
                ),
                peer.publicKeyFingerprint
                  ? h('code', { className: css.networkFingerprint }, peer.publicKeyFingerprint)
                  : null,
              ),
            ),
            h(
              'div',
              { className: css.networkListActions },
              peer.trustState === 'identity-mismatch'
                ? [
                    h(
                      Button,
                      {
                        key: 'repin',
                        variant: 'ghost',
                        size: 'sm',
                        disabled,
                        'data-dev-kit-network-trust-action': `repin:${peer.nodeId}`,
                        onClick: () =>
                          void networkAdminPost('dev-kit/api/network/trust', {
                            action: 'repin',
                            nodeId: peer.nodeId,
                          }),
                      },
                      t('networkTrustRepinAction'),
                    ),
                    h(
                      Button,
                      {
                        key: 'disable',
                        variant: 'ghost',
                        size: 'sm',
                        disabled,
                        'data-dev-kit-network-trust-action': `disable:${peer.nodeId}`,
                        onClick: () =>
                          void networkAdminPost('dev-kit/api/network/trust', {
                            action: 'disable',
                            nodeId: peer.nodeId,
                          }),
                      },
                      t('networkTrustDisableAction'),
                    ),
                  ]
                : peer.trustState === 'disabled'
                  ? h(
                      Button,
                      {
                        variant: 'ghost',
                        size: 'sm',
                        disabled,
                        'data-dev-kit-network-trust-action': `enable:${peer.nodeId}`,
                        onClick: () =>
                          void networkAdminPost('dev-kit/api/network/trust', {
                            action: 'enable',
                            nodeId: peer.nodeId,
                          }),
                      },
                      t('networkTrustEnableAction'),
                    )
                  : h(
                      Button,
                      {
                        variant: 'ghost',
                        size: 'sm',
                        disabled,
                        'data-dev-kit-network-trust-action': `disable:${peer.nodeId}`,
                        onClick: () =>
                          void networkAdminPost('dev-kit/api/network/trust', {
                            action: 'disable',
                            nodeId: peer.nodeId,
                          }),
                      },
                      t('networkTrustDisableAction'),
                    ),
              h(
                Button,
                {
                  key: 'auto-switch',
                  variant: 'ghost',
                  size: 'sm',
                  disabled: disabled || peer.trustState === 'disabled',
                  'data-dev-kit-network-trust-action': `${peer.autoSwitch ? 'auto:off' : 'auto:on'}:${peer.nodeId}`,
                  onClick: () =>
                    void networkAdminPost('dev-kit/api/network/trust', {
                      action: peer.autoSwitch ? 'auto:off' : 'auto:on',
                      nodeId: peer.nodeId,
                    }),
                },
                peer.autoSwitch ? t('networkAutoSwitchOffAction') : t('networkAutoSwitchOnAction'),
              ),
            ),
          ),
        ),
      ),
    )
  }
  const networkRoleSection = () => {
    if (networkUnconfigured) {
      return h(
        'div',
        { key: 'network-role', className: css.networkCard, 'data-dev-kit-network-role': 'unconfigured' },
        h(
          'div',
          { className: css.networkSectionHeader },
          h('h4', null, t('networkUnconfiguredTitle')),
          h('p', { className: css.networkHelp }, t('networkUnconfiguredHelp')),
        ),
        h(
          'div',
          { className: css.networkRowActions },
          h(
            Button,
            {
              variant: 'primary',
              size: 'sm',
              disabled,
              'data-dev-kit-network-create': true,
              onClick: networkCreate,
            },
            t('networkCreateAction'),
          ),
        ),
        networkJoinControls(),
        networkActionErrorNode,
      )
    }
    if (networkIncomplete) {
      return h(
        'div',
        { key: 'network-role', className: css.networkCard, 'data-dev-kit-network-role': 'incomplete' },
        h(
          'div',
          { className: css.networkSectionHeader },
          h('h4', null, t('networkIncompleteTitle')),
          h(
            'p',
            { className: css.settingsWarning, role: 'alert', 'data-dev-kit-network-token-missing': true },
            t('networkIncompleteWarning'),
          ),
        ),
        networkJoinControls(),
        networkActionErrorNode,
      )
    }
    if (networkGatewayView) {
      return h(
        'div',
        { key: 'network-role', className: css.networkCard, 'data-dev-kit-network-role': 'gateway' },
        h(
          'div',
          { className: css.networkSectionHeader },
          h(
            'div',
            { className: css.networkSectionTitle },
            h('h4', null, t('networkGatewayTitle')),
            networkGateway
              ? h(
                  'span',
                  { className: css.networkBadge, 'data-state': networkGateway.running ? 'running' : 'stopped' },
                  networkGateway.running
                    ? t('networkDiagnosticsGatewayRunning')
                    : t('networkDiagnosticsGatewayStopped'),
                )
              : null,
          ),
          h('p', { className: css.networkHelp }, t('networkGatewayHelp')),
        ),
        h(
          'div',
          { className: css.networkInfoPanel },
          h(
            'p',
            { 'data-dev-kit-network-effective-advertise': true },
            t('networkEffectiveAdvertise').replace('{url}', networkEffectiveAdvertise || '—'),
          ),
          networkGateway?.running === false
            ? h(
                'p',
                { className: css.settingsError, role: 'alert', 'data-dev-kit-network-gateway-error': true },
                t('networkGatewayError').replace(
                  '{error}',
                  networkGateway.lastError ?? t('networkDiagnosticsGatewayStopped'),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: css.settingsField },
          h('label', { htmlFor: 'dev-kit-network-invite' }, t('networkInvite')),
          h(
            'div',
            { className: css.networkInviteBox },
            h('textarea', {
              id: 'dev-kit-network-invite',
              className: `${css.settingsInput} ${css.networkInviteInput}`,
              rows: 2,
              readOnly: true,
              spellCheck: false,
              value: networkInvite,
              placeholder: networkInvite === '' ? t('networkInviteUnavailable') : '',
              'aria-label': t('networkInvite'),
              'data-dev-kit-network-invite': true,
            }),
            h(
              'div',
              { className: css.networkInviteFooter },
              h(
                Button,
                {
                  variant: 'outline',
                  size: 'sm',
                  className: css.networkCopyButton,
                  icon: h(networkInviteCopied ? IconCheckOutlineRegular : IconCopyOutlineRegular, { size: 12 }),
                  disabled: networkInvite === '',
                  'data-dev-kit-network-copy-invite': true,
                  onClick: () => void copyNetworkInvite(),
                },
                networkInviteCopied ? t('networkInviteCopied') : t('networkCopyInvite'),
              ),
            ),
          ),
        ),
        toggle(
          'networkPendingApproval',
          'networkPendingApproval',
          !value.networkEnabled || value.networkRole !== 'gateway',
        ),
        h(
          'div',
          { className: css.networkSubsection },
          h('h4', null, t('networkMembers')),
          networkMembers.length === 0
            ? h('p', { className: css.networkEmpty }, t('networkMembersEmpty'))
            : h(
                'ul',
                { className: css.networkList, 'data-dev-kit-network-members': true },
                networkMembers.map((member) =>
                  h(
                    'li',
                    {
                      key: member.nodeId,
                      className: css.networkListItem,
                      'data-dev-kit-network-member': member.nodeId,
                    },
                    h(
                      'div',
                      { className: css.networkListMain },
                      h(
                        'div',
                        { className: css.networkListTitle },
                        h('strong', null, member.displayName || member.nodeId),
                        h('span', { className: css.networkId }, `(${member.nodeId})`),
                        member.nodeId === networkDiagnostics?.nodeId
                          ? h('span', { className: css.networkSelfTag }, t('networkMemberSelf'))
                          : null,
                      ),
                      h(
                        'span',
                        {
                          className: css.networkBadge,
                          'data-state': member.state,
                          'data-online': member.online ? 'true' : 'false',
                        },
                        `${t(`networkMemberState_${member.state}` as LocaleKey)} · ${
                          member.online ? t('networkMemberOnline') : t('networkMemberOffline')
                        }`,
                      ),
                    ),
                    h(
                      'div',
                      { className: css.networkListActions },
                      ...networkMemberActionButtons(member, member.nodeId === networkDiagnostics?.nodeId),
                    ),
                  ),
                ),
              ),
        ),
        networkTrustSection(),
        networkActionErrorNode,
      )
    }
    if (networkMemberView) {
      const clientState = networkClient?.state ?? 'offline'
      return h(
        React.Fragment,
        { key: 'network-role' },
        h(
          'div',
          { className: css.networkCard, 'data-dev-kit-network-role': 'member' },
          h(
            'div',
            { className: css.networkSectionHeader },
            h('h4', null, t('networkNodeTitle')),
            h('p', { className: css.networkHelp }, t('networkNodeHelp')),
          ),
          h(
            'div',
            { className: css.networkInfoPanel },
            h(
              'p',
              { 'data-dev-kit-network-gateway-url': true },
              t('networkGatewayAddress').replace('{url}', networkGatewayUrlValue),
            ),
            h(
              'p',
              {
                className: css.networkStatusLine,
                'data-dev-kit-network-client-status': true,
                'data-status': clientState,
              },
              h('span', {
                className: css.networkStatusDot,
                'data-status': clientState,
                'aria-hidden': true,
              }),
              t('networkClientStatus').replace('{status}', t(`networkClientState_${clientState}` as LocaleKey)),
            ),
          ),
          networkClient?.lastError
            ? h(
                'p',
                { className: css.settingsError, role: 'alert' },
                t('networkClientError').replace('{error}', networkClient.lastError),
              )
            : null,
          networkDiagnostics
            ? h(
                'p',
                { className: css.networkNote },
                t('networkTransportSummary')
                  .replace('{nat}', networkDiagnostics.transport.natType)
                  .replace('{endpoint}', networkDiagnostics.transport.publicEndpoint ?? '—'),
              )
            : null,
          networkTrustSection(),
          h(
            'div',
            { className: css.networkLeaveRow },
            h(
              Button,
              {
                variant: 'ghost',
                size: 'sm',
                className: css.networkDangerButton,
                disabled,
                'data-dev-kit-network-leave': true,
                onClick: () => setNetworkLeaveConfirming(true),
              },
              t('networkLeaveAction'),
            ),
          ),
          networkActionErrorNode,
        ),
        h(
          Modal,
          {
            open: networkLeaveConfirming,
            onClose: () => {
              if (!disabled) setNetworkLeaveConfirming(false)
            },
            closeLabel: t('close'),
            title: t('networkLeaveConfirmTitle'),
            className: css.networkConfirmDialog,
            footer: [
              h(
                Button,
                {
                  key: 'cancel',
                  disabled,
                  onClick: () => setNetworkLeaveConfirming(false),
                },
                t('cancel'),
              ),
              h(
                Button,
                {
                  key: 'leave',
                  className: `${css.networkDangerButton} ${css.networkDangerSolid}`,
                  disabled,
                  'data-dev-kit-network-leave-confirm': true,
                  onClick: confirmNetworkLeave,
                },
                t('networkLeaveConfirmAction'),
              ),
            ],
          },
          h('p', { key: 'body', className: css.networkConfirmBody }, t('networkLeaveConfirmBody')),
        ),
      )
    }
    return null
  }
  const networkAdvancedFields: FieldKey[] = [
    'networkDisplayName',
    'networkDescription',
    'networkGatewayUrl',
    'networkNetworkId',
    'networkJoinKey',
    'networkGatewayBindHost',
    'networkGatewayPort',
  ]
  const networkAdvancedVisible = networkAdvancedOpen || networkAdvancedFields.some((field) => field in errors)
  const networkRoleField = () =>
    h(
      'label',
      { key: 'networkRole', className: css.settingsField },
      h('span', null, t('networkRole')),
      h(
        'select',
        {
          className: css.settingsSelect,
          value: value.networkRole,
          disabled: !value.networkEnabled || disabled,
          'aria-label': t('networkRole'),
          'data-dev-kit-network-role-select': true,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
            change('networkRole', event.currentTarget.value === 'gateway' ? 'gateway' : 'member'),
        },
        h('option', { value: 'gateway' }, t('networkRoleGateway')),
        h('option', { value: 'member' }, t('networkRoleMember')),
      ),
      h('small', null, t('networkRoleHelp')),
    )
  const networkAdvancedSection = () =>
    !value.networkEnabled
      ? null
      : h(
          'div',
          {
            key: 'network-advanced',
            className: css.networkAdvanced,
            'data-dev-kit-network-advanced': true,
            'data-dev-kit-error-fields': networkAdvancedFields.join(' '),
          },
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: css.networkAdvancedToggle,
              icon: h(IconChevronRightOutlineRegular, { size: 12 }),
              'aria-expanded': networkAdvancedVisible,
              'data-dev-kit-network-advanced-toggle': true,
              onClick: () => setNetworkAdvancedOpen((open) => !open),
            },
            t('networkAdvancedSettings'),
          ),
          networkAdvancedVisible
            ? h(
                'div',
                { className: css.networkCard },
                h('h4', null, t('networkAdvancedTitle')),
                field(
                  'networkDisplayName',
                  'networkDisplayName',
                  'networkDisplayNameHelp',
                  '',
                  {},
                  !value.networkEnabled,
                ),
                field(
                  'networkDescription',
                  'networkDescription',
                  'networkDescriptionHelp',
                  'e.g. macOS laptop with Xcode and a browser',
                  {},
                  !value.networkEnabled,
                ),
                networkRoleField(),
                field(
                  'networkGatewayUrl',
                  'networkGatewayUrl',
                  'networkGatewayUrlHelp',
                  'http://gateway.example:39871',
                  {},
                  !value.networkEnabled,
                ),
                field(
                  'networkNetworkId',
                  'networkNetworkId',
                  'networkNetworkIdHelp',
                  '32 lowercase hex characters',
                  {},
                  !value.networkEnabled,
                ),
                field(
                  'networkJoinKey',
                  'networkJoinKey',
                  'networkJoinKeyHelp',
                  '43-character base64url join key',
                  {},
                  !value.networkEnabled,
                ),
                field(
                  'networkGatewayBindHost',
                  'networkGatewayBindHost',
                  'networkGatewayBindHostHelp',
                  '0.0.0.0',
                  {},
                  !value.networkEnabled || value.networkRole !== 'gateway',
                ),
                field(
                  'networkGatewayPort',
                  'networkGatewayPort',
                  'networkGatewayPortHelp',
                  '39871',
                  { type: 'number', min: 1, max: 65535, step: 1 },
                  !value.networkEnabled || value.networkRole !== 'gateway',
                ),
              )
            : null,
        )

  // One group per feature module: the switch comes first, its own options follow.
  const moduleGroups: React.ReactNode[] = [
    // One group for everything that shows this task's directories: the three menu
    // seats and the sidebar's file tree tab. They read the same record, and the tab is
    // titled with the same name as the menu, so splitting them across two groups made
    // the settings page disagree with the product.
    group('directory-menu', 'moduleTaskDirectories', 'moduleTaskDirectoriesHelp', [
      check('directoryMenu', 'moduleEnabled'),
      check('menuInHeader', 'menuHeader', !value.directoryMenu),
      check('menuInSessionMenu', 'menuSession', !value.directoryMenu),
      check('menuInComposer', 'menuComposer', !value.directoryMenu),
      check('workspaceOnly', 'workspaceOnlyLabel', !value.directoryMenu),
      // Row actions and badges belong to the menu they appear in.
      check('showTerminalAction', 'showTerminal', !value.directoryMenu),
      check('gitStatus', 'gitStatusLabel', !value.directoryMenu),
      check('agentMarkers', 'agentMarkersLabel', !value.directoryMenu),
      // The tab registers through better-sidebar, so without it the module has
      // nothing to mount: the switch stays off-limits and says why instead of
      // letting someone turn on a module that cannot appear.
      check('agentFileTree', 'agentTreeSwitchLabel', !value.directoryMenu || !hasBetterSidebar),
      ...(hasBetterSidebar ? [] : [missingSidebarWarning('agent-tree-missing-sidebar')]),
    ]),
    group('network', 'moduleNetwork', 'networkSettingsHelp', [
      check('networkEnabled', 'moduleEnabled'),
      networkRoleSection(),
      networkAdvancedSection(),
    ]),
    group('session-organization', 'moduleSessionOrganization', 'sessionOrganizationHelp', [
      check('sessionOrganization', 'moduleEnabled'),
      check('sessionOrganizationDetails', 'sessionOrganizationDetails', !value.sessionOrganization),
      check('sessionOrganizationAutomatic', 'sessionOrganizationAutomatic', !value.sessionOrganization),
      h('small', { key: 'organization-automatic-help' }, t('sessionOrganizationAutomaticHelp')),
      // Only while the switch is on: an idle mode has to explain itself.
      value.sessionOrganizationAutomatic ? h(OrganizationStatusLine, { key: 'organization-status', t }) : null,
      check(
        'sessionOrganizationAllowCreate',
        'sessionOrganizationAllowCreate',
        !value.sessionOrganization || !value.sessionOrganizationAutomatic,
      ),
      h('small', { key: 'organization-create-help' }, t('sessionOrganizationAllowCreateHelp')),
      h(
        'div',
        {
          key: 'organization-model-policy',
          className: css.settingsSubgroup,
          'data-dev-kit-organization-model-policy': true,
          // The policy fields are not direct children of the group, so the group names the
          // keys this sub-block owns to keep an invalid draft from being collapsed away.
          'data-dev-kit-error-fields': [
            'sessionOrganizationRoute',
            'sessionOrganizationProvider',
            'sessionOrganizationModel',
            ...(['maxInputBytes', 'maxOutputBytes', 'maxOutputTokens', 'timeoutMs', 'titleMaxLength'] as const).map(
              (key) => `sessionOrganization${key[0]!.toUpperCase()}${key.slice(1)}`,
            ),
          ].join(' '),
        },
        h('h4', null, t('organizationModelSettings')),
        h('p', null, t('organizationModelHelp')),
        selectField(
          'sessionOrganizationRoute',
          'organizationModelRoute',
          'organizationModelRouteHelp',
          SESSION_ORGANIZATION_MODEL_ROUTES.map((route) => ({
            value: route,
            label: t(route === 'session' ? 'organizationRouteSession' : 'organizationRouteExplicit'),
          })),
          !value.sessionOrganization,
        ),
        ...(value.sessionOrganizationRoute === 'explicit' ? [organizationModelField()] : []),
        ...(['maxInputBytes', 'maxOutputBytes', 'maxOutputTokens', 'timeoutMs', 'titleMaxLength'] as const).map(
          (key) => {
            const settingsKey = `sessionOrganization${key[0]!.toUpperCase()}${key.slice(1)}` as FieldKey
            const limit = SESSION_ORGANIZATION_MODEL_LIMITS[key]
            const label = `organization${key[0]!.toUpperCase()}${key.slice(1)}` as LocaleKey
            return field(
              settingsKey,
              label,
              `${label}Help` as LocaleKey,
              String(limit.default),
              { type: 'number', min: limit.min, max: limit.max, step: 1 },
              !value.sessionOrganization || (key === 'titleMaxLength' && !value.sessionOrganizationAutomatic),
            )
          },
        ),
      ),
    ]),
    group('quick-commands', 'moduleQuickCommands', 'quickCommandsHelp', [check('quickCommands', 'moduleEnabled')]),
    group('session-docs', 'moduleSessionDocs', 'sessionDocsHelp', [
      check('sessionDocs', 'moduleEnabled'),
      check('docsSkill', 'docsSkillEnabled', !value.sessionDocs),
    ]),
    group('outline', 'moduleOutline', 'moduleOutlineHelp', [check('outline', 'moduleEnabled')]),
    group('repositories', 'moduleRepositories', 'repositoriesHelp', [check('repositories', 'moduleEnabled')]),
    group('handoff', 'moduleHandoff', 'handoffHelp', [check('handoff', 'moduleEnabled')]),
    group('sidebar-default', 'sidebarDefaultSettings', 'sidebarDefaultHelp', [
      check('sidebarDefaultEnabled', 'moduleEnabled'),
      check('sidebarDefaultAutoOpen', 'sidebarDefaultAutoOpenLabel', !value.sidebarDefaultEnabled),
      selectField(
        'sidebarDefaultTab',
        'sidebarDefaultTab',
        'sidebarDefaultTabHelp',
        sidebarTabOptions,
        !value.sidebarDefaultEnabled,
      ),
    ]),
    group('sidebar-width', 'sidebarWidthSettings', 'sidebarWidthHelp', [
      check('sidebarWidthMemory', 'moduleEnabled'),
      check('officialSidebar', 'officialSidebarLabel'),
      // The minimal shell has no strip at all, so this option only applies to DevKit's.
      check('hideSessionTab', 'hideSessionTabLabel', value.officialSidebar),
    ]),
    group('model-favorites', 'moduleModelFavorites', 'modelFavoritesHelp', [
      check('modelFavorites', 'moduleEnabled'),
      selectField(
        'modelFavoritesCount',
        'modelFavoritesCount',
        'modelFavoritesCountHelp',
        FAVORITE_COUNT_OPTIONS,
        !value.modelFavorites,
      ),
    ]),
    group('mobile-nav', 'moduleMobileNav', 'moduleMobileNavHelp', [
      check('mobileNav', 'moduleEnabled'),
      // The two touches below are options of this module: they grey out with it.
      check('mobileDrawerWidth', 'mobileDrawerWidthLabel', !value.mobileNav),
      check('mobileSideCardClose', 'mobileSideCardCloseLabel', !value.mobileNav),
    ]),
    // One group for both ways back to the turn being read: the phone's button is the
    // module itself, and holding the desktop rail open is its option, so the rail greys
    // out with the module exactly as the phone gestures' options do.
    group('question-jump', 'moduleTurnNavigation', 'moduleTurnNavigationHelp', [
      check('questionJump', 'moduleEnabled'),
      check('turnRail', 'turnRailSwitchLabel', !value.questionJump),
    ]),
    group('gwm', 'gwmSettings', 'gwmSettingsHelp', [
      toggle('gwmEnabled', 'moduleEnabled'),
      h(
        'label',
        { key: 'gwm-source', className: css.settingsField },
        h('span', null, t('gwmSource')),
        h(SegmentedControl, {
          id: 'dev-kit-gwm-source',
          value: value.gwmSource,
          options: [
            { value: 'builtin', label: t('gwmBuiltin') },
            { value: 'global', label: t('gwmGlobal') },
          ],
          label: t('gwmSource'),
          disabled: disabled || !value.gwmEnabled,
          onChange: (next: string) => change('gwmSource', next),
        }),
        errors.gwmSource ? h('small', { role: 'alert', className: css.settingsError }, t(errors.gwmSource)) : null,
      ),
      field(
        'gwmGlobalExecutable',
        'gwmGlobalExecutable',
        'gwmGlobalExecutableHelp',
        '/usr/local/bin/gwm',
        {},
        !value.gwmEnabled,
      ),
      gwmStatusLine(t),
    ]),
    group('rpx', 'moduleRpx', 'moduleRpxHint', [
      toggle('rpxEnabled', 'moduleEnabled'),
      field('rpxStateDirectory', 'rpxStateDirectory', 'rpxStateDirectoryHint', '~/.stacks/rpx', {}, !value.rpxEnabled),
    ]),
    group('idle-restart', 'idleSettings', 'idleSettingsHelp', [
      toggle('idleEnabled', 'moduleEnabled'),
      toggle('idleDryRun', 'idleDryRun', !value.idleEnabled),
      // Finite vocabularies are dropdowns; only the fields the chosen kind reads are shown.
      selectField('idleMethod', 'idleMethod', 'idleMethodHelp', METHOD_OPTIONS, !value.idleEnabled),
      selectField('idleKind', 'idleKind', 'idleKindHelp', KIND_OPTIONS, !value.idleEnabled),
      ...(kind === 'daily' || kind === 'weekly'
        ? [field('idleTime', 'idleTime', 'idleTimeHelp', '02:00', { type: 'time' }, !value.idleEnabled)]
        : []),
      ...(kind === 'weekly' ? [weekdayField()] : []),
      ...(kind === 'cron' || kind === 'rrule'
        ? [field('idleExpression', 'idleExpression', 'idleExpressionHelp', '0 2 * * *', {}, !value.idleEnabled)]
        : []),
      ...(kind === 'every'
        ? [
            field(
              'idleEverySeconds',
              'idleEverySeconds',
              'idleEveryHelp',
              '86400',
              { type: 'number', min: 60, step: 1 },
              !value.idleEnabled,
            ),
          ]
        : []),
      ...(kind === 'at'
        ? [field('idleAt', 'idleAt', 'idleAtHelp', '2026-11-22T02:00:00+08:00', {}, !value.idleEnabled)]
        : []),
      ...(kind === 'after'
        ? [
            field(
              'idleAfterSeconds',
              'idleAfterSeconds',
              'idleAfterHelp',
              '3600',
              { type: 'number', min: 0, step: 1 },
              !value.idleEnabled,
            ),
          ]
        : []),
      ...(kind === 'daily' || kind === 'weekly' || kind === 'cron'
        ? [selectField('idleTimingZone', 'idleTimingZone', 'idleTimingZoneHelp', timeZoneOptions, !value.idleEnabled)]
        : []),
      field(
        'idleWindowMinutes',
        'idleWindowMinutes',
        'idleWindowMinutesHelp',
        '120',
        { type: 'number', min: 0, step: 1 },
        !value.idleEnabled,
      ),
      restartNow(),
      // Limits belong to the same module: nested, so the page keeps one group per feature.
      h(
        'div',
        {
          key: 'idle-restart-limits',
          className: css.settingsSubgroup,
          'data-dev-kit-settings-limits': true,
          // Same reason as the policy sub-block: these bounded numbers are not direct children.
          'data-dev-kit-error-fields': 'idleGrace idleInterval idleCooldown idleScheduleLead idleDelay',
        },
        h('h4', null, t('idleLimitsSettings')),
        h('p', null, t('idleLimitsHelp')),
        field('idleGrace', 'idleGrace', 'idleGraceHelp', '10', { type: 'number', min: 0, step: 1 }, !value.idleEnabled),
        field(
          'idleInterval',
          'idleInterval',
          'idleIntervalHelp',
          '5',
          { type: 'number', min: 0, step: 1 },
          !value.idleEnabled,
        ),
        field(
          'idleCooldown',
          'idleCooldown',
          'idleCooldownHelp',
          '30',
          { type: 'number', min: 0, step: 1 },
          !value.idleEnabled,
        ),
        field(
          'idleScheduleLead',
          'idleScheduleLead',
          'idleScheduleLeadHelp',
          '15',
          { type: 'number', min: 0, step: 1 },
          !value.idleEnabled,
        ),
        field('idleDelay', 'idleDelay', 'idleDelayHelp', '0', { type: 'number', min: 0, step: 1 }, !value.idleEnabled),
        toggle('idleOncePerDay', 'idleOncePerDay', !value.idleEnabled),
        toggle('idleCountJobs', 'idleCountJobs', !value.idleEnabled),
        toggle('idleCountTerminals', 'idleCountTerminals', !value.idleEnabled),
        toggle('idleAllowUnknown', 'idleAllowUnknown', !value.idleEnabled),
        toggle('idleHold', 'idleHold', !value.idleEnabled),
      ),
    ]),
    // Last: code-server is configured once and then rarely revisited, so it should not
    // stand between the page's opening and the modules people tune.
    group('code-server', 'moduleCodeServer', 'codeSettingsHelp', [
      check('showCodeServerAction', 'moduleEnabled'),
      check('codeServerSidebarTab', 'codeServerSidebarTab', !value.showCodeServerAction),
      check('codeServerView', 'codeServerView', !value.showCodeServerAction),
      field('codeOrigin', 'codeOrigin', 'codeOriginHelp', 'https://host:8080', {}, !value.showCodeServerAction),
      field(
        'codePort',
        'codePort',
        'codePortHelp',
        '8080',
        { type: 'number', min: 1, max: 65535, step: 1 },
        !value.showCodeServerAction,
      ),
      field('codeBasePath', 'codeBasePath', 'codeBasePathHelp', '/', {}, !value.showCodeServerAction),
    ]),
  ]
  const indexSignature = indexItems.map((item) => item.key).join('\n')
  // A wall of chips that runs off the edge reads as a cut-off row, so the faded ends say the
  // strip scrolls; they only show on the side that actually hides something.
  React.useEffect(() => {
    const nav = indexRef.current
    if (!nav) return
    const update = (): void => {
      setIndexEdges({
        start: nav.scrollLeft > 2,
        end: nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2,
      })
    }
    update()
    nav.addEventListener('scroll', update, { passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update)
      observer.observe(nav)
    }
    return () => {
      nav.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [indexSignature])
  // Seventeen chips do not fit one row, and scrolling the page leaves the strip where it was:
  // without this the highlighted chip can sit outside the strip, so the index stops saying
  // which group the reader is in. Keep the current chip inside the strip's own viewport.
  React.useEffect(() => {
    const nav = indexRef.current
    if (!nav || !activeGroup) return
    const reveal = (): void => {
      const chip = nav.querySelector<HTMLElement>('[data-active="true"]')
      if (!chip) return
      // A little air keeps the chip off the faded edge.
      const edge = 8
      const view = nav.getBoundingClientRect()
      const item = chip.getBoundingClientRect()
      const delta =
        item.left < view.left + edge
          ? item.left - view.left - edge
          : item.right > view.right - edge
            ? item.right - view.right + edge
            : 0
      if (delta === 0) return
      const left = Math.max(0, nav.scrollLeft + delta)
      const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
      if (typeof nav.scrollTo === 'function') nav.scrollTo({ left, behavior: reduce ? 'auto' : 'smooth' })
      else nav.scrollLeft = left
    }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [activeGroup, indexSignature])
  // Highlight the group under the reading position as the page scrolls. Browsers without the
  // observer (and tests) keep the click selection, which is still a truthful position.
  React.useEffect(() => {
    if (!indexSignature || typeof IntersectionObserver === 'undefined') return
    const sections = indexSignature
      .split('\n')
      .map((key) => document.getElementById(groupElementId(key)))
      .filter((element): element is HTMLElement => element !== null)
    if (sections.length === 0) return
    // The band that counts as "being read": just under the sticky frame, down to the middle.
    const sticky = (frameRef.current?.offsetHeight ?? 0) + 16
    const observer = new IntersectionObserver(
      (records) => {
        const nearest = records
          .filter((record) => record.isIntersecting)
          .sort((left, right) => left.boundingClientRect.top - right.boundingClientRect.top)[0]
        const key = nearest?.target.getAttribute('data-dev-kit-settings-group')
        if (key) setActiveGroup(key)
      },
      { root: scrollParent(pageRef.current), rootMargin: `-${sticky}px 0px -55% 0px` },
    )
    for (const section of sections) observer.observe(section)
    return () => observer.disconnect()
  }, [indexSignature, snapshot.status])
  // An unreadable namespace keeps its notice and shows no fields: defaults would be values
  // the profile never stored, and a save here would have nothing to write to.
  if (snapshot.status !== 'ready')
    return h(
      'section',
      { className: css.settings, 'data-dev-kit': 'settings-page' },
      h('h2', null, t('settingsTitle')),
      h('p', null, t('settingsHelp')),
      h('p', { key: 'unavailable', className: css.settingsNotice, role: 'status' }, t('settingsUnavailable')),
    )
  return h(
    'section',
    { className: css.settings, 'data-dev-kit': 'settings-page', ref: pageRef },
    // The frame keeps the one save control, its state and the page index together at the top,
    // so a long page never hides the action that writes it (the old docked footer did not say
    // whether anything was staged). It sticks under the surface header, not over it.
    h(
      'div',
      { key: 'settings-frame', className: css.settingsFrame, 'data-dev-kit': 'settings-header', ref: frameRef },
      h(
        'div',
        { key: 'settings-head', className: css.settingsHead },
        h(
          'div',
          { key: 'settings-heading', className: css.settingsHeading },
          h('h2', null, t('settingsTitle')),
          h('p', null, t('settingsHelp')),
        ),
        h(
          'div',
          { key: 'settings-actions', className: css.settingsActions },
          // The marker names the pending state before the button does: a disabled "Save" alone
          // cannot tell "nothing to save" from "cannot save here".
          changed
            ? h(
                'span',
                { key: 'pending', className: css.settingsPending, role: 'status', 'data-dev-kit': 'settings-unsaved' },
                h('span', { key: 'pending-dot', className: css.settingsPendingDot, 'aria-hidden': 'true' }),
                t('settingsUnsaved'),
              )
            : result === 'saved'
              ? h(
                  'span',
                  { key: 'saved', className: css.settingsSaved, role: 'status', 'data-dev-kit': 'settings-saved' },
                  t('saved'),
                )
              : null,
          result === 'saveFailed'
            ? h('span', { key: 'failed', className: css.settingsError, role: 'alert' }, t('saveFailed'))
            : null,
          changed
            ? h(
                Button,
                { key: 'discard', variant: 'ghost', size: 'sm', disabled: saving, onClick: discard },
                t('cancelSettings'),
              )
            : null,
          h(
            Button,
            {
              key: 'save',
              variant: 'primary',
              size: 'sm',
              disabled: saveBlocked,
              onClick: () => void save(),
              'data-dev-kit': 'settings-save',
              title: Object.keys(errors).length > 0 ? t('settingsFixErrors') : undefined,
            },
            saving ? t('saving') : t('save'),
          ),
        ),
      ),
      indexItems.length > 0
        ? h(
            'nav',
            {
              key: 'settings-index',
              className: css.settingsIndex,
              'aria-label': t('settingsIndexLabel'),
              'data-dev-kit': 'settings-index',
              'data-fade-start': indexEdges.start ? 'true' : undefined,
              'data-fade-end': indexEdges.end ? 'true' : undefined,
              ref: indexRef,
            },
            indexItems.map((item) =>
              h(
                'button',
                {
                  key: item.key,
                  type: 'button',
                  className: css.settingsIndexItem,
                  'data-active': activeGroup === item.key ? 'true' : 'false',
                  'aria-current': activeGroup === item.key ? 'true' : undefined,
                  onClick: () => goToGroup(item.key),
                },
                item.label,
              ),
            ),
          )
        : null,
    ),
    // A namespace the deployment stores read-only says so instead of showing a save that
    // would refuse.
    snapshot.writable
      ? null
      : h('p', { key: 'read-only', className: css.settingsNotice, role: 'status' }, t('settingsReadOnly')),
    ...moduleGroups,
  )
}
