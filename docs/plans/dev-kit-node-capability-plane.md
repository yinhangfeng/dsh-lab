# DevKit 节点能力与工具目录：状态驱动的多节点能力平面

> 状态：**历史阶段设计（第一、二、三阶段）；schema/protocol 已升级到 9/11，preset 对应与通用 Agent-scoped 工具执行见 [preset 对应设计](./dev-kit-node-preset-correspondence.md)，其中关于 CUA 一律 `fork-required` 的描述已被取代。**
> 基线：`NETWORK_SCHEMA_VERSION = 8`、`NETWORK_PROTOCOL_VERSION = 10`（`feat/dev-kit-node-network`，历史）。
> 代码位置：`packages/development/dsh-dev-kit/src/network/`；客户端：`src/client/network-*.ts(x)`、`settings.tsx`、`locale.ts`。
> 约束：只开发 DSH 外挂能力，DSH 源码保持只读，仅使用公开扩展 API 和本仓库自有代码；未发布阶段不做旧协议兼容。

![DevKit 节点能力平面架构图](./assets/dev-kit-node-capability-plane.png)

## 1. 背景与结论

当前 dev-kit 的跨节点执行模型只覆盖了 `host: 'bound'` 工具：

- `createNetworkHostRegistry()` 只给 `definition.host === 'bound'` 的工具注入 `resolveHost`，`switch_machine` 等控制工具与 host-local 工具不参与路由；
- 握手 `NETWORK_CAPABILITIES` 只描述协议能力（`exec.stream`、`tools.catalog` 等），不包含节点拥有哪些工具；
- `tools.catalog` 已存在，但只读取根工具注册表，拿不到 Agent/preset 作用域内的工具（例如 mac desktop profile 的 `cua` / `cua_run_code`）；
- `tools.execute` 曾为 501 占位（第二轮已实现显式代理执行）；
- `tools.gateway` 已实现节点侧统一能力网关（第三阶段：`defineGatewayTool` + `dev_kit_node_gateway`）；
- `switch_machine` 目前同时承担“控制入口”和“状态修改”两件事，切换后模型上下文与工具列表不会自动重算，模型只能靠工具返回值或再次查询 `dev_kit_network_state` 得知变化。

问题不止于 mac Computer Use。任意节点都可能安装不同插件、启用不同 preset、连接不同 MCP/connector，或拥有不同的本机权限与账号授权状态。切到任一节点后，Agent 都应知道：

1. 当前 active node 是哪台机器、共享工作区是否可用；
2. 该节点有哪些工具/能力，哪些可调用、哪些缺少授权、哪些必须在节点本机执行；
3. 哪些能力可以透明路由（`bound` / `proxy` / `gateway`），哪些必须 `fork_session` 到目标节点才能保留上下文、审批和附件语义。

**核心决策：**

- `activeNode` 是 **Session 状态**，不是某个工具的私有副作用；UI 与模型工具都写同一份状态，状态变化驱动能力目录刷新、模型上下文更新和代理工具装卸。
- **纯本机会话零侵入**：会话始终在本机运行且从未切换到远端节点时，能力平面保持休眠；dev-kit 只在工具列表中增加少量自己的固定控制工具，不改变任何其它工具、模型上下文或执行路径。
- 控制面固定常驻、节点能力按作用域按需暴露；模型当前可调用工具集 = **固定控制面工具 + 当前 active node 可调用工具/代理**，不是所有节点工具的扁平并集。
- 服务端/控制面可以按 `nodeId + preset/agent scope` 缓存节点工具目录的并集用于发现、诊断和路由，但必须有版本、作用域和可用性，不能把同名工具直接合并。
- 节点间传递的是**描述与调用协议**，不是把远端工具注册表直接塞进本地 Agent 上下文。第一阶段只做发现与提示；远程执行按能力分类分阶段放开。

## 2. 从豆包工作多环境实现得到的启发

对豆包工作跨设备切换的观察（抽象为与环境无关的交互规律，不把移动端平台纳入本方案支持范围）：

