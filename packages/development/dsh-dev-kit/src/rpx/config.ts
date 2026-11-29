import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

/**
 * RPX 集成的最小配置：开关 + 只读的状态目录。
 *
 * DevKit 只读登记文件与配置候选路径；配置解析、运行态和启停属于嵌入的 rpx
 * 页面，因此这里没有可执行文件或任何会执行项目代码的选项。
 */
export interface RpxConfig {
  /** 关闭后不注册路由，客户端也不再请求。 */
  enabled: boolean
  /** rpx 状态目录；空表示 `~/.stacks/rpx`。只读，不写入。 */
  stateDirectory: string
}

export const RpxConfigSchema: z<Partial<RpxConfig>, RpxConfig> = z.object({
  enabled: z.boolean().default(true),
  // The supported Host uses POSIX absolute paths. Match the browser validator without
  // importing this Node-only config module into the client bundle.
  stateDirectory: z
    .string()
    .max(4096)
    // eslint-disable-next-line no-control-regex -- state paths must reject controls, including trailing newlines.
    .pattern(/^(?![\s\S]*[\x00-\x1f\x7f-\x9f])(?:\/[\s\S]*)?$/)
    .default(''),
})

/** 稳定原因码；客户端负责文案。 */
export type RpxConfigNote =
  | 'config-invalid'
  | 'enabled-invalid'
  | 'state-directory-invalid'
  | 'state-directory-not-absolute'
  | 'state-directory-control-characters'
  | 'state-directory-too-long'

export interface NormalizedRpxConfig {
  enabled: boolean
  /** 绝对路径；只有合法空值才默认 `~/.stacks/rpx`。非法配置为空且禁用。 */
  stateDirectory: string
  notes: RpxConfigNote[]
}

/**
 * 把配置行归一化成 Host 真正使用的值。
 *
 * 非法非空目录绝不能回退到全局状态目录：那可能误读另一个 profile 的登记。
 * 不 trim 路径；空白不是默认值，合法路径内的空格是用户数据。
 */
export function normalizeRpxConfig(config: unknown): NormalizedRpxConfig {
  const notes: RpxConfigNote[] = []
  if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config)))
    return { enabled: false, stateDirectory: '', notes: ['config-invalid'] }
  const source = config as Partial<RpxConfig> | undefined
  if (source?.enabled !== undefined && typeof source.enabled !== 'boolean') notes.push('enabled-invalid')
  const raw = source?.stateDirectory
  if (raw !== undefined && typeof raw !== 'string') notes.push('state-directory-invalid')
  if (typeof raw === 'string' && raw !== '') {
    if (!isAbsolute(raw)) notes.push('state-directory-not-absolute')
    // eslint-disable-next-line no-control-regex -- unsafe paths must fail closed.
    if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) notes.push('state-directory-control-characters')
    if (raw.length > 4096) notes.push('state-directory-too-long')
  }
  if (notes.length > 0) return { enabled: false, stateDirectory: '', notes }
  return {
    enabled: source?.enabled !== false,
    stateDirectory: raw || join(homedir(), '.stacks', 'rpx'),
    notes,
  }
}
