/**
 * RPX 只读发现的 wire 契约。配置解析、实时状态和启停由 rpx 页面自己管理。
 * DevKit 只提供已准入目录中的配置路径、管理地址及目录标记所需的登记摘要。
 */
export const RPX_ROUTE = '/dev-kit/api/rpx'
export const RPX_SCHEMA_VERSION = 1

/** 单次发现请求的预算；截断报告 partial，根输入超限失败关闭。 */
export const RPX_LIMITS = Object.freeze({
  directories: 16,
  servicesPerDirectory: 32,
  rootInputs: 4096,
  sessionRoots: 128,
  candidateDirectories: 64,
  registryEntries: 512,
  registryBytes: 256 * 1024,
  pathCharacters: 4096,
})

export const RPX_SERVICE_KINDS = ['static', 'managed', 'ephemeral'] as const
export type RpxServiceKind = (typeof RPX_SERVICE_KINDS)[number]
export const RPX_PERSISTENCE_MODES = ['persistent', 'ephemeral'] as const
export type RpxPersistence = (typeof RPX_PERSISTENCE_MODES)[number]

export interface RpxService {
  uid: string
  id: string | null
  to: string | null
  url: string | null
  cwd?: string
  kind?: RpxServiceKind
  persistence?: RpxPersistence
}

export interface RpxDirectory {
  /** Host 已核对的 canonical checkout/config 目录。 */
  path: string
  /** 只表示配置文件存在，不证明它创建了服务登记。 */
  hasConfig: boolean
  /** 固定配置候选路径；失败探测不把未知路径带给 iframe。 */
  configPath: string | null
  attribution?: 'cwd'
  checkoutRoot?: string | null
  services: RpxService[]
}

export const RPX_ISSUES = [
  'registry-entry-invalid',
  'registry-limit',
  'dashboard-invalid',
  'records-limit',
  'candidate-limit',
  'directory-limit',
  'services-limit',
  'cwd-unavailable',
  'cwd-outside-scope',
  'config-unavailable',
] as const
export type RpxIssue = (typeof RPX_ISSUES)[number]
export type RpxUnavailableReason = 'state-dir-missing' | 'no-entries'

export interface RpxSummary {
  schemaVersion: 1
  state: 'ready' | 'unavailable' | 'disabled'
  reason?: RpxUnavailableReason
  /** rpx 自己发布的管理 URL，不推断 7777 固定可用。 */
  panelUrl: string | null
  directories: RpxDirectory[]
  partial?: true
  issues?: RpxIssue[]
}

export interface RpxError {
  error: 'invalid-request' | 'forbidden' | 'unavailable' | 'disabled'
}
