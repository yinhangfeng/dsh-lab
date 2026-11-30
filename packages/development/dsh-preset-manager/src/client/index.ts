import * as React from 'react'
import {
  Button,
  Checkbox,
  IconChevronRightOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  Switch,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './Settings.module.css'
import type { Context } from '@deepseek-ai/cordis'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {
  Candidate,
  Confirmation,
  Editor,
  EditorRequest,
  ExtraSkillsDraft,
  LocalPreset,
  ManagerView,
  Namespace,
  PresetSpec,
  Props,
  Selection,
  SourceConfig,
  ViewState,
  Views,
} from './types.ts'
import { readers } from './validation.ts'

const h = React.createElement
const PACKAGE = '@vuact/dsh-preset-manager'
const NS = 'preset.manager'
const dicts = {
  en: {
    tab: 'Preset manager',
    presetsTab: 'Presets',
    sourceTab: 'Skill source',
    repositoryPresets: 'Repository presets',
    localPresets: 'My presets',
    pickerRefresh: 'Refresh page to update the new-session preset picker.',
    repositoryHint:
      'Pick the presets to import, then save. New presets in the repository stay unselected until you add them.',
    variants: 'Tool combinations',
    editPresetTitle: 'Edit preset',
    editPresetHint: 'Change the name, prompt and skills of this preset.',
    copyPresetTitle: 'Create from repository preset',
    copyPresetHint:
      'These values come from the repository preset. Saving creates your own preset; you can rename it and edit its prompt and skills.',
    createPresetTitle: 'New preset',
    createPresetHint: 'Start from blank, then choose the skills it can use.',
    coldResumeNote:
      'Agents already running keep their preset. After a Host restart, a session continues with the version registered at that time.',
    standardVariant: 'Standard',
    ptcVariant: 'PTC',
    variantsSaved: 'Toolset variants saved',
    ptcUnavailable: 'This environment has no PTC runtime, so a PTC preset can be added but cannot run.',
    opsVariant: 'OPS PTC',
    opsUnavailable: 'The dsh-ops plugin is not installed, so the OPS PTC preset cannot be added.',
    localHint: 'Local presets are independent copies. Edit their prompt and repository skill selection here.',
    sourceScope:
      'This machine keeps one repository source. Each imported preset chooses its own skills; project and user skills are managed separately.',
    searchPresets: 'Search repository presets',
    searchSkills: 'Search repository skills',
    noMatches: 'No matches.',
    noPresets: 'Synchronize the skill source to discover repository presets.',
    syncingSource: 'Synchronizing the skill source…',
    extraSkills: 'Extra skills',
    extraSkillsTitle: 'Extra skills for this preset',
    extraSkillsHint:
      'The preset keeps following its repository. These skills are added on top, so a source sync republishes both.',
    extraSkillsSaved: 'Extra skills saved',
    extraSkillsEmpty: 'No extra skills bound.',
    importingPresets: 'Preparing the selected presets and their skills…',
    noLocal: 'Create a blank preset, or start your own from a repository preset.',
    view: 'View definition',
    copy: 'Create from repository preset',
    create: 'Create blank preset',
    edit: 'Edit',
    name: 'Name',
    description: 'Description',
    prompt: 'Prompt',
    skills: 'Repository skills',
    toolset: 'Tool combination',
    components: 'Included plugins',
    saveSelection: 'Save imported presets',
    selectionConfirm: 'Confirm imported presets',
    selectionHint:
      'Only the saved selection appears in the preset picker. Unchecked presets are removed; Agents already running keep the preset they started with.',
    confirm: 'Confirm',
    back: 'Keep editing',
    close: 'Close',
    savePreset: 'Save preset',
    createPreset: 'Create preset',
    discard: 'Discard draft',
    dirty: 'Unsaved changes',
    ready: 'Ready',
    available: 'Not imported',
    invalid: 'Invalid',
    retained: 'Using the last working version',
    'needs-confirmation': 'Update needs confirmation',
    disabled: 'Disabled',
    error: 'Error',
    enabled: 'Enabled',
    enable: 'Enable',
    disable: 'Disable',
    remove: 'Delete',
    enableConfirm: 'Enable this preset?',
    disableConfirm: 'Disable this preset?',
    cancelAction: 'Cancel',
    enableConfirmHint:
      'This preset appears in the preset picker for new sessions. Agents already running keep the preset they started with.',
    deleteConfirm: 'Delete local preset?',
    deleteHint: 'The preset is removed from the picker. Agents already running keep the preset they started with.',
    update: 'Review capability update',
    updateConfirm: 'Confirm repository capability update',
    updateHint:
      'This update changes the tools or skills of the preset. The previous version stays active until you confirm.',
    created: 'Preset created',
    presetSaved: 'Preset saved',
    selectionSaved: 'Imported presets saved',
    enabledSaved: 'Preset state saved',
    removed: 'Preset deleted',
    updated: 'Repository update confirmed',
    cas: 'This preset changed elsewhere. Your draft is kept — load the latest values, then save again.',
    duplicateName:
      'A local preset already uses this name. Rename or delete it first — the picker cannot tell two presets apart.',
    rebase: 'Load latest values',
    missingSkill: 'This selected skill is no longer available from the source.',
    emptySkills: 'No repository skills selected.',
    provenance: 'Copied from',
    repositoryId: 'Repository preset id',
    runtimeId: 'Internal id',
    commit: 'Commit',
    repository: 'Git repository',
    branch: 'Branch',
    advanced: 'Advanced source settings',
    cacheRoot: 'Managed cache directory',
    manifestPath: 'Skill manifest path',
    presetManifestPath: 'Preset catalog file or directory',
    selected: 'Selected',
    sourceEmpty: 'Synchronize the saved repository to discover skills.',
    repositoryRequired: 'Enter a Git repository and save it before synchronizing.',
    autoSync: 'Check for updates automatically',
    autoHint:
      'Checks start once a preset is actually used. With automatic checks off, only Synchronize now reads the repository.',
    interval: 'Check interval (minutes)',
    effective: 'Current effective source',
    pending: 'Saved source awaiting synchronization',
    pendingHint:
      'The saved source takes effect after it synchronizes successfully; the current source stays in use until then.',
    state: 'Source status',
    unavailable: 'Unavailable',
    stale: 'Using previous snapshot',
    syncing: 'Synchronizing',
    lastSuccess: 'Last successful synchronization',
    lastAttempt: 'Last attempt',
    nextCheck: 'Next automatic check',
    never: 'Not yet',
    save: 'Save source configuration',
    sync: 'Synchronize now',
    refresh: 'Refresh status',
    cancel: 'Cancel synchronization',
    saved: 'Source configuration saved',
    synchronized: 'Synchronization finished',
    cancelled: 'Synchronization cancelled',
    loading: 'Loading…',
    sourceConfirm: 'Confirm source configuration',
    confirmHint: 'Save as a pending source. Synchronize now validates and activates it.',
    readOnly: 'Only the owner of this machine can change these settings.',
    saving: 'Saving…',
    sourceUnavailable: 'This profile does not serve the skill source.',
    sourceSaveFailed: 'The Host did not accept the saved source.',
    fieldChanged: 'Changed',
    fieldReset: 'Reset',
    intervalInvalid: 'Use a whole number of minutes between 1 and 1440.',
  },
  zh: {
    tab: '预设管理',
    presetsTab: '预设',
    sourceTab: '技能源',
    repositoryPresets: '仓库预设',
    localPresets: '我的预设',
    pickerRefresh: '刷新页面以更新新会话的预设选择器',
    repositoryHint: '勾选要导入的预设后保存。仓库新增的预设默认不勾选，需要你手动添加。',
    variants: '工具组合',
    editPresetTitle: '编辑预设',
    editPresetHint: '修改这个预设的名称、提示词和技能。',
    copyPresetTitle: '从仓库预设创建',
    copyPresetHint: '以下内容来自仓库预设。保存后成为你自己的预设，可以改名、改提示词和技能。',
    createPresetTitle: '新建预设',
    createPresetHint: '从空白开始，再选择它可以使用的技能。',
    coldResumeNote: '已在运行的 Agent 保持当前预设；Host 重启后，会话使用当时注册的版本继续。',
    standardVariant: '标准',
    ptcVariant: 'PTC',
    variantsSaved: '工具组合变体已保存',
    ptcUnavailable: '当前环境没有 PTC 运行时，PTC 组合可以添加，但无法运行。',
    opsVariant: 'OPS PTC',
    opsUnavailable: '未安装 dsh-ops 插件，无法添加 OPS PTC 组合。',
    localHint: '本地预设是独立副本，可编辑提示词和仓库技能选择。',
    sourceScope: '本机维护一个仓库来源。每个导入的预设各自选择技能；项目技能和用户技能单独管理。',
    searchPresets: '搜索仓库预设',
    searchSkills: '搜索仓库技能',
    noMatches: '没有匹配项。',
    noPresets: '同步技能源以发现仓库预设。',
    syncingSource: '正在同步技能源…',
    extraSkills: '附加技能',
    extraSkillsTitle: '为该预设附加技能',
    extraSkillsHint: '预设继续跟随仓库定义；这里选的技能叠加在上面，来源同步时一起重新发布。',
    extraSkillsSaved: '附加技能已保存',
    extraSkillsEmpty: '未附加技能。',
    importingPresets: '正在准备所选预设及其技能…',
    noLocal: '创建空白预设，或基于仓库预设创建自己的预设。',
    view: '查看定义',
    copy: '基于仓库预设创建',
    create: '创建空白预设',
    edit: '编辑',
    name: '名称',
    description: '描述',
    prompt: '提示词',
    skills: '仓库技能',
    toolset: '工具组合',
    components: '包含的插件',
    saveSelection: '保存导入预设',
    selectionConfirm: '确认导入预设',
    selectionHint:
      '只有保存的预设会出现在预设选择器里。取消勾选会从选择器移除；已在运行的 Agent 继续使用启动时的预设。',
    confirm: '确认',
    back: '继续编辑',
    close: '关闭',
    savePreset: '保存预设',
    createPreset: '创建预设',
    discard: '放弃草稿',
    dirty: '有未保存的修改',
    ready: '就绪',
    available: '未导入',
    invalid: '无效',
    retained: '正在使用上一可用版本',
    'needs-confirmation': '更新待确认',
    disabled: '已停用',
    error: '错误',
    enabled: '已启用',
    enable: '启用',
    disable: '停用',
    remove: '删除',
    enableConfirm: '启用这个预设？',
    disableConfirm: '停用这个预设？',
    cancelAction: '取消',
    enableConfirmHint: '启用后，新会话可以在预设选择器里看到它；已在运行的 Agent 不受影响。',
    deleteConfirm: '删除本地预设？',
    deleteHint: '该预设会从预设选择器移除；已在运行的 Agent 继续使用启动时的预设。',
    update: '审阅能力更新',
    updateConfirm: '确认仓库预设能力更新',
    updateHint: '此更新会改变预设使用的工具或技能。确认前仍使用上一版。',
    created: '预设已创建',
    presetSaved: '预设已保存',
    selectionSaved: '导入预设已保存',
    enabledSaved: '预设启停已保存',
    removed: '预设已删除',
    updated: '仓库更新已确认',
    cas: '这个预设已在别处被修改。草稿已保留，请先加载最新内容再保存。',
    duplicateName: '本地已有同名预设，请先改名或删除它——预设选择器无法区分两个同名项。',
    rebase: '加载最新内容',
    missingSkill: '已选技能在当前来源中不可用。',
    emptySkills: '未选择仓库技能。',
    provenance: '复制来源',
    repositoryId: '仓库预设 ID',
    runtimeId: '内部标识',
    commit: 'Commit',
    repository: 'Git 仓库',
    branch: '分支',
    advanced: '高级来源设置',
    cacheRoot: '受管缓存目录',
    manifestPath: '技能清单路径',
    presetManifestPath: '预设清单文件或目录',
    selected: '已选',
    sourceEmpty: '同步已保存的仓库以发现技能。',
    repositoryRequired: '请填写 Git 仓库地址并保存后再同步。',
    autoSync: '自动检查更新',
    autoHint: '实际使用预设后才开始检查。关闭自动检查时，只有「立即同步」会读取仓库。',
    interval: '检查间隔（分钟）',
    effective: '当前有效来源',
    pending: '已保存的待同步来源',
    pendingHint: '保存的来源同步成功后才会生效，在此之前继续使用当前来源。',
    state: '来源状态',
    unavailable: '不可用',
    stale: '使用上一成功快照',
    syncing: '正在同步',
    lastSuccess: '最后成功同步',
    lastAttempt: '最后尝试',
    nextCheck: '下次自动检查',
    never: '尚未发生',
    save: '保存来源配置',
    sync: '立即同步',
    refresh: '刷新状态',
    cancel: '取消同步',
    saved: '来源配置已保存',
    synchronized: '同步已完成',
    cancelled: '同步已取消',
    loading: '正在读取…',
    sourceConfirm: '确认来源配置',
    confirmHint: '保存为待同步来源；立即同步校验并激活。',
    readOnly: '只有本机所有者可以修改这些设置。',
    saving: '保存中…',
    sourceUnavailable: '当前 profile 不提供技能源。',
    sourceSaveFailed: 'Host 没有接受保存的来源配置。',
    fieldChanged: '已修改',
    fieldReset: '恢复',
    intervalInvalid: '请填写 1–1440 之间的整数分钟。',
  },
}
type LocaleKey = keyof typeof dicts.en
type Translate = (key: LocaleKey) => string
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'preset.manager': LocaleKey
  }
}
const managerMethods = [
  'setRepositorySelection',
  'createBlank',
  'copyRepository',
  'updateLocal',
  'setLocalEnabled',
  'removeLocal',
  'confirmRepositoryUpdate',
  'setVariants',
  'setExtraSkills',
] as const
function descriptor(namespace: string, method: string, symbol?: string, cancellation = false): InvocationDescriptor {
  const name = method === 'save' ? 'config' : 'request'
  return {
    id: `${PACKAGE}#${namespace}.${method}`,
    service: namespace,
    namespace,
    method,
    invocation: { kind: 'direct' },
    parameters: symbol
      ? [
          {
            name,
            wire: name,
            source: 'json',
            codec: {
              mode: 'strict',
              typeSymbol: `${PACKAGE}#${symbol}`,
              create: () => ({ parse: (value: unknown) => value }),
            },
          },
        ]
      : [],
    ...(cancellation ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'src-json' },
  }
}
const descriptors = [
  descriptor('presetSource', 'view'),
  descriptor('presetSource', 'save', 'Config', true),
  descriptor('presetSource', 'sync', 'SyncRequest', true),
  descriptor('presetSource', 'cancel'),
  descriptor('presetManager', 'list'),
  ...managerMethods.map((method) => descriptor('presetManager', method, `${method}Request`)),
]
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
function useLocale(ctx: Context): readonly [Translate, string] {
  const locale = React.useSyncExternalStore(
    (fn) => ctx.locale.subscribe(fn),
    () => ctx.locale.getSnapshot(),
    () => ctx.locale.getSnapshot(),
  )
  return [ctx.locale.bind(NS), locale.active]
}
function useView<K extends Namespace>(
  ctx: Context,
  namespace: K,
  method: 'view' | 'list',
  allowed: boolean,
): ViewState<Views[K]> {
  const [view, setView] = React.useState<Views[K] | null>(null)
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [conflict, setConflict] = React.useState(false)
  const alive = React.useRef(false),
    action = React.useRef(0),
    read = React.useRef(0),
    signal = React.useRef<AbortController | null>(null)
  React.useEffect(() => {
    alive.current = true
    signal.current = new AbortController()
    if (allowed) refresh()
    return () => {
      alive.current = false
      ++action.current
      ++read.current
      signal.current?.abort()
    }
  }, [allowed])
  async function refresh(owner = action.current) {
    const id = ++read.current
    const current = () => alive.current && owner === action.current && id === read.current
    try {
      const result = await ctx.remote[namespace][method]!()
      if (!current()) return null
      if (!result.ok) {
        setError(result.error.message)
        return null
      }
      const view = readers[namespace](result.value)
      setView(view)
      return view
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }
  async function run(
    name: string,
    request: unknown,
    success: string,
    accept?: (view: Views[K]) => void,
  ): Promise<void> {
    const id = ++action.current
    ++read.current
    const current = () => alive.current && id === action.current
    setBusy(name)
    setError('')
    setNotice('')
    setConflict(false)
    try {
      const api = ctx.remote[namespace]
      const result =
        namespace === 'presetSource' && (name === 'sync' || name === 'save')
          ? await api[name]!(request, signal.current?.signal)
          : request === undefined
            ? await api[name]!()
            : await api[name]!(request)
      if (!current()) return
      if (!result.ok) {
        // A stale revision is a normal race with a background republish, so the localized note owns
        // the explanation instead of the host's English sentence.
        const conflicted = String(result.error.code) === 'PRESET_CAS_CONFLICT'
        setError(conflicted ? '' : result.error.message)
        if (conflicted) setConflict(true)
        await refresh(id)
        return
      }
      const view = readers[namespace](result.value)
      ++read.current
      setView(view)
      setError('')
      setNotice(success)
      if (accept) accept(view)
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current()) setBusy('')
    }
  }
  return { view, busy, error, notice, conflict, setConflict, refresh, run }
}
function Feedback({ state, t }: { state: Pick<ViewState<unknown>, 'conflict' | 'error' | 'notice'>; t: Translate }) {
  return h(
    React.Fragment,
    null,
    // The conflict is the failure the user has to act on, so it carries the alert role and its own
    // localized sentence; the host's English revision message is not repeated here.
    state.conflict && h('p', { className: css.note, role: 'alert' }, t('cas')),
    // A failure stays on the page: the user has to read why nothing happened, and a toast that
    // fades cannot be re-read. It floats at the bottom of the visible area because the page is
    // taller than the dialog. A success is an event, so it uses the shared Toast.
    state.error && h('p', { role: 'alert', className: `${css.error} ${css.alert}` }, state.error),
    state.notice &&
      h(Toast, { key: state.notice, text: state.notice, tone: 'success', holdMs: 3000, onDone: () => undefined }),
  )
}
function Definition({ spec, t }: { spec: PresetSpec | undefined; t: Translate }) {
  if (!spec) return null
  return h(
    'div',
    { className: css.detail },
    // The container owns the name: the dialog title and the confirmation subject already show it.
    h('p', { className: css.note }, spec.description),
    h(
      'label',
      { className: css.field },
      t('prompt'),
      h('textarea', {
        readOnly: true,
        value: spec.prompt,
        rows: 10,
        className: css.textarea,
        'aria-label': t('prompt'),
      }),
    ),
    h(
      'dl',
      { className: css.status },
      h('dt', null, t('toolset')),
      h('dd', null, t(spec.toolset === 'ptc' ? 'ptcVariant' : 'standardVariant')),
      h('dt', null, t('skills')),
      h('dd', null, spec.skills.join(', ') || t('emptySkills')),
      h('dt', null, t('components')),
      h('dd', null, spec.plugins.map((item) => item.component).join(', ') || t('never')),
    ),
  )
}
function Presets({
  ctx,
  useRemoteAccess,
  sourceRevision,
  syncing,
  syncError,
}: Props & { sourceRevision: number; syncing: boolean; syncError?: string | undefined }) {
  const [t] = useLocale(ctx)
  const canList = useRemoteAccess('presetManager/list'),
    canSkills = useRemoteAccess('presetSource/view'),
    canSync = useRemoteAccess('presetSource/sync')
  const permissions = Object.fromEntries(
    managerMethods.map((method) => [method, useRemoteAccess(`presetManager/${method}`)]),
  )
  const state = useView(ctx, 'presetManager', 'list', canList)
  const source = useView(ctx, 'presetSource', 'view', canSkills)
  const [search, setSearch] = React.useState(''),
    [skillSearch, setSkillSearch] = React.useState(''),
    // Refusals the page can decide itself (a name already taken) belong next to the action that
    // was refused, not at the end of a page taller than the dialog.
    [localError, setLocalError] = React.useState('')
  const [selection, setSelection] = React.useState<Selection | null>(null),
    [editor, setEditor] = React.useState<Editor | null>(null),
    [detail, setDetail] = React.useState<Candidate | null>(null),
    [confirmation, setConfirmation] = React.useState<Confirmation | null>(null),
    [extras, setExtras] = React.useState<ExtraSkillsDraft | null>(null),
    [extrasSearch, setExtrasSearch] = React.useState('')
  const view = state.view
  // Discovery can be running because this page opened on an empty cache, so the empty state has to
  // report progress and, once it fails, offer the manual read it fell back to.
  const syncingNow = syncing || source.busy === 'sync' || Boolean(source.view?.status.operation)
  // The page can fail the discovery it started on open, before this tab's own view was refreshed.
  const syncFailure = syncError ?? source.view?.status.error?.message ?? source.error
  const updateEditor = (update: (current: Editor) => Editor): void =>
    setEditor((current) => (current ? update(current) : null))
  const updateSelection = (update: (current: Selection) => Selection): void =>
    setSelection((current) => (current ? update(current) : null))
  React.useEffect(() => {
    if (sourceRevision) {
      state.refresh()
      source.refresh()
    }
  }, [sourceRevision])
  React.useEffect(() => {
    if (view && !selection)
      setSelection({
        revision: view.revision,
        ids: view.candidates.filter((item) => item.selected).map((item) => item.runtimeId),
      })
  }, [view])
  // A background republish (source sync, automatic check) bumps the revision without the user
  // touching anything. An unchanged draft follows it; only real edits keep the older revision and
  // surface the conflict, where loading the latest values is an explicit choice.
  React.useEffect(() => {
    if (!view || !selection || selection.revision === view.revision) return
    const current = view.candidates.filter((item) => item.selected).map((item) => item.runtimeId)
    if (equal([...selection.ids].sort(), [...current].sort())) setSelection({ revision: view.revision, ids: current })
  }, [view, selection])
  // A new revision means the page accepted something, so an older local refusal no longer applies.
  React.useEffect(() => setLocalError(''), [view?.revision])
  if (!canList) return h('p', null, t('readOnly'))
  if (!view || !selection)
    return h(
      'div',
      { className: css.section },
      h('p', null, t('loading')),
      h(Button, { onClick: () => state.refresh() }, t('refresh')),
      h(Feedback, { state, t }),
    )
  const disabled = Boolean(state.busy)
  // Bound extras live on the import record, not on the candidate the source publishes.
  const importOf = (runtimeId: string) => view.imports?.find((item) => item.runtimeId === runtimeId)
  const selected = (item: Candidate) => selection.ids.includes(item.runtimeId)
  const selectionChanged = !equal(
    [...selection.ids].sort(),
    view.candidates
      .filter((item) => item.selected)
      .map((item) => item.runtimeId)
      .sort(),
  )
  const candidates = view.candidates.filter((item) =>
    `${item.spec?.name || item.id} ${item.spec?.description || ''}`.toLowerCase().includes(search.toLowerCase()),
  )
  const resetSelection = (next: ManagerView) =>
    setSelection({
      revision: next.revision,
      ids: next.candidates.filter((item) => item.selected).map((item) => item.runtimeId),
    })
  const refresh = async () => {
    setLocalError('')
    const next = await state.refresh()
    await source.refresh()
    if (next && !selectionChanged) resetSelection(next)
  }
  // The Host refuses a second local preset with the same name because the picker shows names
  // only; answer the click here so the reason appears next to the button that was refused.
  const nameTaken = (name: string, exceptId?: string): boolean => {
    const wanted = name.trim().toLocaleLowerCase()
    return view.localPresets.some(
      (local) => local.id !== exceptId && local.spec.name.trim().toLocaleLowerCase() === wanted,
    )
  }
  const openEditor = (local: LocalPreset | null) => {
    setEditor(
      local
        ? {
            id: local.id,
            copyOf: null,
            revision: view.revision,
            name: local.spec.name,
            description: local.spec.description,
            prompt: local.spec.prompt,
            skills: [...local.spec.skills],
            variants: { ...local.variants },
            original: clone(local.spec),
          }
        : {
            id: null,
            copyOf: null,
            revision: view.revision,
            name: '',
            description: '',
            prompt: '',
            skills: [],
            variants: { standard: true, ptc: false, opsPtc: false },
            original: null,
          },
    )
    setSkillSearch('')
    state.setConflict(false)
  }
  /**
   * Start the create dialog from a repository preset instead of writing a copy first: the user
   * names and edits it before anything is saved, so an existing name is a field to correct rather
   * than a refusal that blocks the action outright.
   */
  const openCopy = (item: Candidate) => {
    if (!item.spec) return
    setEditor({
      id: null,
      copyOf: item.id,
      revision: view.revision,
      name: item.spec.name,
      description: item.spec.description,
      prompt: item.spec.prompt,
      skills: [...item.spec.skills],
      variants: { ...item.variants },
      original: clone(item.spec),
    })
    setSkillSearch('')
    state.setConflict(false)
  }
  const executeConfirmation = () => {
    const current = confirmation
    if (!current) return
    setConfirmation(null)
    if (current.kind === 'selection')
      state.run(
        'setRepositorySelection',
        { expectedRevision: selection.revision, ids: [...selection.ids], confirmed: true },
        t('selectionSaved'),
        resetSelection,
      )
    else if (current.kind === 'update')
      state.run(
        'confirmRepositoryUpdate',
        { expectedRevision: current.revision, repositoryId: current.item.id, confirmed: true },
        t('updated'),
        (next) => {
          if (!selectionChanged) resetSelection(next)
        },
      )
    else if (current.kind === 'enabled')
      state.run(
        'setLocalEnabled',
        { expectedRevision: current.revision, id: current.item.id, enabled: !current.item.enabled, confirmed: true },
        t('enabledSaved'),
        (next) => {
          if (!selectionChanged) resetSelection(next)
        },
      )
    else
      state.run(
        'removeLocal',
        { expectedRevision: current.revision, id: current.item.id, confirmed: true },
        t('removed'),
        (next) => {
          if (editor?.id === current.item.id) setEditor(null)
          if (!selectionChanged) resetSelection(next)
        },
      )
  }
  const setVariants = (runtimeId: string, variants: { standard: boolean; ptc: boolean; opsPtc: boolean }) => {
    if (!variants.standard && !variants.ptc && !variants.opsPtc) return
    state.run(
      'setVariants',
      { expectedRevision: view.revision, runtimeId, variants, confirmed: true },
      t('variantsSaved'),
      (next) => {
        if (!selectionChanged) resetSelection(next)
      },
    )
  }
  const variantControl = (
    runtimeId: string,
    variants: { standard: boolean; ptc: boolean; opsPtc: boolean } | undefined,
    editable: boolean,
  ) => {
    // Older Host views may omit the field; default to the declared standard combination.
    const current = variants ?? { standard: true, ptc: false, opsPtc: false }
    // The last enabled combination stays checked: a preset always registers at least one.
    const enabledCount = [current.standard, current.ptc, current.opsPtc].filter(Boolean).length
    const label = (key: 'standard' | 'ptc' | 'opsPtc') =>
      t(key === 'standard' ? 'standardVariant' : key === 'ptc' ? 'ptcVariant' : 'opsVariant')
    return h(
      'div',
      { className: css.variants, role: 'group', 'aria-label': t('variants') },
      (['standard', 'ptc', 'opsPtc'] as const).map((toolset) =>
        h(Checkbox, {
          key: toolset,
          checked: current[toolset],
          label: label(toolset),
          // The last enabled variant stays checked: a preset always registers at least one combination.
          disabled:
            disabled ||
            !editable ||
            !permissions.setVariants ||
            (toolset === 'opsPtc' && view.opsAvailable === false) ||
            (current[toolset] && enabledCount === 1),
          onChange: (next: boolean) => setVariants(runtimeId, { ...current, [toolset]: next }),
        }),
      ),
    )
  }
  const confirmDialog = () => {
    if (!confirmation) return null
    const labels: { title: LocaleKey; hint: LocaleKey } =
      confirmation.kind === 'selection'
        ? { title: 'selectionConfirm', hint: 'selectionHint' }
        : confirmation.kind === 'enabled'
          ? {
              title: confirmation.item.enabled ? 'disableConfirm' : 'enableConfirm',
              hint: 'enableConfirmHint',
            }
          : confirmation.kind === 'remove'
            ? { title: 'deleteConfirm', hint: 'deleteHint' }
            : { title: 'updateConfirm', hint: 'updateHint' }
    const accept = confirmation.kind === 'remove' ? t('remove') : t('confirm')
    return h(
      Modal,
      {
        open: true,
        onClose: () => setConfirmation(null),
        title: t(labels.title),
        closeLabel: t('close'),
        ...(confirmation.kind === 'remove' ? { tone: 'warning' as const } : {}),
        className: css.confirmModal,
        footer: [
          h(Button, { key: 'back', disabled, onClick: () => setConfirmation(null) }, t('cancelAction')),
          h(
            Button,
            {
              key: 'confirm',
              variant: 'primary',
              ...{ 'data-modal-autofocus': true },
              disabled,
              onClick: executeConfirmation,
            },
            accept,
          ),
        ],
      },
      h(
        'div',
        { className: css.dialogBody },
        h('p', { className: css.note }, t(labels.hint)),
        confirmation.kind === 'update' && h(Definition, { spec: confirmation.item.spec, t }),
        confirmation.item &&
          h('p', { className: css.dialogSubject }, confirmation.item.spec?.name || confirmation.item.id),
      ),
    )
  }
  // Extras are a small list, so the dialog lists the whole repository instead of a second search
  // field: the local editor already covers free-form skill search.
  const extrasDialog = () => {
    if (!extras) return null
    const shown = available.filter((item) =>
      `${item.name} ${item.description}`.toLowerCase().includes(extrasSearch.toLowerCase()),
    )
    const save = () => {
      const draft = extras
      setExtras(null)
      setExtrasSearch('')
      state.run(
        'setExtraSkills',
        {
          expectedRevision: draft.revision,
          runtimeId: draft.item.runtimeId,
          extraSkills: draft.skills,
          confirmed: true,
        },
        t('extraSkillsSaved'),
        (next) => {
          if (!selectionChanged) resetSelection(next)
        },
      )
    }
    return h(
      Modal,
      {
        open: true,
        onClose: () => {
          setExtras(null)
          setExtrasSearch('')
        },
        title: t('extraSkillsTitle'),
        closeLabel: t('close'),
        className: css.editorModal,
      },
      h(
        'div',
        { className: `${css.manager} ${css.extrasBody}` },
        h('p', { className: css.note }, t('extraSkillsHint')),
        h('p', { className: css.dialogSubject }, extras.item.spec?.name || extras.item.id),
        h(Input, {
          type: 'search',
          value: extrasSearch,
          'aria-label': t('searchSkills'),
          placeholder: t('searchSkills'),
          onChange: (event) => setExtrasSearch(event.target.value),
        }),
        h(
          'div',
          { className: `${css.list} ${css.listScroll}` },
          shown.map((item) =>
            h(
              'label',
              { key: item.name, className: css.row },
              h('input', {
                type: 'checkbox',
                checked: extras.skills.includes(item.name),
                disabled,
                onChange: (event) =>
                  setExtras((current) =>
                    current
                      ? {
                          ...current,
                          skills: event.target.checked
                            ? [...current.skills, item.name].sort()
                            : current.skills.filter((name) => name !== item.name),
                        }
                      : null,
                  ),
              }),
              h(
                'span',
                { className: css.rowBody },
                h('span', { className: css.rowTitle }, item.name),
                h('span', { className: css.note }, item.description),
              ),
            ),
          ),
        ),
        extras.skills.length === 0 && h('p', { className: css.note }, t('extraSkillsEmpty')),
        h(
          'div',
          { className: css.dialogActions },
          h(Button, { variant: 'primary', disabled, onClick: save }, t('savePreset')),
          h(
            Button,
            {
              disabled,
              onClick: () => {
                setExtras(null)
                setExtrasSearch('')
              },
            },
            t('cancelAction'),
          ),
        ),
      ),
    )
  }
  const available = (
    source.view?.effectiveAvailable ??
    (source.view?.pending ? [] : source.view?.available) ??
    []
  ).filter((item) => item.valid)
  const missing = editor ? editor.skills.filter((name) => !available.some((item) => item.name === name)) : []
  const visibleSkills = available.filter((item) =>
    `${item.name} ${item.description}`.toLowerCase().includes(skillSearch.toLowerCase()),
  )
  const dialogTitle: LocaleKey = editor?.id
    ? 'editPresetTitle'
    : editor?.copyOf
      ? 'copyPresetTitle'
      : 'createPresetTitle'
  const dialogHint: LocaleKey = editor?.id ? 'editPresetHint' : editor?.copyOf ? 'copyPresetHint' : 'createPresetHint'
  const enabledVariantCount = editor
    ? [editor.variants.standard, editor.variants.ptc, editor.variants.opsPtc].filter(Boolean).length
    : 0
  const saveEditor = () => {
    if (!editor) return
    if (nameTaken(editor.name, editor.id ?? undefined)) {
      setLocalError(t('duplicateName'))
      return
    }
    setLocalError('')
    const request: EditorRequest = {
      expectedRevision: editor.revision,
      name: editor.name,
      description: editor.description,
      prompt: editor.prompt,
      skills: [...editor.skills],
      variants: { ...editor.variants },
    }
    if (editor.id) request.id = editor.id
    else if (editor.copyOf) request.repositoryId = editor.copyOf
    const action = editor.id ? 'updateLocal' : editor.copyOf ? 'copyRepository' : 'createBlank'
    state.run(action, request, t(editor.id ? 'presetSaved' : 'created'), (next) => {
      const local = editor.id
        ? next.localPresets.find((item) => item.id === editor.id)
        : next.localPresets.find((item) => !view.localPresets.some((prior) => prior.id === item.id))
      if (local)
        setEditor({
          id: local.id,
          copyOf: null,
          revision: next.revision,
          name: local.spec.name,
          description: local.spec.description,
          prompt: local.spec.prompt,
          skills: [...local.spec.skills],
          variants: { ...local.variants },
          original: clone(local.spec),
        })
      if (!selectionChanged) resetSelection(next)
    })
  }
  const editorField = (key: 'name' | 'description' | 'prompt', rows?: number) => {
    const change = (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      updateEditor((current) => ({ ...current, [key]: event.target.value }))
    return h(
      'label',
      { className: css.field },
      t(key),
      rows
        ? // Long text stays a native textarea: the primitives ship no multiline control. It takes
          // the primitive's surface tokens through the local class instead.
          h('textarea', {
            value: editor?.[key] ?? '',
            rows,
            disabled,
            className: css.textarea,
            'aria-label': t(key),
            onChange: change,
          })
        : h(Input, {
            value: editor?.[key] ?? '',
            disabled,
            // The primitive forwards native attributes; the dialog focuses this marker.
            ...(key === 'name' ? { 'data-modal-autofocus': true } : {}),
            'aria-label': t(key),
            onChange: change,
          }),
    )
  }
  return h(
    'div',
    { className: css.section },
    h(
      'div',
      { className: css.section },
      h('h3', null, t('repositoryPresets')),
      h('p', { className: css.note }, t('repositoryHint')),
      h(Input, {
        type: 'search',
        value: search,
        placeholder: t('searchPresets'),
        'aria-label': t('searchPresets'),
        onChange: (event) => setSearch(event.target.value),
      }),
      h(
        'div',
        { className: css.list },
        candidates.length
          ? candidates.map((item) =>
              h(
                'div',
                { className: css.row, key: item.runtimeId },
                h('input', {
                  type: 'checkbox',
                  checked: selected(item),
                  'aria-label': item.spec?.name || item.id,
                  disabled: disabled || !permissions.setRepositorySelection || (!item.valid && !item.selected),
                  onChange: (event) =>
                    updateSelection((current) => ({
                      ...current,
                      ids: event.target.checked
                        ? [...current.ids, item.runtimeId]
                        : current.ids.filter((id) => id !== item.runtimeId),
                    })),
                }),
                h(
                  'div',
                  { className: css.rowBody },
                  h('span', { className: css.rowTitle }, item.spec?.name || item.id),
                  h('p', { className: css.note }, item.spec?.description || ''),
                  h('small', { className: css.note }, t(item.status)),
                  item.selected &&
                    importOf(item.runtimeId)?.extraSkills?.length &&
                    h(
                      'small',
                      { className: css.note },
                      t('extraSkills'),
                      ': ',
                      importOf(item.runtimeId)!.extraSkills!.join(', '),
                    ),
                  (item.diagnostic || item.error) && h('p', { className: css.error }, item.diagnostic || item.error),
                  item.selected && variantControl(item.runtimeId, item.variants, true),
                ),
                h(
                  'div',
                  { className: css.actions },
                  h(Button, { disabled: !item.spec, onClick: () => setDetail(item) }, t('view')),
                  h(
                    Button,
                    {
                      disabled: disabled || Boolean(editor) || !permissions.copyRepository || !item.valid,
                      onClick: () => openCopy(item),
                    },
                    t('copy'),
                  ),
                  item.selected &&
                    h(
                      Button,
                      {
                        disabled: disabled || !permissions.setExtraSkills,
                        onClick: () =>
                          setExtras({
                            item,
                            revision: view.revision,
                            skills: [...(importOf(item.runtimeId)?.extraSkills ?? [])],
                          }),
                      },
                      t('extraSkills'),
                    ),
                  item.status === 'needs-confirmation' &&
                    h(
                      Button,
                      {
                        disabled: disabled || !permissions.confirmRepositoryUpdate,
                        onClick: () => setConfirmation({ kind: 'update', item, revision: view.revision }),
                      },
                      t('update'),
                    ),
                ),
              ),
            )
          : view.candidates.length
            ? h('p', { className: css.note, style: { paddingBlock: 14 } }, t('noMatches'))
            : h(
                'div',
                { className: css.empty },
                h(
                  'p',
                  { className: css.note, ...(syncingNow ? { role: 'status' } : {}) },
                  syncingNow
                    ? t('syncingSource')
                    : source.view && !source.view.config.repository
                      ? t('repositoryRequired')
                      : t('noPresets'),
                ),
                syncFailure && h('p', { className: css.error, role: 'alert' }, syncFailure),
                !syncingNow &&
                  h(
                    Button,
                    {
                      disabled: !canSync || !source.view?.config.repository || Boolean(source.busy),
                      onClick: () =>
                        source.run('sync', {}, t('synchronized'), () => {
                          state.refresh()
                          source.refresh()
                        }),
                    },
                    t('sync'),
                  ),
              ),
      ),
      h(
        'div',
        { className: css.actions },
        h(
          Button,
          {
            variant: 'primary',
            disabled: disabled || !permissions.setRepositorySelection || !selectionChanged,
            onClick: () => setConfirmation({ kind: 'selection' }),
          },
          t('saveSelection'),
        ),
        h(Button, { onClick: refresh, disabled }, t('refresh')),
        // Saving a selection materializes every chosen preset, which takes seconds on a cold cache;
        // the disabled button alone reads as a dead control.
        (state.busy === 'setRepositorySelection' || syncingNow) &&
          h('span', { className: css.note, role: 'status' }, t(syncingNow ? 'syncingSource' : 'importingPresets')),
        selectionChanged && h('span', { className: css.note }, t('dirty')),
      ),
      view.catalogError && h('p', { className: css.error, role: 'alert' }, view.catalogError),
    ),
    detail &&
      // Reading a preset definition is a dialog, like every other detail view on this page: an
      // inline block pushed the lists it came from out of sight.
      h(
        Modal,
        {
          open: true,
          onClose: () => setDetail(null),
          title: detail.spec?.name || detail.id,
          closeLabel: t('close'),
          className: css.editorModal,
        },
        h(
          'div',
          { className: `${css.manager} ${css.editorBody}` },
          h(Definition, { spec: detail.spec, t }),
          h('p', { className: css.note }, t('repositoryId'), ': ', detail.id, ' / ', t('commit'), ': ', detail.commit),
          h(
            'div',
            { className: css.dialogActions },
            h(
              Button,
              {
                variant: 'primary',
                disabled: disabled || Boolean(editor) || !permissions.copyRepository || !detail.valid,
                onClick: () => {
                  setDetail(null)
                  openCopy(detail)
                },
              },
              t('copy'),
            ),
          ),
        ),
      ),
    h(
      'div',
      { className: css.section },
      h('h3', null, t('localPresets')),
      h('p', { className: css.note }, t('localHint')),
      view.ptcAvailable === false && h('p', { className: css.error, role: 'status' }, t('ptcUnavailable')),
      view.opsAvailable === false && h('p', { className: css.note, role: 'status' }, t('opsUnavailable')),
      h(
        'div',
        { className: css.actions },
        h(
          Button,
          {
            variant: 'outline',
            disabled: disabled || Boolean(editor) || !permissions.createBlank,
            onClick: () => openEditor(null),
          },
          t('create'),
        ),
      ),
      view.localPresets.length
        ? h(
            'div',
            { className: css.list },
            view.localPresets.map((item) =>
              h(
                'div',
                { className: css.row, key: item.id },
                h(
                  'div',
                  { className: css.rowBody },
                  h('span', { className: css.rowTitle }, item.spec.name),
                  h('p', { className: css.note }, item.spec.description),
                  h('small', { className: css.note }, t(item.status)),
                  item.provenance &&
                    h(
                      'small',
                      { className: css.note },
                      t('provenance'),
                      ': ',
                      item.provenance.repositoryId,
                      ' / ',
                      item.provenance.commit,
                    ),
                  item.diagnostic && h('p', { className: css.error }, item.diagnostic),
                  variantControl(item.id, item.variants, item.enabled),
                ),
                h(
                  'div',
                  { className: css.actions },
                  h(Button, { disabled: disabled || Boolean(editor), onClick: () => openEditor(item) }, t('edit')),
                  h(
                    Button,
                    {
                      disabled: disabled || !permissions.setLocalEnabled,
                      onClick: () => setConfirmation({ kind: 'enabled', item, revision: view.revision }),
                    },
                    t(item.enabled ? 'disable' : 'enable'),
                  ),
                  h(
                    Button,
                    {
                      variant: 'outline',
                      disabled: disabled || !permissions.removeLocal,
                      onClick: () => setConfirmation({ kind: 'remove', item, revision: view.revision }),
                    },
                    t('remove'),
                  ),
                ),
              ),
            ),
          )
        : h('p', { className: css.note }, t('noLocal')),
    ),
    editor &&
      h(
        Modal,
        {
          open: true,
          onClose: () => setEditor(null),
          title: t(dialogTitle),
          headless: true,
          className: css.editorModal,
        },
        h(
          'div',
          // The dialog is portaled outside the page root, so the body re-applies the
          // page root class to inherit the same field, list and button styling.
          { className: `${css.manager} ${css.editorBody}` },
          h(
            'div',
            { className: css.dialogHeader },
            h('h2', { className: css.dialogTitle }, t(dialogTitle)),
            h(
              'button',
              {
                type: 'button',
                className: css.dialogClose,
                'aria-label': t('close'),
                title: t('close'),
                onClick: () => setEditor(null),
              },
              '×',
            ),
          ),
          h('p', { className: css.note }, t(dialogHint)),
          h('h3', null, t('variants')),
          // The combinations a preset registers are chosen here, at creation and editing time,
          // instead of only in the list row after the preset already exists.
          h(
            'div',
            { className: css.variants, role: 'group', 'aria-label': t('variants') },
            (['standard', 'ptc', 'opsPtc'] as const).map((toolset) =>
              h(Checkbox, {
                key: toolset,
                checked: editor.variants[toolset],
                label: t(toolset === 'standard' ? 'standardVariant' : toolset === 'ptc' ? 'ptcVariant' : 'opsVariant'),
                // The last enabled combination stays checked: a preset always registers at least one.
                disabled:
                  disabled ||
                  (editor.variants[toolset] && enabledVariantCount === 1) ||
                  (toolset === 'opsPtc' && view.opsAvailable === false),
                onChange: (next: boolean) =>
                  updateEditor((current) => ({ ...current, variants: { ...current.variants, [toolset]: next } })),
              }),
            ),
          ),
          editorField('name'),
          editorField('description', 2),
          editorField('prompt', 9),
          h('h3', null, t('skills')),
          h(Input, {
            type: 'search',
            value: skillSearch,
            'aria-label': t('searchSkills'),
            placeholder: t('searchSkills'),
            onChange: (event) => setSkillSearch(event.target.value),
          }),
          h(
            'div',
            { className: `${css.list} ${css.listScroll}` },
            visibleSkills.map((item) =>
              h(
                'label',
                { key: item.name, className: css.row },
                h('input', {
                  type: 'checkbox',
                  checked: editor.skills.includes(item.name),
                  disabled,
                  onChange: (event) =>
                    updateEditor((current) => ({
                      ...current,
                      skills: event.target.checked
                        ? [...current.skills, item.name].sort()
                        : current.skills.filter((name) => name !== item.name),
                    })),
                }),
                h(
                  'span',
                  { className: css.rowBody },
                  h('span', { className: css.rowTitle }, item.name),
                  h('span', { className: css.note }, item.description),
                ),
              ),
            ),
            missing.map((name) =>
              h(
                'label',
                { key: name, className: css.row },
                h('input', {
                  type: 'checkbox',
                  checked: true,
                  disabled,
                  onChange: () =>
                    updateEditor((current) => ({ ...current, skills: current.skills.filter((item) => item !== name) })),
                }),
                h('span', { className: css.error }, name, ': ', t('missingSkill')),
              ),
            ),
          ),
          editor.skills.length === 0 && h('p', { className: css.note }, t('emptySkills')),
          h(
            'div',
            { className: css.dialogActions },
            h(
              Button,
              {
                variant: 'primary',
                disabled:
                  disabled ||
                  !editor.name.trim() ||
                  missing.length > 0 ||
                  !permissions[editor.id ? 'updateLocal' : 'createBlank'],
                onClick: saveEditor,
              },
              t(editor.id ? 'savePreset' : 'createPreset'),
            ),
            h(Button, { onClick: () => setEditor(null), disabled }, t('discard')),
            editor.revision !== view.revision &&
              h(
                Button,
                {
                  disabled,
                  onClick: () => {
                    updateEditor((current) => ({ ...current, revision: view.revision }))
                    state.setConflict(false)
                  },
                },
                t('rebase'),
              ),
          ),
        ),
      ),
    confirmation && confirmDialog(),
    extrasDialog(),
    selection.revision !== view.revision &&
      selectionChanged &&
      h(
        Button,
        {
          disabled,
          onClick: () => {
            updateSelection((current) => ({ ...current, revision: view.revision }))
            state.setConflict(false)
          },
        },
        t('rebase'),
      ),
    h(Feedback, { state: { ...state, error: localError || state.error }, t }),
    h('p', { className: css.note }, t('pickerRefresh')),
    h('p', { className: css.note }, t('coldResumeNote')),
  )
}
function SourceSummary({ config, t }: { config: SourceConfig; t: Translate }) {
  // One labelled row per fact. The status card's value column is narrow, so a single run of text
  // with <br> breaks read as one long value instead of four separate ones.
  const rows: [LocaleKey, string][] = [
    ['repository', config.repository],
    ['branch', config.branch],
    ['cacheRoot', config.cacheRoot],
    ['presetManifestPath', config.presetManifestPath],
  ]
  return h(
    'div',
    { className: css.summary },
    rows.map(([key, value]) =>
      h(
        'div',
        { key, className: css.summaryRow },
        h('span', { className: css.summaryKey }, t(key)),
        h('span', { className: css.summaryValue }, value),
      ),
    ),
  )
}
function SkillSource({
  ctx,
  useRemoteAccess,
  onSourceChanged,
  sourceRevision,
  syncing,
}: Props & { onSourceChanged(): void; sourceRevision: number; syncing: boolean }) {
  const [t, locale] = useLocale(ctx)
  const canView = useRemoteAccess('presetSource/view'),
    canSave = useRemoteAccess('presetSource/save'),
    canSync = useRemoteAccess('presetSource/sync'),
    canCancel = useRemoteAccess('presetSource/cancel')
  const state = useView(ctx, 'presetSource', 'view', canView)
  const [draft, setDraft] = React.useState<SourceConfig | null>(null),
    // The interval is the only numeric draft, and the official field never rewrites what the user
    // typed, so the text is kept beside the parsed value and decides whether a save is allowed.
    [intervalText, setIntervalText] = React.useState(''),
    [confirmation, setConfirmation] = React.useState(false)
  React.useEffect(() => {
    if (state.view && !draft) {
      setDraft(clone(state.view.config))
      setIntervalText(String(state.view.config.checkIntervalMinutes))
    }
  }, [state.view])
  React.useEffect(() => {
    if (sourceRevision) state.refresh()
  }, [sourceRevision])
  React.useEffect(() => {
    if (!(syncing || state.busy === 'sync' || state.view?.status.operation)) return
    const timer = setInterval(() => state.refresh(), 1000)
    return () => clearInterval(timer)
  }, [syncing, state.busy, Boolean(state.view?.status.operation)])
  if (!canView) return h('p', null, t('readOnly'))
  if (!draft || !state.view) return h('div', null, h('p', null, t('loading')), h(Feedback, { state, t }))
  const view = state.view,
    operation = Boolean(view.status.operation) || state.busy === 'sync' || syncing,
    disabled = !canSave || Boolean(state.busy) || operation
  const changed = !equal(draft, view.config)
  const repositoryMissing = !draft.repository.trim()
  const update = <K extends keyof SourceConfig>(key: K, value: SourceConfig[K]) => {
    setDraft((current) => (current ? { ...current, [key]: value } : null))
    setConfirmation(false)
  }
  const validInterval = (text: string): boolean => {
    const minutes = Number(text.trim())
    return text.trim() !== '' && Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440
  }
  // The official value field reports what the user typed and whether saving would leave an entry;
  // here "overridden" means the draft differs from the source the profile currently stores.
  const textField = (
    key: 'repository' | 'branch' | 'cacheRoot' | 'manifestPath' | 'presetManifestPath',
    label: LocaleKey,
  ) =>
    h(SettingsValueField, {
      id: `preset-source-${key}`,
      label: t(label),
      text: draft[key],
      overridden: draft[key] !== view.config[key],
      overriddenLabel: t('fieldChanged'),
      resetLabel: t('fieldReset'),
      onReset: () => update(key, view.config[key]),
      invalid: key === 'repository' && repositoryMissing,
      invalidLabel: key === 'repository' ? t('repositoryRequired') : '',
      disabled,
      onEdit: (text: string) => update(key, text),
    })
  const intervalField = () =>
    h(SettingsValueField, {
      id: 'preset-source-checkIntervalMinutes',
      label: t('interval'),
      text: intervalText,
      numeric: true,
      invalid: !validInterval(intervalText),
      invalidLabel: t('intervalInvalid'),
      overridden: intervalText !== String(view.config.checkIntervalMinutes),
      overriddenLabel: t('fieldChanged'),
      resetLabel: t('fieldReset'),
      onReset: () => {
        setIntervalText(String(view.config.checkIntervalMinutes))
        update('checkIntervalMinutes', view.config.checkIntervalMinutes)
      },
      disabled,
      onEdit: (text: string) => {
        setIntervalText(text)
        if (validInterval(text)) update('checkIntervalMinutes', Number(text.trim()))
      },
    })
  const timestamp = (value: string | null) => (value ? new Date(value).toLocaleString(locale) : t('never'))
  const status = view.pendingStatus?.state === 'syncing' ? view.pendingStatus : view.status
  const syncError = view.pendingStatus?.error || view.status.error
  const save = () => {
    setConfirmation(false)
    state.run('save', draft, t('saved'), (next) => {
      setDraft(clone(next.config))
      setIntervalText(String(next.config.checkIntervalMinutes))
    })
  }
  return h(
    'div',
    { className: css.section },
    h(SettingsForm, {
      labels: {
        unavailable: t('sourceUnavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('sourceSaveFailed'),
        save: t('save'),
        saving: t('saving'),
      },
      // The frame owns the read-only notice, the save and its busy label; the page supplies the
      // draft it would write. Leaving the page drops the draft, as the frame's contract states.
      state: {
        available: true,
        writable: canSave,
        dirty: changed,
        invalid: repositoryMissing || !validInterval(intervalText),
        saving: state.busy === 'save',
        failed: false,
      },
      onSave: () => setConfirmation(true),
      onDiscard: () => setDraft(null),
      children: h(
        'div',
        { className: css.stack },
        h('p', { className: css.note }, t('sourceScope')),
        h('div', { className: css.source }, textField('repository', 'repository'), textField('branch', 'branch')),
        h(
          'details',
          { className: css.disclosure },
          h(
            'summary',
            null,
            h(IconChevronRightOutlineRegular, { size: 14, className: css.chevron }),
            h('span', null, t('advanced')),
          ),
          h(
            'div',
            { className: css.disclosureBody },
            textField('cacheRoot', 'cacheRoot'),
            textField('presetManifestPath', 'presetManifestPath'),
          ),
        ),
        h(
          'div',
          { className: css.section },
          // The primitive draws only the switch itself, so the row carries the visible name.
          h(
            'div',
            { className: css.switchRow },
            h(Switch, {
              checked: draft.autoSync,
              label: t('autoSync'),
              disabled,
              onChange: (next: boolean) => update('autoSync', next),
            }),
            h('span', null, t('autoSync')),
          ),
          h('p', { className: css.note }, t('autoHint')),
          h('div', { className: css.interval }, intervalField()),
        ),
      ),
    }),
    h(
      'dl',
      { className: css.status },
      h('dt', null, t('effective')),
      h('dd', null, h(SourceSummary, { config: view.effectiveConfig, t })),
      view.pending &&
        h(
          React.Fragment,
          null,
          h('dt', null, t('pending')),
          h(
            'dd',
            null,
            h(SourceSummary, { config: view.config, t }),
            h('p', { className: css.note }, t('pendingHint')),
          ),
        ),
      h('dt', null, t('state')),
      h('dd', null, t(syncing ? 'syncing' : status.state)),
      h('dt', null, t('commit')),
      h('dd', null, view.status.commit || t('never')),
      h('dt', null, t('skills')),
      h('dd', null, String(view.skills.length)),
      h('dt', null, t('lastSuccess')),
      h('dd', null, timestamp(view.status.lastSuccess)),
      h('dt', null, t('lastAttempt')),
      h('dd', null, timestamp(status.lastAttempt)),
      h('dt', null, t('nextCheck')),
      h('dd', null, timestamp(view.status.nextCheck)),
    ),
    syncError && h('p', { className: css.error, role: 'alert' }, syncError.message),
    confirmation &&
      // The confirmation is a dialog like every other confirmation on this page: an inline block
      // below the status card sat under the fold, so the save looked like a dead button.
      h(
        Modal,
        {
          open: true,
          onClose: () => setConfirmation(false),
          title: t('sourceConfirm'),
          closeLabel: t('close'),
          className: css.confirmModal,
          footer: [
            h(Button, { key: 'back', disabled, onClick: () => setConfirmation(false) }, t('back')),
            h(
              Button,
              { key: 'confirm', variant: 'primary', ...{ 'data-modal-autofocus': true }, disabled, onClick: save },
              t('confirm'),
            ),
          ],
        },
        h(
          'div',
          { className: css.dialogBody },
          h(SourceSummary, { config: draft, t }),
          h('p', { className: css.note }, t('confirmHint')),
        ),
      ),
    h(
      'div',
      { className: `${css.actions} ${css.sourceActions}` },
      // The form frame owns the save; these are the source operations that are not a document write.
      h(
        Button,
        {
          variant: 'outline',
          disabled: !canSync || !view.config.repository || Boolean(state.busy) || operation || changed,
          onClick: () => state.run('sync', {}, t('synchronized'), () => onSourceChanged()),
        },
        t('sync'),
      ),
      h(Button, { disabled: !canView, onClick: () => state.refresh() }, t('refresh')),
      operation &&
        h(
          Button,
          {
            disabled: !canCancel || state.busy === 'cancel',
            onClick: () => state.run('cancel', undefined, t('cancelled')),
          },
          t('cancel'),
        ),
      changed && h('span', { className: css.note }, t('dirty')),
    ),
    h(Feedback, { state, t }),
  )
}
function Settings(props: Props) {
  const [t] = useLocale(props.ctx),
    [tab, setTab] = React.useState<'presets' | 'source'>('presets')
  const [sourceRevision, setSourceRevision] = React.useState(0)
  const id = React.useId()
  const canView = props.useRemoteAccess('presetSource/view'),
    canSync = props.useRemoteAccess('presetSource/sync')
  // A profile that has never synchronized has nothing to list, and nothing else triggers a read
  // before a preset is in use. Opening the page therefore syncs once, so the presets it is meant to
  // manage can appear. The saved switch still owns automatic repository reads, and a source that
  // was saved but not yet verified stays manual.
  const discovery = useView(props.ctx, 'presetSource', 'view', canView)
  const discovered = React.useRef(false)
  React.useEffect(() => {
    const view = discovery.view
    if (discovered.current || !view || !canSync) return
    if (!view.config.repository || !view.config.autoSync || view.pending) return
    if (view.status.state !== 'unavailable' || view.status.operation) return
    discovered.current = true
    void discovery.run('sync', {}, t('synchronized'), () => setSourceRevision((current) => current + 1))
  }, [discovery.view, canSync])
  const syncing = discovery.busy === 'sync' || Boolean(discovery.view?.status.operation)
  const discoveryError = discovery.view?.status.error?.message ?? (discovery.error || undefined)
  return h(
    'section',
    { className: css.manager, 'aria-label': t('tab') },
    // The shared control owns the tablist roles, ids, geometry and arrow-key walking.
    h(SegmentedControl<'presets' | 'source'>, {
      id,
      value: tab,
      label: t('tab'),
      options: [
        { value: 'presets', label: t('presetsTab') },
        { value: 'source', label: t('sourceTab') },
      ],
      onChange: setTab,
    }),
    h(
      'div',
      { role: 'tabpanel', id: `${id}-presets-panel`, 'aria-labelledby': `${id}-presets`, hidden: tab !== 'presets' },
      h(Presets, {
        ...props,
        sourceRevision,
        syncing,
        ...(discoveryError === undefined ? {} : { syncError: discoveryError }),
      }),
    ),
    h(
      'div',
      { role: 'tabpanel', id: `${id}-source-panel`, 'aria-labelledby': `${id}-source`, hidden: tab !== 'source' },
      h(SkillSource, {
        ...props,
        sourceRevision,
        syncing,
        onSourceChanged: () => setSourceRevision((current) => current + 1),
      }),
    ),
  )
}
function Icon({ size = 18 }: { size?: number }) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      'aria-hidden': true,
    },
    h('path', { d: 'M7 6h10M7 18h10M6 7v10M18 7v10M8 8l8 8M16 8l-8 8' }),
    ...[
      [6, 6],
      [18, 6],
      [6, 18],
      [18, 18],
    ].map(([cx, cy]) => h('circle', { key: `${cx}-${cy}`, cx, cy, r: 2.5 })),
  )
}
export const inject = ['slots', 'remote', 'locale']
export async function apply(ctx: Context) {
  const unmount = await ctx.remote.$mount({ package: PACKAGE, descriptors })
  const ui = ctx.inject(['remote.presetSource', 'remote.presetManager', 'slots', 'locale'], (child) => {
    child.effect(() => child.locale.register(NS, dicts))
    child.slots.inject('settings.section', () =>
      child.slots.register(
        {
          name: 'settings.section',
          id: 'preset-manager',
          order: 45,
          label: () => child.locale.bind(NS)('tab'),
          locale: NS,
          inject: () => ({ ctx: child }),
        },
        Settings,
      ),
    )
    child.slots.inject('settings.section.icon', () =>
      child.slots.register({ name: 'settings.section.icon', id: 'preset-manager' }, Icon),
    )
  })
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmount()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmount()
  }
}

export { Settings, Presets, SkillSource, Definition, descriptor, descriptors, dicts, useView }
