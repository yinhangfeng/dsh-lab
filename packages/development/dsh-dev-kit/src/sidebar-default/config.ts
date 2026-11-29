import z from '@deepseek-ai/schemastery'

/**
 * 默认侧栏的配置：把右栏的展开与默认页面固定成用户选的样子。
 *
 * 行为全部发生在浏览器端——右栏由 Client 的 `ctx.sidebarRight` 拥有，Host 没有
 * 可执行的判断——所以这里只声明可读、可校验的叶子，供设置表单和插件快照读取。
 * 三个叶子都参与校验：`tab` 是注册表里的 kind，客户端在打开前还会再核对一次，
 * 未注册的 kind 只会退回「保留引导页」，不会写入。
 */
export interface SidebarDefaultConfig {
  /** 模块总开关；关闭后不订阅任何服务，也不读浏览器存储。 */
  enabled: boolean
  /** 会话第一次出现在屏幕上时自动展开右栏。 */
  autoOpen: boolean
  /** 展开右栏时用它取代引导页；空串表示保留引导页。 */
  tab: string
}

/** 一个 kind 名的合理上限；注册表里的 kind 都是包名式的短串。 */
export const SIDEBAR_DEFAULT_TAB_LIMIT = 200

export const SidebarDefaultConfigSchema: z<Partial<SidebarDefaultConfig>, SidebarDefaultConfig> = z.object({
  // 默认关闭：右栏展开会挤窄对话区，这是用户自己的选择，不是升级后的默认。
  enabled: z.boolean().default(false),
  autoOpen: z.boolean().default(true),
  tab: z.string().max(SIDEBAR_DEFAULT_TAB_LIMIT).default(''),
})
