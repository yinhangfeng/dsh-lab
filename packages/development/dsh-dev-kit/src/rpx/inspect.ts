/**
 * 从 RPX 的状态目录读出「已登记的服务」与「面板地址」。
 *
 * 这里刻意不调用 `rpx` CLI：`sites --json` 会在版本不匹配且 daemon 空闲时
 * 自动升级/重启，`daemon:status` 又要求可执行文件存在。只读磁盘文件没有
 * 这些副作用，也不要求用户装 CLI。代价是看不到实时运行态——所以这一层
 * 只说「已登记」，不说「运行中」。
 */
import { constants } from 'node:fs'
import { lstat, open, opendir, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { isAbsolute, join, normalize as normalizePath, parse as parsePath, relative, sep } from 'node:path'
import {
  RPX_LIMITS,
  RPX_PERSISTENCE_MODES,
  RPX_SERVICE_KINDS,
  type RpxIssue,
  type RpxPersistence,
  type RpxService,
  type RpxServiceKind,
} from './types.js'

/** 磁盘上的一条持久定义，已裁掉命令与凭据。 */
export interface RpxRecord {
  uid: string
  id: string | null
  to: string | null
  url: string | null
  cwd: string | null
  /** 只有白名单值才保留；缺失表示「不知道」，不推断可启停或默认持久化。 */
  kind?: RpxServiceKind
  persistence?: RpxPersistence
}

export interface RpxState {
  /** 状态目录本身是否存在；不存在是「没装/没用过 rpx」，不是错误。 */
  present: boolean
  records: RpxRecord[]
  panelUrl: string | null
  issues?: RpxIssue[]
}

/** 校验路径输入并统一分隔符/尾斜杠；不访问文件系统。 */
export function rpxPath(value: unknown): string | undefined {
  // eslint-disable-next-line no-control-regex -- reject unsafe filesystem path input intentionally
  if (typeof value !== 'string' || value.length > RPX_LIMITS.pathCharacters || /[\x00-\x1f\x7f-\x9f]/.test(value))
    return undefined
  if (!isAbsolute(value)) return undefined
  const path = normalizePath(value)
  return path.length > parsePath(path).root.length && path.endsWith(sep) ? path.slice(0, -1) : path
}

const WINDOWS = process.platform === 'win32'

function normalize(value: string): string {
  return WINDOWS ? value.toLowerCase() : value
}

/** `path` 等于 `root` 或位于其内部。分隔符与大小写按平台处理。 */
export function isInside(path: string, root: string): boolean {
  const targetPath = rpxPath(path),
    basePath = rpxPath(root)
  if (targetPath === undefined || basePath === undefined) return false
  const target = normalize(targetPath),
    base = normalize(basePath)
  if (target === base) return true
  const rel = relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * 从 listen 字段推出可打开的地址。
 *
 * `auto` 这类未解析的占位符不算地址；`0.0.0.0` 与 `::` 也不是能直接点开的
 * 目标，宁可返回 null 让界面显示「地址未知」，也不给一个打不开的链接。
 */
export function rpxUrl(raw: unknown): string | null {
  // URL 会悄悄清除部分控制字、接受反斜杠和凭据；必须先检查原始输入。
  // eslint-disable-next-line no-control-regex -- external URL boundary
  if (typeof raw !== 'string' || raw.length > RPX_LIMITS.pathCharacters || /[\x00-\x1f\x7f-\x9f\\]/.test(raw))
    return null
  if (raw !== raw.trim() || !/^https?:\/\//i.test(raw)) return null
  try {
    const url = new URL(raw)
    const authority = raw.slice(raw.indexOf('://') + 3).split(/[/?#]/, 1)[0]!
    if (authority === '' || authority.includes('@') || url.username !== '' || url.password !== '') return null
    if (url.hostname === '' || url.hostname.includes('*') || url.hostname === '0.0.0.0' || url.hostname === '[::]')
      return null
    if (url.port !== '' && (!Number.isInteger(Number(url.port)) || Number(url.port) < 1 || Number(url.port) > 65535))
      return null
    return raw
  } catch {
    return null
  }
}

/** to/listen 只能提供 authority，不能把路径、凭据或 query 当成主机名。 */
function authorityUrl(protocol: 'http' | 'https', authority: string): string | null {
  const raw = `${protocol}://${authority}`
  if (/[/?#]/.test(authority) || rpxUrl(raw) === null) return null
  return raw
}

function listenUrl(listen: unknown): string | null {
  if (typeof listen !== 'object' || listen === null || Array.isArray(listen)) return null
  const value = listen as { protocol?: unknown; resolvedAddress?: unknown; resolvedPort?: unknown }
  const address = typeof value.resolvedAddress === 'string' ? value.resolvedAddress : ''
  const port = value.resolvedPort
  if (
    address === '' ||
    address === 'auto' ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return null
  if (value.protocol !== undefined && value.protocol !== 'http' && value.protocol !== 'https') return null
  const protocol = value.protocol === 'http' ? 'http' : 'https'
  // 裸 IPv6 listener 必须补 bracket；拒绝包含端口的 resolvedAddress。
  const host = isIP(address) === 6 ? `[${address}]` : address
  if (host.startsWith('[') ? !host.endsWith(']') : host.includes(':')) return null
  return authorityUrl(protocol, `${host}:${port}`)
}

function displayText(raw: unknown): string | null {
  // eslint-disable-next-line no-control-regex -- bounded untrusted display metadata
  return typeof raw === 'string' &&
    raw !== '' &&
    raw.length <= RPX_LIMITS.pathCharacters &&
    // eslint-disable-next-line no-control-regex -- unsafe display metadata is not exposed to the browser.
    !/[\x00-\x1f\x7f-\x9f]/.test(raw)
    ? raw
    : null
}

/** 白名单枚举：非法值按「未知」丢弃，不猜测、也不因此丢掉整条记录。 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined
}

/** 磁盘和 injected 摘要采用同一 cwd 边界：缺失/null 可合法，明确畸形不可降级为缺失。 */
export function normalizeRpxRecord(raw: unknown): RpxRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Partial<Record<keyof RpxRecord, unknown>>
  if (typeof value.uid !== 'string' || !/^[a-f0-9]{16,64}$/i.test(value.uid)) return undefined
  const cwd = value.cwd === undefined || value.cwd === null ? null : rpxPath(value.cwd)
  if (cwd === undefined) return undefined
  const to = displayText(value.to)
  const url =
    value.to === undefined ||
    value.to === null ||
    value.to === '' ||
    (to !== null && authorityUrl('https', to) !== null)
      ? rpxUrl(value.url)
      : null
  const kind = oneOf(value.kind, RPX_SERVICE_KINDS)
  const persistence = oneOf(value.persistence, RPX_PERSISTENCE_MODES)
  // 畸形 to 中的 userinfo 既不能点开，也不能作为展示元数据泄露。
  return {
    uid: value.uid,
    id: displayText(value.id),
    to: to?.includes('@') ? null : to,
    url,
    cwd,
    ...(kind === undefined ? {} : { kind }),
    ...(persistence === undefined ? {} : { persistence }),
  }
}

/** 一条记录 → 展示用服务；kind/persistence 只在已知时出现，两处摘要共用同一形状。 */
export function rpxService(record: RpxRecord, cwd: string): RpxService {
  return {
    uid: record.uid,
    id: record.id,
    to: record.to,
    url: record.url,
    cwd,
    ...(record.kind === undefined ? {} : { kind: record.kind }),
    ...(record.persistence === undefined ? {} : { persistence: record.persistence }),
  }
}

/** 一条 registry 记录 → 展示用摘要；无法识别 uid 时返回 undefined 而不是猜。 */
export function parseRegistryRecord(raw: unknown): RpxRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as {
    uid?: unknown
    id?: unknown
    to?: unknown
    cwd?: unknown
    listen?: unknown
    kind?: unknown
    persistence?: unknown
  }
  const to = displayText(record.to)
  return normalizeRpxRecord({
    uid: record.uid,
    id: record.id,
    to,
    // 有主机名就用主机名；非法目标不能降级到另一个可点击 listener。
    url:
      record.to === undefined || record.to === null || record.to === ''
        ? listenUrl(record.listen)
        : to === null
          ? null
          : authorityUrl('https', to),
    cwd: record.cwd,
    kind: record.kind,
    persistence: record.persistence,
  })
}

/** dashboard.json 里的管理面板地址；取第一个可用项。 */
export function parseDashboardPanel(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return null
  const management = (raw as { management?: unknown }).management
  if (typeof management !== 'object' || management === null) return null
  const urls = (management as { urls?: unknown }).urls
  if (!Array.isArray(urls)) return null
  for (const raw of urls.slice(0, RPX_LIMITS.registryEntries)) {
    const url = rpxUrl(raw)
    if (url !== null) return url
  }
  return null
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

async function readJson(path: string): Promise<unknown> {
  // 不跟随最终文件 symlink，不读取 FIFO；stat 后文件增长也不能突破字节预算。
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > RPX_LIMITS.registryBytes) throw new Error('Invalid RPX file')
    // Small registrations need only their observed size plus an EOF sentinel, not
    // the entire per-file budget. If the file grows after stat, expand geometrically
    // but still read at most the budget plus one byte; never parse a truncated prefix.
    let bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length <= RPX_LIMITS.registryBytes) {
      if (length === bytes.length) {
        const expanded = Buffer.alloc(Math.min(RPX_LIMITS.registryBytes + 1, bytes.length * 2))
        bytes.copy(expanded, 0, 0, length)
        bytes = expanded
      }
      const result = await handle.read(bytes, length, bytes.length - length, length)
      if (result.bytesRead === 0) break
      length += result.bytesRead
    }
    if (length > RPX_LIMITS.registryBytes) throw new Error('RPX file exceeds budget')
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } finally {
    await handle.close()
  }
}

/** 只读状态目录；缺失与 I/O 失败不同，失败交路由报告 503。 */
export async function readRpxState(stateDirectory: string): Promise<RpxState> {
  const path = rpxPath(stateDirectory)
  if (path === undefined) throw new Error('Invalid RPX state directory')
  stateDirectory = path
  const info = await stat(stateDirectory).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw new Error('RPX state is unavailable')
  })
  if (info === undefined) return { present: false, records: [], panelUrl: null }
  if (!info.isDirectory()) throw new Error('RPX state is not a directory')

  const issues = new Set<RpxIssue>()
  let panelUrl: string | null = null
  try {
    panelUrl = parseDashboardPanel(await readJson(join(stateDirectory, 'dashboard.json')))
    if (panelUrl === null) issues.add('dashboard-invalid')
  } catch (error) {
    if (!missing(error)) issues.add('dashboard-invalid')
  }

  const registryDir = join(stateDirectory, 'registry.d')
  const registryInfo = await lstat(registryDir).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw new Error('RPX registry is unavailable')
  })
  if (registryInfo === undefined)
    return { present: true, records: [], panelUrl, ...(issues.size ? { issues: [...issues] } : {}) }
  if (!registryInfo.isDirectory()) throw new Error('RPX registry is not a directory')

  // 总扫描项预算包括非 JSON、坏文件和重复项，不以成功记录数作为停止条件。
  const files: string[] = []
  const directory = await opendir(registryDir)
  let scanned = 0
  for await (const entry of directory) {
    if (scanned++ >= RPX_LIMITS.registryEntries) {
      issues.add('registry-limit')
      break
    }
    if (!entry.name.endsWith('.json')) continue
    if (!entry.isFile()) {
      issues.add('registry-entry-invalid')
      continue
    }
    files.push(entry.name)
  }

  const records: RpxRecord[] = [],
    seen = new Set<string>()
  for (const name of files.sort()) {
    try {
      const record = parseRegistryRecord(await readJson(join(registryDir, name)))
      if (record === undefined) issues.add('registry-entry-invalid')
      else if (!seen.has(record.uid)) {
        seen.add(record.uid)
        records.push(record)
      }
    } catch {
      issues.add('registry-entry-invalid')
    }
  }
  return { present: true, records, panelUrl, ...(issues.size ? { issues: [...issues] } : {}) }
}

/** 一个 checkout 内登记的服务，按 uid 去重并截断。 */
export function servicesFor(checkout: string, records: readonly RpxRecord[]): RpxService[] {
  const seen = new Set<string>()
  const services: RpxService[] = []
  for (const raw of records.slice(0, RPX_LIMITS.registryEntries)) {
    const record = normalizeRpxRecord(raw)
    if (record === undefined || record.cwd === null || !isInside(record.cwd, checkout)) continue
    if (seen.has(record.uid)) continue
    seen.add(record.uid)
    services.push(rpxService(record, record.cwd))
    if (services.length >= RPX_LIMITS.servicesPerDirectory) break
  }
  return services
}
