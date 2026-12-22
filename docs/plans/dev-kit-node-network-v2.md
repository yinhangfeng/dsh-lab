# DevKit 节点网络：加密网关与直连优先实现

> 状态：**已实现契约**。节点网络已从旧的明文 Hub 中继升级为借鉴 `dsh-zen-remote` 的加密网关模型；未发布阶段不做旧节点、旧配置或旧存储兼容。
> 代码位置：`packages/development/dsh-dev-kit/src/network/`；客户端：`src/client/network-*.ts(x)`、`settings.tsx`、`locale.ts`。实现细节同时记录于包内 `README.md` 与 `AGENTS.md`。

## 1. 目标与总体结构

多个 DSH Host 组成一个节点网络，支持跨节点选择执行、工作区共享、Session Fork、远端 exec 与工具调用归属。网络角色只有两种：

- `gateway`：在本机运行内嵌加密网关（WebSocket 控制面 + UDP STUN + 密文中继）并管理成员准入；
- `member`：主动出站连接网关，与已授权成员建立端到端加密的 peer 会话。

```
Node A (member)                         Gateway                               Node B (member)
  │  WSS /gateway/ws + joinKey proof      │  WSS /gateway/ws + joinKey proof      │
  │  presence / encrypted relay frames    │  presence / opaque file relay         │
  ├──────────── UDP STUN (port, port+1) ──┤                                       │
  ├──────────── LAN UDP / P2P punch ──────┴──────────── LAN UDP / P2P punch ──────┤
  │                    Ed25519 + X25519 -> AES-256-GCM PeerSession                   │
  │                    ARQ + mux streams: rpc / exec                                 │
  └──────────────────────────────────────────────────────────────────────────────────┘
```

网关只做身份认证、成员状态管理、在线 presence、UDP 端点/STUN 观测与不透明密文帧转发，不持有 peer 会话密钥，无法解密节点间流量。所有 peer 通信数据均在 PeerSession 内端到端加密。

## 2. 配置与身份

`network` 是 DevKit volatile 配置叶子：

| 字段 | 说明 |
| --- | --- |
| `enabled` | 总开关；关闭释放网关/客户端/UDP/peer 会话/exec 流与定时器，保留工作区共享和已存数据 |
| `displayName` | 展示名，空时回退到 `nodeId` |
| `role` | `gateway` 或 `member`，默认 `member` |
| `gatewayUrl` | member 的网关 HTTP(S) origin；gateway 可选公网 origin 覆盖 |
| `networkId` | 32 位小写 hex 网络标识 |
| `joinKey` | 43 位 base64url 入网密钥，仅出现在邀请码 fragment，用于网关入网证明，不是流量对称密钥 |
| `gatewayBindHost` / `gatewayPort` | 网关监听地址，默认 `0.0.0.0:39871`；UDP STUN 使用该端口与下一个端口 |
| `pendingApproval` | 为 true 时新成员先进入 `pending`，需 owner 审批 |

身份与信任：

- 每节点生成并持久化 Ed25519 身份（`dev_kit_network` 的 `identity` 表）；`nodeId` = 公钥 SHA-256 前 16 位小写 hex，`verifySelfCertifyingNodeId` 校验自证。
- 首次接触记录对方公钥 pin（TOFU）。公钥变化进入 `identity-mismatch`，被禁用为 `disabled`；owner 通过 `POST /dev-kit/api/network/trust` 执行 `repin`/`disable`/`enable`。
- PeerSession 握手：Ed25519 签名认证的 X25519 ECDH，HKDF 派生双向 AES-256-GCM 密钥；帧使用单调方向计数器，路由头作为 AAD。握手重试 500ms、超时 10s。

## 3. 网关与成员管理

