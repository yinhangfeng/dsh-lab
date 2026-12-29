# DevKit 节点网络：Preset 对应与通用 Agent-scoped 工具执行

> 状态：**已实现（schema 9 / protocol 11）**，按本稿完成通用 Agent-scoped 执行器、调用端审批桥与回滚 CUA 专用网关。
> 基线：`NETWORK_SCHEMA_VERSION = 9`、`NETWORK_PROTOCOL_VERSION = 11`（`feat/dev-kit-node-network`）。
> 关联设计：[节点能力与工具目录](./dev-kit-node-capability-plane.md)。
> 约束：只使用 DSH 公开扩展 API；不修改 DSH 源码；未发布阶段不做旧协议兼容。

## 1. 结论摘要

Session 的跨节点执行上下文由两个维度组成：

1. **工作区对应**：沿用现有 `sharedId`，路径始终由所属节点解析；
2. **Preset 对应**：Session 的有效 preset 必须与目标节点的同名 preset 对应，不能跨 preset 调用。

Preset 对应的第一版规则是**同 ID 自动匹配、零手动配置**：

- 目标节点有同名 preset：可调用该 preset 作用域内的工具；
- 目标节点没有同名 preset 或 preset 损坏：节点仍可选择，但只开放 root 作用域工具，preset-scoped 工具明确不可用；
- 同名但定义摘要不同：**告警后允许**（`preset-drift`，不阻断调用）；
- 不自动把 `standard` 映射到目标节点的 `ptc` 或默认 preset；第一版不提供手动 alias。

执行侧采用**通用 Agent-scoped 工具执行器**：

- CUA 不再有专用网关、专用工具名、平台判断或硬编码 prompt section；
- 任意在匹配 preset 中注册的工具，都通过统一的 `dev_kit_node_call` 在目标节点的临时 Agent 上下文中执行；
- 之前的 `computer-use` 专用网关改动作为回滚项移除。

## 2. 背景与问题

dev-kit 现有节点网络已经具备：

- 节点握手、信任、直连/中继传输与加密 PeerSession；
- `tools.catalog`：按 `scope`（root `default` 或 preset scope）生成节点工具目录；
- `dev_kit_node_call`：显式 `remoteCallable` 的 root-scope 工具代理执行；
- `dev_kit_node_gateway`：root-scope 的声明式网关动作；
- 工作区 `sharedId` 对应与跨节点 Fork；
- `activeNode` 会话状态与仅远端会话生效的能力上下文注入。

但当前工具目录与代理策略只允许 root 作用域的 `proxy` / `gateway` 工具。DSH 中还有一类工具只在 Agent/preset 作用域内注册：例如 `standard` / `minimal` 下的 `cua_run_code`、`ptc` 下的 `cua` 程序桥接，以及其它由 preset 子插件提供的工具。现有目录把这类工具统一归为 `fork-required`。

此前把 CUA 单独立项为 `computer-use` 网关，虽然能调通，但存在三个设计问题：

1. 为单一工具引入专用网关 family、专用工具名和专用审批处理，不是通用抽象；
2. 没有回答“调用方 Session 的 preset 与目标节点 preset 如何对应”这个根本问题；
3. 手动为每个工具或每个节点的工具做配置不可持续。

CUA 暴露的是**一类问题**：Agent-scoped 工具如何跨节点安全执行。正确方向是把“作用域对应”和“Agent 作用域执行”做成通用能力。

## 3. 已确认的产品决策

| 问题 | 决策 |
| --- | --- |
| 同名 preset 但定义摘要不同 | `preset-drift`：告警后允许调用，不阻断 |
| 目标节点缺少当前 preset 或 preset 损坏 | 允许选择该节点，但只开放 root 作用域工具；preset-scoped 工具不可用 |
| 第一版 preset 映射方式 | 仅按相同 preset ID 自动匹配，零手动映射；不自动降级到其它 preset；不提供手动 alias |
| CUA 专用网关 | 回滚；纳入通用 Agent-scoped 工具执行路径 |
| 远端交互审批 | 归属**调用端 Session**：目标节点临时执行 Agent 的提问/审批请求经通用交互桥转回调用端，由调用端 UI/审批策略处理；不自动批准，也不在远端 UI 等待 |