| 观察 | 设计含义 |
| --- | --- |
| 模型侧常驻的是稳定的通用控制入口，设备操作通过统一 API 完成，而不是切到另一台机器后动态生成一套平台原子工具 | 跨节点能力优先给稳定入口 + 能力目录/统一网关，避免为每个节点的每个工具膨胀 schema |
| 切到某个环境后出现该环境专属插件，切回后这些插件消失 | 环境相关能力应随 active node 出现/消失；只有切到远端时才激活，切回本机恢复原生工具集 |
| 未授权插件仍会被列出，但标记为 `auth_status: not_ready`，调用侧能看到明确缺失原因 | 节点能力必须带可用性/授权状态；“工具存在”不等于“当前可调用” |
| 远程桌面操作由节点侧服务处理窗口绑定、AX tree、截图、输入和权限，超时与模型代码解耦 | 节点侧执行服务封装平台差异；控制面只负责发现、路由与错误映射 |
| 控制面工具在各环境都保留，环境专属插件按当前环境暴露 | 固定控制面与动态能力平面分离；不是所有环境工具的无条件并集 |

## 3. 目标与非目标

### 3.1 目标

- 任意节点可通过统一协议上报其**作用域感知**的工具/能力目录：名称、描述、参数 schema、执行方式、可用性、权限/授权状态和目录版本。
- `switch_machine` 或 UI 切换节点后，Session 状态变化自动触发：旧节点代理卸载、新节点目录拉取/命中缓存、模型上下文摘要刷新、UI 状态同步。
- 模型可通过固定控制工具查询任意在线可信节点的工具目录，并得到明确的“可直接调用 / 需要代理 / 需要授权 / 需要 fork”结论。
- 保持现有 `bound` 工具经 `exec.stream` 路由的行为不回退；为将来的 `proxy` 远程执行定义清晰的 opt-in 边界和协议。
- 补齐测试、诊断视图和协议版本升级路径。

### 3.2 非目标

- 不修改 DSH 核心源码，不假设存在未公开的远程工具注册 API；节点侧新增能力均通过 dev-kit 自身的公开插件扩展点与显式策略实现。
- 不把远端所有工具自动注册进当前 Agent 的工具列表，不做跨节点同名工具静默覆盖。
- 第一阶段不远程执行 CUA、审批卡片、附件、本机权限类工具；这类工具明确标记为 `fork-required` 并提示 `fork_session`。
- 不支持 Android/移动设备节点；本方案面向桌面 Host 节点（如 Linux / macOS）。
- 不做旧协议/旧字段兼容；协议/存储字段变化直接提升版本并让不兼容节点保持 `compatible = false`。

### 3.3 硬约束：纯本机会话零侵入

这是本方案的前置不变量：**如果一个会话从开始就在本机执行、从未切换到远端节点，用户和模型看到的会话行为必须与没有能力平面时一致。**

具体含义：

- **工具列表**：除 dev-kit 自己的少量固定控制工具外，不新增、不删除、不重排、不改名、不改写任何其它工具的 schema/description；不注册任何 `proxy` 工具。
- **模型上下文**：不注入节点能力上下文块，不附带节点目录摘要、`fork-required` 提示或远程能力说明；不因网络开启而产生每轮额外 token。
- **发现开销**：会话创建、首轮执行、每轮对话都不主动调用 `tools.catalog`、不生成目录快照、不为了 presence 在会话路径里做工具扫描；目录查询只在模型/用户显式调用 `dev_kit_node_tools` 或真正发生远端切换后发生。
- **执行路径**：不进入能力平面调度器，不包装本地原生工具，不改变工具审批、附件、日志与上下文管理；现有 `bound` 路由逻辑在纯本机会话中无额外分支开销。
- **状态回退**：如果会话曾切到远端后又切回本机，必须卸载远端代理、移除注入的能力上下文块、清理活动目录引用，恢复到“本机原生工具 + dev-kit 控制工具”的干净状态，不残留远端节点能力提示。
- **开关边界**：dev-kit 未启用或网络未配置时进一步保持完全无感；网络启用但会话未切换时，上述零侵入约束同样成立。

这条约束需要作为回归测试的显式用例，而不是仅靠实现时“注意一下”。

## 4. 总体架构

架构分三层：

