# DevKit 节点网络 v2：单端口、自动配置与 Hub 中继方案

> 状态：**待实现方案（临时提案）**，不是现行实现契约。按根 `AGENTS.md`，`docs/` 只记录已实现的契约；本提案暂存于独立文档分支用于评审和交接，合入 `main` 前应移除或迁回对应 issue/PR。实现完成后，把已实现的行为同步到 `packages/development/dsh-dev-kit/README.md` 的 “Multi-device node network” 和 `packages/development/dsh-dev-kit/AGENTS.md` 的节点网络约定。
>
> 基线/开发分支：`docs/dev-kit-node-network-v2-plan`（基于 `origin/feat/dev-kit-node-network`，已包含本文档）。开发直接在该分支对应的 worktree 进行，避免另起分支遗漏本文档。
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
- 一期只支持 IPv4（`bindHost` 只接受 `0.0.0.0` 或 IPv4 字面量，host 字段使用 IPv4 或域名）；IPv6 监听与地址解析后续再做。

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

- **`nodeId`**：创建/加入动作执行时，若为空则生成：`sanitize(hostname)`（只保留 `[A-Za-z0-9_.:@-]`，非法字符转 `-`，空则 `dsh`）+ `-` + 4 位随机 hex，总长 ≤64；由设置页的创建/加入动作写入，并通过 config editor 单次持久化。`NetworkService` 启动或配置变更时计算并缓存一个 `effectiveNodeId`：配置非空用配置值，为空则用同一算法生成一次并只在服务生命周期内保持稳定（配置清空/变化时才重算），所有 listener、RelayClient、自排除和握手统一使用它；不得在 `normalizeNetworkConfig()` 或每次读取配置时重新随机生成。正常 UI 流程不依赖运行时兜底，且该兜底会打警告、不写盘。
- **`displayName`**：为空时运行时取 `os.hostname()`（截断到 128 字符），UI 显示有效值；无需强制写回。
- **`token`**：Hub 创建网络时在设置页用 Web Crypto 生成 32 字节随机数的 base64url（`crypto.getRandomValues`，与 Host 校验规则完全一致）；通过 config editor 单次保存。`token` 为空时表示“未配置”，**不启动 PeerListener**；未配置引导状态不报错，只有 `hubUrl` 非空但 `token` 为空时才返回 `token-missing` 诊断 note。
- **`hubUrl`**：Hub 留空。Node 粘贴邀请码后由加入动作写入 hub origin（例如 `http://hub.example:39871`）。
- **`advertiseUrl`**：仅作为手动覆盖；空字符串不再被视为非法，运行时使用自动推导结果（见第 8 节）。
- **`peers[]`**：仅手动直连兜底；校验为不重复的 http(s) 源站，且不等于有效 `advertiseUrl`（按规范化 origin 比较）；非法项丢弃并记 `peer-invalid`。

### 6.3 校验

- `nodeId`：空字符串允许（未配置/待生成）；非空时匹配 `/^[A-Za-z0-9_.:@-]{1,64}$/`，非法 note `node-id-invalid`。
- `displayName`：≤128 字符。
- `token`：空字符串允许（仅未配置状态）；非空必须匹配 `/^[A-Za-z0-9_-]{32,128}$/`，拒绝空白/控制字符；`hubUrl` 非空时必须同时有合法 `token`。启用网络且 `hubUrl === '' && token === ''` 是合法的“未配置引导态”，保存不应被校验拦截。
- `bindHost`：`0.0.0.0` 或 IPv4 字面量；不接受 `::` 或其他 IPv6 字面量（非法 note `bind-host-invalid`）。是否为本机接口由监听结果校验，失败记入 `listener.lastError`。
- `port`：整数 `1..65535`，默认 `39871`；非法 note `port-invalid`。
- `advertiseUrl`：若手动填写，必须是裸 `http(s)` origin（无 path/query/hash/凭据，不接受 IPv6 字面量）；非法时记独立 note `advertise-invalid` 并忽略覆盖，回退自动值（不要复用 `peer-invalid`）。
- `hubUrl`：裸 `http(s)` origin，不接受 IPv6 字面量；非法 note `hub-invalid`；由邀请码生成时保证合法。
- `peers[]`：裸 `http(s)` origin，去重，不能等于有效 `advertiseUrl`；非法项记 `peer-invalid`。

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
- 普通 HTTP 请求设置合理的 `headersTimeout` / `requestTimeout`；升级握手单独设置 10s 超时，成功 101 后从 HTTP 超时中脱离，由 handler 管理（exec 长连接不设空闲超时，relay 控制面靠 Ping/Pong，relay 数据面由 pending 超时和连接关闭管理）。

### 7.2 安全边界

- 共享 token 授权全部 peer 能力：健康/目录查询、RPC/Fork 导入、exec 升级、relay 控制/数据连接；拿到 token 即等价于受信局域网内可调用节点执行能力，因此邀请码按敏感凭据处理，不写入日志/URL 路径。
- 一期节点网络使用明文 HTTP/WS/TCP，仅适用于受信局域网；不把它暴露到公网。需要跨公网时放在 TLS 反向代理后并使用 `dsh-nets://` 邀请链接（高级/后续）；反向代理必须同时透传 `/relay/control` 的 WebSocket Upgrade 和 `/relay/data`、`/exec` 的自定义 HTTP Upgrade（保留 `Upgrade`/`Connection` 头，配置足够长的读取超时，不把长连接当成普通请求超时）。
- 独立 listener 不挂 owner cookie、不注册任何 owner 路由；owner 状态/诊断/工作区共享仍走 DSH Web 的 owner 鉴权。
- 控制面/数据面协议上限固定为：控制消息最大 64 KiB；每成员 pending 最多 64 个、并发隧道最多 256 条；控制 WS 首帧 `hello` 超时 10s；pending 超时 10s。超限时销毁对应 socket/拒绝新连接并记录错误，避免半开连接与内存无限增长。
- token 变化（重载配置）时必须关闭该 token 下已建立的 relay 控制 WS、所有 relay 数据隧道与 exec 升级连接，不能继续复用已认证的旧连接。

### 7.3 Owner 路由（仍在 DSH Web 服务）

以下 owner-only 路由保留在 DSH Web 上，仍用现有 `ownerAdmitted`：

- `GET|POST /dev-kit/api/network`（state / 节点选择）
- `GET|POST /dev-kit/api/network/workspaces`
- `GET /dev-kit/api/network/diagnostics`
- `GET /dev-kit/api/network/events`（SSE）
- `POST /dev-kit/api/network/fork`（owner 发起 Fork 到目标节点）

**从 DSH Web 上移除** `/health`、`/directory`、`/rpc` 的 peer 注册（它们改由独立 listener 提供），避免重复路由、回环信任栅栏和 token 路径混用。

