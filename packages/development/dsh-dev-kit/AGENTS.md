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

**完成条件：**每个新增设置都能从 DevKit 统一入口找到，且其模块有一个能真正关闭该模块的开关；有限取值用选择控件而非自由文本；配置字段的保存／拒绝／只读及生效行为有回归，必要的实际页面验证按[测试指南](../../../docs/testing.md)完成。安装、重启、提交和发布仍需各自授权。

## 节点网络模块（多设备）

- 只保留单一 peer 端口：独立 `PeerListener` 监听 `bindHost:port`（默认 `0.0.0.0:39871`），承载 peer API、`/exec` HTTP Upgrade 与 Hub relay；DSH Web 只保留 owner 路由，不再在 Web 上注册 peer 路由，也不存在 `execPort`。`network` 配置是 volatile 叶子：`loader/volatile-update` 触发 `reconcile()`；关闭或切换 token/port/bindHost/hubUrl 时释放旧 listener、relay client/hub、全部 relay 隧道与 pending、exec 子进程和定时器，重新开启无需重启 Host；工作区共享与已保存数据保留。
- 服务端分层保持 `config → store / workspace-shares → service → routes → native-exec`；宿主服务（`workspaceRegistry`、`sessionQuery`、`agents`、`execHosts`、`tools`）经 `ctx` 动态获取，缺失时降级为 note/不可用而非抛错。
- **自动 advertise 与邀请码**：`advertiseUrl` 手动值优先，否则依次取具体 bindHost、朝 Hub 路由源 IP、默认路由源 IP、网卡候选、loopback；诊断必须保留 `advertiseSource/advertiseCandidates`。Hub 设置页在 `default-route` 且存在多个候选地址或 `interface` 来源时提示并列出候选，提供一键填入 `advertiseUrl`；Host/Client 的 `pluginVersion` 由构建注入（`__DSH_PACKAGE_VERSION__`），禁止打包后再依赖相对路径读取 `package.json`。邀请码 `dsh-net://` 默认 39871、`dsh-nets://` 默认 443，token 只放 fragment，格式化省略默认端口；`src/network/invite.ts` 必须可被浏览器安全导入。
- **未发布阶段不做向后兼容**：不保留旧节点、旧配置字段或旧存储迁移垫片。网络 wire/state/diagnostics 使用 `NETWORK_SCHEMA_VERSION=3`、`NETWORK_PROTOCOL_VERSION=4`，必需能力表为 `health/directory/rpc.ping/tools.catalog/fork.import/exec.upgrade/relay.control/relay.data/relay.forward`；配置移除 `execPort`，旧字段不读取不迁移。协议或能力不兼容时直接提升版本号并拒绝，需同步更新握手、探测、relay 状态、客户端解析与测试，不保留降级放行。
- 节点必须发送完整握手（`protocolVersion`、`pluginVersion`、`capabilities`）：`protocolVersion` 严格等于当前版本，`capabilities` 必须包含全部当前必需能力（允许额外能力）；缺失、非法或不匹配统一判为不兼容（`handshake-missing`/`protocol-invalid`/`protocol-mismatch`/`plugin-version-invalid`/`capabilities-invalid`/`capabilities-mismatch`），保留在线自报身份供界面展示并提示对齐/升级两端版本，但禁止选择、执行、共享建议与 Fork。Hub 目录握手不兼容时拒绝采纳并记录 `incompatible-peer`。
- **Relay 不变量**：Node 主动向 Hub `/relay/control` 发 `hello` 首帧，并用同一严格握手解析 Hub `welcome`（不兼容以 1008 关闭）。成员 TTL 15s，pending 上限 64、tunnels 上限 256、pending 超时 10s；pending socket 先 pause，配对后 pipe 且必须显式 resume；`/relay/data` 两端 `head` 必须转发；控制连接断开/替换、禁用、dispose、token 轮换必须 destroy 该成员全部 pending 与隧道。`/relay/forward?target=<nodeId>` 接受认证的 `dev-kit-relay/1` Upgrade：校验单 target、非本机、目标成员存在与容量后 pause 调用方、写 101、登记 pending 并向目标控制连接发 `open`；目标回连 `/relay/data` 后配对并转发两端 `head`，超时/断开清理 pending。成员侧 `RelayForwarder` 每 target 建 127.0.0.1 临时代理，仅在实际请求使用代理时才发起 forward 隧道；`hubUrl`/token 变化、prune、禁用或 dispose 必须关闭并重建旧代理。
- **直连优先、中继回退**：每个逻辑 peer 汇总直连候选在前、Hub relay 候选最后；健康刷新先探测所有直连候选，全部失败后才探测 relay，并用选中路由的 `endpointOrigin` 执行健康、RPC/Fork 与 exec。同 nodeId 合并为一个 target，直连可达时优先直连、不可达才回退中继。目录 peers 固定为 `{nodeId, displayName, url, relay}` 并严格解析；relay 探测超时 3s、直连用普通探测超时；同一显示 URL 的多个成员必须按路由 `key` 隔离 probes/health/errors，目录与诊断不得泄漏 relay 本地端口。
- 节点在线状态由 `/health` 探测维护：连续 3 次失败清除旧快照；只有 online 且兼容的节点注册 exec-host。Native exec 通过同一 peer 端口的 `/exec` HTTP Upgrade 传输，握手超时 10s，收到 101 后不设空闲超时，最多 16 个并发认证升级连接（超限 503），socket 关闭后 SIGTERM 子进程并在 5s 后升级 SIGKILL；`head` 提前数据不得丢；`@deepseek-ai/dsh-exec-host` 是可选 peer 依赖（仅 type 导入，运行时动态解析并 realpath 解析符号链接 bin）。
- 跨节点 Fork **只复制会话日志，不同步工作区文件**；目标侧以 `sourceNode + sourceSession + atSeq` 幂等，导入句柄在目标 `session/disposed` 事件或模块卸载时释放（上限 256 条记录）。
- 存储记录与工作区共享响应保持 `schemaVersion: 1`，但未发布阶段不做迁移；存储损坏或版本不支持时隔离为 `<key>-corrupt-<timestamp>` 并以空态启动 + 警告日志，不得让损坏记录拖垮整个模块。Session 状态始终返回 `forks`，工作区共享响应始终返回 `sharedIdOptions`。
- 客户端共享状态在 `src/client/network-store.ts`（`useNetworkSession`、`useNetworkDiagnostics` + `invalidateNetworkState`），组件不得自行轮询；写操作（保存工作区共享）后主动失效。diagnostics 仅在设置页可见且启用（或选择器诊断弹窗打开）时以 3s 共享轮询，页面隐藏、卸载或释放轮询 seat 时停止。设置页按 unconfigured/incomplete/hub/node 角色展示并提供创建/加入/离开与高级折叠区；Hub 视图不显示 hubUrl/peers，Node 视图不显示 peers，高级区展示全部字段。离开网络清 `token` 与 `hubUrl` 且保留 `enabled` 与工作区共享。
