# DevKit 节点网络 v2：单端口、自动配置与 Hub 中继方案

> 状态：**待实现方案（提案）**，不是现行实现契约。实现完成后，把已实现的行为同步到 `packages/development/dsh-dev-kit/README.md` 的 “Multi-device node network” 和 `packages/development/dsh-dev-kit/AGENTS.md` 的节点网络约定；本文件可作为设计记录保留或按团队约定移除。
>
> 基线分支：`origin/feat/dev-kit-node-network`（本仓库当前节点网络实现所在分支）。
> 目标读者：接手实现的 Agent。文中出现的 `hub.example`、`node.example`、`192.0.2.x`、`my-workdir` 均为占位示例，不要换成真实内网地址或个人路径。

## 1. 背景与现状

当前节点网络位于 `packages/development/dsh-dev-kit/src/network/`，已实现：

- 多设备节点身份与共享 token 认证；
- `hubUrl` 目录发现与静态 `peers[]`；
- 会话执行节点选择、跨节点 Fork、工具调用归属；
- 按工作区 `sharedId` 关联共享工作区；
- `execPort`（默认 `39871`）上的原生 exec-host TCP 桥；
- 诊断与 SSE 状态推送。

当前配置模型（`src/network/config.ts` 的 `NetworkConfigSchema`）把以下概念全部摊在设置页：

`enabled`、`nodeId`、`displayName`、`token`、`advertiseUrl`、`hubUrl`、`execPort`、`peers[]`。

已确认的问题：

1. **节点网络 API 寄生在 DSH 自己的 Web 服务上**。桌面端 Web 只监听 `127.0.0.1`，hub 上又可能经过 nginx HTTPS 与 `--trusted-host` 栅栏。`advertiseUrl` 无法自动生成，还要手动处理 TLS、Host 校验和反向代理。
2. **地址重复**。节点真实地址要同时写在节点自己的 `advertiseUrl` 和 hub 的 `peers[]` 里，还要保证字符串一致才能自排除；hub 要手动维护每个 node。
3. **没有明确角色**。代码里 hub 只是“被别人的 `hubUrl` 指向的普通节点”，但 UI 对 hub 和 node 显示同一套字段，用户不知道哪些该留空。
4. **发现是拉模式**。只有 node 去读 hub 的 `/directory`，hub 不会主动知道 node；`/directory` 只返回 `advertiseUrl` + hub 自己配置的 `peers[]`。hub 必须手动填每个 node。
5. **实现与文档不一致**：README 写 `advertiseUrl` 默认取 Host Web 源站，但代码没有实现；`discoverHub()` 里 `raw.advertiseUrl ?? config.hubUrl` 遇到空字符串不会回退，hub 不填 `advertiseUrl` 时目录里连 hub 自己都不会出现。
6. **单向可达场景不可用**：实测存在 hub 无法主动连接 node 当前局域网地址、但 node 能连 hub 的网络（NAT / 防火墙 / 不同网段）。节点 IP 还会变化。当前主路径是手工 SSH 反向隧道，不能作为产品能力。

## 2. 目标与非目标

### 目标

1. **默认配置最少化**：Hub 点「创建网络」，Node 粘贴一个邀请码即可；身份、地址、端口、成员列表全部自动。
2. **固定单端口**：节点网络独立监听，默认 `0.0.0.0:39871`；HTTP peer API、exec 升级通道、Hub 中继控制面/数据面全部复用这一个端口。DSH GUI 的 Web 服务仍只监听 `127.0.0.1`，不被暴露。
3. **自动对外地址**：默认根据出口路由与固定端口自动推导 `advertiseUrl`，只有高级设置允许手动覆盖绑定 IP/端口/对外地址。
4. **Hub 调用 Node 可靠可用**：即使 hub 无法主动路由到 node 的 IP、node 的 IP 会变化，只要 node 能主动连 hub，hub 就能通过中继探测 node、Fork 到 node、在 node 上执行工具。
5. **保留手动兜底**：高级设置保留手动 `hubUrl`、`peers[]`、`bindHost`、`port`、`advertiseUrl` 覆盖；无 Hub 的点对点直连仍可用。
6. **角色化 UI**：Hub 不显示 `hubUrl` 与普通 `peers` 表单；Node 不显示 `peers` 表单；高级设置才展示全部原始字段。

### 非目标（一期不做）

- 不做 UDP STUN 打洞、ARQ 滑动窗口、多路复用可靠流协议。
- 不做每节点独立密钥、Ed25519 TOFU、X25519 + AES-GCM 端到端加密；一期沿用受信局域网 + 共享 token 模型，协议层预留后续升级空间。
- 不做 Hub 成员人工审批/暂停/吊销五态；邀请码即授权。
- 不做叶子节点之间经 Hub 的中继转发（一期中继只覆盖 **hub → node** 方向；叶子互调仍走直连/手动 peers）。
- 不改 DSH 本体，不把 DSH GUI Web 服务暴露到 `0.0.0.0`。
- 不做自动发现（mDNS 等）；Hub 注册表 + 邀请码已经覆盖目标拓扑。

## 3. 已确认的设计决策

| 决策 | 结论 |
| --- | --- |
| 监听方式 | 节点网络起独立 HTTP 监听，默认 `0.0.0.0:39871`；不暴露 DSH GUI Web |
| 端口数量 | **一个端口**：`39871`（高级可改），移除独立 `execPort` |
| 对外地址 | 自动生成；仅高级设置允许手动覆盖 `advertiseUrl`、`bindHost`、`port` |
| 身份与密钥 | 自动生成稳定 `nodeId` / 默认 `displayName` / 共享 `token` |
| 配对 | 共享 token 放入邀请码；邀请码/链接形式，fragment 携带 token |
| 发现 | Node 主动向 Hub 注册/心跳；Hub 维护成员表；普通路径不再手动维护 `peers` |
| Hub 调用 Node | Node 主动连 Hub 的 WebSocket 控制面；Hub 通过中继数据通道访问 Node 的本机 39871 |
| 手动模式 | 高级设置保留 `hubUrl`、`peers[]`、`bindHost`、`port`、`advertiseUrl` 覆盖 |
| 工作区共享 | 保持现有按 workspace `sharedId` 关联的独立配置，不并入节点网络表单 |
| 兼容策略 | 仓库处于未发布阶段，**不做向后兼容/迁移垫片**；`protocolVersion` 与 wire schema 直接升级，旧节点判不兼容 |