## 4. 概念与不变量

### 4.1 两类工具作用域

| 类别 | 来源 | 是否受 preset 约束 | 远端调用方式 |
| --- | --- | --- | --- |
| Root / default 作用域 | `ctx.tools.getAll()` 可见的 root 工具、dev-kit 控制工具、显式 opt-in 的节点能力、root gateway family | 否 | `proxy` / `gateway` / `bound` |
| Preset / Agent 作用域 | 由 preset 的子插件声明并在 Agent scope 动态注册的工具（如 CUA、ptc 程序桥接） | 是，必须匹配目标节点同名 preset | 通用 `scoped-proxy`，经 `dev_kit_node_call` |

不变量：

- **调用方工具面决定远端工具面**：`standard` Session 只能看到/调用目标节点的 `standard` preset 工具，不能查询或调用目标节点的 `ptc` 工具。
- **Root 能力独立于 preset**：节点级 root 工具不因目标节点缺少 preset 而消失。
- **Preset 定义只属于节点本地**：节点之间只交换 preset 身份与摘要，不传输、不远程加载调用方的 preset 定义或插件。
- **不在目标节点执行任意跨 preset 选择**：模型不能通过参数指定目标节点的另一个 preset/scope。
- **通用执行器不含工具特例**：dev-kit 核心不 import CUA、不判断操作系统、不硬编码 `computer-use:dsh-cua` 等工具语义。

### 4.2 Session 远端执行上下文

Session 的远端执行上下文由下面的元组表示：

```
RemoteExecutionContext = {
  targetNodeId,
  workspace: { sharedId, targetCwd } | null,
  preset: { id, definitionDigest? } | null,
  presetMatch: matched | drifted | missing | broken | none
}
```

- 工作区继续通过 `sharedId` 对应；
- preset 取 Session 记录的 `agentPreset`；
- 如果 Session 日志尚未记录 preset，则解析本地 preset registry 的当前默认值并在首次远端绑定/首轮时固定；
- 如果本机没有 preset registry 或没有可用默认值，则 `preset = null`，只开放 root 工具。

## 5. Preset 身份与匹配

### 5.1 本地 Preset 描述

节点从本地 `agentPresets` 服务读取当前 roster，转换为可广播的轻量描述：

```ts
export interface NetworkPresetAd {
  id: string
  name?: string
  isDefault: boolean
  broken?: string
  /** 可选的本地定义契约摘要，仅用于漂移告警，不参与身份匹配。 */
  definitionDigest?: string
}
```

字段限制：

- `id`：复用 DSH preset ID 校验，1–256 字符；
- `name` / `broken`：有界展示文本，按现有 `sanitizeDisplayText` 规则清洗；
- `definitionDigest`：对本地 preset 的模块组成/条件/顺序等契约信息做本地 SHA-256；**不把原始定义或配置发到网络**，也不作为安全边界；
- 单节点最多广播 `64` 个 preset 条目；单条摘要/名称有固定上限；畸形条目丢弃，不使整个 presence 失效；
- `broken` 的 preset 保留在 roster 中用于展示 `broken` 状态，但不允许匹配执行。

如果 DSH 后续提供稳定的 preset 定义版本/哈希，优先使用该值；否则用公开 `compositionInventory()` 的模块名、启用状态、条件与顺序生成摘要。摘要缺失时只按 ID 匹配，不产生 drift 告警。

### 5.2 节点间通告

- 在 `PeerPresence` 与 `NetworkHealth` 增加 `presets: NetworkPresetAd[]`；节点加入网络、preset roster 变化、插件重载后更新 presence；
- `NetworkSessionView.nodes[]` 为每个节点计算当前 Session 的匹配视图，避免客户端自己推断。

### 5.3 匹配规则

输入：调用方 Session 的有效 preset（`id` + 本地 `definitionDigest`）与目标节点的 `presets`。