## 8. 自动对外地址

新增纯函数模块建议：`src/network/advertise.ts`，探测依赖（UDP connect / 网卡枚举 / 时钟）可注入以便测试。

```text
effectiveAdvertiseUrl(config, env?) =
  config.advertiseUrl 非空且合法 ? normalize(config.advertiseUrl)  // 可保留手动 https origin
  : `http://${detectAdvertiseHost(config)}:${config.port}`
```

`detectAdvertise(config)` 返回 `{ host, source, candidates }`，选择优先级：

1. `config.bindHost` 是具体 IPv4 地址（不是 `0.0.0.0`）→ 使用该地址，`source: 'bind'`。
2. `config.hubUrl` 非空 → 解析 hub 的 host:port（DNS 解析后优先取 IPv4 A 记录），对目标做一次 UDP `connect`（不发送数据包），1s 超时内读取 `socket.address().address`，完成后立即关闭 socket；要求返回 IPv4 且不是链路本地地址，`source: 'hub-route'`。
3. 否则（Hub 自己或无 `hubUrl`）→ 通过一次指向文档保留地址 `192.0.2.1:9` 的无包 UDP `connect` 探测默认路由源 IP（不要求外网可达）；成功且为合法 IPv4 时 `source: 'default-route'`。
4. 否则枚举 `os.networkInterfaces()` 的非内部 IPv4 地址，跳过 `169.254.0.0/16`、跳过 `docker*` / `br-*` / `veth*` / `virbr*` / `vmnet*` 等常见容器/虚拟网卡名，取剩余第一个；`source: 'interface'`。
5. 全部失败 → `127.0.0.1`，`source: 'loopback'`（仅用于本机回环/诊断，不是跨机可达地址）。

规则：

- 自动值**不写回配置**；`diagnostics`、`state`、`directory`、`hello` 中返回有效值。
- `candidates` 始终收集当前所有非内部 IPv4 地址（按上面优先级排序）并放入 `diagnostics.listener.advertiseCandidates`；`advertiseSource` 标明来源。有效地址是回环地址（`127.0.0.0/8`，无论来源是手动、bind 还是回退）或来自常见虚拟网卡时，设置页/诊断显示警告“仅本机/当前网段可达，请检查高级设置”；多网卡、WSL、VPN（含 NetBird）选错出口时由用户手动覆盖 `advertiseUrl`。
- 每次探测周期、配置变更、`hubUrl` 变更时重新计算；若变化，下一次控制面心跳立即上报新 `advertiseUrl`。
- `bindHost` 为具体 IP 时，advertise 默认用同一 IP；手动 `advertiseUrl` 始终优先。
- `advertiseUrl` 不能是 `0.0.0.0`；示例占位：`http://192.0.2.10:39871`。
- 手动 `advertiseUrl` 可以是 `https://` origin（例如反向代理入口），此时邀请码使用 `dsh-nets://` 并按 https URL 的 host/端口生成，不要再用 `config.port` 二次拼接端口。

## 9. 邀请链接与入网流程

新增纯函数模块建议：`src/network/invite.ts`（参考 dsh-zen-remote 的 `parseInviteUri` 思路，按我们的简单格式实现）。

### 9.1 格式

```text
dsh-net://<host>[:port]#<token>
dsh-nets://<host>[:port]#<token>   # 可选：hub 前有 HTTPS/WSS 反代时
```

- `dsh-net://` 映射 `http://host:port` / `ws://host:port`，省略 `:port` 按 `39871`（`DEFAULT_NETWORK_PORT`）。
- `dsh-nets://` 映射 `https://` / `wss://`，省略 `:port` 按标准 HTTPS 端口 `443`；使用非 443 的反代端口时必须显式写端口。
- `token` 放 URL `#fragment`，必须 `encodeURIComponent`；解析时 `decodeURIComponent`。token 不进入请求路径、不出现在访问日志。
- 生成邀请码时直接从**有效 `advertiseUrl` origin** 转换：`http:` → `dsh-net:`，`https:` → `dsh-nets:`；保留该 URL 的 host 和显式非默认端口，不再附加 `config.port`（避免自动地址已在 URL 包含端口时重复拼接）。省略端口规则：`dsh-net` 的 39871、`dsh-nets` 的 443 可省略，其余必须保留。
- 拒绝：无 scheme、非 `dsh-net`/`dsh-nets`、空 host、非法端口、空 token、IPv6 字面量、带 path/query 的多余内容（可选支持单个尾部 `/`）；解析出的 token 还必须满足第 6.3 节的格式。
- 占位示例：`dsh-net://hub.example:39871#EXAMPLE_TOKEN`。

### 9.2 交互

- **创建网络（Hub）**：用户点「创建网络」→ 设置页一次组装完整配置：`enabled=true`；`nodeId` 为空则按 6.2 生成；`token` 为空则用 Web Crypto 生成；清空 `hubUrl`；通过现有 config editor **单次保存**，Host 收到一次 volatile 更新后启动监听。UI 基于保存后的有效 `advertiseUrl` 生成并显示邀请码。
- **加入网络（Node）**：用户粘贴邀请码 → `invite.ts` 纯函数解析并校验 `hubUrl` + `token` → 设置页一次写入 `enabled=true`、`hubUrl`、`token`、`nodeId`（为空时生成）并单次保存；随后 RelayClient 自动连接。不要先保存半成品再由监听器/心跳反复生成身份。
- **离开网络**：清空 `hubUrl` **和 `token`**（保留 `nodeId`、`displayName`、`advertiseUrl`、`peers` 等），保持 `enabled=true`，保存后回到未配置引导态；RelayClient 停止、listener 关闭。这样离开后不会因为残留 `token` 又自动变成 Hub。若用户需要重新加入/仅手工直连，再走加入或高级设置。
- **手动模式**：高级设置可直接编辑 `hubUrl`、`token`、`peers[]`、`bindHost`、`port`、`advertiseUrl`。`hubUrl === '' && token !== ''` 的节点本身具备 Hub 能力（会生成邀请码，即使同时配置了 `peers[]`），文档与 UI 明确说明这一点。

## 10. 节点注册、心跳与成员表

不再要求 Hub 在 `peers[]` 中手动列出每个 Node。改为 Node 通过控制面 WebSocket 主动注册：