## 4. 参考实现：dsh-zen-remote

参考仓库：<https://github.com/KyoMio/dsh-zen-remote>（MIT）。只借鉴设计，不引入其依赖或整套引擎。

值得借鉴：

- **单端口 HTTP / WebSocket / 中继复用**：其自建 gateway 默认只用 `19393/tcp`（外加 UDP 打洞端口），DSH 本体保持 `127.0.0.1`。
- **零依赖 RFC6455 WebSocket 客户端**：`src/peer/ws-client.ts` 基于 `node:http`/`node:https` 的 `upgrade` 事件实现，不引 `ws`，也绕开全局 WebSocket 被 `HTTP_PROXY` 劫持的问题；内置 10s Ping / 15s Pong 心跳。
- **邀请链接**：`zr-net://<host>[:port]/<networkId>?tls=0|1#<joinKey>`；密钥放 `#fragment`，不进入请求路径与日志；省略端口用默认端口。
- **节点主动建长连 + 心跳 + 退避重连**：节点主动拨网关控制面 WebSocket，网关维护成员表；重连/接口变化后重新同步状态。
- **直连优先、失败降级中继**：其顺序为 `lan 直连 > UDP 打洞 > 网关中继`，打洞 1 秒未就绪切中继。我们一期不需要 UDP 打洞；通过 Hub 加入的成员默认走中继，手动 peers 保持直连。

不照搬：UDP STUN 打洞、ARQ、PeerMux 完整虚拟 HTTP-over-stream 多路复用（1478 行）、Ed25519 TOFU / X25519 E2EE、gateway-server 五态成员审批、OAuth/PWA/推送、独立网关子进程。

如果直接复制 `ws-client.ts` 等 MIT 代码片段，必须在仓库补充对应 MIT 许可与版权声明（NOTICE）；只借鉴思路自行实现最小 RFC6455 编解码则无需复制代码。

## 5. 总体架构

```text
                         ┌──────────────────────────────────────────────┐
                         │ Hub DSH 进程 (dev-kit 插件内)                │
  ┌──────────────────────┤  独立 PeerListener  0.0.0.0:39871           │
  │                      │   ├─ /health /directory /rpc  (Bearer token) │
  │  WebSocket 控制面     │   ├─ /exec  (HTTP Upgrade → exec-host)        │
  │  /relay/control      │   ├─ /relay/control (WebSocket)              │
  │  (node 主动拨入)      │   └─ /relay/data?id=… (HTTP Upgrade 原始字节) │
  │                      │                                              │
  │                      │  RelayHub: 每个中继成员一个 127.0.0.1:临时端口 │
  │                      │  NetworkService: 探测/Fork/exec 通过该端口    │
  │                      └──────────────────────────────────────────────┘
  │                                      ▲
  │  node 主动拨 hub 的 39871             │ hub → 本地 relay 端口 → WS open
  │                                      │ → node 主动拨 /relay/data
  ▼                                      │
┌──────────────────────────────────────────────────────────────────────┐
│ Node DSH 进程 (dev-kit 插件内)                                         │
│  独立 PeerListener  0.0.0.0:39871                                      │
│   ├─ 本机 127.0.0.1:39871 供 relay 数据通道回环连接                      │
│   ├─ RelayClient: 维护 /relay/control WS，收 open 后拨 /relay/data      │
│   └─ NetworkExecBridge: /exec HTTP Upgrade → exec-host daemon          │
│  Node 的 DSH GUI Web 仍只监听 127.0.0.1                                │
└──────────────────────────────────────────────────────────────────────┘
```

关键点：

- **Hub 不需要能主动 TCP 连 Node**。只要 Node 能出站连 Hub，控制面与数据面都由 Node 主动发起。
- **DSH GUI 的 Web 服务完全不改**。节点网络独立监听，避免 `127.0.0.1`、TLS、`trusted-host`、浏览器 Cookie 的所有耦合。
- **Hub 中继是内建的**：任何启用节点网络的节点都自动具备 `/relay/control` 与 `/relay/data` 能力，不需要单独的 role 字段；Hub 只是“被其他节点 `hubUrl` 指向的普通节点”。

## 6. 配置模型

### 6.1 新 schema

`packages/development/dsh-dev-kit/src/network/config.ts`：

```yaml
network:
  enabled: false
  nodeId: ''            # 空 → 首次创建/加入时自动生成并写回配置
  displayName: ''       # 空 → 运行时使用 hostname
  token: ''             # 空 → 创建网络时自动生成；加入时来自邀请码
  hubUrl: ''            # Hub 自己留空；Node 加入时由邀请码写入
  bindHost: '0.0.0.0'   # 高级；默认绑定所有 IPv4 接口
  port: 39871           # 高级；单端口，默认 39871
  advertiseUrl: ''      # 高级覆盖；空 → 自动推导
  peers: []             # 高级；仅手动直连兜底，普通流程为空
```

- **移除 `execPort`**。exec 升级通道复用 `port`。
- `DEFAULT_NETWORK_PORT = 39871`，`DEFAULT_BIND_HOST = '0.0.0.0'`。
- `NetworkConfigSchema` 中 `network` 仍是 `.volatile()`；`bindHost` / `port` 变更触发现有 `reconcile()` 逻辑（关闭旧 listener、按新值重建）。
- 旧的 `execPort` 字段不再读取；由于未发布阶段不做迁移垫片，不保留兼容分支。

### 6.2 自动值规则

- **`nodeId`**：创建/加入动作执行时，若为空则生成：`sanitize(hostname)`（只保留 `[A-Za-z0-9_.:@-]`，非法字符转 `-`，空则 `dsh`）+ `-` + 4 位随机 hex，总长 ≤64；通过 config editor 持久化。运行时空值兜底用同一算法生成但不写盘并打警告（正常 UI 流程不会走到）。
- **`displayName`**：为空时运行时取 `os.hostname()`（截断到 128 字符），UI 显示有效值；无需强制写回。
- **`token`**：Hub 创建网络时生成 32 字节随机数的 base64url（`crypto.randomBytes(32).toString('base64url')`）；通过 config editor 持久化。`token` 为空时 **不启动 PeerListener**，诊断 notes 返回 `token-missing`。
- **`hubUrl`**：Hub 留空。Node 粘贴邀请码后写入 hub origin（例如 `http://hub.example:39871`）。
- **`advertiseUrl`**：仅作为手动覆盖；空字符串不再被视为非法，运行时使用自动推导结果（见第 8 节）。
- **`peers[]`**：仅手动直连兜底；校验为不重复的 http(s) 源站，且不等于有效 `advertiseUrl`；非法项丢弃并记 `peer-invalid`。