```
┌──────────────────────────── Session Host（当前会话所在节点）────────────────────────────┐
│  固定控制面 tools                                                                       │
│    dev_kit_network_state · switch_machine · fork_session · dev_kit_node_tools           │
│    · dev_kit_node_call（proxy）· dev_kit_node_gateway（gateway 动作）                   │
│                                                                                         │
│  Session State（唯一事实源）         Capability Context Builder       Catalog Cache     │
│    mode / activeNode / workspace  ──► 紧凑能力摘要注入模型上下文        nodeId+scope+版本  │
│         ▲                                                                               │
│         │ setSelection / switchByAgent / UI 路由                                        │
│  Proxy Loader（仅 active node，按需装卸）                                                │
│                                                                                         │
│  Tool Dispatcher：bound → exec.stream │ proxy → tools.execute │ gateway → tools.gateway    │
└───────────────────────────────────┬─────────────────────────────────────────────────────┘
                                    │ 加密 peer / mux stream（握手摘要 + RPC）
              ┌─────────────────────┴─────────────────────┐
              ▼                                           ▼
      本地 Host（未切换时休眠）                  远端节点（示例：macOS）
  Host Tool Registry                        Host Tool Registry
   root / agent / preset                     root / agent / preset
  Catalog Service                           Catalog Service
   version/hash + 可用性                      version/hash + 可用性
  exec-host（bound）                         exec-host（bound）
  Proxy Executor（P2）                       Proxy Executor（P2）
  Gateway Executor（P3）                     Gateway Executor（P3）
```

> 纯本机会话中，上图 Session Host 内的 Capability Context Builder、Catalog Cache、Proxy Loader 与 Tool Dispatcher 都不参与会话执行；仅固定控制面工具存在。

详细架构图见 [架构图 PNG](./assets/dev-kit-node-capability-plane.png)。

### 4.1 固定控制面

控制面工具始终本地可用，不因切换节点而消失：

| 工具 | 作用 | 状态 |
| --- | --- | --- |
| `dev_kit_network_state` | 查看当前会话模式、activeNode、节点在线/兼容/共享工作区、当前节点工具摘要 | 已有，扩展返回字段 |
| `switch_machine` | `auto` 模式下切换 activeNode；`fixed` 模式拒绝 | 已有，改为薄状态入口 |
| `fork_session` | 把会话 fork 到目标节点，保留目标节点本地能力与审批语义 | 已有 |
| `dev_kit_node_tools` | 查询指定节点（默认 activeNode）的工具目录，可按 scope/关键词/执行方式过滤 | 新增 |
| `dev_kit_node_call` | 调用标记为 `proxy` 且 `remoteCallable` 的节点工具（唯一代理入口，不批量注册远端工具） | 已实现 |
| `dev_kit_node_gateway` | 按 `gateway` 家族 + `action` 调用节点网关动作（唯一网关入口，不批量注册远端工具） | 已实现 |

`switch_machine` 不再自己维护一套“切换后的能力状态”，只调用统一的 `setSelection`；UI 选择器、HTTP 路由和模型工具全部走同一状态变更入口。

### 4.2 能力目录（数据面）

节点本地运行 Catalog Service，汇总：

- 根作用域工具（`ctx.tools.getAll()` 可见部分）；
- Agent/preset 作用域工具（例如 `ui-cua` 对应的 `cua` / `cua_run_code`、环境专属插件）；
- MCP/connector 暴露的工具及其授权状态；
- 显式注册的 dev-kit 远程策略（是否 `remoteCallable`、执行方式、审批要求）。

目录按 `nodeId + scope（presetId/agentId 或 default）` 生成快照，带有：

- `catalogVersion`：单调递增或内容 hash，任一来源变化即失效；
- `entries`：节点工具描述符列表；
- `summary`：数量、按执行方式/可用性聚合、粗粒度能力标签（如 `computer-use`、`browser`、`location`）。

目录快照只通过已认证、已授权、兼容的 peer 的 `tools.catalog` RPC 获取；握手只携带轻量摘要，避免 presence 广播过大。

### 4.3 执行平面

| 执行方式 | 语义 | 传输 | 当前行为 |
| --- | --- | --- | --- |
| `bound` | 工具通过 DSH `host: 'bound'` + dev-kit 注入 `resolveHost` 路由，现有能力 | `exec.stream` | 保持现状 |
| `proxy` | 节点本地工具显式声明 `remoteCallable: true` 且 `approval: 'none'`，参数/结果可序列化，无交互式审批/附件/本机 UI 依赖；仅 `default` 作用域 | `tools.execute` RPC | 已实现：`dev_kit_node_call` 调用，节点侧经 `ctx.tools.execute` 公开管线执行 |
| `gateway` | 一组相关能力的统一网关入口（如桌面控制 `gcu` 风格），由节点侧服务实现动作分发 | `tools.gateway` RPC | 已实现：`defineGatewayTool` 声明 family/action，节点侧经 `ctx.tools.execute` 执行，Host 侧由 `dev_kit_node_gateway` 调用 |
| `fork-required` | 依赖目标节点 Agent 上下文、preset、审批卡片、附件、截图、本机权限/账号授权的工具 | 通过 `fork_session` 在目标节点获得 | 目录标出并引导 fork |