- Node 启动（且 `enabled && hubUrl && token`）后连接 `ws(s)://<hub host>:<port>/dev-kit/api/network/relay/control`。
- WebSocket 握手成功后 Node **立即发送 `hello`**（不等 `welcome`）；Hub 校验通过后回复 `welcome`，之后才进入心跳阶段：Node 收到合法 `welcome` 后每 5s 发送 `heartbeat`。若 Node 在 10s 内未发出合法 `hello`，或 Hub 在 10s 内未返回合法 `welcome`，各自关闭连接并按退避重连。
- `hello` 必须包含：`nodeId`、`displayName`、`advertiseUrl`、`port`、`workspaces`、`protocolVersion`、`pluginVersion`、`capabilities`。
- `heartbeat` 至少包含：`advertiseUrl`、`workspaces`、时间戳；Hub 用其更新成员记录和 TTL。
- Hub 收到 `hello` 后校验共享 token 与完整握手（复用 `parseHandshake`），并要求 HTTP 头 `X-Dev-Kit-Node-Id` 与 `hello.nodeId` 完全一致；不兼容则关闭 WS（1008）并记录原因，不进入成员表。
- Hub 内存维护 `Map<nodeId, RelayMember>`，字段：`nodeId`、`displayName`、`advertiseUrl`、`port`、`handshake`、`workspaces`、`lastSeen`、`controlSocket`、`relayServer`、`relayPort`、`pending: Map<id, {socket, timer}>`、`tunnels: Set<{id, localSocket, remoteSocket}>`。
- 心跳 TTL 15s（3 个周期）或控制连接关闭 → 移除成员并销毁其 relay server、pending 与全部已建立隧道。
- 同一 `nodeId` 重连：替换旧连接，先销毁旧控制连接对应的 relay server/隧道/pending，再登记新成员。
- `nodeId === 本机有效 nodeId`、空、或不符合 6.3 规则：拒绝（防自连/脏身份）。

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
| Node → Hub | `{ "type": "hello", "nodeId", "displayName", "advertiseUrl", "port", "workspaces", "protocolVersion", "pluginVersion", "capabilities" }` | 注册/重连；WS 建连后首帧 |
| Hub → Node | `{ "type": "welcome", "hubNodeId", "hubDisplayName", "protocolVersion", "pluginVersion", "capabilities" }` | 握手成功；携带 Hub 自身握手信息供 Node 对称校验 |
| Node → Hub | `{ "type": "heartbeat", "advertiseUrl", "workspaces", "at" }` | 每 5s；IP/workspaces 变化时立即发；仅在合法 `welcome` 后 |
| Hub → Node | `{ "type": "open", "id": "<random>" }` | 要求 Node 拨一条数据连接 |
| Hub → Node | `{ "type": "error", "code": "..." }`（可选） | 例如协议不兼容/成员数超限说明 |

- Hub 校验 `hello.nodeId` 与 HTTP 头 `X-Dev-Kit-Node-Id` 一致；Node 收到 `welcome` 后用同一个 `parseHandshake` 校验 `hubNodeId`、`protocolVersion`、`pluginVersion`、`capabilities`，不匹配时关闭 1008，记录 `relayClient.lastError`（例如 `hub-incompatible:<reason>`），按退避重连并在 UI 明确提示两端版本不兼容，而不是无限静默重连。
- Node 只有在完成 WS 握手后立即发 `hello`、收到合法 `welcome` 后才发送 `heartbeat`；Hub 只有在收到并校验合法 `hello` 后才发送 `welcome` 和 `open`。任何非法 JSON、类型错误、状态顺序错误（如未 `hello` 先发 `heartbeat`）都关闭 1008。
- WebSocket 保活：10s 发送 Ping，15s 未收到 Pong 则关闭并重连；关闭/错误触发指数退避重连（1s → 2s → 5s → 10s → 30s，±20% jitter；成功后重置）。
- 控制面最大消息 64 KiB；`hello` 超过即拒绝。
- 连接成功后立即发 `hello`（最新状态），不要等下一个心跳周期。
- 断线期间 Node 继续保留本地服务；重连后 Hub 重新探测（`refreshHealth`）。
- Hub 侧 token 变化时立即关闭旧 token 建立的所有控制连接（1008）并销毁其 relay 资源；Node 侧 token 变化时主动断开旧连接并用新 token 重连。

### 11.2 数据面：反向 TCP 通道

Hub 侧为每个在线中继成员创建本地 TCP relay listener：

```text
net.createServer().listen(0, '127.0.0.1')  →  relayPort
relayOrigin = http://127.0.0.1:<relayPort>
```

当本地有连接进入 relay listener：

1. 先检查该成员 `pending.size < 64` 且 `tunnels.size < 256`；超限直接销毁本地 socket 并记录诊断错误。未超限时生成 `id = randomUUID()`，**立即 `socket.pause()`**（防止本地 HTTP 客户端在 open/data 建好前写入的请求字节丢失），把 `{ socket, timer }` 放入 `member.pending[id]`，设 10s 超时。
2. 通过该成员控制面 WS 发送 `{ "type": "open", "id" }`。
3. Node 收到 `open` 后，向 Hub 发起：
   `GET <hubOrigin>/dev-kit/api/network/relay/data?id=<id>`
   带 `Authorization: Bearer <token>`、`X-Dev-Kit-Node-Id: <nodeId>`、`Connection: Upgrade`、`Upgrade: dev-kit-relay/1`。
4. Hub 在 `/relay/data` Upgrade 处理中校验 Bearer token（listener 恒定时间比较）、`X-Dev-Kit-Node-Id` 对应成员、`Upgrade` 类型、`id` 属于该成员的 pending；校验失败返回非 101（401/404/409）并销毁连接。成功则写 `HTTP/1.1 101 Switching Protocols`（`Upgrade: dev-kit-relay/1`），取出并移除 pending 与超时；若 upgrade 的 `head` 非空先写入本地 socket，然后把本地 socket 放入 `member.tunnels`，双向 `pipe()`（`pipe()` 会恢复 paused socket 的读取），并把 `localSocket`/`remoteSocket` 的 `close`/`error` 统一接入清理函数。pending 的 `id` 只能消费一次。
5. Node 侧 `/relay/data` 请求收到 101 后，取 `upgrade` 事件的 `(res, socket, head)`；连接本机 peer listener（`bindHost` 为具体 IP 用该 IP，否则 `127.0.0.1:<config.port>`）。连接成功后若 `head` 非空先写入本机目标 socket，再双向 `pipe()`。`head` 不能丢弃，否则会丢失 Hub 侧提前写入的请求或响应字节。
6. 任一端关闭/错误：销毁另一端 socket 并从 `tunnels`/`pending` 移除；若 pending 超时、控制 WS 断开、同 nodeId 重连、token 轮换、配置热更新或模块 dispose，清空该成员全部 pending 与隧道并销毁两端 socket（只关闭 relayServer 不够，已 accept 的 socket 必须显式 destroy）。

关键性质：