### 6.3 校验

- `nodeId`：`/^[A-Za-z0-9_.:@-]{1,64}$/`。
- `displayName`：≤128 字符。
- `token`：启用网络且存在时非空；邀请码解析出来的 token 必须非空。
- `bindHost`：`0.0.0.0` 或一个本地接口 IPv4 字面量（IPv6 可选，一期至少支持 IPv4 与 `::` 兜底）。
- `port`：整数 `1..65535`，默认 `39871`。
- `advertiseUrl`：若手动填写，必须是裸 `http(s)` origin（无 path/query/hash/凭据）；非法时记 `peer-invalid` 并忽略覆盖，回退自动值。
- `hubUrl`：裸 `http(s)` origin；由邀请码生成时保证合法。
- `peers[]`：裸 `http(s)` origin，去重，不能等于有效 `advertiseUrl`。

## 7. 单端口 Peer Listener

新增模块建议：`src/network/listener.ts`。

- 使用 `node:http` 创建独立 `http.Server`。
- 默认 `listen(config.port, config.bindHost)`；`bindHost` 默认 `0.0.0.0`，`port` 默认 `39871`。
- 仅在 `network.enabled === true && config.token !== ''` 时监听；关闭开关或 token 清空时关闭 listener。
- 端口占用/监听失败：不崩溃、不静默换端口；记录 `listener.lastError`（如 `EADDRINUSE`），在诊断与设置页展示，并安排有上限的退避重试（例如 5s，与现有 exec bridge retry 风格一致）。
- 所有响应加 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 认证：所有 peer 路由只认 `Authorization: Bearer <token>`（恒定时间比较）；不再接受 owner cookie，也不做 DSH Web 的 Host/Origin 信任栅栏。

### 7.1 路由表（独立监听）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET`/`HEAD` | `/dev-kit/api/network/health` | Bearer token | 现有 `NetworkHealth`，握手字段照旧 |
| `GET`/`HEAD` | `/dev-kit/api/network/directory` | Bearer token | 现有 `NetworkDirectory`；返回有效 `advertiseUrl` + peers |
| `POST` | `/dev-kit/api/network/rpc` | Bearer token | 现有 `ping` / `tools.catalog` / `fork.import`；`tools.execute` 仍为 501 占位 |
| `GET` + Upgrade | `/dev-kit/api/network/exec` | Bearer token | exec-host 升级通道（见第 12 节） |
| `GET` + WebSocket Upgrade | `/dev-kit/api/network/relay/control` | Bearer token + `X-Dev-Kit-Node-Id` | 节点主动建立的 WebSocket 控制面 |
| `GET` + Upgrade | `/dev-kit/api/network/relay/data?id=<id>` | Bearer token + `X-Dev-Kit-Node-Id` | 节点按需拨回的原始字节通道 |

- 其余路径 404，方法不匹配 405，缺/错 token 401。
- 升级请求不是 `Upgrade` 时返回 426/400 并关闭；升级成功后 socket 归对应 handler 所有。

### 7.2 安全边界

- 共享 token 授权全部 peer 能力：健康/目录查询、RPC/Fork 导入、exec 升级、relay 控制/数据连接；拿到 token 即等价于受信局域网内可调用节点执行能力，因此邀请码按敏感凭据处理，不写入日志/URL 路径。
- 一期节点网络使用明文 HTTP/WS/TCP，仅适用于受信局域网；不把它暴露到公网。需要跨公网时放在 TLS 反向代理后并使用 `dsh-nets://` 邀请链接（高级/后续）。
- 独立 listener 不挂 owner cookie、不注册任何 owner 路由；owner 状态/诊断/工作区共享仍走 DSH Web 的 owner 鉴权。
- 控制面/数据面都限制最大帧/缓冲大小并设置超时，避免半开连接与内存无限增长。

### 7.3 Owner 路由（仍在 DSH Web 服务）

以下 owner-only 路由保留在 DSH Web 上，仍用现有 `ownerAdmitted`：

- `GET|POST /dev-kit/api/network`（state / 节点选择）
- `GET|POST /dev-kit/api/network/workspaces`
- `GET /dev-kit/api/network/diagnostics`
- `GET /dev-kit/api/network/events`（SSE）
- `POST /dev-kit/api/network/fork`（owner 发起 Fork 到目标节点）

**从 DSH Web 上移除** `/health`、`/directory`、`/rpc` 的 peer 注册（它们改由独立 listener 提供），避免重复路由、回环信任栅栏和 token 路径混用。

## 8. 自动对外地址

新增纯函数模块建议：`src/network/advertise.ts`。

```text
effectiveAdvertiseUrl(config, env?) =
  config.advertiseUrl 非空且合法 ? normalize(config.advertiseUrl)
  : `http://${detectAdvertiseHost(config)}:${config.port}`
```

`detectAdvertiseHost(config)` 优先级：

1. `config.bindHost` 是具体 IP（不是 `0.0.0.0` / `::`）→ 使用该 IP。
2. `config.hubUrl` 非空 → 对 hub 的 host:port 做一次 UDP `connect`（不发送数据包），读取 `socket.address().address` 得到本机出站源 IP；需处理 hostname DNS 解析、超时与 IPv4 过滤，完成后关闭 socket。
3. 否则枚举 `os.networkInterfaces()` 的非内部 IPv4 地址，优先默认路由接口，跳过 `169.254.0.0/16` 链路本地地址。
4. 全部失败 → `127.0.0.1`（仅用于本机回环/诊断，不是跨机可达地址）。

规则：

- 自动值**不写回配置**；`diagnostics`、`state`、`directory`、`hello` 中返回有效值。
- 每次探测周期、配置变更、`hubUrl` 变更时重新计算；若变化，下一次控制面心跳立即上报新 `advertiseUrl`。
- `bindHost` 为具体 IP 时，advertise 默认用同一 IP；手动 `advertiseUrl` 始终优先。
- `advertiseUrl` 不能是 `0.0.0.0`；示例占位：`http://192.0.2.10:39871`。

