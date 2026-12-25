# DevKit 会话转交（Handoff）：side fork 生成与三路投递

> 状态：**已实现（0.4.4-next.0）**，已在隔离预览实例 3090 上端到端实测；偏差与未做项见 §8、§9。
> 代码位置：`packages/development/dsh-dev-kit/src/client/handoff/`（纯客户端）；宿主侧不新增路由。
> 约束：只使用 DSH 公开扩展 API，DSH 源码保持只读；不改 better-sidebar；跨节点投递不在本稿范围。

## 1. 结论

「转交」只有一个动作：**在一个 `origin:'side'` 的 fork 里，按用户写的要求生成一份转交文案（通常是一份自包含的交接文档），再投递到「新会话」或「已有会话」。**

三个出口里只有两个需要生成：

| 出口 | 生成 | 带走的东西 | 落地方式 |
| --- | --- | --- | --- |
| 新会话 | 是 | 生成结果 | `startSession({ prompt })` 开草稿，之后用新会话页原生入口调工作区/预设 |
| 已有会话 | 是 | 生成结果 | 打开目标 + 草稿引用块 |
| Fork 当前会话 | **否** | 你写的原文 | `forkSession` + 草稿 |

「Fork 继续」不是转交，它是既有 fork 能力加上「把对话框里那句话带进新会话」；它出现在同一个对话框里只是为了少跳一次。

## 2. 目标与非目标

目标：

- 生成过程**不向源会话写入任何事件**（不写消息、不写 task state、不写系统提示）；
- 生成完成后，生成器会话可归档，不在侧栏、待处理、分类列表里留下痕迹；
- 投递结果在目标会话里是**可编辑的草稿**（默认），也可选择直接发送；
- 长会话下成本与延迟可预期：一次生成 = 一次全历史请求，不随交互次数增长。

非目标（本稿明确不做）：

- 跨节点 / 远端会话投递（需要新增 `session.deliver` 类 RPC 与调用端审批归属）；
- 跨会话迁移附件（没有公开的附件复制 API），文档里只注明原会话的附件数量；
- 结果回流（目标会话完成后把结论写回源会话）；
- 批量转交、按规则自动转交。

## 3. 用户模型

### 3.1 两种范围指定

转交哪一部分，由用户用两种方式之一指定，**没有独立的范围控件**：

1. **引用**：复用 composer 原生 quote（`InputState.quotes`，含 `text` / `offset` / `summary`）。用户先把要转的段落引用进输入框，再点转交。
2. **描述**：直接在输入框写「把前面关于 X 的部分转出去」。范围由生成器自己判断，插件不做检索、不做两阶段确认、不建 outline 索引。

选区不设硬边界。选区只是「用户指得最准的一次指认」，生成器仍可自行回上文补全悬空指代（「方案 B」「上次那个接口」），这正是它可以被信任的地方。

### 3.2 文本角色

同一段文字在不同出口下角色不同，必须显式标注：

| 出口 | 文本角色 | 是否随消息发出 |
| --- | --- | --- |
| 新会话 / 已有会话 | 给生成器的目标（被吸收进文档） | 否，只有文档发出 |
| Fork 当前会话 | 新会话的第一条指令 | 是，原样发出 |

切换出口时不清空文本，只切换输入框标签与提示：「转交要求：怎么写由你决定，原样交给生成器」/「fork 后的第一条指令：原样发送」。

### 3.3 生成物

- **用户的文字原样成为生成器的第一条消息**。插件不解析、不注入模板、不识别斜杠命令，也不判断用户用了哪个技能——写自然语言还是写 `/handoff …`，是用户自己的事。
- 生成结果就是那条消息的回复：插件不追加用户的原始要求，不做「背景/决策/事实/下一步」的二次加工，也不改写结构。
- 对话区展示的是模型回复原文。若用户所用的技能把内容写到文件、回复里只给路径，插件照原样展示，**不读文件、不解析路径**（读文件会引入路径校验与权限问题，收益不抵成本）。
- 若生成结果里带来源标注（如消息序号），按原文展示即可；插件不额外生成引用区块。

## 4. 交互规范

### 4.1 入口

| 位置 | 插槽 | 可见条件 |
| --- | --- | --- |
| 输入框左下 | `conversation.input.left`（由 `dev-kit:composer-tools` 单一插槽聚合） | 始终；图标按钮（`IconShareOutline`），有草稿则预填 |
| 会话「更多」菜单 | `sidebar.workspaces.session.menu.item` | 始终（仅整段，无预填文本） |

#### 4.1.1 composer 入口尺寸与窄屏排布

dev-kit 在 composer 尾部原有四个入口（快捷指令、仓库引用、节点选择、转交），此前各写各的内联样式，尺寸不一（21/24/28 三种），在手机上把 Host 的「模型选择 + 发送」挤到第二行。现在统一：