- Hub 的 `NetworkService` 把 `relayOrigin` 当作该成员的 HTTP 源站；现有 `fetch`、`/rpc`、Fork、exec 升级都可以透明穿过，不需要理解上层协议。
- 背压由 TCP socket 的 `pipe()` 自然处理；不需要自研流控/ARQ。`pause()` 只用于配对前短暂缓冲，配对后立即交给 `pipe()`。
- 连接复用：Node 的 fetch 客户端（undici）与本地 relay 端口默认 keep-alive；同一 relay 本地 TCP 连接可被多个 HTTP 请求复用，exec 升级连接保持长连接直到工具会话结束。
- 每次 `open` 对应一条独立 TCP 连接，天然隔离并发请求。

### 11.3 NetworkService 接入

- `RuntimePeer` 增加 `key: string`、`transport: 'direct' | 'relay'`、`endpointOrigin: string`；`url` 仅保留显示用的 `advertiseUrl`。`key` 规则：`relay:<nodeId>`；direct peer 为 `direct:<规范化 endpointOrigin>`（本地 Hub 自身若作为 Node 侧 peer 使用 `direct:<hubUrl>`）。所有 `probes`/`healths`/`failures`/`lastErrors`/`diagnostics rows` 都按 `key` 索引，**不得再按显示 URL 索引**，否则 relay 成员的 `advertiseUrl` 重复或变化时会串状态。
- Hub 的 `runtimePeers()` 合并：
  - 配置 `peers[]`（`transport: 'direct'`，`endpointOrigin = url`；手动 peers 填完整源站，含端口，通常为 `http://192.0.2.20:39871`，未写端口时按 URL 默认端口处理，不做猜测）；
  - `RelayHub.members()`（`transport: 'relay'`，`url = advertiseUrl`，`endpointOrigin = relayOrigin`）；
  - 如果本机配置了 `hubUrl`，`discoverHub()` 发现的 Hub 自身节点按 `direct` 处理：**`endpointOrigin` 使用 `config.hubUrl`**，目录中的 Hub `advertiseUrl`/展示名仅用于显示；其他发现节点按其 advertise URL 直连。
- 身份去重与自排除：探测获得 `nodeId` 后按 `nodeId` 去重，同一 `nodeId` 同时存在 relay 与 direct 候选时 **relay 优先**（隐藏/跳过 direct 项）；`nodeId === 有效 nodeId` 或规范化 `endpointOrigin`/`url` 等于有效 `advertiseUrl` 的候选视为自身，不进入运行时列表。自排除使用有效 `advertiseUrl` 而不是原始配置值。
- `probePeer()` 对 `transport: 'relay'` 的成员请求 `endpointOrigin + '/dev-kit/api/network/health'`，探测超时用 3000ms（中继首包需经过控制面 open + 新数据连接往返，原 800ms 过紧）；`direct` 用 `url`，保留 800ms。
- `execPeers()` 返回 `{ id, name, origin: endpointOrigin }`；`NetworkExecBridge` 使用该 `origin` 建立 exec 升级连接。
- `directory()` 返回本机有效 `advertiseUrl` + 所有 peer 的显示用 `advertiseUrl`（对 relay 成员不暴露 `127.0.0.1:relayPort`）。
- `NetworkNodeView` 增加 `transport: 'local' | 'direct' | 'relay'`；客户端解析与 UI 显示「经 Hub 中继」。
- `NetworkPeerDiagnostics.source` 增加 `'relay'`；新增 `transport` 字段。
- `NetworkDiagnostics` 增加：
  - `listener: { listening: boolean; bindHost: string; port: number; advertiseUrl: string; advertiseSource: 'manual' | 'bind' | 'hub-route' | 'default-route' | 'interface' | 'loopback'; advertiseCandidates: string[]; lastError: string | null }`
  - `relayMembers: Array<{ nodeId: string; displayName: string; advertiseUrl: string; lastSeen: number; relayPort: number }>`
  - `relayClient: { connected: boolean; hubUrl: string | null; lastError: string | null; lastConnectedAt: number | null; reconnectAttempt: number }`

## 12. 工具执行通道（exec over HTTP Upgrade）

`src/network/native-exec.ts`：

- 删除独立 `ExecBridgeServer` 的 `net.createServer` 监听与 `execPort` 配置；改为 PeerListener 上的 HTTP Upgrade handler（路径 `/dev-kit/api/network/exec`）。
- 升级请求头：
  ```text
  Connection: Upgrade
  Upgrade: dev-kit-exec/1
  Authorization: Bearer <token>
  ```
- 服务端：listener 鉴权通过后，写 `101 Switching Protocols`（`Upgrade: dev-kit-exec/1`），spawn `@deepseek-ai/dsh-exec-host/daemon.js serve --stdio`（沿用现有 `resolveNativeDaemon()` 的 node/ripgrep 逻辑）；服务端 `upgrade` 事件的 `head` 若非空，先写入子进程 stdin。之后 socket ↔ child stdin/stdout pipe；stderr 记日志；socket 关闭/错误时 `SIGTERM` 子进程并清理监听。101 后不设空闲超时，长工具执行可持续到退出或显式 cancel。
- 移除旧的 `dev-kit-exec-host/1` 首行 JSON 认证魔法；HTTP Upgrade 的 Bearer token 已完成认证。
- 客户端 `openExecChannel(origin, token, signal)`：
  - 使用 `http.request` / `https.request` 向 `origin + '/dev-kit/api/network/exec'` 发起带 `Upgrade` 头的请求；
  - 握手阶段设置 10s 超时（收到 101 后清除，不限制执行时长）；`upgrade` 事件拿到 `(res, socket, head)` 后返回现有 `NativeExecChannel` 形状：`input: PassThrough`、`output: PassThrough`（**若 `head` 非空先 `output.write(head)`，再 `socket.pipe(output)`**，确保不丢 daemon 早期输出）、`security: { kind: 'authenticated-transport' }`、`ended` promise、`close()`；
  - 非 101 响应、握手超时、中止按现有语义 reject/abort；`signal` abort 或 `close()` 时销毁 socket、结束流并清定时器。
- `NetworkExecBridge` 不再自建 server；PeerListener 生命周期关闭时同时关闭所有 exec 升级连接与 daemon。
- 对 relay 成员：`origin` 是 `relayOrigin`；升级请求穿过本地 relay → `/relay/data` → Node 本机 listener，Node 本机 listener 再次校验 token 并进入同一个 exec 升级 handler。
- **顺手修复 `resolveDshPackage`**：当前直接用 `process.argv[1]` 做 `createRequire` 锚点；当 DSH 通过 nvm 的符号链接 `bin/dsh` 启动时解析不到嵌套的 `@deepseek-ai/dsh-exec-host`，导致 execHost `registry-unavailable`。修复：对候选路径先 `realpathSync`（失败回退原路径），并补充 `DSH_INSTALL_PATH` 的目录/`package.json` 解析回归测试。

## 13. 发现与节点视图