## 9. 邀请链接与入网流程

新增纯函数模块建议：`src/network/invite.ts`（参考 dsh-zen-remote 的 `parseInviteUri` 思路，按我们的简单格式实现）。

### 9.1 格式

```text
dsh-net://<host>[:port]#<token>
dsh-nets://<host>[:port]#<token>   # 可选：hub 前有 HTTPS/WSS 反代时
```

- 省略 `:port` 一律按 `39871`。
- `token` 放 URL `#fragment`，必须 `encodeURIComponent`；解析时 `decodeURIComponent`。token 不进入请求路径、不出现在访问日志。
- `dsh-net://` 映射 `http://host:port` / `ws://host:port`；`dsh-nets://` 映射 `https://` / `wss://`。
- 拒绝：无 scheme、空 host、非法端口、空 token、带 path/query 的多余内容（可选支持单个尾部 `/`）。
- 占位示例：`dsh-net://hub.example:39871#EXAMPLE_TOKEN`。

### 9.2 交互

- **创建网络（Hub）**：用户点「创建网络」→ 若 `nodeId` 空自动生成并写回；若 `token` 空生成并写回；保存后显示邀请码（基于有效 `advertiseUrl` + 端口 + token 生成）。Hub 视图隐藏 `hubUrl` 与普通 `peers`。
- **加入网络（Node）**：用户粘贴邀请码 → 解析出 `hubUrl`（origin）+ `token` → 写回配置；若 `nodeId` 空自动生成并写回；随后 RelayClient 自动连接。
- **离开网络（可选但建议）**：清空 `hubUrl`，停止 RelayClient；`token` 保留或清空由 UI 明确提示。
- **手动模式**：高级设置可直接编辑 `hubUrl`、`token`、`peers[]`、`bindHost`、`port`、`advertiseUrl`。

## 10. 节点注册、心跳与成员表

不再要求 Hub 在 `peers[]` 中手动列出每个 Node。改为 Node 通过控制面 WebSocket 主动注册：

- Node 启动（且 `enabled && hubUrl && token`）后连接 `ws(s)://<hub host>:<port>/dev-kit/api/network/relay/control`。
- 连接成功后发送 `hello`（JSON 文本帧），随后每 5s 发送 `heartbeat`。
- `hello` 必须包含：`nodeId`、`displayName`、`advertiseUrl`、`port`、`workspaces`、`protocolVersion`、`pluginVersion`、`capabilities`。
- `heartbeat` 至少包含：`advertiseUrl`、`workspaces`、时间戳；Hub 用其更新成员记录和 TTL。
- Hub 收到 `hello` 后校验共享 token 与完整握手（复用 `parseHandshake`）；不兼容则关闭 WS（1008）并记录原因，不进入成员表。
- Hub 内存维护 `Map<nodeId, RelayMember>`，字段：`nodeId`、`displayName`、`advertiseUrl`、`port`、`handshake`、`workspaces`、`lastSeen`、`controlSocket`、`relayServer`、`relayPort`、`pending: Map<id, {socket, timer}>`。
- 心跳 TTL 15s（3 个周期）或控制连接关闭 → 移除成员并销毁其 relay 资源。
- 同一 `nodeId` 重连：替换旧连接，先清理旧 relay server/连接/pending。
- `nodeId === 本机 nodeId` 或空：拒绝（防自连）。

## 11. Hub 中继

新增模块建议：`src/network/relay-hub.ts`、`src/network/relay-client.ts`、`src/network/ws.ts`（最小 RFC6455）。

### 11.1 控制面协议（WebSocket 文本 JSON 帧）

路径：`/dev-kit/api/network/relay/control`；握手请求头：

```text
Authorization: Bearer <token>
X-Dev-Kit-Node-Id: <nodeId>
Upgrade: websocket
Connection: Upgrade
```

消息（均可加 `v: 1` 以便未来扩展；未知 `type` 忽略并记录，非法 JSON 关闭 1008）：

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| Node → Hub | `{ "type": "hello", "nodeId", "displayName", "advertiseUrl", "port", "workspaces", "protocolVersion", "pluginVersion", "capabilities" }` | 注册/重连 |
| Hub → Node | `{ "type": "welcome", "hubNodeId", "hubDisplayName" }` | 握手成功 |
| Node → Hub | `{ "type": "heartbeat", "advertiseUrl", "workspaces", "at" }` | 每 5s；IP/workspaces 变化时立即发 |
| Hub → Node | `{ "type": "open", "id": "<random>" }` | 要求 Node 拨一条数据连接 |
| Hub → Node | `{ "type": "error", "code": "..." }`（可选） | 例如协议不兼容说明 |

- WebSocket 保活：10s 发送 Ping，15s 未收到 Pong 则关闭并重连；关闭/错误触发指数退避重连（1s → 2s → 5s → 10s → 30s，±20% jitter；成功后重置）。
- 控制面最大消息 64 KiB；`hello` 超过即拒绝。
- 重连成功并收到 `welcome` 后，Node 立即发 `hello`/最新状态，不等下一个心跳周期。
- 断线期间 Node 继续保留本地服务；重连后 Hub 重新探测（`refreshHealth`）。

### 11.2 数据面：反向 TCP 通道

Hub 侧为每个在线中继成员创建本地 TCP relay listener：

```text
net.createServer().listen(0, '127.0.0.1')  →  relayPort
relayOrigin = http://127.0.0.1:<relayPort>
```

当本地有连接进入 relay listener：

1. 生成 `id = randomUUID()`；把本地 socket 放入 `member.pending[id]`，设 10s 超时。
2. 通过该成员控制面 WS 发送 `{ "type": "open", "id" }`。
3. Node 收到 `open` 后，向 Hub 发起：
   `GET <hubOrigin>/dev-kit/api/network/relay/data?id=<id>`
   带 `Authorization: Bearer <token>`、`X-Dev-Kit-Node-Id: <nodeId>`、`Connection: Upgrade`、`Upgrade: dev-kit-relay/1`。