| 目标节点情况 | 状态 | preset-scoped 工具 | 备注 |
| --- | --- | --- | --- |
| 存在同 ID 且未 broken，摘要相同或任一方无摘要 | `matched` | 可用 | 自动匹配，无配置 |
| 存在同 ID 且未 broken，双方摘要不同 | `drifted` | 可用 | 返回告警 `preset-drift`，调用成功，UI/模型上下文显示差异 |
| 不存在同 ID | `missing` | 不可用 | 返回 `preset-unavailable`；节点仍可选，仅 root 工具可用 |
| 同 ID 但 `broken` | `broken` | 不可用 | 返回 `preset-unavailable`；节点仍可选，仅 root 工具可用 |
| 目标节点没有 preset registry，或 Session 无有效 preset | `none` | 不适用 | 仅 root 工具 |

**禁止的映射**：

- 不自动把 `standard` 映射到目标节点的默认 preset；
- 不自动把 `standard` 映射到 `ptc`；
- 不自动按名称相似度/描述相似度匹配；
- 第一版不接受手动 alias，不同 ID 的自定义 preset 视为 `missing`。

### 5.4 漂移告警语义

`drifted` 是信息性告警，不是阻断：

- `dev_kit_network_state` / `NetworkSessionView` 的节点视图包含 `presetMatch: { status: 'drifted', localDigest, remoteDigest }`；
- `dev_kit_node_tools` 返回的 brief 携带 `warnings: ['preset-drift']` 与说明；
- 模型上下文摘要写明 `preset: standard (matched)` / `preset: standard (drifted: definition differs)`，避免模型误以为完全一致；
- 执行结果与 attribution 记录 `scope`、`presetStatus`，便于诊断；
- 漂移不自动升级为 `preset-unavailable`，符合已确认决策“告警后允许”。

### 5.5 零手动配置

- 正常情况不需要任何 preset 映射配置；所有内置 preset 与跨节点同 ID 的自定义 preset 都自动对应；
- 不新增 preset-mapping HTTP 路由、UI 表单或持久化表；
- 如果将来需要支持不同 ID 的自定义 preset 配对，作为独立的高级可选功能单独设计，不进入第一版。

## 6. 协议与数据模型

### 6.1 协议版本

按仓库约定，未发布阶段不保留旧协议兼容：

- `NETWORK_PROTOCOL_VERSION`: `10` → `11`
- `NETWORK_SCHEMA_VERSION`: `8` → `9`
- 新增 required capabilities：
  - `presets`：节点通告 preset 列表与匹配信息；
  - `tools.scoped`：节点支持在 ephemeral Agent + matched preset 中执行工具。

旧节点因为 required capability 缺失/协议版本不一致保持 `compatible = false`，这是预期行为。

### 6.2 新增/变更类型

```ts
export interface NetworkPresetAd {
  id: string
  name?: string
  isDefault: boolean
  broken?: string
  definitionDigest?: string
}

export type NetworkPresetMatchStatus = 'matched' | 'drifted' | 'missing' | 'broken' | 'none'

export interface NetworkPresetMatchView {
  status: NetworkPresetMatchStatus
  localPresetId: string | null
  localDigest?: string
  remotePresetId?: string
  remoteDigest?: string
  warning?: 'preset-drift'
}
```

- `PeerPresence`：增加 `presets: NetworkPresetAd[]`（缺省按空数组解析，畸形条目丢弃）；
- `NetworkHealth`：携带同一份 `presets`，便于未加入网络的发现路径；
- `NetworkNodeView`：增加 `preset: NetworkPresetMatchView`；
- `NetworkSessionView`：增加 `agentPreset: string | null`、`presetDigest?: string`；
- `NodeToolDescriptor`：
  - `scope` 为 `'default'` 或匹配的 preset ID；
  - 新增执行方式 `'scoped-proxy'`（替代方案是复用 `'proxy'` 并依靠 `scope !== 'default'` 区分；实现前在评审中二选一，本稿倾向于显式 `'scoped-proxy'` 便于展示与统计）；
  - `remoteCallable` 仅在目标节点支持 scoped 执行、preset 处于 `matched`/`drifted`、工具非 bound/gateway 且可用性允许时为 `true`；
