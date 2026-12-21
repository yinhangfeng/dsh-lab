# DevKit 开发约定

适用于本包；仓库边界和门禁继承[根指南](../../../AGENTS.md)。功能行为与配置读[README](README.md)，UI 实现遵循[插件约定](../../../docs/plugin-development.md)。

## 统一设置

- 新增功能需要用户配置时，将控件加入现有 **DevKit** 设置页的对应分组；新功能没有合适分组时，在该页内新增分组。统一入口由 `settings.section` 的 `dev-kit` 注册持有，不为单项功能另建一级设置入口。
- **每个功能模块一个分组、一个开关。** 开关放在分组首位，模块自己的选项在其后并在关闭时置灰；同一模块的次要设置用组内子块，不再另开一级分组。分组默认折叠，开关留在头部（折叠状态下仍能开关模块），只有该模块的选项在展开后出现；含非法草稿的分组自动展开。关闭语义必须写明属于哪一类：只隐藏界面、注销注册（标签页、技能、命令），还是停止后台工作（定时器、PATH 注入）；并保留已打开的终端/标签页与已保存数据。
- **枚举用选择控件。** 有限取值的字段（枚举、布尔集合、时区）渲染为下拉或开关，不接受自由文本；选项列表与校验共用同一份词表，避免两处漂移。只显示当前取值实际会读取的字段，其余隐藏而不是留空输入框。primitives 没有 select 时，用包内本地字段并记录缺失能力与交互测试。
- 设置沿用 Host 的 `dev-kit` ConfigForm、官方控件和插件 locale；数据字段在本包 schema 声明。编辑只提交本次改动的字段，保留其它功能配置与已有默认值，并明确 profile 作用域、校验和生效方式。
- **表单骨架和字段用官方设置原语。** 面板外壳用 `SettingsForm`（不可用／只读提示、保存失败、保存按钮），值字段用 `SettingsValueField`（标签、提示、非法说明、恢复默认）。只有 primitives 确实缺少的控件才本地实现（当前是 `<select>`），并在 README 记录缺失能力；本地的「放弃修改」和「已保存」是官方骨架没有的补充，改动前先确认是否仍需要。
- Host 侧读取 `.volatile()` 字段必须取实时值（引用对象的 `get()`）；直接与 `false` 比较会让保存的开关永远不生效。可逆的 Host 状态（技能注册、PATH/shim）在 `loader/volatile-update` 上重放，使开关无需重启 Host。
- 区分显示设置与资源生命周期：隐藏入口仅改变可见性，已有终端、编辑器和其它任务仍由原所有者管理。只读连接配置不承接凭据或服务启动权限。

**完成条件：**每个新增设置都能从 DevKit 统一入口找到，且其模块有一个能真正关闭该模块的开关；有限取值用选择控件而非自由文本；旧配置仍可读取，字段保存／拒绝／只读及生效行为有回归，必要的实际页面验证按[测试指南](../../../docs/testing.md)完成。安装、重启、提交和发布仍需各自授权。

## 节点网络模块（多设备）

- `network` 配置是 volatile 叶子：`loader/volatile-update` 触发 `reconcile()`；关闭时停止探测定时器、exec 桥和会话切换，只保留工作区共享的所有者路由与已保存数据；重新开启无需重启 Host。
- 服务端分层保持 `config → store / workspace-shares → service → routes → native-exec`；宿主服务（`workspaceRegistry`、`sessionQuery`、`agents`、`execHosts`、`tools`）经 `ctx` 动态获取，缺失时降级为 note/不可用而非抛错。
- 跨节点 Fork **只复制会话日志，不同步工作区文件**；目标侧以 `sourceNode + sourceSession + atSeq` 幂等，导入句柄在目标 `session/disposed` 事件或模块卸载时释放（上限 256 条记录）。
- **未发布阶段不做向后兼容**：不保留旧节点、旧配置或旧存储的兼容分支与迁移垫片；`/health`、`/directory`、hub 目录与客户端响应只接受当前 `schemaVersion`（当前为 `1`）。协议或能力发生不兼容变化时直接提升 `protocolVersion`（当前为 `2`）并拒绝不匹配节点，需同步更新探测、store 读取、客户端解析与测试，不保留旧版本放行路径。
- 节点必须发送完整握手（`protocolVersion`、`pluginVersion`、`capabilities`）：`protocolVersion` 必须严格等于当前版本，`capabilities` 必须包含全部当前必需能力（允许额外能力）；缺失、非法或不匹配统一判为不兼容，保留在线自报身份供界面展示并提示对齐/升级两端版本，但禁止选择、执行、共享建议与 Fork。握手本身用于识别运行版本并拒绝互操作，不得省略或降级。
- 节点在线状态由 `/health` 探测维护：连续 3 次失败清除旧快照；只有 online 且兼容的节点注册 exec-host。`/directory` 或 hub 目录握手不兼容时拒绝采纳该目录并记录 `incompatible-peer` 失败。
- 存储损坏或版本不支持时隔离为 `<key>-corrupt-<timestamp>` 并以空态启动 + 警告日志，不得让损坏记录拖垮整个模块。
- 客户端共享状态在 `src/client/network-store.ts`（`useNetworkSession` + `invalidateNetworkState`），组件不得自行轮询；写操作（保存工作区共享）后主动失效。
- `@deepseek-ai/dsh-exec-host` 是可选 peer 依赖（仅 type 导入，运行时动态解析）；修改桥接接口须与真实 `ExecHostRegistry` 类型对齐。