4. Hub 在 `/relay/data` upgrade 处理中校验 token、nodeId、`id` 是否属于该成员的 pending；成功则写 `HTTP/1.1 101 Switching Protocols`（`Upgrade: dev-kit-relay/1`），取出对应本地 socket，双向 `pipe()` 原始字节；清除 pending 与超时。
5. Node 侧 `/relay/data` 请求收到 101 后，连接本机 peer listener（`127.0.0.1:<config.port>`，若 `bindHost` 是具体 IP 则用该 IP），双向 `pipe()` 原始字节。
6. 任一端关闭/错误：销毁另一端 socket；若 pending 超时或控制 WS 断开，销毁本地 socket 并清理 pending。

关键性质：

- Hub 的 `NetworkService` 把 `relayOrigin` 当作该成员的 HTTP 源站；现有 `fetch`、`/rpc`、Fork、exec 升级都可以透明穿过，不需要理解上层协议。
- 背压由 TCP socket 的 `pipe()` 自然处理；不需要自研流控/ARQ。
- 连接复用：Node 的 fetch 客户端（undici）与本地 relay 端口默认 keep-alive；同一 relay 本地 TCP 连接可被多个 HTTP 请求复用，exec 升级连接保持长连接直到工具会话结束。
- 每次 `open` 对应一条独立 TCP 连接，天然隔离并发请求。

### 11.3 NetworkService 接入

- `RuntimePeer` 增加 `transport: 'direct' | 'relay'` 与 `endpointOrigin: string`；`url` 保留显示用的 `advertiseUrl`。
- Hub 的 `runtimePeers()` 合并：
  - 配置 `peers[]`（`transport: 'direct'`，`endpointOrigin = url`；手动 peers 填完整源站，含端口，通常为 `http://192.0.2.20:39871`，未写端口时按 URL 默认端口处理，不做猜测）；
  - `RelayHub.members()`（`transport: 'relay'`，`url = advertiseUrl`，`endpointOrigin = relayOrigin`）；
  - 如果本机配置了 `hubUrl`，现有 `discoverHub()` 发现的节点仍按 `direct` 处理。
- `probePeer()` 对 `transport: 'relay'` 的成员请求 `endpointOrigin + '/dev-kit/api/network/health'`；对 `direct` 用 `url`。
- `execPeers()` 返回 `{ id, name, origin: endpointOrigin }`；`NetworkExecBridge` 使用该 `origin` 建立 exec 升级连接。
- `directory()` 返回本机有效 `advertiseUrl` + 所有 peer 的显示用 `advertiseUrl`（对 relay 成员不暴露 `127.0.0.1:relayPort`）。
- `NetworkNodeView` 增加 `transport: 'local' | 'direct' | 'relay'`；客户端解析与 UI 显示「经 Hub 中继」。
- `NetworkPeerDiagnostics.source` 增加 `'relay'`；新增 `transport` 字段。
- `NetworkDiagnostics` 增加：
  - `listener: { listening: boolean; bindHost: string; port: number; advertiseUrl: string; lastError: string | null }`
  - `relayMembers: Array<{ nodeId: string; displayName: string; advertiseUrl: string; lastSeen: number; relayPort: number }>`
  - `relayClient: { connected: boolean; hubUrl: string | null; lastError: string | null; lastConnectedAt: number | null; reconnectAttempt: number }`
- 现有 `discoverHub()` 的 `raw.advertiseUrl ?? config.hubUrl` 改为 `||` 或直接用有效 advertise；保留 hub 目录自描述的兼容处理。
- 自排除：`peerList()` 比较时使用**有效 `advertiseUrl`**，不是原始配置值。

## 12. 工具执行通道（exec over HTTP Upgrade）

`src/network/native-exec.ts`：

- 删除独立 `ExecBridgeServer` 的 `net.createServer` 监听与 `execPort` 配置；改为 PeerListener 上的 HTTP Upgrade handler（路径 `/dev-kit/api/network/exec`）。
- 升级请求头：
  ```text
  Connection: Upgrade
  Upgrade: dev-kit-exec/1
  Authorization: Bearer <token>
  ```
- 服务端：listener 鉴权通过后，写 `101 Switching Protocols`（`Upgrade: dev-kit-exec/1`），spawn `@deepseek-ai/dsh-exec-host/daemon.js serve --stdio`（沿用现有 `resolveNativeDaemon()` 的 node/ripgrep 逻辑），把 socket ↔ child stdin/stdout pipe；stderr 记日志；socket 关闭时 `SIGTERM` 子进程。
- 移除旧的 `dev-kit-exec-host/1` 首行 JSON 认证魔法；HTTP Upgrade 的 Bearer token 已完成认证。
- 客户端 `openExecChannel(origin, token, signal)`：
  - 使用 `http.request` / `https.request` 向 `origin + '/dev-kit/api/network/exec'` 发起带 `Upgrade` 头的请求；
  - `upgrade` 事件拿到 `(res, socket, head)` 后返回现有 `NativeExecChannel` 形状：`input: PassThrough`、`output: socket`、`security: { kind: 'authenticated-transport' }`、`ended` promise、`close()`；
  - 非 101 响应、超时、中止按现有语义 reject/abort。
- `NetworkExecBridge` 不再自建 server；PeerListener 生命周期关闭时同时关闭所有 exec 升级连接与 daemon。
- 对 relay 成员：`origin` 是 `relayOrigin`；升级请求穿过本地 relay → `/relay/data` → Node 本机 listener，Node 本机 listener 再次校验 token 并进入同一个 exec 升级 handler。
- **顺手修复 `resolveDshPackage`**：当前直接用 `process.argv[1]` 做 `createRequire` 锚点；当 DSH 通过 nvm 的符号链接 `bin/dsh` 启动时解析不到嵌套的 `@deepseek-ai/dsh-exec-host`，导致 execHost `registry-unavailable`。修复：对候选路径先 `realpathSync`（失败回退原路径），并补充 `DSH_INSTALL_PATH` 的目录/`package.json` 解析回归测试。

## 13. 发现与节点视图