- `NetworkError` / `NodeToolCallErrorCode` 增加或复用：
  - `preset-unavailable`：目标节点无同名 preset 或 preset broken；
  - `preset-mismatch`：请求携带的 scope 与节点解析出的匹配 scope 不一致（防御性校验，正常调用不会触发）；
  - `scoped-execution-unavailable`：目标节点未启用通用 Agent-scoped 执行器；
  - `needs-approval`：沿用现有错误码，用于远端审批不可满足的通用错误。

### 6.3 控制面工具变更

- `dev_kit_node_tools`：
  - **移除 `scope` 参数**。模型不能查询目标节点的任意 preset；目录固定为“当前 Session 匹配的目标 preset + root 工具”；
  - 结果新增 `preset` 匹配摘要与 `warnings`；
  - `execution` 过滤包含 `'scoped-proxy'`。
- `dev_kit_node_call`：
  - 接受 `execution === 'proxy'` 或 `'scoped-proxy'` 且 `remoteCallable === true` 且 `availability === 'ready'`；
  - 对 `'scoped-proxy'`，请求内由服务绑定 `scope = 目标节点匹配 preset id`，模型不能传 scope；
  - description 更新为“root proxy 与 matched preset 的 scoped proxy 均可通过此唯一入口”。
- `dev_kit_node_gateway`：保持 root gateway family 语义不变；不用于 preset-scoped 工具。
- `dev_kit_network_state`：返回每个节点的 preset 匹配状态与告警，不再出现“preset 工具一律 fork-required”的误导描述。

### 6.4 RPC 变更

```ts
type NetworkRpcRequest =
  | ...
  | { method: 'tools.catalog'; scope: 'default' | string; ifVersion?: string }
  | { method: 'tools.execute'; callId; toolName; arguments; scope; timeoutMs?; sharedId? }
```

规则：

- 调用方服务在发 `tools.catalog` / `tools.execute` 前解析当前 Session 的 preset 匹配：
  - `missing` / `broken`：只请求 `scope: 'default'`，不请求 preset scope；
  - `matched` / `drifted`：额外请求 `tools.catalog(scope: targetPresetId)`；
- 目标节点对 `tools.execute`：
  - `scope === 'default'`：沿用现有 root `ctx.tools.execute` 管线，不创建 Agent；
  - `scope !== 'default'`：校验本地该 preset 存在且未 broken，然后进入通用 scoped 执行器；
  - `sharedId` 可选：若提供，目标节点按既有工作区映射规则解析成目标路径作为临时 Agent 的 cwd；解析不到时按“未绑定工作区”处理（`cwd` 不设置或使用节点默认目录，具体沿用 Agent 创建约定）。
- `tools.catalog` 内部仍可接收 `scope`，但必须校验 scope 为 `default` 或本地存在且未 broken 的 preset；不可由模型直接指定任意 scope。

## 7. 通用 Agent-scoped 工具执行

### 7.1 执行器归属

在目标节点新增一个 dev-kit 内部服务/模块（例如 `ScopedToolExecutor`），职责仅包括：

1. 接收已通过调用方匹配校验的 `(callerNodeId, callerSessionId, scope, toolName, arguments, sharedId, timeoutMs, signal)`；
2. 获取/创建一个绑定到指定 preset 的内存 Agent 上下文；
3. 通过 DSH 公开工具管线执行目标工具；
4. 汇总文本结果或映射稳定错误；
5. 维护执行器生命周期、串行化与清理。

该服务不包含任何工具名、CUA、平台或 prompt section 特判。

### 7.2 临时执行 Agent（不是远端可见会话）

目标节点确实需要在内存中创建一个 Agent 上下文，因为 DSH 的 preset 子插件和 Agent-scoped 工具（包括 `cua_run_code`）只有在 Agent scope 中才会物化；不存在无 Agent 的 root API 可以直接执行这些工具。

但这个 Agent 是**执行上下文（execution agent）**，不是远端用户会话：