- **尺寸**：共享 `composer-trigger.module.css` 的 `.trigger` —— 桌面 28×28，`≤767px` 24×24；四个入口（含 network selector 的方形化）全部改用它，不再写内联尺寸。
- **单插槽聚合**：四个入口合并成一个插槽 `dev-kit:composer-tools`（`composer-tools.tsx`），每个入口外包 `span.entry[data-entry=...]`，便于统一排布与定位；不再各注册一个 `conversation.input.left`。
- **按需滚动**：容器 `.strip` 为 `display:flex` + `overflow-x:auto`（隐藏滚动条、`overscroll-behavior-x:contain`），**宽度取内容**：行里有地方就四个入口全显、完全不滚动。上限只用于窄窗收窄：`max-width: max(48px, calc(100vw - 259px))`（行内宽 = 100vw−55，减 trailing 94、gap 12、Host 自己的 32+50 与两个 8px 间隙 98），因此它既能在窄窗收缩、也不会把 trailing 组逼到第二行。是否「溢出了」由组件实测决定：`ResizeObserver` 量 `scrollWidth - clientWidth`，只有 > 1px 才挂 `data-scrollable`（右侧 12px 渐隐），滚到尾部挂 `data-scroll-end` 撤掉渐隐；同一处把纵向滚轮映射成横向滚动，桌面用普通鼠标也能滑。0.4.4 之前上限写的是 `min(108px, …)`，于是桌面无论多宽都只给 108px——四个入口被压进一个看不出可滚动的窄条带里。
- **窄屏顺序**：`≤374px` 时视觉顺序为 转交 → 节点状态点 → 快捷指令，仓库引用排最后（需要滑动才出现）。转交排最前是刻意的：它是本插件主动作，且不能因为裁切而不可达。

实测（预览实例，`0.4.4-next.0`）：桌面 1440 下内容 221px（快捷指令 + 仓库引用 + 节点选择 + 转交）一次排开、`scrollWidth == clientWidth`、无渐隐；420 / 380 下 24px 档正好占满 108px，同样不滚动；340 → 盒 81 / 内容 108、320 → 盒 61 / 内容 108，此时才挂 `data-scrollable` 并靠滑动（或鼠标滚轮）取到后面的入口。

对话框挂在 `shell.overlay`，与现有 MoveToCategory / 目录菜单同构：菜单或按钮只发布一个 request，overlay 里的 seat 持有租约并渲染对话框，关闭即释放，不留轮询。

不新做消息级选区 UI：范围用 composer 的 quote 表达，减少一个与 Host 渲染耦合的插槽。

### 4.2 对话框

```
┌────────────────────────────────────────────┐
│ 转交                  [新会话][已有会话][Fork] │
├────────────────────────────────────────────┤
│ 转交要求：________________（可编辑文本域，原样发送）│
├────────────────────────────────────────────┤
│ 生成区（仅前两个出口）                          │
│  > 流式正文 …                                │
│  [停止] / [生成 | 重新生成] 正在写… 12s        │
├────────────────────────────────────────────┤
│ 目标会话：（已有会话时）下拉选择器 /（新会话时）不显示，开完再调 │
│ 投递： ● 填入草稿   ○ 直接发送                  │
│                              [取消] [确认]     │
└────────────────────────────────────────────┘
```

- 选到 **Fork** 时生成区收起，并常驻一行提示「fork 已带全部历史，不再生成文案」——不论当前是否已生成过，Fork 出口都不需要这份文档。
- 只有一个生成动作：文档为空时叫「生成」，已有一版时叫「重新生成」，两者都是**从最新上下文重新 fork** 一遍再写（原先「在同一 side 会话里追加一轮」的 extend 路径已删除）。代价是大会话重试要重新 fork 全量历史，换来的是不会越改越偏。
- 说明文字只放在 placeholder 里（「要转交什么、转给谁——原样交给生成器」），输入框下方不再有常驻 hint，对话框更短。
- 生成中显示 `正在写… {seconds}s` 与一行解释（长会话第一次要一两分钟，可继续等或停止）；停止后保留已写出的正文。
- 目标会话是**一个可搜索的选择器**（`TargetPicker.tsx`）：触发器占一行，显示「标题 · 分类」或「选择会话」；展开后第一行是过滤框，下面是按工作区分组的名单（组名即工作区，行文字「标题 · 分类」，运行中的追加「· 运行中」）。过滤同时匹配标题、分类与工作区名，↑↓ 走行、Enter 选中、Esc 只关弹层不关对话框，选中后弹层收起、触发器换成该会话。只给显示名，不给 path。

### 4.3 状态机

`editing → generating → generated → selecting → delivering → delivered`
旁支：`generating → cancelled`、`delivering → failed`（保留文档与目标选择）。

- 关闭对话框：已生成文档保留为本地草稿（内存，单份，不做多份管理）；生成器会话按「归档策略」处理。
- 生成中关闭：先取消 turn，再按同一条归档策略处理。