- Node（配置了 `hubUrl`）仍用 `GET <hubUrl>/dev-kit/api/network/directory`（Bearer token）获取 Hub 的有效 `advertiseUrl` 与成员列表；该请求走 node→hub 出站方向。
- Hub 的 `directory()` 返回：Hub 有效 `advertiseUrl` + `peers[]`（静态手动 peers + 已注册 relay 成员的显示 `advertiseUrl`）。
- 通过 Hub 加入的成员在 Hub 侧状态为 `online`（经 relay 探测）且 `transport: 'relay'`。
- Node 侧发现的其他 relay 成员：先按目录里的 `advertiseUrl` 直连探测；若不可达则显示离线（一期不做叶子间中继）。
- IP 变化：Node 下一次 `heartbeat` 携带新 `advertiseUrl`，Hub 更新成员记录与目录；Hub 探测通过 `relayOrigin` 不依赖该 IP。
- `dev_kit_network_state` 工具返回的 `nodes[]` 应包含 `transport` 字段；Hub 成员在线状态基于 relay 探测结果。
- 选择节点/Fork/执行工具前的 `workspaceLinked` 判定逻辑保持不变（仍按 `sharedId` 匹配）。

## 14. 设置页交互

入口仍是 DevKit 设置页的「节点网络」分组（`src/client/settings.tsx` + `network-settings.ts` + `locale.ts`）。遵循 `packages/development/dsh-dev-kit/AGENTS.md` 的统一设置约定：一个分组、一个开关在首位、关闭时选项置灰、用官方设置原语、有限取值用选择控件。

### 14.1 普通视图（按配置自动推导，不新增持久化 role）

- `network.enabled === false`：仅显示开关。
- 启用且 `token === '' && hubUrl === ''`：显示未配置引导，提供两个按钮：
  - **创建网络**：生成/补全 `nodeId`、`token`，保存；刷新后进入 Hub 视图。
  - **加入网络**：显示邀请码输入框 + 「加入」按钮；解析成功后写回 `hubUrl` + `token` + 补全 `nodeId`。
- 启用且 `hubUrl === '' && token !== ''`：**Hub 视图**
  - 只读显示有效 `advertiseUrl`（来自 diagnostics/state）；
  - 显示邀请码（只读输入框 + 复制按钮；邀请码包含有效地址 + token）；
  - 显示已注册成员列表/在线状态（来自 diagnostics/SSE）；
  - **不显示** `hubUrl`、`peers`、`execPort` 输入框。
- 启用且 `hubUrl !== ''`：**Node 视图**
  - 显示 Hub 地址、连接状态（已连接 / 重连中 / 未连接）、有效 `advertiseUrl`；
  - **不显示** `hubUrl` 编辑框（或只读）、`peers`、`execPort` 输入框；
  - 提供「离开网络」（清空 `hubUrl`，停止 RelayClient）。
- 高级设置（折叠 disclosure / 子区块）展示全部原始字段：`nodeId`、`displayName`、`token`（掩码/密码输入）、`hubUrl`、`bindHost`、`port`、`advertiseUrl`（空=自动）、手动 `peers[]`。
- 删除 `networkExecPort` 字段与相关 locale key；新增 `networkBindHost`、`networkPort`、邀请码/复制/创建/加入/成员状态/中继状态等中英文文案。
- 诊断对话框展示 `listener`、`advertiseUrl`、Hub 连接状态、`relayMembers`、每个 peer 的 `transport` 与最近错误。

### 14.2 数据读取

- 设置页草稿值来自配置；有效地址/监听状态/成员/中继状态来自 `GET /dev-kit/api/network/diagnostics`（owner-only）与现有 SSE/状态存储。
- 设置页在挂载、保存配置与创建/加入动作后读取一次 `diagnostics`，不扩展会话 SSE 载荷；Hub 视图的连接状态取 `relayClient.connected`，成员列表取 `relayMembers`。

### 14.3 校验与保存

- `network-settings.ts` 纯值模型新增 `networkBindHost`、`networkPort`，删除 `networkExecPort`；保存仍通过 `NETWORK_SETTING_PATHS` 映射到 `['network', 'bindHost']` / `['network', 'port']`。
- 保存邀请码/创建/加入动作后，需要触发配置重载（现有 config editor 的 volatile 更新）；显示失败原因（非法邀请码、端口占用、token 缺失等）。

## 15. 生命周期与配置热更新

`src/network/index.ts` 的 `integrateNetwork()`：

- 继续使用 `readConfig` 读取 volatile `network` 配置；`loader/volatile-update` 时 `reconcile()`：
  - `enabled && token` 变化 → 启动/关闭 `PeerListener`；
  - `hubUrl` 变化 → 重连 `RelayClient`（关闭旧 WS/data 连接，按新 hub 建立）；
  - `port`/`bindHost` 变化 → 关闭旧 listener（含 exec 升级连接与 relay 数据连接），按新值重建；
  - `peers[]` 变化 → 重新探测（现有逻辑）；
  - `advertiseUrl` 变化 → 重新计算有效地址，触发 heartbeat/diagnostics 更新。
- 关闭模块（`enabled=false`）：停止探测定时器、RelayClient/RelayHub、PeerListener、exec 升级 handler；保留 owner 路由与已保存配置/工作区共享记录；不删除存储。
- 插件卸载/dispose：关闭 listener、所有 WS/socket、relay server、exec daemon 子进程、定时器；等待关闭完成再返回（遵循现有 `NetworkService.dispose` 风格）。
- 失败降级：listener 监听失败记录 `lastError` 并退避重试；exec-host 不可用保持现有诊断 `available:false` 与重试；不影响 DSH GUI 正常使用。

## 16. 协议版本与能力

- `NETWORK_PROTOCOL_VERSION`: `2` → **`3`**（不兼容变更：端口/路由/exec 升级/中继）。
- `NETWORK_SCHEMA_VERSION`: `1` → **`2`**（响应/状态 DTO 新增 `transport`、`listener`、`relayMembers` 等）。
- `NETWORK_CAPABILITIES` 建议调整为：
  ```ts
  ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'exec.upgrade', 'relay.control', 'relay.data']
  ```
  移除仅 owner 使用的 `diagnostics`、`events` 作为 peer 必需能力（或保留也需同步更新测试；两者选一，文档与测试必须一致）。
- 握手仍严格相等：协议不匹配、能力缺失、字段非法都判不兼容；旧 v2 节点显示不兼容并拒绝选择/执行/共享建议/Fork。
- 持久化 `NetworkStore` 的记录 schemaVersion 升到 2；旧未发布记录按现有 quarantine 机制隔离（不写迁移垫片）。工作区共享记录结构未变，可保持自身版本。
- 更新所有网络测试与 fixture 中的 schema/protocol 常量。