**分类规则（按顺序命中）：**

1. 已注册为 `bound` 的现有工具保持 `bound`；
2. 工具提供方显式声明为某个 `gateway` 家族（建议使用 `defineGatewayTool` 同时声明 `gatewayAction`、`remoteCallable: true`、`approval: 'none'`），归为 `gateway`；仅 `default` 作用域且带合法 action 的条目可被远程调用；
3. 工具提供方/策略显式 opt-in `remoteCallable`，且参数/输出协议、无交互审批、无节点本机附件依赖，归为 `proxy`；
4. 其余 host-local 工具默认 `fork-required`（含 CUA 等依赖 Agent/preset、审批、截图和本机授权的工具）。

“节点上存在这个工具”只说明目录条目的存在；只有 `execution === 'proxy' && remoteCallable === true && availability === 'ready'` 的工具允许 `dev_kit_node_call` 调用；只有 `execution === 'gateway' && remoteCallable === true && availability === 'ready'` 的动作允许 `dev_kit_node_gateway` 调用。`fork-required` 工具调用时返回明确错误码与 fork 提示，而不是 `HOST_UNSUPPORTED` 之类的底层错误。

## 5. Session 状态与切换生命周期

### 5.1 唯一状态源

复用 `NetworkSessionState { mode: 'fixed' | 'auto'; activeNode: string; updatedAt: number }`，按 Session 持久化于 `NetworkStore`；不新增第二份“当前节点”状态。

状态变更入口统一为 `setSelection(sessionId, selection)`：

- UI 选择器 HTTP 路由调用它；
- `switch_machine` 在通过 `mode === 'auto'`、节点在线、兼容、信任、工作区共享校验后调用它；
- 变更成功后向会话层发事件（`onSessionSelectionChanged`），携带旧节点、新节点、变更原因；
- **初始化/未切换时不触发任何能力平面事件**：`activeNode === localNode` 且会话没有远端切换记录时，不实例化上下文构建器、不加载目录初始快照。

### 5.2 切换流程

**默认路径（纯本地）**：会话创建或继续时若 `activeNode === localNode` 且无跨节点历史，直接跳过整个能力平面流程；只保留 dev-kit 固定控制工具，不拉取目录、不注入上下文、不加载 proxy，满足 3.3 的零侵入约束。

**切到远端节点时：**

1. **校验**：目标节点存在、在线、`compatible`、受信任；若依赖共享工作区（`workspaceLinked` 条件），校验共享工作区映射。
2. **持久化状态**：写入 `mode` / `activeNode` / `updatedAt`。
3. **卸载旧节点代理**：移除上一 active node 加载的 proxy 工具；不触碰固定控制面与本地原生工具。
4. **刷新能力目录**：先读本会话缓存；无缓存或目标节点 `toolCatalog` 摘要版本变化则通过 `tools.catalog` 拉取（按当前会话 preset/agent scope）。
5. **重建能力上下文**：更新注入给模型的紧凑会话上下文（见 5.3），并通知 UI / 诊断。
6. **返回摘要**：`switch_machine` 返回值包含新节点名称、transport、目录版本、工具总数、可直接调用/需授权/需 fork 的数量和关键提示（例如“目标节点上的 Computer Use 需 fork 后使用”）。

**切回本机时：**

- 校验并写回 `activeNode = localNode`；
- 卸载远端 proxy 工具，移除注入的节点能力上下文块，清理活动目录引用；
- 不重新拉取本地目录、不把本机工具当作远端目录重新展示；恢复为“本机原生工具 + dev-kit 固定控制工具”的干净工具列表与上下文。

UI 选择器与 `switch_machine` 共用以上流程，避免两条路径行为不一致。

### 5.3 模型上下文注入

