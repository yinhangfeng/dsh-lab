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

- 加密节点网络（借鉴 `dsh-zen-remote`）的分层：`crypto/protocol/udp/peer-stream/peer-session`（密码学、线缆帧、UDP/STUN、ARQ/mux 流）→ `gateway/engine`（内嵌网关与节点引擎）→ `config/store/workspace-shares → service → routes → native-exec`。已删除旧的 `PeerListener` 与 `relay-hub/relay-client/relay-forwarder`；不要重新引入明文 peer HTTP 或 `/exec` Upgrade 监听。
- `network` 配置为 volatile 叶子（`enabled/displayName/role/gatewayUrl/networkId/joinKey/gatewayBindHost/gatewayPort/pendingApproval`）；默认 `role='member'`、`gatewayBindHost='0.0.0.0'`、`gatewayPort=39871`。`loader/volatile-update` 触发 `reconcile()`；关闭或切换 role/networkId/joinKey/gatewayUrl/bindHost/port/pendingApproval 时释放旧网关/客户端、UDP 与 peer 会话、exec 流和定时器，重新开启无需重启 Host；工作区共享与已保存数据保留。唯一网络端口是 `gatewayBindHost:gatewayPort`（TCP/WebSocket 网关），UDP STUN 使用该端口与下一个端口（双栈，IPv6 在可用时绑定）。
- 服务端宿主依赖（`workspaceRegistry`、`sessionQuery`、`agents`、`execHosts`、`tools`）经 `ctx` 动态获取，缺失时降级为 note/不可用而非抛错。Host/Client 的 `pluginVersion` 由构建注入（`__DSH_PACKAGE_VERSION__`），禁止依赖相对路径读取 `package.json`。
- **身份、TOFU 与 E2EE**：每节点生成并持久化 Ed25519 身份；`nodeId` 是公钥 SHA-256 前 16 位小写 hex（`verifySelfCertifyingNodeId` 必须校验）。首次接触记录公钥 pin（TOFU），公钥变化为 `identity-mismatch`；禁用为 `disabled`，仅 owner 可 `POST dev-kit/api/network/trust` 执行 repin/disable/enable。PeerSession 握手为 Ed25519 签名的 X25519（HKDF 派生双向 AES-256-GCM 密钥），帧绑定单调计数器并以路由头作 AAD；网关只能转发不透明密文帧，不得持有或派生 peer 会话密钥。
- **内嵌网关与成员准入**：Gateway 在 `/dev-kit/api/network/gateway/ws` 提供 WebSocket 控制面，Upgrade 必须带合法 `Host`，提供的 `Origin` 必须与 `Host` 同源（`http`/`https`）否则 403；用 joinKey 证明（proof 绑定 networkId/nodeId/challenge）认证成员；成员状态 `pending/authorized/paused/revoked`，`pendingApproval=true` 时新成员先进入 pending。Owner 通过 `POST dev-kit/api/network/gateway/members` 执行 approve/pause/revoke/remove；revoked 必须关闭连接并拒绝重连（仅 remove 后可重新加入）。网关维护在线 presence、LAN/公网 UDP endpoint 与 NAT 观测，STUN 仅应答已授权且公钥匹配成员记录的节点，并只路由已授权成员的密文帧。邀请码 `dsh-net://host[:port]/<networkId>#<joinKey>`（默认 39871）或 `dsh-nets://`（默认 443），默认端口省略，joinKey 只放 fragment；`src/network/invite.ts` 必须可被浏览器安全导入。
- **直连优先、中继回退**：每个逻辑 peer 的传输状态为 `local/lan/p2p/relay/none`，优先同机/本机，再 LAN UDP、双栈 STUN + `gateway.punch` 的 P2P UDP，最后才回退网关密文中继；UDP 路径空闲或失败时降级到中继但不得丢流。STUN 应答只接受来自被探测网关地址/端口，`observed` 必须是合法 IP 字面量且拒绝回环/链路本地/多播/未指定地址，保留 CGNAT `100.64.0.0/10`、私网与 ULA 直连语义。PeerSession 内置累积 ACK 滑动窗口 ARQ（窗口 32、RTO 250ms–2s、路径切换后重传未确认帧）与多路复用流（每会话上限 128，单帧上限 64KiB，mux payload ≤1000B），入站 UDP 帧超限丢弃，被拒绝的 OPEN 只发一次 RST，承载 RPC 与 exec 流。NAT 后的节点依靠双方出站连接网关与中继可达。
- **未发布阶段不做向后兼容**：不保留旧节点、旧配置字段或旧存储迁移垫片。网络 wire/state/diagnostics 使用 `NETWORK_SCHEMA_VERSION=4`、`NETWORK_PROTOCOL_VERSION=6`，必需能力表为 `health/directory/rpc.ping/tools.catalog/fork.import/exec.stream/gateway.relay/gateway.punch/e2ee.peer/mux.stream`；配置旧字段（如 `nodeId/token/hubUrl/advertiseUrl/peers`）不读取不迁移。协议变更直接提升版本号并拒绝，需同步更新握手、探测、诊断、客户端解析与测试，不保留降级放行。
- 节点必须发送完整握手（`protocolVersion`、`pluginVersion`、`capabilities`）：`protocolVersion` 严格等于当前版本，`capabilities` 必须包含全部当前必需能力（允许额外能力）；缺失、非法或不匹配统一判为不兼容（`handshake-missing`/`protocol-invalid`/`protocol-mismatch`/`plugin-version-invalid`/`capabilities-invalid`/`capabilities-mismatch`），保留在线自报身份供界面展示并提示对齐/升级两端版本，但禁止选择、执行、共享建议与 Fork。不兼容目录拒绝采纳并记录 `incompatible-peer`。
- 节点在线状态与路由由 peer 会话/探测维护；只有 online、兼容且受信的节点可被选择、执行、共享建议与 Fork。Native exec 通过 PeerSession 的加密 `exec` 流（`exec.stream`）传输，握手超时 10s，建立后不设空闲超时，最多 16 个并发认证 exec 流，关闭时 SIGTERM 子进程并在 5s 后升级 SIGKILL；`@deepseek-ai/dsh-exec-host` 是可选 peer 依赖（仅 type 导入，运行时动态解析并 realpath 解析符号链接 bin）。跨节点 exec 流使用 JSON 帧（`exec-wire.ts`）转码，v8 帧仅保留在单机 Host 与 exec-host daemon 之间，避免依赖两端 V8 版本一致。RPC（`ping/tools.catalog/fork.import`）走同一加密流通道；`tools.execute` 仍为 501 占位。
- 跨节点 Fork **只复制会话日志，不同步工作区文件**；目标侧以 `sourceNode + sourceSession + atSeq` 幂等且 `fork.import` 的 `sourceNode` 必须绑定已认证 peer 身份，导入句柄在目标 `session/disposed` 事件或模块卸载时释放（上限 256 条记录）。
- 存储使用 `dev_kit_network`（`schemaVersion: 2`，表 `sessions/calls/forks/identity/gateway/trust`），加载时校验成员与 trust pin 的 `nodeId` 自证，工作区共享响应保持 `schemaVersion: 1`；未发布阶段不做迁移；存储损坏或版本不支持时隔离为 `<key>-corrupt-<timestamp>` 并以空态启动 + 警告日志，不得让损坏记录拖垮整个模块。Session 状态始终返回 `forks`，工作区共享响应始终返回 `sharedIdOptions`。
- 客户端共享状态在 `src/client/network-store.ts`（`useNetworkSession`、`useNetworkDiagnostics` + `invalidateNetworkState`），组件不得自行轮询；写操作（保存工作区共享）后主动失效。diagnostics 仅在设置页可见且启用（或选择器诊断弹窗打开）时以 3s 共享轮询，页面隐藏、卸载或释放轮询 seat 时停止。执行节点选择器位于输入框工具行（`conversation.input.left`）；节点菜单中的路径是该节点上与会话匹配的工作区目录（本机 `localCwd` 或远端共享工作区路径），以小字 + tooltip 展示。诊断弹窗按卡片分区、长文本折行，能力以可换行 chips 展示。设置页按 `unconfigured/incomplete/gateway/member` 展示并提供创建/加入/离开（离开前二次确认）、邀请复制、成员审批/暂停/吊销/移除、待审批开关与 peer trust 动作，高级区展示全部原始字段；工作区编辑弹窗移除独立“保存共享”按钮，共享设置随主保存按钮与默认值一并提交。Owner 管理路由 `gateway/members` 与 `trust` 必须登记在客户端 `ROUTES` 白名单。离开网络将 role 置回 `member` 并清空 gatewayUrl/networkId/joinKey，保留 `enabled` 与工作区共享。
