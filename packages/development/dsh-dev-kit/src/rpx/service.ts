/**
 * 把「本 Session 用过的 checkout」与「RPX 状态目录里的登记」合成一份只读摘要。
 *
 * 只有同时满足「与 RPX 有关」的目录才进入结果：要么目录里有 rpx 配置文件
 * （`rpx.config.yaml`/`.yml`，或旧版 `rpx.config.ts`），要么该目录下确实登记过服务。
 * 其余目录与这个模块无关，不该出现在返回值里。
 */
import { posix, win32 } from 'node:path'
import { normalizeRpxConfig, type NormalizedRpxConfig, type RpxConfig } from './config.js'
import { isInside, normalizeRpxRecord, readRpxState, rpxPath, rpxService, rpxUrl, type RpxState } from './inspect.js'
import {
  RPX_ISSUES,
  RPX_LIMITS,
  RPX_SCHEMA_VERSION,
  type RpxDirectory,
  type RpxIssue,
  type RpxSummary,
} from './types.js'

export interface RpxSessionScope {
  roots: string[]
  workspaceRoot: string | null
}

export interface RpxSummaryDeps {
  /** 每次都读实时配置：设置是 volatile 的，保存后应立刻生效。 */
  getConfig: () => NormalizedRpxConfig
  /** 当前 Session 快照的 present checkout 与权威 workspace；调用方不能传任意路径。 */
  readCheckouts: (sessionId: string) => Promise<RpxSessionScope>
  /** canonical 且确实存在的目录；只读 resolve/stat，不扫描目录。失败必须抛出。 */
  canonicalDirectory: (path: string) => Promise<string>
  /** 目录里按发现顺序找到的 rpx 配置文件；只判断存在，不读取内容。 */
  findConfig: (path: string) => Promise<RpxConfigFile | null>
  /** 测试缝：替换状态目录读取。 */
  readState?: (stateDirectory: string) => Promise<RpxState>
}

/**
 * rpx 的项目配置候选，按 rpx 的发现顺序排列：`rpx.config.yaml` 优先，其次
 * `rpx.config.yml`，旧版 `rpx.config.ts` 仍被支持。
 */
export const RPX_CONFIG_FILES = ['rpx.config.yaml', 'rpx.config.yml', 'rpx.config.ts'] as const
export type RpxConfigFile = (typeof RPX_CONFIG_FILES)[number]
/** 目录里没有配置文件时给 iframe 的固定候选，对应 rpx 的 registry-only 视图。 */
export const DEFAULT_RPX_CONFIG_FILE: RpxConfigFile = 'rpx.config.yaml'

export type RpxSummaryReader = (sessionId: string) => Promise<RpxSummary>

/** 一个已认可的 Session 根：lexical 输入与它的 canonical 结果都要留着。 */
export interface RpxAdmittedRoot {
  path: string
  canonical: string
}

/**
 * 最具体的已认可根：`path` 落在它的 lexical 或 canonical 边界内。
 *
 * 嵌套 checkout 必须挂到自己身上，不能被父仓库抢先认领。
 */
export function mostSpecificRoot(path: string, roots: readonly RpxAdmittedRoot[]): RpxAdmittedRoot | undefined {
  return roots
    .map((root) => ({
      root,
      specificity: Math.max(
        isInside(path, root.path) ? root.path.length : -1,
        isInside(path, root.canonical) ? root.canonical.length : -1,
      ),
    }))
    .filter((match) => match.specificity >= 0)
    .sort((a, b) => b.specificity - a.specificity)[0]?.root
}

/**
 * 登记 cwd 的归属判定。
 *
 * lexical 侧决定「这段路径属于哪个 checkout」，canonical 侧决定「解析后到底落在
 * 哪个 checkout」。两侧必须指向同一个根：否则一个符号链接就能把某个嵌套仓库的
 * cwd 挪到父仓库里执行。只读摘要和启停前的复核共用这一条规则，避免两处漂移。
 */
export function admitRecordedCwd(
  path: string,
  canonical: string,
  roots: readonly RpxAdmittedRoot[],
): RpxAdmittedRoot | undefined {
  const owner = mostSpecificRoot(path, roots)
  if (owner === undefined) return undefined
  const canonicalOwner = roots
    .filter((root) => isInside(canonical, root.canonical))
    .sort((a, b) => b.canonical.length - a.canonical.length)[0]
  if (canonicalOwner?.canonical !== owner.canonical) return undefined
  return isInside(canonical, owner.canonical) ? owner : undefined
}