模型不能只靠 `switch_machine` 的瞬时返回记住节点能力。**仅当会话处于远端节点时**，每次 active node 变化或目录版本变化后，由 Host 侧生成一段紧凑的会话上下文块（通过 DSH 公开的会话上下文/系统提示扩展点按会话注入，具体 API 以宿主当前公开契约为准）：

```
Node capability context (session-scoped)
- activeNode: mac (transport: lan, compatible: yes, workspaceLinked: yes)
- catalogVersion: sha256:ab12…; tools: 9 (ready 6, needs-auth 1, fork-required 2)
- callableNow: bash, read_file, ... (bound)
- needsAuth: connector:x (needs-auth)
- forkRequired: cua, cua_run_code (computer-use)
- hint: 使用 dev_kit_node_tools 查询详情；fork-required 工具请用 fork_session 到目标节点。
```

约束：

- **纯本机会话永不生成该上下文块**；切回本机后立即移除；
- 上下文块控制长度：只放 active node 摘要 + 关键不可用原因，完整目录按需通过 `dev_kit_node_tools` 获取；
- 目录版本/摘要变化才重建，避免每轮重复注入造成缓存抖动；
- 切换后若新节点目录尚未加载，明确写 `catalog: loading/stale`，模型应查询而不是假设没有工具。

## 6. 数据模型

在 `src/network/types.ts` 增加/调整如下契约（字段名为提案，实现时统一导出并更新 README/AGENTS）：

```ts
export type NodeToolExecution = 'bound' | 'proxy' | 'scoped-proxy' | 'gateway' | 'fork-required'
export type NodeToolAvailability = 'ready' | 'needs-auth' | 'needs-permission' | 'unavailable'

export interface NodeToolDescriptor {
  name: string
  description: string
  /** 不内联大型 schema 时可仅保留引用；完整参数按需由 catalog 返回 */
  parameters?: unknown
  source: 'host' | 'agent' | 'preset' | 'mcp' | 'connector'
  /** 作用域标识，例如 preset id / agent id；根作用域为 'default' */
  scope: string
  execution: NodeToolExecution
  /** 仅 execution === 'proxy' 且策略允许时为 true */
  remoteCallable: boolean
  availability: NodeToolAvailability
  availabilityReason?: string
  /** 粗粒度能力标签，例如 computer-use / browser / location */
  tags?: string[]
  /** 代理执行所需的用户审批语义；第一阶段 proxy 必须为 'none' */
  approval?: 'none' | 'node-local' | 'remote-prompt'
}

export interface NodeToolCatalog {
  schemaVersion: typeof NETWORK_SCHEMA_VERSION
  nodeId: string
  scope: string
  catalogVersion: string
  generatedAt: number
  entries: NodeToolDescriptor[]
  summary: {
    total: number
    byExecution: Record<NodeToolExecution, number>
    byAvailability: Record<NodeToolAvailability, number>
    tags: string[]
  }
}

export interface NodeCatalogSummary {
  version: string
  scope: string
  toolCount: number
  tags: string[]
  updatedAt: number
}
```

`NetworkNodeView` / `NetworkHandshake` 增加轻量摘要字段（或在 `NetworkNodeView` 中由 presence 上报）：

```ts
toolCatalog?: NodeCatalogSummary
```

建议的 `tools.catalog` RPC 请示：

```ts
| { method: 'tools.catalog'; scope?: string; ifVersion?: string }
```

- 无 `ifVersion` 返回完整 `NodeToolCatalog`；
- `ifVersion` 与当前一致返回 `{ unchanged: true, catalogVersion }`，减少重复传输；
- 未指定 `scope` 时返回 default 根作用域，或按请求节点当前可解析的会话 preset 解析（实现时明确默认，不静默猜）。

`tools.execute` 已实现协议：

```ts
| {
    method: 'tools.execute'
    callId: string
    toolName: string
    arguments: unknown
    scope?: string
    cwd: string | null
    timeoutMs?: number
  }
```

成功响应为结构化结果 `{ isError: false, value, text }` 或工具自身失败 `{ isError: true, error: { code, message } }`；传输/准入失败返回稳定错误码（`node-offline`、`tool-not-found`、`not-remote-callable`、`needs-auth`、`needs-permission`、`needs-approval`、`invalid-request`、`cancelled`、`timeout`、`result-too-large`、`result-unsupported`、`unavailable`），禁止把节点本地异常栈原样回传。参数为 256 KiB 内有限 JSON，结果 1 MiB 内且仅允许 text 内容块；超时 100ms–120s，默认 30s。