### 4.4 空态与失败

| 情况 | 行为 |
| --- | --- |
| 文本与引用都为空 | 仍可打开对话框，改在「转交要求」里写；只有「生成」需要非空要求 |
| 源会话无已完成 turn | 禁用生成，提示「先完成一轮对话再转交」 |
| 源会话是 subagent | 禁用（子代理的面板没人看，转交没有去处） |
| 源会话是 side（侧边会话） | 允许：它的历史是「父会话 + 自己这一轮」，简报因此带上侧边这段上下文。生成器不能是 side 的 side（Host 拒绝），所以从侧边会话发起的生成改用**普通 fork**，投递后照样归档 |
| 文档为空或只有标题 | 视为失败，保留生成器供排查 |
| 目标会话归档 / 已删除 | 列表置灰不可选；投递时二次校验，失败保留文档 |
| 目标 = 源会话 | 不可选 |
| 目标正在运行 | 允许投递；草稿模式提示「它正在跑，草稿会在本轮结束后可用」 |

## 5. 技术设计

### 5.1 模块与注册

- 目录：`src/client/handoff/`，默认导出一个 `integrateHandoff(ctx, config)`，在 `src/client/index.ts` 按 `handoff.enabled` 门控装配。
- 类型合并：`SessionReferenceSourceMap` 增加 `devKitHandoff: unknown`，用于 `sessions.using/retain` 的来源标注。
- locale：并入现有 `dev-kit` 命名空间，新增 `handoff.*` 键（中英）。
- 设置：并入现有 DevKit 分组，`.volatile()` 叶子，改动即时生效；关闭时整模块不挂载（无对话框、无入口、无 fork）。

### 5.2 生成器

```
fork:    ctx.sessions.fork({ sessionId, origin: 'side', onCreated })   // 切点 = 最后一个已完成 turn
         // 例外：源本身是 side 会话时不传 origin —— Host 拒绝 side-of-side，
         // 此时生成器是一个普通 fork 子会话（因此可见，退出时必须归档）
retain:  ctx.sessions.retain(childId, { source: 'devKitHandoff', connection: true,
                                       facets: { conversation: true } })
prompt:  binding.session.prompt([{ type: 'text', text: 要求原文 + '\n\n' + NO_TOOLS_DIRECTIVE }], 'queue')
retry:   首次仍出现 tool/call 且一个字都没写时，cancel 该轮 → 等 turn 结束 → 再发一条「不要调用工具」的纠正轮（同一 child，最多 1 次）
stream:  binding.eventSource 的窗口：最后一条 assistant/message + 其后的 live-chunk
inspect: 订阅 + 1s 轮询，同一个窗口折叠函数两者共用（窗口可能不通知，也可能回放）
settle:  本轮出现 turn/end，或出现只含正文、不含 tool-call 的 assistant/message
stop:    binding.session.cancel()
archive: ctx.workspace.archiveSession(childId, { stopActivity: true })   // 投递成功后
```

要点：

- **side 会话发起生成时，生成器改用普通 fork**：Host 不接受 `origin:'side'` 的 side-of-side fork（会直接报错，子会话都建不出来），而侧边会话本身是合法的转交起点。所以 `startGeneration` 先看源行的 `origin`，是 `side` 就不传 `origin`——子会话内容一样是「父 + 侧边这一轮」，投递成功后由入口归档，侧栏不会多一条。
- **`facets: { conversation: true }` 必须有**。`connection: true` 只保持事件连接，事件窗口（"reserved for Conversation assembly"）要有人 retain `conversation` facet 才会持续折叠；缺了它，窗口冻结在 fork 的 seed 上，界面会永远停在「正在写」。这是实测踩到的问题，不是可选项。
- **每个尝试只读自己的那一轮**：`attemptStart` 在每次 `prompt` 前取当前最高 `seq`，折叠与 `turn/end` 判定都从它算起。否则「重新生成」时上一版简报会被当成新输出。
- **`running` 不能单独作结算依据**：side 会话不在 Host 列表里，`snapshot.running` 可能一直是 `true`。结算以窗口里的 `turn/end` 为准，`running` 只作辅助。
- **每个 step 都会写一条 durable `assistant/message`，所以「有 assistant/message 就算结束」是错的**：实测生成器第 1 步的 message 只带 reasoning + `tool-call`，被当成终稿后立刻以「0 字」失败。现在由 `windowSignal(entries, attemptStart)` 统一折叠：有正文且**不含** `tool-call` 的消息、或 `turn/end` 才算结束；出现任何 `tool/call` / `approval/asked` / 带 `tool-call` 的 message 判为「在用工具」：有正文就 cancel 并收下，一个字都没写则先走一次纠正轮（见下条），第二次仍要工具才 cancel 并以失败结算。
- **窗口不能只靠订阅驱动**：实测出现「turn 已结束、订阅没回调」的窗口，界面就一直停在「正在写」。现在同一份折叠函数既挂订阅也挂 1s 轮询，进度按窗口自身形状（`seq`、条目数、正文长度）判断，所以「沉默」也能被看见。
- **工具有两道闸，当前只有第二道生效**：
  - 设计意图是「生成器零工具」——在 Host 侧给该 agent 注册 `tools/pre-execute` 全拒。**这一版没做**：客户端 `binding.ctx` 是浏览器侧 Context，拦不到 Host 的工具管线（实测仍会发起工具调用并停在审批上）。要做需要 dev-kit 的服务端半区增加一条 client→host 通道，属于后续工作。
  - 客户端侧先降低触发概率：**首轮 prompt 就带 `NO_TOOLS_DIRECTIVE`**（「不要调用任何工具，也不要执行命令；直接用上面的上下文写出交接文案。」）——fork 已带全量上下文，本来不需要任何工具。3080 真机验证：同一句「总结一下我让其它 agent 继续开发」过去 4s 就 `bash` 失败，现在 32s 直接产出 804 字，全程没有工具调用。
  - 仍要工具时的兜底：窗口里一旦出现本轮的 `tool/call` 而正文还是空的，先 `cancel()` 该轮、等它结束，再补一条 `NO_TOOLS_DIRECTIVE` 继续同一 child（最多 1 次）；第二次仍要工具才按失败结算（`handoffFailedApproval` / 带工具名的 `handoffFailedApprovalNamed`）。出现 `approval/asked` 仍立即失败。生成器另外有 180s 的看门狗，超时同样取消并结算（`handoffFailedTimeout`）。两者都保证「不会挂死在无人应答的审批上」。