- 网关控制面：`/dev-kit/api/network/gateway/ws`（WebSocket Upgrade）；Upgrade 必须带合法 `Host`，浏览器提供的 `Origin` 必须与 `Host` 同源（`http`/`https`），否则返回 403。
- 入网认证：成员发送 `nodeId`、`networkId` 与绑定 challenge 的 `joinKeyProof`；网关校验 Ed25519 签名与 proof。STUN 请求仅对已授权且公钥与成员记录匹配的节点应答。
- 成员状态：`pending` → `authorized`，以及 `paused`、`revoked`。`pendingApproval=true` 时首次入网为 `pending`；`revoked` 成员连接被以 4003 关闭，重连仍被拒绝，只有 owner `remove` 后才能重新入网。
- Owner 路由：`POST /dev-kit/api/network/gateway/members`，body `{ action: 'approve'|'pause'|'revoke'|'remove', nodeId }`。
- 状态推送：网关通过控制 WebSocket 下发成员状态、presence 与 UDP 端点/relay 信息；客户端状态机为 `offline`、`connecting`、`pending`、`authorized`、`paused`、`revoked`、`identity-mismatch`。
- 邀请码：`dsh-net://host[:port]/<networkId>#<joinKey>`（默认 39871）或 `dsh-nets://`（默认 443），默认端口省略；`src/network/invite.ts` 可被浏览器安全导入。

## 4. 传输：直连优先、中继回退

逻辑 peer 的传输状态为 `local | lan | p2p | relay | none`：

1. 同机/本地直接处理；
2. LAN UDP（私网地址或同网段）；
3. 通过网关双栈 UDP STUN（IPv4 端口与 port+1，IPv6 在可用时绑定 IPv6 socket）发现公网映射并进行 `gateway.punch` 打洞，建立 P2P UDP；STUN 应答只接受来自被探测网关地址/端口，`observed` 必须是合法 IP 字面量且拒绝回环、链路本地、多播与未指定地址，保留 CGNAT `100.64.0.0/10`、私网与 ULA 作为直连端点；
4. 均不可用时使用网关密文中继（`gateway.relay`）。

UDP 路径空闲超时 8s 后降级到中继，重试/打洞节奏为 `[0, 3s, 8s, 25s]`。路径切换不丢流：

- PeerSession 使用累积 ACK 滑动窗口 ARQ（窗口 32，RTO 250ms–2s，102ms tick，心跳 3s/test），未确认帧可跨路径重传；
- 会话多路复用（mux）承载独立双向流：每会话最多 128 条流，单帧上限 64KiB，mux payload ≤ 1000B，流数据块 900B；入站 UDP 帧超过大小上限直接丢弃，被拒绝的 OPEN 只发一次 RST；
- `peer-stream.ts` 提供流级缓冲、半关闭、FIN/RST 与关闭回调，承载 RPC 与 exec 流。

## 5. 协议、能力与握手

未发布阶段严格拒绝不兼容节点，不做降级迁移：

- `NETWORK_SCHEMA_VERSION = 4`，`NETWORK_PROTOCOL_VERSION = 6`；
- 必需能力：`health`、`directory`、`rpc.ping`、`tools.catalog`、`fork.import`、`exec.stream`、`gateway.relay`、`gateway.punch`、`e2ee.peer`、`mux.stream`；
- 每个节点视图/health/directory 携带完整 `{ protocolVersion, pluginVersion, capabilities }`；`pluginVersion` 由构建注入 `__DSH_PACKAGE_VERSION__`；
- 缺失、非法、版本不匹配或缺少必需能力分别报 `handshake-missing`、`protocol-invalid`、`protocol-mismatch`、`plugin-version-invalid`、`capabilities-invalid`、`capabilities-mismatch`；
- 不兼容节点保留在线自报身份供诊断展示，但 `compatible=false`，禁止选择、执行、共享 ID 建议与 Fork；不兼容目录拒绝采纳。

## 6. 业务能力

- **节点选择**：Session 级 `fixed`/`auto` 选择，仅可选择 online、兼容、受信节点；不可用原因本地化展示。
- **工作区共享**：按本地保存的 `sharedId` 关联；路径由拥有节点解析，对端不提供目标路径。
- **跨节点 Fork**：仅复制 Session 日志，不传输工作区文件；目标侧以 `sourceNode + sourceSession + atSeq` 幂等，`fork.import` 的 `sourceNode` 必须与已认证 peer 身份一致，记录上限 256，句柄在 session/disposed 或模块卸载时释放。
- **工具调用归属**：记录 `{ callId, sessionId, nodeId, toolName, cwd, at }`，客户端在对话流上仅对非本机节点渲染节点 badge；本机执行的调用不显示 badge。
- **Native exec**：通过 PeerSession 的 `exec` 加密流（`exec.stream`）打开 exec-host channel，握手超时 10s，建立后无空闲超时，最多 16 个并发认证 exec 流；关闭时 SIGTERM 并在 5s 后 SIGKILL；`@deepseek-ai/dsh-exec-host` 为可选 peer 依赖，运行时动态解析并 realpath 解析符号链接 bin。跨节点 exec 流使用 JSON 帧（`exec-wire.ts`）转码，v8 帧仅保留在单机 Host 与 exec-host daemon 之间。
- **RPC**：`ping`、`tools.catalog`、`fork.import` 走同一加密流；`tools.execute` 仍为 501 占位。