`tools.gateway` 协议（第三阶段已实现）：

```ts
| {
    method: 'tools.gateway'
    callId: string
    gateway: string        // 1-64 位小写稳定标识
    action: string         // 1-64 位小写稳定标识
    arguments: unknown
    scope?: string         // 仅 default；其它作用域拒绝 not-remote-callable
    cwd: string | null
    timeoutMs?: number
  }
```

节点侧从 `default` 目录解析唯一 `(gateway, gatewayAction)` 条目并复用 `ctx.tools.execute` 管线；成功/失败结果结构、256 KiB / 1 MiB / 100ms–120s 限制以及错误清洗与 `tools.execute` 一致。新增稳定错误码 `gateway-unknown`、`gateway-action-unknown`、`gateway-ambiguous`；成功归属记录额外写入 `execution: 'gateway'`、`gateway`、`gatewayAction` 与实际节点工具名。

## 7. 能力发现与调用策略

### 7.1 模型可见工具集

- **固定本地**：DSH 本地原生工具 + dev-kit 控制面工具；
- **动态加载**：当前 active node 的 `proxy` 工具统一经固定控制工具 `dev_kit_node_call` 调用（不批量注册远端工具），后续可按需评估 proxy loader；
- **不进入当前工具列表**：其它节点的工具、`fork-required` 工具、`needs-auth` 工具、离线/不兼容/未受信任节点的目录。

`dev_kit_node_tools` 返回精简的 `NodeToolBrief`（完整 `parameters` 留在按需目录中），包含调用建议：

```json
{
  "nodeId": "mac-node",
  "scope": "default",
  "catalogVersion": "sha256:…",
  "catalogTotal": 9,
  "summary": {
    "total": 9,
    "byExecution": { "bound": 1, "proxy": 2, "gateway": 1, "fork-required": 5 },
    "byAvailability": { "ready": 6, "needs-auth": 1, "needs-permission": 0, "unavailable": 2 },
    "tags": ["gui"]
  },
  "tools": [
    { "name": "bash", "description": "Run a shell command", "execution": "bound", "availability": "ready", "remoteCallable": false },
    { "name": "cua", "description": "Drive the desktop", "execution": "fork-required", "availability": "ready", "remoteCallable": false },
    { "name": "current_location", "description": "Read location", "execution": "fork-required", "availability": "needs-auth", "remoteCallable": false }
  ],
  "hint": "2 proxy tool(s) are remotely callable through dev_kit_node_call (toolName + arguments). fork-required tools depend on the node Agent context or local permissions; use fork_session to use them on that node."
}
```

### 7.2 同名工具与作用域

- 不同节点/不同 preset 下同名工具不合并：目录条目以 `nodeId + scope + name` 唯一键标识；
- 不自动覆盖当前本地同名工具；若 active node proxy 工具与本地工具同名，则不在自动加载模式注册，必须显式用 `dev_kit_node_call({ toolName, nodeId })`（或带节点前缀的限定名）；
- 目录查询默认只看 active node，允许传 `nodeId` 查看其它在线可信节点用于规划。

### 7.3 可用性与授权

目录条目的 `availability` 由节点侧计算，来源包括：

- 插件/工具是否启用（如 `ui-cua enabled: true`）；
- 系统权限（macOS 辅助功能/录屏、Linux 图形会话权限等）；
- connector/账号授权状态（`auth_status: not_ready`）；
- 节点策略是否允许远程执行（`remoteCallable`）。

规则：

- `needs-auth` / `needs-permission` 只展示原因和节点侧处理建议，**不在会话 Host 侧远程触发授权弹窗**；
- 需要交互授权/审批的工具一律 `fork-required` 或标为 `approval: node-local`，不允许代理远程调用；
- 目录缓存记录节点最后一次上报时间；节点离线标记 `offline`，不保留“可调用”假象，但 UI 可展示上次已知工具列表并标注来源时间。

## 8. UI 与诊断