- **fork 的 workspace attach 失败不算致命**：Host 先建子会话再 attach 到源工作区；源工作区目录已被删时 attach 会抛错，但子会话已经存在且已编目。用 `onCreated` 拿到 id 后继续即可（生成器是私有 side 会话，不进工作区列表）。
- **归档**：生成器的生命周期收在入口的 `reap()` 一处——取 `childId()` → `stop()` → `archiveSession(child, { stopActivity: true })`，在五条退出路径上调用：关闭对话框、停止生成、重新生成前、入口卸载、投递成功。**投递失败是唯一保留生成器的路径**（读者可能直接重试同一份文案）；`runtime` 里 fork 落地就发现已停止的那条兜底也带 `.catch`。侧边源用普通 fork 后生成器是一等会话，漏掉任一出口都会在侧栏留一条，所以这条契约是硬要求。
- **成本**：首轮请求包含全部继承历史；同 provider/model 时前缀缓存可命中。对话框保持打开期间不重复 fork。

### 5.3 投递

| 出口 | 草稿（默认） | 直接发送 |
| --- | --- | --- |
| 新会话 | `workspace.startSession(undefined, { prompt, whenDraftExists: 'append' })`——继承当前工作区，Host 复用/新建 blank | 未实现（对话框里只有草稿与直发两种，直发只对已有会话开放） |
| 已有会话 | `openSession(target)` → `sessions.binding(target)` → `input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })` | `sessions.using(target, { connection: false }, ref => ref.binding.session.prompt(…, 'queue'))` |
| Fork | `workspace.forkSession(source)` → `openSession(child)` → `requestDraftInitialization(binding, { prompt: 要求原文, whenDraftExists: 'replace' })` | 同左（fork 不直发：fork 的意义是把话题接着聊） |

必须写进实现的约束：

- **草稿投递会切换当前会话**：`requestDraftInitialization` 只对当前 retained binding 生效，因此「填草稿到已有会话」必然把视图切到目标会话。不想切换就只能用「直接发送」——对话框里已经写明。
- **已有会话直发不需要打开**：`connection: false` 的引用只保留 Session 对象与本地状态，可用它在后台排队一轮。
- **`whenDraftExists` 按出口区分**：新会话与已有会话用 `append`（不冲掉别人的草稿）；Fork 用 `replace`——fork 会把源会话的草稿一起带过来，而这次转交的文本才是这个 fork 的全部意义，追加会得到「旧草稿 + 新要求」的拼接串（实测踩到）。
- **投递成功后清空源输入框**：要求非空（即从 composer 发起）时，用一次 `connection: false` 的 retain 调 `requestDraftInitialization(source, { prompt: '', whenDraftExists: 'replace' })`。失败则不动，用户还能改一改再试。
- **正文不加工**：原样投递，不加来源前缀；`handoff.provenanceLine` 未实现。
- **幂等**：未实现。直接发送目前没有 `requestId`，重复点击会排两轮。属于待补项。
- **Fork 出口的目标**：`forkSession` 产生普通 fork（可进侧栏、可继续干），不带 `origin:'side'`。