- Node（配置了 `hubUrl`）仍用 `GET <hubUrl>/dev-kit/api/network/directory`（Bearer token）获取 Hub 的有效 `advertiseUrl`、Hub 自身信息和成员列表；该请求走 node→hub 出站方向。
- Node 把目录返回的 Hub 自身注册为 direct peer 时，**探测/执行/ Fork 的 `endpointOrigin` 使用已可达的 `config.hubUrl`**，目录里的 Hub `advertiseUrl` 只做显示；这样即使 Hub 自动探测的对外地址选错网卡，只要 Node 能拿到目录，Node 侧仍显示 Hub 在线。目录本身必须返回有效 `advertiseUrl`，不再保留空字符串回退或旧格式兼容处理。
- Hub 的 `directory()` 返回：Hub 有效 `advertiseUrl` + `peers[]`（静态手动 peers + 已注册 relay 成员的显示 `advertiseUrl`）。
- 通过 Hub 加入的成员在 Hub 侧状态为 `online`（经 relay 探测）且 `transport: 'relay'`。
- Node 侧发现的其他 relay 成员：先按目录里的 `advertiseUrl` 直连探测；若不可达则显示离线（一期不做叶子间中继）。同一 `nodeId` 若同时是本机已配置的 direct peer 或 relay 成员，按 11.3 的去重规则处理。
- IP 变化：Node 下一次 `heartbeat` 携带新 `advertiseUrl`，Hub 更新成员记录与目录；Hub 探测通过 `relayOrigin` 不依赖该 IP。
- `dev_kit_network_state` 工具返回的 `nodes[]` 应包含 `transport` 字段；Hub 成员在线状态基于 relay 探测结果。
- 选择节点/Fork/执行工具前的 `workspaceLinked` 判定逻辑保持不变（仍按 `sharedId` 匹配）。

## 14. 设置页交互

入口仍是 DevKit 设置页的「节点网络」分组（`src/client/settings.tsx` + `network-settings.ts` + `locale.ts`）。遵循 `packages/development/dsh-dev-kit/AGENTS.md` 的统一设置约定：一个分组、一个开关在首位、关闭时选项置灰、用官方设置原语、有限取值用选择控件。

### 14.1 普通视图（按配置自动推导，不新增持久化 role）

- `network.enabled === false`：仅显示开关。
- 启用且 `token === '' && hubUrl === ''`：**未配置引导**（合法的已保存状态），提供两个按钮：
  - **创建网络**：生成/补全 `nodeId`、`token`，设置 `enabled=true`、清空 `hubUrl`，通过 config editor 单次保存；刷新后进入 Hub 视图。
  - **加入网络**：显示邀请码输入框 + 「加入」按钮；解析成功后一次写入 `enabled=true`、`hubUrl` + `token` + 补全 `nodeId`，单次保存后进入 Node 视图。
- 启用且 `token === '' && hubUrl !== ''`：不完整配置，显示 `token-missing` 警告；不启动 listener/RelayClient，提供重新加入或高级设置入口。
- 启用且 `hubUrl === '' && token !== ''`：**Hub 视图**
  - 只读显示有效 `advertiseUrl` 与 `advertiseSource`（来自 diagnostics）；`loopback`/虚拟网卡警告时提示检查高级设置；
  - 显示邀请码（只读输入框 + 复制按钮；邀请码由有效 `advertiseUrl` origin 转换生成，不重复拼接端口）；
  - 显示已注册成员列表/在线状态（来自 diagnostics 定时刷新）；
  - **不显示** `hubUrl`、`peers`、`execPort` 输入框。
- 启用且 `hubUrl !== '' && token !== ''`：**Node 视图**
  - 显示 Hub 地址、连接状态（已连接 / 重连中 / 未连接 / 版本不兼容）、有效 `advertiseUrl`；
  - **不显示** `hubUrl` 编辑框（或只读）、`peers`、`execPort` 输入框；
  - 提供「离开网络」：清空 `hubUrl` 和 `token`（保持 `enabled=true`，保留 `nodeId`/`displayName` 等），保存后停止 RelayClient 并回到未配置引导，不会残留成 Hub。
- 高级设置（折叠 disclosure / 子区块）展示全部原始字段：`nodeId`、`displayName`、`token`（掩码/密码输入）、`hubUrl`、`bindHost`、`port`、`advertiseUrl`（空=自动）、手动 `peers[]`。在 Hub 视图配置 `peers[]` 仍允许，此时该节点同时具备 Hub 能力与手动直连节点。
- 删除 `networkExecPort` 字段与相关 locale key；新增 `networkBindHost`、`networkPort`、邀请码/复制/创建/加入/成员状态/中继状态等中英文文案。
- 诊断对话框展示 `listener`（含 `advertiseUrl`、`advertiseSource`、`advertiseCandidates`、`lastError`）、Hub 连接状态、`relayMembers`、每个 peer 的 `transport` 与最近错误。

### 14.2 数据读取

- 设置页草稿值来自配置；有效地址/监听状态/成员/中继状态来自 `GET /dev-kit/api/network/diagnostics`（owner-only）。
- 设置页在挂载、保存配置与创建/加入/离开动作后立即读取一次 `diagnostics`；**设置页可见且 `enabled=true` 时每 3s 轮询一次 diagnostics**，页面卸载或隐藏时停止，组件卸载时 abort 在途请求。成员在线状态/中继重连状态通过该轮询刷新，不依赖会话 SSE；不扩展会话 SSE 载荷。诊断对话框复用同一份最新 diagnostics。

### 14.3 校验与保存

- `network-settings.ts` 纯值模型新增 `networkBindHost`、`networkPort`，删除 `networkExecPort`；邀请码解析/校验复用 `invite.ts` 纯函数；创建/加入动作生成完整配置并通过现有 config editor 单次保存，保存仍用 `NETWORK_SETTING_PATHS` 映射到 `['network', 'bindHost']` / `['network', 'port']` 等路径。
- 调整 `networkSettingsErrors`：`enabled=true` 且 `token`/`hubUrl` 都为空时**不报 `invalidNetworkToken`**，允许保存未配置引导态；`nodeId` 为空不报错（未配置/待生成）；只有 `hubUrl` 非空但 `token` 为空时报错/note。非空 token、nodeId、bindHost、port、advertiseUrl、hubUrl 按 6.3 校验；非法 `advertiseUrl` 提示使用独立文案（与非法 peer 区分）。
- 保存邀请码/创建/加入/离开动作后，需要触发配置重载（现有 config editor 的 volatile 更新）；显示失败原因（非法邀请码、端口占用、token 缺失、监听失败等）。监听失败不回滚已保存配置，显示诊断错误并允许用户修改端口/地址。

## 15. 生命周期与配置热更新

`src/network/index.ts` 的 `integrateNetwork()`：