- **节点选择器**：每个节点行展示工具数/状态摘要（如 `9 tools · 2 fork-required · 1 needs-auth`）、transport、兼容性；不兼容节点仍只展示握手信息并禁用选择。
- **切换反馈**：切换完成 toast/状态区显示新节点工具摘要；若当前会话为 `fixed` 模式或节点不兼容，继续使用现有 reason code 本地化文案，同时提示“节点工具不可用”。
- **当前节点工具面板**（可选但建议）：按 `ready / needs-auth / fork-required` 分组列出工具与来源，点击 `fork-required` 直接打开已有 Fork 弹窗。
- **网络诊断**：显示每个在线节点的 `toolCatalog.version`、条数、刷新时间、失败/哈希不一致原因；协议版本升级后旧节点显示 `peer-incompatible`。
- **调用归属**：tool attribution 继续记录 `callId / sessionId / nodeId / toolName / cwd / at`，新增 `catalogVersion`、`execution` 与代理/网关调用的 `outcome`（`pending/ok/tool-error/failed/cancelled/timeout`）；代理 RPC 不携带也不伪造执行 `cwd`，远端调用记录 `cwd: null`。会话日志 UI 显示“由 mac（proxy）执行”或“由 mac（fork）执行”，避免把远程调用误记在本地。

## 9. 协议与版本演进行动

按仓库未发布阶段约定，新增/改变 wire 字段不保留兼容路径：

1. 提升 `NETWORK_SCHEMA_VERSION`（当前 8）与 `NETWORK_PROTOCOL_VERSION`（当前 10），按实际落地内容更新 `NETWORK_CAPABILITIES`（已包含 `tools.catalog`、`tools.proxy`、`tools.gateway`、`fork.import`、`fork.export`、`sessions.list`）；
2. 更新手写校验/解析（handshake、presence、RPC request/response、directory/health/node view）与 `parseHandshake` 严格校验；
3. `tools.execute` RPC 与必需能力声明 `tools.proxy` 已落地，同步客户端解析与诊断；
4. 更新 `packages/development/dsh-dev-kit/README.md`、`AGENTS.md` 与 `docs/plans/dev-kit-node-network-v2.md`（协议版本与工具契约）；
5. 保持执行流 `exec.stream` 与现有 `bound` 路由行为不变。

## 10. 分阶段实施

### 第一阶段：能力目录与状态驱动发现（先解决“知道节点有什么”）

- 新增 `NodeToolCatalog` / `NodeToolDescriptor` / 摘要类型与 RPC 契约；升级 `tools.catalog` 为按 scope 返回完整条目，修复根注册表漏掉 Agent/preset 工具的问题；
- 各节点生成目录快照与摘要，握手/presence 携带 `toolCatalog` 摘要；
- 引入统一 `setSelection` + 变更事件；`switch_machine` 改为薄入口并返回工具摘要；
- 新增 `dev_kit_node_tools`；仅在远端 active node 时重建会话级能力上下文注入；`fork-required` / `needs-auth` 明确文案与 reason code；
- 选择器/诊断展示工具数量、版本与状态；
- CUA 在第一阶段标记为 `fork-required`（不是特殊分支，而是默认分类结果），并提示 `fork_session`；`cua_run_code` 同理；
- 纯本机会话保持休眠：不加载目录、不注入上下文、不改动非 dev-kit 工具列表。

验收：

- mac 节点上启用了 `ui-cua`，目录能列出 `cua` / `cua_run_code`，`execution = fork-required`；
- 切回本机后上下文摘要和工具列表恢复为原生工具 + dev-kit 控制工具，不再出现远端专属条目；
- 从未切换过节点的纯本机会话，其非 dev-kit 工具 schema/顺序、上下文和每轮调用行为与未启用能力平面时一致；
- `dev_kit_node_tools` 可查在线可信节点；对离线/未信任/不兼容节点拒绝并返回稳定错误码；
- 模型不再需要靠猜测或反复调用 `dev_kit_network_state` 判断 active node 能力。

### 第二阶段：可显式 opt-in 的节点代理执行（已实现）

- 实现 `tools.execute` RPC 与固定入口 `dev_kit_node_call`；不批量注册远端工具，proxy loader 留作后续可选优化；
- 工具定义显式声明 `remoteCallable: true` + `approval: 'none'`（导出 helper `defineRemoteTool`），且仅在根 `default` 作用域归为 `proxy`；`bound` 优先，审批/授权或 preset 作用域一律 `fork-required`；
- 节点侧通过 `ctx.tools.execute` 公开管线执行，不构造 Agent；参数/结果限制、超时、取消与 peer 流断连（`AbortController`）已接通，错误码映射且不泄漏栈；
- `tools.proxy` 纳入必需能力声明与诊断；归属记录增加 `catalogVersion` 与 `execution`，客户端徽标标记代理调用；
- 未做：自动把 proxy 工具注册进 Agent 工具列表（当前统一走 `dev_kit_node_call`，避免 schema 膨胀与同名冲突）。