### 5.3.1 新会话出口不复制「新建会话页」

不在对话框里复刻工作区、预设、模型的选择器。流程是**生成完再建会话，建完再调设置**：

1. 点确认那一刻才建会话：`startSession(undefined, { prompt, whenDraftExists: 'append' })`——工作区沿用当前会话（client 侧没有可读的「源会话当前 preset」来源，`startSession` 也不接受已知 preset，因此预设走 Host 默认），由 Host 复用/创建 blank 并把文档预填为草稿，视图切到新会话；
2. 用户在新会话页用 Host 原生入口调整——工作区走目录切换（dev-kit 已有的会话目录菜单），预设走 hero 的 preset 选择器（blank 会话允许 `agentPresets.select`）。

这样既保留了 DSH 新建会话的完整体验，又避免「跳页之后再注入文档」的时序问题：用户一换工作区，blank 会话就被替换，草稿会跟着丢。若以后确实需要在创建前选工作区/预设，再加两个下拉（工作区、预设），但仍然只做这两项，不复刻整个 hero 页。

### 5.4 目标会话列表

- 数据：`ctx.sessions.list`（catalog 快照）；分类名取自现有 organization 快照，**只读**，不持有 organization controller 租约。
- 形态：`TargetPicker` —— 触发器 + 弹层（`Input` 过滤框 + `role=listbox` 名单），按工作区分组；没有工作区名的会话进「其他会话」组，不会被吞掉。宿主 UI 套件（`dsh-client-ui-primitives`）没有 `Select`/`Combobox` 原子件，所以这里用它的 `Input` 加自绘 listbox；之前的原生 `<select>` 只能首字母跳转、不能过滤，会话一多就不可用。
- 过滤：排除源会话自身、`origin` 为 `subagent`/`side`、远端节点（本稿不做）。**不排除已归档**：`sessions.list` 保留归档会话，而归档集合只在 ui-workspace 内部（`navigation.ts` 读 `workspaces.list` 快照），`UiWorkspace` 门面不暴露它，客户端拿不到可靠信号。归档会话仍可选、可投递；要置灰得先让 Host 暴露归档集。
- 排序：最近活跃优先；运行中的行标出「运行中」。
- 不复刻侧栏分类树：只做「最近 + 按工作区分组」的下拉。真要做分类交互，第二版改成「对话框收成投放条、直接在侧栏投放」，复用现成树，而不是在对话框里再养一棵。

### 5.5 文本与上限

- 文档上限 16 KB（UTF-8），超出提示并阻止投递；生成时要求模型自控长度。
- 输入的目标描述上限 2 KB。
- 附件不迁移：若 `InputState.attachmentIds` 非空，文档里加一句「原会话另有 N 个附件，未随转交迁移」。

### 5.6 可观测性

- 只在插件日志里记录：`handoffId`、源会话、生成器会话、出口、目标、耗时、终态。不记录文档正文。
- 源会话零写入是可验证契约：测试断言源会话 `seq` 在一次完整转交前后不变。

## 6. 设置项

这一版只有总开关一个叶子，其余为后续计划：

| 键 | 默认 | 状态 |
| --- | --- | --- |
| `handoff` | `true` | 已实现：模块总开关，关闭即不挂载（无入口、无对话框、无 fork） |
| `handoff.delivery` | `'draft'` | 未实现：投递默认方式由对话框内选择 |
| `handoff.generatorTools` | `'none'` | 未实现：见 §9 第一条 |
| `handoff.keepGenerator` | `false` | 未实现：当前成功后一律归档 |
| `handoff.provenanceLine` | `false` | 未实现：当前不追加来源行 |

## 7. 测试计划

单元测试（vitest）：

- 状态机迁移：编辑/生成/取消/重生成/投递/失败，关闭对话框的归档副作用；
- 幂等键：同源同目标同文本只投一次；文本变化产生新键；
- 目标过滤：自身、subagent/side、远端；归档不过滤（理由见 §5.4）；
- 文本角色切换与 `whenDraftExists` 选择；
- 文档字节上限与附件提示。

组件测试：

- 对话框渲染：三个出口、生成区收起、引用范围展开；
- 目标下拉：分组、运行中标记、选中回显、无目标空态；
- 生成器入参：side 源的 fork 不含 `origin` 键，普通源含 `origin:'side'`；
- 被拒 prompt 的三级兜底：本次原话 → 历史 Agent 错误 → 空串；
- 入口生命周期：成功投递归档、投递失败不归档、关闭/停止/重新生成/卸载各自归档旧生成器。

浏览器 E2E（`scripts/e2e-preview.mjs`，只读、不花额度，D21–D25 与 D27–D28）：