- 通过 `agents.create` / `agents.createFromData` 创建不持久化的内存 Agent（类似现有 in-memory maintenance agent 模式）；
- 不写入目标节点 Session 存储，不出现在目标节点的 Session 列表/侧栏/`sessions.list`，不会产生可见的远端对话；
- 不挂到调用方的 Session 历史上，也不复制调用方历史、模型凭据或本机个人上下文；
- 在 Agent setup 回调中通过 `agentPresets.mount(ctx, scope)` 绑定目标匹配 preset；
- 若目标 preset 不存在、已 broken 或挂载失败，返回 `preset-unavailable`；
- cwd 由目标节点根据 `sharedId` 解析出的工作区路径决定；
- 它只接受从已认证 peer 传入的单个工具调用，不运行模型循环，也不拥有远端审批 UI。

> 不再使用 `agentPresets: false` 或“无 preset 专用 Agent”作为 CUA 特例。`agentPresets.mount` 的返回值同时是实际绑定 preset 的确认。

### 7.3 执行器缓存与隔离

- Key：`(authenticatedPeerNodeId, callerSessionId, scope, cwd)`，避免不同会话或不同调用方共享可变的 Agent 状态；
- 每个 key 的 Agent 串行执行，避免并发工具调用污染程序环境；
- 空闲 TTL（建议 10 分钟）与最大条目数上限；超限淘汰最久未使用条目并 dispose；
- peer 断开连接、网络关闭、插件 dispose 时清理对应执行器；
- preset 定义在目标节点重载/变化后，旧执行器 dispose，下一次调用重新绑定当前定义（若漂移策略为允许，则继续执行并返回当前摘要）。

### 7.4 调用管线

1. 校验 `scope` 是本节点可用 preset；
2. 在临时 Agent 的上下文中检查 `tools.get(toolName, agent)` 存在，否则 `tool-not-found`；
3. 通过 `agents.withInitiator` + `tools.execute({ calls: [{ type: 'tool-call', id, name, arguments }], agent, signal })` 执行；
4. 运行时取消：调用方 `AbortSignal` 透传；超时由统一 timer abort；`scoped-proxy` 不使用 CUA 专用 `cuaPrograms.release` 等逻辑，只通过公开取消信号与 Agent dispose 生命周期清理；
5. 结果：
   - 仅接受 text content block；拼接到上限 `256 KiB` 截断；
   - 出现 image/附件等非文本 block 时返回 `result-unsupported`，不静默丢弃（后续如需图片通道另行通用设计）；
   - 错误按现有 `sanitizeToolErrorCode` / `sanitizeToolErrorMessage` 规则映射，不返回目标节点栈；
   - 总结果大小沿用 1 MiB 限制。

### 7.5 远端交互与审批桥（调用端审批）

审批与提问必须归属**调用端 Session**，不能假设目标节点有人在看屏幕，也不能在目标节点本地自动批准：

- 目标节点的临时执行 Agent 不承载审批 UI；dev-kit 拦截它的交互请求（`user-questions/request`、工具链路发出的 approval 请求等），转成远端交互事件；
- 交互事件通过已认证加密的 peer 流（与 `tools.execute` 关联的同一 mux 调用上下文或独立双向控制流）回传，携带 `callId`、来源节点、匹配 preset、工具名、问题 payload（选项、意图、展示文本等）；
- 调用端把请求呈现在**调用方 Session 的常规提问/审批界面**中：用户在调用端看到“来自 Mac / 工具 xxx 的审批”，批准或拒绝；
- 调用端的审批策略/answerer 决定结果：policy `never` 或没有 answerer 时 fail closed；用户拒绝则终止该请求；批准则把决定回传目标节点，临时执行 Agent 的提问以相同选项标签 resolve，工具继续执行；
- 审批审计属于调用方 Session（调用端记录 `approval/asked`、`approval/decided` 及工具归因）；目标节点的临时执行 Agent 只消费返回决定，不自行制造授权；
- 超时、调用取消、调用方 Session 关闭或 peer 断开时关闭未决问题并中止目标工具，不留下悬挂请求；
- 交互桥完全通用：直接把结构化问题 payload 转发给调用端，不识别 CUA 的 `intent.approve` 字段做特判；调用端沿用现有审批卡片渲染即可；
- CUA 的应用访问确认、系统输入确认等只是该桥的首批消费者；其它 preset-scoped 工具提问走同一条链路。