## 17. 代码改动地图

路径均相对 `packages/development/dsh-dev-kit/`：

| 文件 | 改动 |
| --- | --- |
| `src/network/types.ts` | 配置字段、默认值、`NETWORK_PROTOCOL_VERSION=3`、`NETWORK_SCHEMA_VERSION=2`、能力表、relay 控制消息类型、`NetworkNodeView.transport`、`NetworkPeerDiagnostics.transport/source`、`NetworkDiagnostics.listener/relayMembers/relayClient` |
| `src/network/config.ts` | 新 `NetworkConfigSchema`（`bindHost`/`port`/移除 `execPort`）、校验、自动值规范化、有效 `advertiseUrl` 计算入口 |
| `src/network/advertise.ts`（新） | 自动对外地址探测（绑定 IP / 对 hub 路由源 IP / 网卡枚举）与重算逻辑，纯函数 + 可注入接口 |
| `src/network/invite.ts`（新） | `dsh-net://` / `dsh-nets://` 解析与生成、token fragment 编解码、校验 |
| `src/network/listener.ts`（新） | 独立 HTTP server、路由分发、token 鉴权、`upgrade` 事件分发（exec / relay control / relay data）、监听错误处理 |
| `src/network/ws.ts`（新） | 最小 RFC6455 服务端/客户端编解码（或按 MIT 声明复用 `dsh-zen-remote` 的 `ws-client.ts` 思路）：握手、文本/二进制帧、掩码、ping/pong、close、最大帧限制 |
| `src/network/relay-hub.ts`（新） | `/relay/control` 成员表、hello/heartbeat/welcome/open、TTL、每成员 loopback TCP relay listener、pending/open 配对、`/relay/data` 升级处理、清理 |
| `src/network/relay-client.ts`（新） | Node 侧控制 WS 连接、hello/heartbeat、重连退避、`open` → `/relay/data` → 本机 39871 pipe、ping/pong |
| `src/network/service.ts` | 有效 advertise、`RuntimePeer.endpointOrigin/transport`、`probePeer` 走 endpoint、`execPeers` 返回 origin、合并 relay 成员、目录/诊断/节点视图更新、`discoverHub` 空字符串回退修复 |
| `src/network/routes.ts` | 拆出 peer 路由 handler 供 listener 使用；DSH Web 仅保留 owner 路由；移除 Web 上的 peer `/health` `/directory` `/rpc` 注册 |
| `src/network/native-exec.ts` | HTTP Upgrade 服务端/客户端、移除 `ExecBridgeServer` raw TCP 与 `execPort`、`resolveDshPackage` realpath 修复 |
| `src/network/index.ts` | 生命周期接线：创建/销毁 PeerListener、RelayHub、RelayClient、exec handler；volatile reconcile；SSE/状态通知 |
| `src/network/store.ts` | schemaVersion 升到 2、旧记录 quarantine、更新测试 |
| `src/index.ts` | 配置 schema 已引用 `NetworkConfigSchema`；如需导出新类型/常量同步导出 |
| `src/client/network-settings.ts` | 新增 `networkBindHost`/`networkPort`，删除 `networkExecPort`，邀请码校验/值模型（若放客户端） |
| `src/client/settings.tsx` | 节点网络分组重做：创建/加入引导、Hub/Node 视图、邀请码复制、成员状态、高级折叠区；移除旧平铺字段 |
| `src/client/locale.ts` | 新增/调整中英文文案，删除 `networkExecPort*` |
| `src/client/network-model.ts` / `network-store.ts` | 解析 `transport`、`listener`、`relayMembers`、`relayClient` 等新字段 |
| `src/client/network-selector.tsx` | 节点行显示中继/直连/本机状态（至少 tooltip/副标题） |
| `tests/network/*` | 更新现有 service/routes/native-exec/config/store/integrate/e2e/fork/attribution 测试；新增 advertise/invite/listener/ws/relay/exec 升级测试 |
| `tests/client/*` | 更新 settings/network-model/network-selector/workspace-share 测试；新增引导流程纯逻辑测试 |
| `README.md`（包内） | 实现后重写 “Multi-device node network” 章节为新配置、端口、邀请码、中继语义 |
| `AGENTS.md`（包内） | 实现后更新节点网络模块不变量（单端口、relay、schema/protocol 版本） |

## 18. 实施顺序建议

1. **纯逻辑层**：`types.ts` / `config.ts` / `advertise.ts` / `invite.ts` + 单元测试（不碰网络）。
2. **PeerListener + 路由迁移**：独立 listener、token 鉴权、health/directory/rpc、owner 路由拆分、监听失败/关闭测试。
3. **exec 升级通道**：`native-exec.ts` HTTP Upgrade 改造、`resolveDshPackage` realpath 修复、测试。
4. **WebSocket 基础**：`ws.ts` 最小 RFC6455（先跑通文本帧 + ping/pong + close + 掩码单测）。
5. **Relay**：`relay-hub.ts` + `relay-client.ts` + `NetworkService` 接入；用两个本地实例做「hub 无法直连 node advertiseUrl，但 node 能连 hub」的集成测试。
6. **客户端模型 + 设置页 UI**：值模型、引导、Hub/Node 视图、高级设置、诊断展示、locale、组件测试。
7. **收尾**：更新包 README / AGENTS、全量 `pnpm check`、`pnpm test:coverage`、真实/隔离双实例验证；文档中标注实现证据与未验证项。

建议按上述阶段拆分提交，便于其他 Agent 接手和 review；不要在一个提交里同时重写 UI 与协议导致无法定位回归。

## 19. 测试与验收

### 19.1 必跑门禁

按根 `AGENTS.md` 与 `docs/testing.md`：

- 提交前：`pnpm check` 与 `pnpm test:coverage` 必须通过。
- 涉及打包/产物声明时再跑 `pnpm run pack` 与 fresh import 校验；真实 CLI/浏览器/原生验证按各自 opt-in 授权单独记录证据，不冒称本轮运行。

### 19.2 单元/集成测试清单