- D21 入口与说明位置：composer 图标能开对话框、三个出口齐全，转交要求下**没有**常驻 hint（说明只在 placeholder 里）；
- D22 目标选择：不是原生 `<select>`，触发器带 `aria-haspopup=listbox`；展开后过滤框能把名单收窄、组名不是 path；选中后触发器显示「标题 · 分类」且弹层收起；
- D23 Fork 出口：生成区收起（只剩一个 textarea）、无常驻生成按钮、提示「fork 已经带着全部历史」；
- D24 手机：390 宽下对话框不横向溢出、footer 两个按钮同一行；
- D25 第二入口：composer 有草稿时从会话「更多」菜单发起，要求框为空（证明走的是菜单入口）、草稿不被清掉。
- D27 桌面工具组：1440 宽下 `scrollWidth - clientWidth ≤ 1`、没有 `data-scrollable` / 渐隐，且每个入口的左右边界都落在条带盒内（不裁切、不滚动）；
- D28 窄窗工具组：340 宽下溢出 > 1px、`data-scrollable` 与渐隐都在，滚一格鼠标滚轮后 `scrollLeft > 0`（纵向滚轮能滑到后面的入口）。

真实 CLI 端到端（显式 opt-in，隔离工作区；E2E 不点「生成」，因为那会花真实额度）：

1. 生成 → 源会话 `seq` 不变、生成器 `origin:'side'`、投递后生成器已归档；
2. 新会话草稿 / 已有会话草稿 / 已有会话直发（不切换视图）三条路径；
3. Fork 出口：新会话继承历史，那句话成为第一条用户消息；
4. 生成器工具被拒绝：让它尝试写文件，断言 `deny` 且文档仍产出；
5. 取消与失败：生成中取消、目标被归档后投递失败，文档不丢；
6. 退出路径归档：停止、关闭、重新生成、卸载四条路各自归档生成器（review B1 的回归证据）。

## 8. 落地顺序

1. 骨架：开关、三处入口、对话框空壳、目标下拉；
2. 生成器：fork + 原样投递用户要求 + 流式 + 停止 + 结算 + 归档；
3. 三路投递（草稿/直发）；
4. Fork 出口（带文本）；
5. 设置项、locale、文档与 `pnpm check` / pack 校验。

进度（2026-12-24，已在隔离预览实例 3090 上实测）：

- 代码：`src/client/handoff/` 六个文件（`model` / `runtime` / `HandoffDialog` / `HandoffEntry` / `HandoffButton` / `HandoffMenuEntry` + CSS module），接到 `src/client/index.ts` 的三个插槽（composer 尾部按钮、会话「更多」菜单行、frame 级 overlay），`src/index.ts` 增加 `handoff` 开关（Host schema + 客户端设置分组），locale 中英各 40+ 键。
- 验证：`tsc -p tsconfig.client.json`、`tsc -b`、`oxlint`（0 warning）、`oxfmt` 干净；`packages/development/dsh-dev-kit/tests` 全量 270 个测试文件通过（含 `tests/handoff/` 的 24 个用例：模型/对话框/runtime 折叠与目标筛选）。
- 3090 实测（`pnpm preview:instance` + playwright-core 驱动真实浏览器）：
  - composer 尾部是图标按钮（24×24，`IconShareOutline`，`aria-label` 为「转交/Hand off」），空草稿也可点；有草稿时对话框带出原文；
  - 真实生成：side fork → 流式 → 结算，得到 ~750 B 的简报；确认后新会话建好并把简报填进 composer（`/tmp/handoff-19-settled.png`、`/tmp/handoff-25-final.png`）；
  - 已有会话出口：12 个候选按工作区分组进下拉（当时还是搜索框 + 列表，第四轮已改原生 `<select>`），填草稿后切到目标会话；
  - Fork 出口：新 fork 的草稿与要求原文完全一致，且源输入框在投递后被清空；
  - 源会话零写入：一次完整转交前后源会话文件 25 事件 / 0 字节增长；
  - 成功后生成器出现在 `workspace.json` 的 `archivedSessionIds` 里。