- 继续使用 `readConfig` 读取 volatile `network` 配置；`loader/volatile-update` 时 `reconcile()`：
  - `enabled && token` 成立性变化 → 启动/关闭 `PeerListener`；`token` 值变化时关闭旧 token 下所有控制 WS、relay 隧道与 exec 升级连接（Hub 侧 1008 断开旧成员，Node 侧用新 token 重连）；
  - 配置 `nodeId` 变化 → 重新计算并缓存 `effectiveNodeId`（清空时按 6.2 生成并保持稳定），断开旧身份的控制连接并重建/重连；
  - `hubUrl` 变化 → 重连 `RelayClient`（关闭旧 WS/data 连接，按新 hub 建立）；清空时停止 RelayClient；
  - `port`/`bindHost` 变化 → 关闭旧 listener（含 exec 升级连接与 relay 数据连接），按新值重建；
  - `peers[]` 变化 → 重新探测（现有逻辑）；
  - `advertiseUrl` 或有效自动地址变化 → 重新计算有效地址，触发 heartbeat/diagnostics 更新。
- 关闭模块（`enabled=false`）：停止探测定时器、RelayClient/RelayHub、PeerListener、exec 升级 handler；保留 owner 路由与已保存配置/工作区共享记录；不删除存储。
- 插件卸载/dispose：关闭 listener、所有 WS/socket、relay server、exec daemon 子进程、定时器；等待关闭完成再返回（遵循现有 `NetworkService.dispose` 风格）。
- 失败降级：listener 监听失败记录 `lastError` 并退避重试；exec-host 不可用保持现有诊断 `available:false` 与重试；不影响 DSH GUI 正常使用。

## 16. 协议版本与能力

- `NETWORK_PROTOCOL_VERSION`: `2` → **`3`**（不兼容变更：端口/路由/exec 升级/中继）。
- `NETWORK_SCHEMA_VERSION`: `1` → **`2`**（响应/状态 DTO 新增 `transport`、`listener`、`relayMembers` 等）。所有节点网络 wire DTO（`NetworkHealth`、`NetworkDirectory`、`NetworkState`、`NetworkSessionView`、`NetworkDiagnostics` 等）统一输出 `schemaVersion: 2`；工作区共享响应结构未变，保持自身版本。
- `NETWORK_CAPABILITIES` 最终确定为：
  ```ts
  ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'exec.upgrade', 'relay.control', 'relay.data']
  ```
  明确移除仅 owner 使用的 `diagnostics`、`events` 作为 peer 必需能力；`tools.execute` 仍为 501 占位，不列入能力表。
- 握手严格相等：协议不匹配、能力缺失、字段非法都判不兼容；旧 v2 节点显示不兼容并拒绝选择/执行/共享建议/Fork。控制面 `welcome` 同样携带 Hub 握手信息，Node 对称校验协议版本/能力，不兼容时记录 `hub-incompatible:<reason>`。
- 持久化 `NetworkStore` 的记录结构没有变化，**保持记录 `schemaVersion = 1`**，不做批量 quarantine，避免无谓清空已有的会话选择、归因与 Fork 记录；它和 wire 的 `NETWORK_SCHEMA_VERSION` 是两个独立版本。
- 更新所有网络测试与 fixture 中的 wire schema/protocol 常量；无需改 store 记录版本。

## 17. 代码改动地图

路径均相对 `packages/development/dsh-dev-kit/`：

| 文件 | 改动 |
| --- | --- |
| `src/network/types.ts` | 配置字段、默认值、`NETWORK_PROTOCOL_VERSION=3`、`NETWORK_SCHEMA_VERSION=2`、能力表、relay 控制消息类型、`NetworkNodeView.transport`、`NetworkPeerDiagnostics.transport/source`、`NetworkDiagnostics.listener`（含 `advertiseSource/advertiseCandidates`）/`relayMembers/relayClient` |
| `src/network/config.ts` | 新 `NetworkConfigSchema`（`bindHost`/`port`/移除 `execPort`）、IPv4-only 校验、自动值规范化与 `effectiveNodeId` 稳定缓存入口、有效 `advertiseUrl` 计算入口 |
| `src/network/advertise.ts`（新） | 自动对外地址探测（手动覆盖 / 绑定 IP / 对 hub 路由源 IP / 默认路由源 IP / 网卡枚举 / loopback 回退）与候选列表、重算逻辑，纯函数 + 可注入接口 |
| `src/network/invite.ts`（新） | `dsh-net://`（默认 39871）/ `dsh-nets://`（默认 443）解析与从有效 `advertiseUrl` 生成、token fragment 编解码、校验；浏览器端可安全导入（不依赖 Node 内置模块） |
| `src/network/listener.ts`（新） | 独立 HTTP server、路由分发、token 鉴权、HTTP/升级握手超时、`upgrade` 事件分发（exec / relay control / relay data，处理 `head`）、监听错误处理与关闭已升级连接 |
| `src/network/ws.ts`（新） | 自行实现最小 RFC6455 服务端/客户端编解码（不复制 `dsh-zen-remote` 代码；若复制则补 NOTICE）：握手校验、文本/二进制帧、客户端掩码、分片重组、控制帧约束、ping/pong、close、64 KiB 消息上限 |
| `src/network/relay-hub.ts`（新） | `/relay/control` 成员表、`hello/welcome/heartbeat/open` 状态机与对称握手校验、TTL、每成员 loopback TCP relay listener、pending（先 pause）/open 配对、`/relay/data` 升级处理与 `head`/隧道跟踪、上限与全量清理、token 轮换断开旧连接 |
| `src/network/relay-client.ts`（新） | Node 侧控制 WS 连接、建连后立即发 hello、校验 welcome 握手、心跳、重连退避、`open` → `/relay/data` → 本机 listener（处理 `head`）pipe、ping/pong、token/配置变化重连 |
| `src/network/service.ts` | 有效 advertise 与 `effectiveNodeId`、`RuntimePeer.key/endpointOrigin/transport`、probes/healths/diagnostics 全按 `key` 索引、relay 优先按 nodeId 去重、`probePeer` 分 transport 超时、`execPeers` 返回 origin、Hub 自身以 `config.hubUrl` 作为 direct endpoint、目录/节点视图更新 |
| `src/network/routes.ts` | 拆出 peer 路由 handler 供 listener 使用；DSH Web 仅保留 owner 路由；移除 Web 上的 peer `/health` `/directory` `/rpc` 注册 |
| `src/network/native-exec.ts` | HTTP Upgrade 服务端/客户端、移除 `ExecBridgeServer` raw TCP 与 `execPort`、`head` 转发与流包装、握手超时与长连接清理、`resolveDshPackage` realpath 修复 |
| `src/network/index.ts` | 生命周期接线：创建/销毁 PeerListener、RelayHub、RelayClient、exec handler；volatile reconcile（token/nodeId/port/bindHost/hubUrl 变化时断开旧连接）；SSE/状态通知 |
| `src/network/store.ts` | 不升记录 schemaVersion（维持 1）；确认存储结构未变并更新必要测试 fixture |
| `src/index.ts` | 配置 schema 已引用 `NetworkConfigSchema`；如需导出新类型/常量同步导出 |
| `src/client/network-settings.ts` | 新增 `networkBindHost`/`networkPort`，删除 `networkExecPort`；未配置引导态校验、邀请码解析/单次保存的 create/join/leave 纯逻辑、Web Crypto token 生成、有效地址/端口显示 |
| `src/client/settings.tsx` | 节点网络分组重做：创建/加入引导、Hub/Node 视图、邀请码复制、成员状态、离开清理 hubUrl+token、高级折叠区；移除旧平铺字段；页面可见时 3s 轮询 diagnostics |
| `src/client/locale.ts` | 新增/调整中英文文案（含未配置引导、版本不兼容、地址警告、独立 advertise 错误），删除 `networkExecPort*` |
| `src/client/network-model.ts` / `network-store.ts` | 解析 `transport`、`listener`（含 `advertiseSource/advertiseCandidates`）、`relayMembers`、`relayClient` 等新字段 |
| `src/client/network-selector.tsx` | 节点行显示中继/直连/本机状态（至少 tooltip/副标题） |
| `tests/network/*` | 更新现有 service/routes/native-exec/config/store/integrate/e2e/fork/attribution 测试；新增 advertise/invite/listener/ws/relay/exec 升级测试，覆盖第 19.2 节边界 |
| `tests/client/*` | 更新 settings/network-model/network-selector/workspace-share 测试；新增引导流程、未配置态保存、离开网络、邀请码端口、diagnostics 轮询纯逻辑测试 |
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