- `config`：默认值（`0.0.0.0` / `39871`）、移除 `execPort` 后旧配置不崩溃、nodeId/displayName/token 自动规则、端口/bindHost/advertiseUrl 校验、peers 自排除用有效 advertise。
- `advertise`：具体 bindHost、无 hub 时网卡枚举、hub 路由源 IP（可注入 mock）、IPv4 过滤、失败回退、IP 变化重算。
- `invite`：格式解析/生成、默认端口、fragment token URL 编码、拒绝畸形/空 token/多余 path/query、`dsh-nets://`。
- `listener`：绑定地址/端口、token 401、未知路由 404、方法 405、`Cache-Control`/nosniff、关闭清理、EADDRINUSE 诊断。
- `ws`：握手、客户端掩码、文本/二进制帧、分片/大帧上限、ping/pong、close、异常帧拒绝。
- `native-exec`：`/exec` 未升级/未认证/错误 Upgrade 拒绝；101 后与假 daemon 双向收发；abort/超时清理；`resolveDshPackage` 对符号链接 bin 的 realpath 回归。
- `relay`：控制 WS hello/welcome/heartbeat/open、token/握手不兼容拒绝、重复 nodeId 替换、TTL/断开清理、pending 超时；两实例集成：node 的 `advertiseUrl` 设为 hub 不可达地址，node 仍能通过 relay 被 hub 探测/执行/Fork；node 重启重连；IP 变化 heartbeat 更新成员记录。
- `service`：relay 成员进入 `runtimePeers` 且 `transport='relay'`、`probePeer` 使用 `endpointOrigin`、`execPeers` 返回 relay origin、directory 不泄露 relay 本地端口、diagnostics 字段。
- `client`：`network-settings` 新字段值模型/校验；设置页创建/加入/离开流程；Hub 视图不显示 hubUrl/peers、Node 视图不显示 peers；高级区显示全部字段；network-model 解析新字段；selector 显示中继状态。
- 现有回归：`fork` / `attribution` / `workspace-shares` / `network-store` / `e2e` 按新 schema/protocol 更新并通过。

### 19.3 验收标准（Definition of Done）

1. Hub 与 Node 分别运行新版 DevKit，Node 粘贴 Hub 邀请码后：Hub 成员列表/诊断显示 Node 在线、`transport: relay`；Node 显示 Hub 在线；双方 `notes` 为空。
2. **Hub 无法主动访问 Node 的任何局域网地址时**，Hub 仍能探测 Node 健康、Fork 会话到 Node、在 Node 上执行 host-bound 工具（exec 升级经 relay）。
3. Node 的 `advertiseUrl` 自动变化（例如模拟换 IP / 修改自动探测结果）后，下一次心跳更新 Hub 成员记录，Hub 探测不中断；无需手工改 Hub 配置。
4. 仅监听一个配置端口（默认 `39871`）；`execPort` 不再存在于配置/UI/文档；DSH GUI Web 仍只监听 `127.0.0.1`。
5. 手动高级模式：无 Hub 时配置 `peers[]` 直连仍能发现、探测、Fork、执行；与 relay 模式互不干扰。
6. 关闭节点网络开关后：PeerListener/RelayClient/RelayHub/exec 子进程/定时器全部释放；重新开启无需重启 Host；工作区共享记录保留。
7. 旧 v2 节点被判不兼容并提示对齐版本；不保留旧协议降级路径。
8. `pnpm check`、`pnpm test:coverage` 通过；包 README 与 AGENTS 更新；真实双实例验证记录被测版本/环境/结果与未验证项。

## 20. 已知问题与顺手修复

1. **`resolveDshPackage` 符号链接解析**：`process.argv[1]` 是 nvm 的 `bin/dsh` 符号链接时，`createRequire(...).resolve('@deepseek-ai/dsh-exec-host')` 找不到 dsh 包内嵌套依赖，导致 exec bridge 报 `registry-unavailable`。修复：候选路径先 `realpathSync`，并加回归测试（用临时符号链接 fixture）。
2. **`discoverHub` 空字符串回退**：`raw.advertiseUrl ?? config.hubUrl` 改为 `||`；虽然新设计下 directory 始终返回有效 advertise，仍修复以免回归。
3. **peer 路由从 DSH Web 移出**：不要再让 peer 认证走 `peerAdmitted`（owner cookie 或 token）混合路径；独立 listener 只认 token，Host 栅栏问题自然消失。
4. **配置/文案残留**：删除 `execPort` / `networkExecPort` 相关 schema、UI、locale、README、测试 fixture；旧字段不再展示。
5. **当前环境里临时 SSH 反向隧道**：只属于本次人工验证环境，不能写进产品代码/文档/测试；新方案实现并验证后应撤掉。仓库文档示例统一使用占位地址。

## 21. 交接清单

接手 Agent 开始前：

- [ ] 从 `origin/feat/dev-kit-node-network` 新建独立 worktree/分支（遵守根 `AGENTS.md` 的 worktree 规则）。
- [ ] 阅读根 `AGENTS.md`、`packages/development/dsh-dev-kit/AGENTS.md`、包 `README.md` 的 “Multi-device node network”、`docs/plugin-development.md`、`docs/testing.md`。
- [ ] 确认本方案与仓库当前源码一致；若基线已变化，先记录差异再动手。
- [ ] 确认不把内部域名、内网 IP、个人绝对路径写进代码、测试、文档、提交信息；示例只用 `hub.example`、`192.0.2.x`、`my-workdir` 等占位。

实现中：

- [ ] 按第 18 节分阶段提交；每个阶段带对应单元测试。
- [ ] 保持 `@deepseek-ai/dsh-exec-host` 为可选 peer 依赖、运行时动态解析；不引入 DSH 私有 API。
- [ ] 任何跨进程/升级通道改动都处理取消、超时、断连、重复连接与资源清理。
- [ ] 若复用 `dsh-zen-remote` 的 MIT 代码，补充 NOTICE/许可声明。

交付前：

- [ ] `pnpm check`、`pnpm test:coverage` 通过；记录实际命令与结果。
- [ ] 包 README 与 AGENTS 已更新为已实现契约；本方案文档状态改为已实现或归档。
- [ ] 按 `docs/testing.md` 分别报告本地单测、打包/Loader、真实双实例（含 hub 无法直连 node）证据；未跑项标 `NOT RUN` 并说明授权/环境缺口。
- [ ] 提交信息只包含本次文档/实现范围，保留他人未提交改动。