> 若某阶段尚未接入交互桥，需要审批的调用必须 fail closed 返回 `needs-approval`，不能退化成远端自动批准或静默拒绝；交互桥本身属于通用 `ScopedToolExecutor` 的组成部分。

### 7.6 交互桥消息

示意协议（具体字段在实现阶段冻结）：

```ts
type ScopedInteractionEvent =
  | { type: 'interaction/question'; questionId: string; callId: string; payload: unknown }
  | { type: 'interaction/answered'; questionId: string; answer: unknown }
  | { type: 'interaction/closed'; questionId: string; reason: 'cancelled' | 'timeout' | 'disconnected' }
```

- 事件绑定到单次 `callId`，不同调用/会话语义隔离；
- `payload` 只传结构化问题内容，不传目标节点的本地路径、凭据或栈信息；
- 调用端只接受与当前活跃 call 匹配的 `questionId`，拒绝重复/过期回答；
- 传输复用现有 PeerSession mux stream 能力，避免另开监听端口。

### 7.7 Attribution 与结果

`ToolAttribution` 对 scoped-proxy 记录：

- `execution: 'scoped-proxy'`
- `scope: targetPresetId`
- `presetStatus: 'matched' | 'drifted'`
- `catalogVersion`
- 目标节点与工具名

客户端 badge 显示 `proxy · standard @Mac`（匹配时）或附加 drift 告警标记；`ok / tool-error / failed / cancelled / timeout` 沿用现有生命周期。

## 8. 状态变化与缓存失效

必须触发重新匹配/目录失效的事件：

| 事件 | 动作 |
| --- | --- |
| Session preset 选择变化（`agent-preset/selected` / projection 更新） | 清空该 Session 的所有远端目录缓存；重新计算 `presetMatch`；重建模型能力上下文 |
| 目标节点 presence 中 `presets` 列表/摘要变化 | 更新该节点的 `NetworkPresetMatchView`；删除该节点相关目录缓存；下次目录查询重新拉取 |
| 目标节点上线/离线/不兼容 | 沿用现有逻辑；离线不错误显示为 preset drift |
| 本地 preset registry 重载/默认值变化 | 重算本机 preset 摘要；对尚未固定 preset 的 Session 重新解析；清空缓存 |
| 目标节点 preset 被删除/broken | 匹配转为 `missing`/`broken`，隐藏 preset-scoped 工具；root 工具保持不变 |
| 当前 Session 切换 activeNode | 用现有能力上下文刷新流程重新计算 `presetMatch` 与目录；纯本机会话仍零侵入 |

缓存 key 从现有 `nodeId + scope` 扩展为包含目标 preset 摘要版本，或继续用远端 `catalogVersion` + `ifVersion` 但强制在本地匹配状态变化时 clear。

## 9. UI 与模型上下文

### 9.1 节点选择器

每个节点显示工作区状态 + preset 状态：

- `standard ✓`（matched）
- `standard ⚠ 定义有差异`（drifted，可点击查看“仍允许调用”）
- `standard 缺失（仅 root 工具）`（missing/broken）
- `无 preset`（none）

状态规则：

- `missing`/`broken` 不禁用节点选择（已确认决策）；
- 选中后能力摘要注明“仅 root 作用域工具可用”；preset-scoped 工具不出现/不可调用；
- drift 告警是黄色提示，不阻断切换与调用。

### 9.2 模型上下文

远端能力上下文增加一行，不泄露远端 preset 定义：

```
- preset: standard (matched | drifted: definition differs | missing: root tools only | none)
- scopedTools: N available (only when matched/drifted)
```

仍遵守“纯本机会话零注入”。

## 10. 旧 CUA 专用网关回滚

回滚范围（当前未提交工作树）：

- 删除 `src/network/cua-gateway.ts`；
- 删除 `tests/network/cua-gateway.test.ts`；
- 移除 `src/network/index.ts` 中的 CUA 网关注册、dispose、平台判断；
- `@deepseek-ai/dsh-session-data` peerDependency 保留，用于通用 `ScopedToolExecutor` 的 `ArraySessionData` 内存临时会话后端。

保留的结论：