- `config`：默认值（`0.0.0.0` / `39871`）、配置只保留新字段（不含/不读取 `execPort`）、nodeId/displayName/token 自动规则、**`effectiveNodeId` 在多次读取配置间保持稳定**、token 字符/长度校验、bindHost 对 `::`/IPv6 拒绝、`advertiseUrl` 非法使用独立 note、未配置引导态（enabled 且 token/hubUrl 空）校验通过、`hubUrl` 非空缺 token 报错、peers 自排除用有效 advertise。
- `advertise`：具体 bindHost、无 hub 默认路由源 IP、多网卡/虚拟网卡过滤与候选排序、hub 路由源 IP（可注入 mock + DNS/IPv4 过滤）、超时/全部失败回退 loopback、IP 变化重算、手动 https origin 保留。
- `invite`：格式解析/生成、`dsh-net` 默认 39871、`dsh-nets` 默认 443 与显式端口、从含端口 `advertiseUrl` 生成不重复拼接、fragment token URL 编码、拒绝畸形/空 token/弱 token/多余 path/query/IPv6。
- `listener`：绑定地址/端口、token 401、未知路由 404、方法 405、`Cache-Control`/nosniff、普通请求与升级握手超时、关闭清理已升级连接、EADDRINUSE 诊断、token 变化断旧连接。
- `ws`：握手校验、客户端掩码、文本/二进制帧、分片重组、控制帧约束、64 KiB 消息上限、ping/pong、close、异常帧拒绝。
- `native-exec`：`/exec` 未升级/未认证/错误 Upgrade 拒绝；101 后与假 daemon 双向收发；**客户端/服务端 `head` 提前数据不丢**；握手超时不限制长连接执行；abort/close 清理；`resolveDshPackage` 对符号链接 bin 的 realpath 回归。
- `relay`：控制 WS 首帧必须 hello、header 与 body nodeId 一致、welcome 携带握手且 Node 拒绝不兼容 Hub、heartbeat 状态顺序、token/握手不兼容拒绝、重复 nodeId 替换、TTL/断开清理、pending 超时；**pending socket 先 pause 配对后恢复、`/relay/data` 两端 `head` 转发、隧道跟踪在控制 WS 断开/替换/禁用/dispose/token 轮换时全部 destroy、每成员 pending/隧道上限**；两实例集成：node 的 `advertiseUrl` 设为 hub 不可达地址，node 仍能通过 relay 被 hub 探测/执行/Fork；node 重启重连；IP 变化 heartbeat 更新成员记录。
- `service`：relay 成员进入 `runtimePeers` 且 `transport='relay'`、probes/health/errors 按 `key` 索引（相同显示 URL 不串状态）、按 nodeId 去重且 relay 优先、自排除比较有效 advertise 与 nodeId、`probePeer` 使用 `endpointOrigin` 与 relay 3s 超时、`execPeers` 返回 relay origin、Node 侧 Hub direct endpoint 使用 `config.hubUrl`、directory 不泄露 relay 本地端口、diagnostics 字段（含 advertiseSource/candidates）。
- `client`：`network-settings` 新字段值模型/校验；设置页创建/加入/离开流程（单次保存、离开清 hubUrl+token、未配置态可保存）；Hub 视图不显示 hubUrl/peers、Node 视图不显示 peers；高级区显示全部字段；成员状态 3s 轮询并在卸载/隐藏时停止；network-model 解析新字段；selector 显示中继状态。
- 现有回归：`fork` / `attribution` / `workspace-shares` / `network-store` / `e2e` 按新 wire schema/protocol 更新并通过；**持久化 store 记录 schemaVersion 保持 1，既有记录不被 quarantine**。

### 19.3 验收标准（Definition of Done）

1. Hub 与 Node 分别运行新版 DevKit，Node 粘贴 Hub 邀请码后：Hub 成员列表/诊断显示 Node 在线、`transport: relay`；Node 通过 `config.hubUrl` 探测并显示 Hub 在线；双方 `notes` 为空。
2. **Hub 无法主动访问 Node 的任何局域网地址时**，Hub 仍能探测 Node 健康、Fork 会话到 Node、在 Node 上执行 host-bound 工具（exec 升级经 relay，提前数据不丢、长执行不被空闲超时杀掉）。
3. Node 的 `advertiseUrl` 自动变化（例如模拟换 IP / 修改自动探测结果）后，下一次心跳更新 Hub 成员记录，Hub 探测不中断；无需手工改 Hub 配置。
4. 仅监听一个配置端口（默认 `39871`）；`execPort` 不再存在于配置/UI/文档；DSH GUI Web 仍只监听 `127.0.0.1`；设置页启用但未配置时可保存并显示创建/加入引导，离开网络后不会残留成 Hub。
5. 手动高级模式：无 Hub 时配置 `peers[]` 直连仍能发现、探测、Fork、执行；与 relay 模式互不干扰；同一 nodeId 同时直连/中继时 relay 优先且只显示一个节点。
6. 关闭节点网络开关或切换 token 后：PeerListener/RelayClient/RelayHub/全部 relay 隧道与 pending/exec 子进程/定时器全部释放；重新开启无需重启 Host；工作区共享记录保留。
7. 旧 v2 节点被判不兼容并提示对齐版本；Node 连到不兼容 Hub 时显示明确版本不兼容原因；不保留旧协议降级路径。
8. `pnpm check`、`pnpm test:coverage` 通过；包 README 与 AGENTS 更新；真实双实例验证记录被测版本/环境/结果与未验证项；合入 main 前按文档约定移除/迁移本提案文件。