/** 开关关闭时的固定应答：不读磁盘、不碰 Session。 */
export function disabledSummary(): RpxSummary {
  return { schemaVersion: RPX_SCHEMA_VERSION, state: 'disabled', panelUrl: null, directories: [] }
}

export function createRpxSummaryReader(deps: RpxSummaryDeps): RpxSummaryReader {
  const readState = deps.readState ?? readRpxState
  return async (sessionId) => {
    const config = deps.getConfig()
    if (config?.enabled === false) return disabledSummary()
    if (config?.enabled !== true || !Array.isArray(config.notes) || config.notes.length !== 0)
      throw new Error('Invalid RPX configuration')
    const stateDirectory = rpxPath(config.stateDirectory)
    if (stateDirectory === undefined) throw new Error('Invalid RPX state directory')

    const scope = await deps.readCheckouts(sessionId)
    if (
      !scope ||
      !Array.isArray(scope.roots) ||
      (scope.workspaceRoot !== null && rpxPath(scope.workspaceRoot) === undefined)
    )
      throw new Error('Invalid RPX session scope')
    // 不能先截断 root 再归属：被截掉的 nested checkout 会被错误挂到父仓库。
    if (scope.roots.length > RPX_LIMITS.rootInputs) throw new Error('RPX root input exceeds budget')
    const paths = new Set<string>()
    for (const raw of [...scope.roots, ...(scope.workspaceRoot === null ? [] : [scope.workspaceRoot])]) {
      const path = rpxPath(raw)
      if (path === undefined) throw new Error('Invalid RPX session root')
      paths.add(path)
    }
    if (paths.size > RPX_LIMITS.sessionRoots) throw new Error('RPX session roots exceed budget')

    /*
     * 一个已经消失的 checkout（Agent 工作树、临时目录）不能让整份摘要失败：那样
     * 用户在其余目录里就完全看不到 RPX 标记了。保留可解析的根，并把无法解析的
     * 路径记为 blocked——落在 blocked 之内的登记一律跳过，所以归属只会变窄，
     * 不会因为少了一个更具体的根而被父仓库错误认领。
     */
    const roots: Array<{ path: string; canonical: string }> = []
    const canonicalChecks = new Map<string, string>()
    const blocked: string[] = []
    const issues = new Set<RpxIssue>()
    for (const path of paths) {
      let canonical: string | undefined
      try {
        canonical = rpxPath(await deps.canonicalDirectory(path))
      } catch {
        canonical = undefined
      }
      if (canonical === undefined) {
        blocked.push(path)
        issues.add('cwd-unavailable')
        continue
      }
      canonicalChecks.set(path, canonical)
      roots.push({ path, canonical })
    }
    const workspacePath = rpxPath(scope.workspaceRoot)
    const workspace = roots.find((root) => root.path === workspacePath)
    const state = await readState(stateDirectory)
    // 测试缝/注入数据也属于边界：未知 envelope 或原因码不得作为 ready 发上 wire。
    if (!state || typeof state.present !== 'boolean' || !Array.isArray(state.records))
      throw new Error('Invalid RPX state')
    if (!state.present && (state.records.length !== 0 || state.panelUrl !== null)) throw new Error('Invalid RPX state')
    if (
      state.issues !== undefined &&
      (!Array.isArray(state.issues) || state.issues.length > RPX_LIMITS.registryEntries)
    )
      throw new Error('Invalid RPX state issues')
    for (const issue of state.issues ?? []) {
      if (!RPX_ISSUES.includes(issue)) throw new Error('Invalid RPX state issue')
      issues.add(issue)
    }
    const panelUrl = rpxUrl(state.panelUrl)
    if (state.panelUrl !== null && panelUrl === null) issues.add('dashboard-invalid')
    const byPath = new Map<string, RpxDirectory>()
    const configChecks = new Map<string, RpxConfigFile | null>()
    const configFailures = new Set<string>()
    const findConfig = async (path: string): Promise<RpxConfigFile | null> => {
      if (configChecks.has(path)) return configChecks.get(path)!
      let file: RpxConfigFile | null = null
      try {
        const result = await deps.findConfig(path)
        if (result !== null && !(RPX_CONFIG_FILES as readonly unknown[]).includes(result))
          throw new Error('Invalid RPX config presence')
        file = result
      } catch {
        configFailures.add(path)
        issues.add('config-unavailable')
      }
      configChecks.set(path, file)
      return file
    }
    const put = (path: string, file: RpxConfigFile | null, checkoutRoot: string | null): RpxDirectory | undefined => {
      const existing = byPath.get(path)
      if (existing) return existing
      if (byPath.size >= RPX_LIMITS.directories) {
        issues.add('directory-limit')
        return undefined
      }
      const configPath = configFailures.has(path)
        ? null
        : (path.startsWith('/') ? posix : win32).join(path, file ?? DEFAULT_RPX_CONFIG_FILE)
      const entry: RpxDirectory = {
        path,
        hasConfig: file !== null,
        configPath,
        attribution: 'cwd',
        checkoutRoot,
        services: [],
      }
      byPath.set(path, entry)
      return entry
    }

    // 只检查认可根以及登记 cwd；不沿任意父目录寻找/执行 rpx 配置。
    for (const root of roots) {
      const file = await findConfig(root.canonical)
      if (file !== null) put(root.canonical, file, root.canonical === workspace?.canonical ? null : root.canonical)
    }
    const candidates = new Map<string, { cwd: string; owner: (typeof roots)[number] } | null>()
    const seen = new Set<string>()
    if (state.records.length > RPX_LIMITS.registryEntries) issues.add('records-limit')
    for (const raw of state.records.slice(0, RPX_LIMITS.registryEntries)) {
      const record = normalizeRpxRecord(raw)
      if (record === undefined) {
        issues.add('registry-entry-invalid')
        continue
      }
      if (seen.has(record.uid)) continue
      // 合法的 legacy/static 定义可能没有 cwd；不报错，也不能挂到任意配置根。
      const path = record.cwd
      if (path === null) continue
      // 消失的根不可被父仓库认领：其登记整体跳过。
      if (blocked.some((root) => isInside(path, root))) {
        issues.add('cwd-unavailable')
        continue
      }
      // 只接受已认可 lexical/canonical 根的字符串范围；不 resolve 全局 registry 的未知 alias。
      // root 已经完成 public FS resolve/stat：canonical 字符串也可预准入，但不能取消后续双 fence。
      const owner = mostSpecificRoot(path, roots)
      if (owner === undefined) continue
      if (!candidates.has(path)) {
        if (candidates.size >= RPX_LIMITS.candidateDirectories) {
          issues.add('candidate-limit')
          continue
        }
        candidates.set(path, null)
        try {
          const cwd = canonicalChecks.get(path) ?? rpxPath(await deps.canonicalDirectory(path))
          if (cwd === undefined) throw new Error('Invalid RPX cwd')
          canonicalChecks.set(path, cwd)
          if (admitRecordedCwd(path, cwd, roots) === undefined) {
            issues.add('cwd-outside-scope')
            continue
          }
          candidates.set(path, { cwd, owner })
        } catch {
          issues.add('cwd-unavailable')
        }
      }
      const candidate = candidates.get(path)
      if (!candidate) continue
      const { cwd } = candidate
      const checkoutRoot = owner.canonical === workspace?.canonical ? null : owner.canonical
      const configFile = await findConfig(cwd)
      // workspace 不是项目：缺少更具体 checkout 时始终保留真实服务 cwd。
      const target = configFile !== null || checkoutRoot === null ? cwd : checkoutRoot
      const directory = put(target, await findConfig(target), checkoutRoot)
      if (!directory) continue
      if (directory.services.length >= RPX_LIMITS.servicesPerDirectory) {
        issues.add('services-limit')
        continue
      }
      seen.add(record.uid)
      directory.services.push(rpxService(record, cwd))
    }
    const directories = [...byPath.values()]
    const partial = issues.size ? { partial: true as const, issues: [...issues] } : {}
    if (!state.present)
      return {
        schemaVersion: RPX_SCHEMA_VERSION,
        state: 'unavailable',
        reason: 'state-dir-missing',
        panelUrl: null,
        directories,
        ...partial,
      }
    return {
      schemaVersion: RPX_SCHEMA_VERSION,
      state: 'ready',
      ...(state.records.length === 0 && issues.size === 0 ? { reason: 'no-entries' as const } : {}),
      panelUrl,
      directories,
      ...partial,
    }
  }
}

/** 便捷入口：从插件配置行构造 reader 所需的实时配置读取器。 */
export function rpxConfigReader(source: RpxConfig | undefined | { get?: () => RpxConfig | undefined }) {
  return (): NormalizedRpxConfig => {
    const reference = source as { get?: unknown } | undefined
    const value =
      typeof reference?.get === 'function'
        ? (source as { get: () => RpxConfig | undefined }).get()
        : (source as RpxConfig | undefined)
    return normalizeRpxConfig(value)
  }
}