- 真实 DSH 上 `cua_run_code` 可通过内存 Agent 执行 `getCapabilities()` / `listApps()` 的验证结果；
- 这部分能力将在新通用 `ScopedToolExecutor` 中用 `agentPresets.mount` 重新实现并重新做端到端验证；
- 重新验证时不再出现 `node_cua_*` 工具，只走 `dev_kit_node_call`（`scoped-proxy`）或 `dev_kit_node_tools` 查看目录。

### 10.1 实现加固（review 修复）

- preset 目录中继承自 root 的 `proxy` 工具保持 `execution: 'proxy'`，调用时回退到目标 `default` 作用域并在目标重新校验 root 目录；
- preset-scoped 分类保留原生 DSH 工具的默认可调用性，但显式 `remoteCallable: false` 或非 `'none'` 的 `approval` 保持 `fork-required`；
- 目标节点在本机注册表可通告 preset 名册时，校验请求 scope 存在且未 broken；`agentPresets.mount` 必须返回匹配的字符串 `id`；认证 peer 仍被信任可请求本机任一可用 preset，`callerPresetId`/`callerSessionId` 是作用域与隔离键，不是独立用户授权；
- 在线 peer 的 preset 通告或本机 preset 名册变化会使调用端对应远端目录缓存失效并刷新上下文；
- scoped 临时 Agent 在无共享工作区时沿用 Agent 创建约定的目标默认 cwd（不自动绑定本机或调用端路径）；
- 交互答案除 id 集合外还校验选项属于问题 `options`、无重复，且单选最多选一项。

## 11. 测试计划

### 11.1 协议与匹配单测

- 同 ID + 同摘要 → `matched`；
- 同 ID + 摘要不同 → `drifted`，允许调用并返回告警；
- 同 ID 但目标 broken → `broken`，`preset-unavailable`；
- 目标只有不同 ID preset → `missing`，不匹配到默认/ptc；
- 无本地 preset / 无远端 registry → `none`；
- presence 中畸形 preset 条目被丢弃，不影响节点 presence 解析；
- 节点缺少 preset 时 root 工具目录仍可查询，preset 工具目录不请求。

### 11.2 作用域隔离与目录

- `standard` Session 查询目标 `standard` 目录成功；不提供任意 `scope` 参数给模型；
- 目标 `ptc` 工具不会出现在 `standard` 的 brief/catalog 中；
- 直接伪造 `tools.catalog(scope: 'ptc')` 或 `tools.execute(scope: 'ptc')` 被目标节点的 `preset-mismatch`/校验拒绝（非调用方匹配 scope）；
- root 工具与 matched preset 工具在目录中正确合并、排序、版本 hash 稳定。

### 11.3 通用执行器

- 任意测试 preset 注册一个普通工具，通过 `dev_kit_node_call` → `scoped-proxy` 成功执行；
- 目标 preset 的临时 Agent 通过 `agentPresets.mount` 绑定正确，且不产生目标节点可见/持久化 Session；
- cwd 使用工作区 sharedId 映射路径；
- 结果上限、非文本 block、工具错误、超时、取消、peer 断开、dispose 正确清理执行器；
- 工具触发 `user-questions/request` / approval 时：交互事件回到调用端 Session，调用端批准后工具继续、拒绝后终止；调用端无 answerer/策略为 `never` 时 fail closed，不挂起；
- 交互请求超时、调用取消、peer 断开时目标端请求被关闭并清理；
- 不同调用方/不同 Session 使用不同执行器实例，不串状态。

### 11.4 真实 DSH 端到端

- Windows `standard` Session（真实模型）通过 `dev_kit_node_tools` 看到 macOS `standard` 目录中的 CUA 工具（不再出现 `node_cua_*`），通过 `dev_kit_node_call` 执行 `cua_run_code` 的 `getCapabilities` / `listApps`；
- macOS 没有 `standard` 或 preset broken 时：节点可选，root 工具目录正常，CUA 工具不存在/返回 `preset-unavailable`，不会误调 macOS `ptc` 工具；
- 同名 preset 摘要不同：告警出现且调用成功；
- 切换本地 preset 或 peer 更新 preset 后缓存失效、UI 状态与上下文同步刷新；
- 纯本机会话零侵入回归保持通过。