- 手机（390×844，线上 3080）：图标入口 24×24、右侧留白充足；空草稿点开对话框正常；三个出口在窄屏改用短标签（New / Existing / Fork、新建 / 已有 / Fork），不再折行。
- composer 入口统一（见 §4.1.1，线上 3080 实测 360 / 390）：四个入口合并为 `dev-kit:composer-tools` 单插槽、统一 28/24 两档尺寸，窄屏改为横向滚动条带（宽度上限按视口反推，溢出时才渐隐；第七轮改为按内容宽度 + 实测溢出），工具行在 320–428 全部单行，`barH` 由 160 降到 116。
- 第四轮（3080 实测，`a3e0648` 之后五个提交）：目标行带出分类与工作区（工作区名来自注册表、分类来自 organization 快照，名变化时列表自动重算）；生成按钮合并为一个（空文档=「生成」、有文档=「重新生成」，每次都重新 fork）；要求框下方 hint 收进 placeholder；修掉「一直卡在正在写」（看门狗前移 + `assistant/message` 结算 + 结算后不再重放流式 + `tool/call` 即结算 + 30s 静默停滞判定 + 180s 到点交付已有正文）。实测：小会话 2s 结算、按钮翻成「重新生成」；5.4MB 大会话首字 60s、结算 70–100s。
- 收尾复验（同一提交打进 tgz 后重装、重启实例再跑一遍）：新会话出口生成 1369 B、用时 32 s，投递后新会话草稿 1392 B（首尾各多一个空行边界），对话框关闭、侧栏与源会话均无残留事件。
- 第五轮（3080 真机、work 工作区，`f66c75d` + `3a7d00c`）：三个出口全部走通。新会话出口 2 s / 89 字 → 新会话 `session-4fd19f69`（`cwd=/home/yinhf/work`，只有 3 条事件，即纯草稿）；已有会话出口 3 s / 71 字 → 直接切到目标 `session-8db802a3` 并填入草稿；Fork 出口 → 新 fork `session-4e93bb6b` 自带源会话两条 caddy 消息（35 事件）、草稿即对话框里那段原文。三次投递后 `~/.yhf-knowledge` 均无改动。
- 第五轮的反面验证（同样是真机）：要求写成「交给新会话，列出要改的清单」时，生成器第一步就去 `bash` 查 3080 端口与 nginx 配置。护栏在 `tool/call` 到达时取消，`tool/result` 是 `Error: tool call aborted`——**工具调用被拦在执行之前**，仓库与系统都没有被碰。这一轮也是「每个 step 都有 assistant/message」这个坑的现场：旧逻辑把它当终稿，于是 0 字失败。
- 本轮踩到并修掉的实现问题：事件窗口需要 `conversation` facet；`running` 不能作为 side 会话的结算信号；fork 的 workspace attach 失败仍可用 `onCreated` 继续；fork 出口要 `replace` 而不是 `append`。
- 第五轮（review 修复，`0a0d6ab` 之后）：侧边源改用普通 fork 带来的「生成器可见」问题收口（`reap()` 五路归档、失败保留）；`promptRefusal` 先本次 RPC 原话再历史错误并判空串；`blockedReason` 只认 `origin === 'subagent'`，普通 fork 子会话不再被误拒；fork 前源行缺失改抛错、不再猜非 side；list 订阅的取消函数收进 effect cleanup；目标回显行只补工作区、空态去掉悬空 `label`、`.select` 补 disabled 样式、分类空串不再留尾部「·」。`tests/handoff/` 45 例（新增 `generatorFork` 2、`promptRefusal` 3、`HandoffEntry` 生命周期 6）。
- 第六轮（E2E）：`scripts/e2e-preview.mjs` 增加 D21–D25 五条只读用例（入口/说明位置、目标下拉与回显、Fork 收起、390 宽不溢出、菜单第二入口），`pnpm e2e:preview` 32 passed / 0 failed / 0 not run（预览实例装 `0.4.4-next.0` 候选包）。生成相关路径仍按 §7 的真实 CLI opt-in 清单人工验证。
- 第七轮（工具组按需滚动）：composer 工具组去掉 `min(108px, …)` 这层上限，改为取内容宽度 + 实测溢出（`ResizeObserver` + `MutationObserver` 复核标签变化），只有真溢出才挂 `data-scrollable`/渐隐，并把纵向滚轮映射成横向滚动；`warmOnce` 改为跟随预览 URL 的协议（实例无 TLS 时不再报 `Protocol "http:" not supported`）。新增 D27/D28 两条 E2E：1440 宽四个入口一次排开不滚动、340 宽溢出后滚轮能滑；`pnpm e2e:preview` 全量复跑通过。
- 第八轮（目标选择器）：把原生 `<select>` 换成 `TargetPicker`（触发器 + `Input` 过滤 + 分组 `listbox`），过滤同时匹配标题/分类/工作区，↑↓/Enter/Esc 可用；`filterTargets`/`groupTargets` 抽成纯函数并补单测，`handoff` 用例 45 → 49；D22 改成「不是原生 select + 过滤能收窄 + 选中回写触发器」。

- 第九轮（弹窗内的生成体验）：生成仍留在对话框里，不进主视图、不开新会话。新增两件事：① **执行过程可见**——`generatorSignal` 带上本轮 `tool/call` 的工具名，`GenerationSettle.onTrace` 把它们推给入口，对话框在生成区显示「执行过程：已拦下工具调用 bash」；② **软中止一次**——首轮 tool/call 且 0 字时不再直接判死，而是停轮后补一条禁工具的纠正轮，第二次仍要工具才报错（错误里带工具名）。首轮 prompt 同时带上禁工具指令，把这类要求从源头挡住。`tests/handoff` 49 → 52 例（工具名折叠、trace 显示/静默）；3080 真机跑通「总结一下我让其它 agent 继续开发」→ 32s / 804 字 / 无工具调用。