## 20. 已知问题与顺手修复

1. **`resolveDshPackage` 符号链接解析**：`process.argv[1]` 是 nvm 的 `bin/dsh` 符号链接时，`createRequire(...).resolve('@deepseek-ai/dsh-exec-host')` 找不到 dsh 包内嵌套依赖，导致 exec bridge 报 `registry-unavailable`。修复：候选路径先 `realpathSync`，并加回归测试（用临时符号链接 fixture）。
2. **Hub 目录探测与空地址**：不再保留 `raw.advertiseUrl ?? config.hubUrl` 的旧回退/兼容分支；`directory()` 必须返回有效 `advertiseUrl`，Node 把发现的 Hub 以 `config.hubUrl` 作为 `endpointOrigin` 纳入 direct peers（目录里的 Hub advertise 仅展示），避免 Hub 自动地址选错网卡导致 Node 侧误显示离线。
3. **peer 路由从 DSH Web 移出**：不要再让 peer 认证走 `peerAdmitted`（owner cookie 或 token）混合路径；独立 listener 只认 token，Host 栅栏问题自然消失。
4. **配置/文案残留**：删除 `execPort` / `networkExecPort` 相关 schema、UI、locale、README、测试 fixture；旧字段不再展示。
5. **当前环境里临时 SSH 反向隧道**：只属于本次人工验证环境，不能写进产品代码/文档/测试；新方案实现并验证后应撤掉。仓库文档示例统一使用占位地址。

## 21. 交接清单

接手 Agent 开始前：

- [ ] 直接在已检出的 `docs/dev-kit-node-network-v2-plan` 分支对应 worktree 开发（基于 `origin/feat/dev-kit-node-network`，已包含本文档）；若另建 worktree，从 `origin/docs/dev-kit-node-network-v2-plan` 创建，不要从旧 feat 分支新建导致遗漏方案文档。
- [ ] 阅读根 `AGENTS.md`、`packages/development/dsh-dev-kit/AGENTS.md`、包 `README.md` 的 “Multi-device node network”、`docs/plugin-development.md`、`docs/testing.md`。
- [ ] 确认本方案与仓库当前源码一致；若基线已变化，先记录差异再动手。
- [ ] 确认不把内部域名、内网 IP、个人绝对路径写进代码、测试、文档、提交信息；示例只用 `hub.example`、`192.0.2.x`、`my-workdir` 等占位。

实现中：

- [ ] 按第 18 节分阶段提交；每个阶段带对应单元测试。
- [ ] 保持 `@deepseek-ai/dsh-exec-host` 为可选 peer 依赖、运行时动态解析；不引入 DSH 私有 API。
- [ ] 任何跨进程/升级通道改动都处理取消、超时、断连、重复连接与资源清理；relay pending/tunnels 在所有退出路径显式 destroy。
- [ ] 若复用 `dsh-zen-remote` 的 MIT 代码，补充 NOTICE/许可声明；优先按第 11 节自行实现最小 RFC6455，避免引入额外依赖或全局 WebSocket 的代理问题。

交付前：

- [ ] `pnpm check`、`pnpm test:coverage` 通过；记录实际命令与结果。
- [ ] 包 README 与 AGENTS 已更新为已实现契约。
- [ ] 按根 `AGENTS.md` 约定，合入 `main` 前移除或迁移本临时提案文件，不在 `docs/` 留下未实现提案。
- [ ] 按 `docs/testing.md` 分别报告本地单测、打包/Loader、真实双实例（含 Hub 无法直连 Node）证据；未跑项标 `NOT RUN` 并说明授权/环境缺口。
- [ ] 提交信息只包含本次文档/实现范围，保留他人未提交改动。

## 22. 本轮实现与验证记录（2026-12-21）

被测输入：工作树 `/home/yinhf/work/dsh-lab`，分支 `docs/dev-kit-node-network-v2-plan`，基线 `bf20319`，本轮改动（含本方案修订）均未提交；包版本 `@vuact/dsh-dev-kit@0.4.4-next.0`，`lib/client.js` 由本轮源码构建。执行环境：win11 WSL Linux，Node/pnpm 使用仓库既定环境。

| 项目 | 状态 | 命令 / 证据 |
| --- | --- | --- |
| 本地完整门禁 | PASS | `pnpm check`：`format:check`、`build`、`typecheck:built`、`lint`（0 errors，92 warnings）、`test`（279 passed / 1 skipped 文件，3774 passed / 2 skipped 用例）、`verify:packages`、`verify:vendored` 全部通过。 |
| 覆盖率门禁 | PASS | `pnpm test:coverage`：退出码 0；`src/network` 目录覆盖率 statements 78.79% / branches 73.60% / functions 77.09% / lines 83.68%，满足仓库阈值；客户端与全局阈值通过。 |
| 自动化双实例集成 | PASS | `tests/network/relay-integration.test.ts`：真实 `NetworkService` + `PeerListener` + `RelayHub` + `RelayClient`；Node 自动 advertise 返回不可直连地址 `192.0.2.99`，验证 Hub 经 relay 探测/Fork/exec HTTP Upgrade（保留提前 `READY:` 与双向 echo）、advertise 变化经 heartbeat 更新且探测不中断、Node 重启后重新注册。仅覆盖回环隔离实例与注入探测。 |
| 客户端 / UI 自动化 | PASS | `pnpm check` 内 `tests/network/network-store.test.ts`、`tests/client/settings.client.test.tsx`、`tests/client/network-selector.client.test.tsx`：覆盖 3s diagnostics 轮询与页面隐藏/释放轮询 seat 停止、角色化设置视图与高级字段、selector 中继状态/诊断。 |
| 真实 3090 / Mac 双实例部署 | NOT RUN | 本轮未打包部署到真实双机，未做真实 Host Loader/浏览器页面人工验收；需要用户授权与目标环境后另行执行。 |
| `pnpm run pack` / fresh import | NOT RUN | 本分支未进入打包/发布流程，未运行。 |

清理责任：无持久化后台进程；测试均自行关闭 listener/relay/socket。合入 `main` 前按根 `AGENTS.md` 移除或迁移本临时提案文件。