## 12. 分阶段实施建议

1. **阶段 1：回滚 + 匹配模型**
   - 回滚 CUA 专用网关；
   - 新增 preset 通告、`NetworkPresetAd`、匹配状态、UI/模型上下文展示；
   - 目录查询只使用匹配 preset，移除模型侧 `scope` 参数。
2. **阶段 2：通用 ScopedToolExecutor 与交互桥**
   - 目标节点 ephemeral 执行 Agent + `agentPresets.mount`；
   - `scoped-proxy` 分类、`dev_kit_node_call` 扩展、缓存/生命周期；
   - 远端交互事件协议与调用端审批呈现/回传；
   - 单测与集成测试。
3. **阶段 3：真实 DSH 验证与文档**
   - Windows/macOS 隔离实例端到端测试（真实模型）；
   - 更新 README 节点网络章节，删除“preset-scoped CUA 是 fork-required”的旧描述；
   - 如验证通过，再讨论后续是否发布 alpha。

## 12.1 真实 DSH E2E 校准补充

在 Windows + macOS 真实模型端到端验证中确认并修正了以下实现细节：

- **问题桥必须抢在 DSH 内置远端事件桥之前**：`dsh-api-remotes` 以 root listener 注册 `user-questions/request`，会把任意 Agent-scoped 问题转发到客户端 UI；临时 scoped Agent 没有可见 UI Session，因此若不抢在前面会一直等待到超时。`ScopedToolExecutor` 以 `{ prepend: true }` 注册 answerer，只认领 `activeQuestions` 中的临时 Agent，其余问题调用 `next()` 原样交还。
- **DSH 交互 seam 分工**：ask_user_question 与 CUA 应用/系统输入 consent 都走 `userQuestions.ask` → `user-questions/request`，已由调用端 UI 真实往返验证；独立 `approval/request` waterfall 要求事件被持久化 `turn/start`/`turn/end` 包围，当前只被 node-local 沙箱升级工具（`bound`，不参与 scoped-proxy）使用，第一版不伪造临时 turn，不额外桥接。若未来出现使用 `approval/request` 的 preset-scoped 工具，再按同一调用端归属原则统一设计。
- **missing/broken 的错误码先于工具名查找**：目标不可用时 root 目录仍可查询，但调用任何不可解析的 preset 工具必须返回 `preset-unavailable`，不能因 root 目录中找不到而误报 `tool-not-found`。
- **系统上下文只声明真正可远程调用的工具**：`callableNow` 只列 `proxy` / `scoped-proxy` / `gateway` 中 `remoteCallable && ready` 的条目，不再把 `bound` 的 read/bash 等列入，避免模型误调后得到 `not-remote-callable`。
- **临时 Agent 的持久化边界**：临时 Session 使用 detached 日志与 `ArraySessionData`，不写 Session 日志、不进入 `sessions.list`/侧栏、不可 resume；但 DSH 的 `sessionProjectionCache` 会监听所有 live Session 的 `session/created` 并把内部投影缓存写入 `storages/session_projcache/sessions/devkit-scoped-*.json`。它不是可恢复会话，但会在目标节点留下缓存文件；当前 DSH 未暴露跳过/删除单个投影缓存的公开 API，列为后续可清理项。

## 13. 风险与后续项

- **Preset 定义摘要稳定性**：若 registry 无法提供稳定摘要，第一版按 ID 匹配且不产生 drift 告警；摘要只用于提示，不作权限边界。
- **审批桥的复杂度**：需要基于现有 mux stream 实现调用上下文关联的双向交互事件、超时/断连清理和调用端审计；不能退化为远端自动批准。尚未接入桥的阶段必须 fail closed 返回 `needs-approval`。
- **非文本结果**：截图等 image block 目前不支持通过控制面返回，返回 `result-unsupported`；如需支持，作为通用富媒体结果通道统一设计。
- **DSH 版本差异**：同名 preset 可能因 DSH 版本插件组成不同而 drift；按决策“告警后允许”，保持跨版本可用。
- **Future alias**：跨 ID 自定义 preset 的显式配对不进入第一版，避免配置负担。