## 7. 路由与存储

Owner 路由（Session cookie）：

- `GET|POST /dev-kit/api/network`（state / 选择）
- `GET|POST /dev-kit/api/network/workspaces`
- `GET /dev-kit/api/network/diagnostics`（schema 4）
- `GET /dev-kit/api/network/events`（SSE）
- `POST /dev-kit/api/network/fork`
- `POST /dev-kit/api/network/gateway/members`
- `POST /dev-kit/api/network/trust`

诊断 schema 4 包含：`nodeId/displayName/role/networkId/notes/peers/gateway/client/transport/execHost`；peers 含 transport/trustState/publicKeyFingerprint/RTT/protocol/plugin/capabilities/compatible/错误与尝试时间；gateway 含监听状态、URL、邀请码、成员；transport 含 NAT 类型、本地端点、公网端点、网关 UDP 端口。

持久化：

- KV unit `dev_kit_network`，`schemaVersion: 2`，表 `sessions/calls/forks/identity/gateway/trust`；加载时校验成员与 trust pin 的 `nodeId` 自证（与 `publicKeyHex` 匹配），损坏/不匹配记录按损坏隔离处理；
- `dev_kit_network_workspaces` 及其响应保持 `schemaVersion: 1`；
- 不迁移旧记录；损坏或版本不支持时复制到 `<key>-corrupt-<timestamp>` 并空态启动、记录 Host 警告。

## 8. 客户端

- 共享 store（`src/client/network-store.ts`）：优先 SSE 推送，回退轮询（启用 4s / 禁用 15s，隐藏页暂停，单 in-flight，按 generation 丢弃过期响应）；diagnostics 仅在设置页可见启用或诊断弹窗打开时 3s 轮询。
- 设置页：未配置引导（创建网关 / 粘贴邀请码加入）、不完整提示、Gateway 视图（邀请复制、待审批开关、成员状态与 approve/pause/revoke/remove、peer trust 动作）、Member 视图（网关地址、连接状态/错误、NAT/公网端点摘要、trust 动作、离开网络需二次确认）；卡片化布局并补齐网络输入框/列表/状态样式，高级折叠区展示全部原始字段。
- 节点选择器：位于输入框工具行（`conversation.input.left`），节点菜单展示本地/LAN/P2P/relay/no path 标签、trust 状态、RTT、公钥指纹、不可用原因、当前节点匹配的工作区路径（tooltip 标注“工作区路径”）、跨节点 Fork（仅在线兼容且有共享工作区的远端节点）与诊断弹窗；诊断弹窗卡片分区、长文本折行、能力 chips。
- 工作区编辑弹窗：移除独立“保存共享”按钮，节点共享设置随主“保存”按钮与默认值一并提交，共享保存失败时阻断默认值提交并保留弹窗。
- 离开网络：role 置回 `member`，清空 `gatewayUrl/networkId/joinKey`，保留 `enabled` 与工作区共享。
- 客户端 `hostUrl` 路由白名单必须包含 `gateway/members` 与 `trust`。

## 9. 验证

- 网络单测/集成/E2E：`crypto-protocol`、`config`、`store`、`invite`、`advertise`、`native-exec`、`handshake`、`udp`、`gateway`、`peer-session`、`engine`、`client-model`、`network-store`、`fork`、`service`、`routes`、`ws`、`integrate`、`e2e`（真实 GatewayServer + 双 PeerEngine/NetworkService，含加密 exec 流与强制 relay fallback）、`udp-e2e`（真实本机 UDP 直连握手与流回显）；
- 客户端测试：`settings.client.test.tsx`、`network-selector.client.test.tsx`、`organization-view` 等；
- 全仓 `pnpm check` 与 `pnpm run test:coverage` 通过。