验收：

- 非 `remoteCallable` 或 `fork-required` 工具调用返回明确错误，不触发本地执行；
- 代理调用归属记录节点、目录版本与 execution；断连/取消不挂起会话；
- 审批类工具仍只能 fork 到目标节点完成。

### 第三阶段：统一能力网关（已实现）

- 节点侧工具通过 `defineGatewayTool(definition, { gateway, action? })` 显式声明家族与动作，目录条目带 `gateway` / `gatewayAction`；一族网关可由多个 DSH 工具动作组成，节点侧服务在工具内部封装平台差异、窗口绑定与权限检查；
- 控制面固定暴露 `dev_kit_node_gateway`（`gateway` + `action` + `arguments`），通过 `tools.gateway` RPC 调用；节点侧按目录解析唯一动作并复用 `ctx.tools.execute` 公开策略管线；
- 参数/结果大小、超时、取消、错误清洗与归属记录与代理执行共用同一套边界；审批/附件/权限提示类能力仍保持 `fork-required`；
- `tools.gateway` 纳入必需能力声明（后续 preset 作用域阶段升级到 schema 9 / protocol 11）；客户端徽标显示网关归属及 family/action。

## 11. 测试计划

- **目录单元测试**：根作用域、preset/agent 作用域、重复名称、过滤控制面工具、目录版本变化与 `ifVersion` 命中；
- **协议测试**：握手摘要解析、版本不匹配、缺少能力/额外能力、目录响应校验、schema 失配；
- **纯本机会话回归测试（硬门禁）**：网络启用但会话从未切换时，工具列表只比基线多 dev-kit 固定控制工具，非 dev-kit 工具的名称/描述/schema/顺序不变；无节点能力上下文块；会话生命周期不触发 `tools.catalog`；从远端切回本机后上述状态完全恢复；
- **状态切换测试**：UI 选择与 `switch_machine` 共用 `setSelection`；`fixed` 模式拒绝；切换后替换旧节点目录缓存、刷新可调用能力摘要并更新上下文；切回本机时移除节点能力上下文并清理缓存；
- **可用性测试**：`needs-auth` / `needs-permission` / `unavailable` 透传与离线缓存标记；不自动触发远端授权；
- **fork 边界测试**：CUA 等 `fork-required` 工具列出但不可 `dev_kit_node_call`；错误提示引导 `fork_session`；
- **代理执行测试（第二阶段，已覆盖）**：取消/超时/断连、错误码映射、归属记录、同名冲突；
- **网关执行测试（第三阶段，已覆盖）**：家族/动作分类、未知/歧义/非远程动作拒绝、参数与结果边界、超时/取消、归属记录与客户端徽标；
- **客户端测试**：`network-model` 解析新字段、选择器/诊断渲染新摘要、locale 文案覆盖；
- 提交前通过 `pnpm check` 与 `pnpm test:coverage`。

## 12. 风险与待确认问题

1. **Preset 作用域解析**：在未启动目标 Agent 的情况下，如何可靠枚举某 preset 的工具（尤其插件按 `scope: current_env` 动态注册时）需在实现前验证 DSH 公开扩展 API；必要时按活跃 Agent 快照 + preset 配置合并，并明确 `unknown scope` 语义。
2. **目录变化频率**：插件/授权状态变化可能频繁；需要通过版本 hash 与握手轻量摘要避免频繁全量拉取和模型上下文抖动。
3. **上下文注入 API**：dev-kit 需确认可用的会话级上下文/系统提示扩展点，避免做成全局提示导致 A 会话看到 B 会话的 active node。
4. **远程审批与附件（后续）**：审批 UI 展示端、同意记录存储端、截图/附件回流与会话日志归属需单独安全设计；在此之前全部归 `fork-required`。
5. **大目录 MCP**：工具数量多时 `dev_kit_node_tools` 必须支持过滤/分页/截断提示，不能一次性塞满上下文。