## 9. 风险与未决

- **生成器继承源会话的全部工具**：这是本版最大的偏差。零工具需要 Host 侧拦截，客户端 Context 做不到；现在的兜底是「一出现 `tool/call` / `approval/asked` / 带 `tool-call` 的 message 就 cancel」，并把已经写出来的正文当结果收下（一个字都没写才算失败）。**第五轮真机确认这条兜底能拦住执行**：生成器的 bash 调用被取消，结果是 `Error: tool call aborted`，没有产生任何写操作。「生成器把要求理解成动手办事」这一类要求原来会直接中止；第九轮起首轮 prompt 就禁工具、并允许一次纠正轮，3080 真机已跑通同一句要求，弹窗里也能看到被拦下的工具名。要彻底解决，需要给 dev-kit 服务端半区加一条最小通道（客户端登记生成器 id → Host 在 `tools/pre-execute` 里按 agent 拒绝），或让 Host 的 fork 支持指定 preset。
- **「一直卡在正在写」的三层原因（本轮已全部修掉）**：① 看门狗原来在 `prompt()` 之后才 arm，fork 阶段卡死就没人管——现在从 `startGeneration` 就 arm；② 完成判定只认 `turn/end`，而窗口未必转发它——现在 durable `assistant/message` 也算该轮结束；③ 更关键的一条：窗口在结算后会继续回放历史事件，每次回放都把同一段文本再「流」一遍，于是刚结算的 `generated` 又被刷回 `generating`。现在只在 attempt 未结算时流式输出。另加两道兜底：strategy 一有 `tool/call` 立刻结算；已开始产出后静默 30s 视为停滞，结算并保留正文；硬预算 180s 到点也改为「有正文就交付」。
- **大会话实测（3080，5.4MB 源会话）**：fork+首字约 60s，结算约 70–100s；小会话（单轮 OK）2s 内返回。这也是「看起来卡住」的真实来源之一，所以对话框现在显示秒数并说明长会话第一次要一两分钟。
- **长会话首轮成本**：一次生成就是一次全历史请求，缓存未命中时延迟明显；只能靠「不重复 fork」和「草稿保留」摊薄，无法消除。
- **`/handoff` 之类的技能只是外部依赖，不是契约**：用户写什么就发什么，用了哪个技能、指令写得够不够清楚，都由用户自己负责。插件不识别命令、不校验完整性、不做降级——所以也不会因为技能没装而报错，只会得到一次普通的、不理想的生成结果。
- **Fork 目标的标题与分类**：`forkSession` 已有 `increaseTitle`，`session.rename` 与 organization 的 `mutate move` 都能实现「fork 时指定标题与分类」，但属于独立任务，本稿不做，也不预留设置项。实测里 fork 出口确实产生了「只回复 OK 的指令测试 (2)」这种递增标题。
- **生成器可见性**：side 会话虽然不进侧栏，但仍属源会话的 lineage；若 Host 后续给 side 会话加了可见入口，需要重新评估归档策略。
- **草稿投递必然切换会话**：这是 `requestDraftInitialization` 的约束，不是实现选择；如果以后要「不切换也能填草稿」，得先扩 Host 契约。
- **幂等与「新会话直发」都没做**：直接发送没有 `requestId`，重复点击会排两轮；新会话出口只有草稿。两者都在设置项表里留着位置。
- **`startSession` 复用 blank 时的事件顺序**：`whenDraftExists: 'append'` 保证不丢用户文字，但若复用的 blank 原本有草稿，简报会接在它后面。是否改成「有草稿就另建」待定。

## 10. 附：业界对照

| 产品 | 机制 | 可借鉴 | 不适用 |
| --- | --- | --- | --- |
| Amp Handoff | `/handoff <目标>` 抽取式生成，草稿落在新线程，可编辑后发送，并给相关文件清单 | 「目标即抽取参数」、草稿可编辑、附文件清单 | 它生成即在新线程，我们是跨会话投递 |
| Cline `/newtask` | 打包计划/进展/文件/下一步，创建前可批准或修改 | 生成物需要人工闸门 | 它结束当前任务，我们不结束 |
| Claude Code `/fork`、`/branch` | fork 复制历史；`/fork <prompt>` 立即开工，无 prompt 则等待 | Fork 出口的两种投递语义 | 它没有跨会话简报 |
| VS Code Copilot handoff | 换 agent 时新会话携带全部历史，原会话归档 | 归档时机 | 它搬历史不写简报 |
| Codex `/side` | 挂在主会话上的轻量侧边对话 | 生成器用 side 的产品语义 | side 用于理解，不用于产出交付物 |

核心判断：**业界都把「fork 继续」和「带简报离开」分成两个命令**；本稿保持同样的分离，只是把两者放进同一个对话框以省一次跳转。