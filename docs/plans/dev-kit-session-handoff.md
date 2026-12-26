# DevKit 会话转交（Handoff）：主会话里聊好文案，从消息条投递

> 状态：**已实现（0.4.4-alpha）**，在隔离预览实例上通过 D21–D25、D30/D31 与单测 51 例。
> 代码位置：`packages/development/dsh-dev-kit/src/client/handoff/`（纯客户端）；宿主侧不新增路由。
> 约束：只使用 DSH 公开扩展 API，DSH 源码保持只读；不改 better-sidebar；跨节点投递不在本稿范围。

## 1. 结论

转交不再自己「生成」任何东西。**文案先在主会话里由 agent 正常聊出来**，读者在任意一条消息底部的操作条（复制 / 👍 / 👎 / 引用 / 用量那一排）点「转交」，弹出一个只负责投递的对话框：

- 文案：预填那条消息的正文（可编辑，上限 16 KB）；
- 目标：一个搜索框 + 固定高度的滚动名单，首行是「新建会话」，下面是可以过滤、按工作区分组的已有会话；
- 投递：底部两个动作 `填入草稿` / `直接发送`，点哪个就是哪种方式，不再先选一遍投递方式。

没有生成器、没有 fork 出口、没有 composer 入口、没有会话菜单入口。生成过程的「黑箱」问题因此从设计上消失：读者看到的就是主会话里那次正常对话。

## 2. 目标与非目标

目标：

- 一条消息 → 另一处，**只搬读者看见的那段文字**，不改写、不摘要、不追加来源行；
- 投递默认可编辑（草稿），读者保留发送权；
- 对源会话零写入：读消息不产生事件；
- 手机和桌面都能从同一条消息入口打开，窄屏不横向溢出。

非目标：

- 跨节点 / 远端会话投递；
- 迁移附件（没有公开的附件复制 API）；
- 结果回流、批量转交、按规则自动转交；
- 在对话框里再生成、重写、摘要（这正是被拆掉的旧形态）；
- 选区浮层入口（引用气泡不合适，已明确不做）。

## 3. 用户模型

1. 在主会话里对 agent 说「总结一下，我要转给另一个 agent」之类，让 agent 把交接文案聊出来；
2. 在那条回复（或任意一条消息）底下点「转交」；
3. 对话框里改文案、选目标，点「填入草稿」或「直接发送」；
4. 目标会话出现草稿（或直接收到这条消息）。

文本角色只有一种：**它就是要在目标会话里出现的那段话**。插件不解释、不加工、不判断用户用了哪个技能。若消息里有工具调用、图片等非文本块，只取文本块拼接。

## 4. 交互规范

### 4.1 入口

| 位置 | 插槽 | 说明 |
| --- | --- | --- |
| 助手消息操作条 | `conversation.chat.assistant-actions` | `id: dev-kit:handoff-assistant`，`order: 20`，28×28 图标按钮（16px 分享图标），tooltip 与可访问名称为「转交」 |
| 用户消息操作条 | `conversation.chat.user-actions` | `id: dev-kit:handoff-user`，同一组件与同一图标 |

- 两处都注册，是因为「某条消息」不限于助手回复；用户消息也可能正是要转交的那段。
- 组件只从 `inject(sessionId)` 拿 `open(messageId)`，不自己读会话；样式是 28×28 的图标按钮（`data-dev-kit="handoff-message-action"`），文字只在 tooltip 与 `aria-label` 里，hover 才有底色。
- 设置里 `handoff === false` 时组件返回 `null`，两个入口一起消失。

### 4.2 对话框

```
┌──────────────────────────────────────┐
│ 转交                              ×  │
├──────────────────────────────────────┤
│ 转交文案                 193 / 16384 B│
│ [预填该消息正文，可编辑            ]  │
│ 投递前可以修改；没点确认之前，什么都不会发出去。│
├──────────────────────────────────────┤
│ 转交到哪里                          │
│ [搜索会话........................]  │
│ ┌────────────────────────────────┐ │
│ │ ◉ 新建会话                      │ │
│ │ work                            │ │
│ │ ○ 部署会话 · 后端               │ │
│ │ ○ 前端会话 · 运行中             │ │
│ │ …（固定 220px 高，内部滚动）      │ │
│ └────────────────────────────────┘ │
│ 新建会话只能填入草稿。                │
├──────────────────────────────────────┤
│          [取消] [直接发送] [填入草稿] │
└──────────────────────────────────────┘
```

- 目标区只有一个搜索框和一个固定高度的滚动名单：首行固定是「新建会话」，下面按工作区分组已有会话；不再有「新建 / 已有」tab，也没有独立的「投递方式」区块，更没有展开式弹层。
- `TargetRoster`：搜索框常驻 + 220px 高的 `radiogroup` 滚动区域，每行是原生 radio；只显示标题、分类、工作区名，不显示 path。过滤时「新建会话」始终留在第一行。名单展开/收起不改变对话框高度。
- 底部两个动作固定在右下：`填入草稿`（primary）与 `直接发送`（outline）。点击动作就直接携带对应 `delivery` 投递，不存在“先选方式再点一个同名按钮”。
- 新建会话不存在可发送的 binding，因此只允许 `填入草稿`；`直接发送` 禁用，下方用一行 hint 说明。
- 文案为空、超字节、目标 id 已失效、`blocked`、投递中，两个动作都禁用。

### 4.3 状态

`prefilled → editing → delivering → delivered`，旁支 `delivering → failed`（保留文案与目标选择）。

- 关闭对话框只清 request，不写任何会话；
- 投递失败保留文案，读者可直接重试；
- 投递成功给一条 notice，并关闭。

## 5. 技术设计

### 5.1 模块与注册

- 目录：`src/client/handoff/`
  - `model.ts`：`HandoffExit`、`HandoffDelivery`、`HandoffRequest`、`HANDOFF_LIMITS.textBytes`、request store（`requestHandoff` / `handoffRequest` / `subscribeHandoff` / `clearHandoff`）、`filterTargets` / `groupTargets`；
  - `runtime.ts`：导出 `messageText`、`messageReadNotice`、`blockedReason`、`handoffTargets`、`deliver`；`fillDraft` / `openedBinding` 是模块内部实现，不对外导出；
  - `HandoffDialog.tsx`：纯展示组件；
  - `TargetRoster.tsx`：目标名单（搜索框 + 220px 高的分组滚动区 + 原生 radio，首行 New Session）；
  - `HandoffEntry.tsx`：`shell.overlay` 里的 seat，订阅 request、算 targets、投递、notice、关闭；
  - `HandoffMessageAction.tsx`：消息条按钮；
  - `handoff.module.css`。
- 注册在 `src/client/index.ts`：两个消息条插槽 + `shell.overlay`（`dev-kit:handoff`，order 96）。
- 类型：仓库 dev 依赖的 `dsh-client-ui-conversation` 还没有 `conversation.chat.*` 槽类型，所以 `index.ts` 用本地结构体断言，注释写明来源。

### 5.2 读一条消息的正文

`messageText(sessions, sessionId, messageId)`：

1. `sessions.retain(sessionId, { source: 'devKitHandoff', connection: true, facets: { conversation: true } })`；
2. 等 `reference.ready`，**最多 5 秒**（不连接的引用在会话未打开时永远不会 ready，会让按钮静默失效）；
3. 遍历 `binding.eventSource.getSnapshot().entries`，挑 `user/message` / `assistant/message`；
4. 事件数据就是消息本身（`id` / `content` 在顶层；少数宿主把它包在 `message` 里，两种都认）；
5. 拼 `type === 'text'` 的块，其他块丢弃；消息存在但没有文本块返回空串（提示「这条消息没有可以转交的文字」），窗口里找不到这条消息返回 `undefined`（提示「不在已加载的窗口里」），读取异常则单独提示读取失败；
6. `finally` 里 `reference.release()`。读操作不写事件，源会话 `seq` 不变。

### 5.3 投递

| 出口 | 草稿（默认） | 直接发送 |
| --- | --- | --- |
| 新会话 | `workspace.startSession(undefined, { prompt, whenDraftExists: 'append' })`，继承当前工作区 | 不支持（新会话只有草稿） |
| 已有会话 | `openSession(target)` → `sessions.binding(target)` → `input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })` | `sessions.using(target, { connection: false }, ref => ref.binding.session.prompt(…, 'queue'))` |

约束：

- 草稿投递会切换当前会话（`requestDraftInitialization` 只对当前 retained binding 生效），对话框 hint 已写明；
- 直接发送不需要打开目标；
- 正文原样投递，不加前缀；
- 目标过滤排除源会话自身、`subagent`、`side`，以及任何 `parentId !== undefined` 的 fork 子会话（fork 的入口是 fork 按钮，不是转交）；归档会话仍可选（client 拿不到可靠归档集），投递时二次校验；
- 幂等暂未实现：直接发送连点会排两轮。

### 5.4 文本与上限

- 16 KB（UTF-8），超限提示并禁用确认；确认前 trim，空文本禁用；
- 不迁移附件。

### 5.5 可观测性

- 只在插件日志里记来源会话、出口、目标、耗时、终态；不记正文。

## 6. 设置项

| 键 | 默认 | 状态 |
| --- | --- | --- |
| `handoff` | `true` | 已实现：总开关，关闭即无入口、无对话框 |

投递默认方式、来源行等旧计划项随生成器一起删除，不再保留占位。

## 7. 测试

单元 / 组件（`tests/handoff/`，51 例）：

- `model.test.ts`：request store、字节上限、过滤/分组；
- `runtime.test.ts`：`messageText`（嵌套/顶层两种事件形状、无文本块返回空串、窗口外/超时返回 `undefined`、release-on-throw）、`messageReadNotice`、`blockedReason`、`handoffTargets`、`deliver`（new / existing draft / existing send，以及目标缺失、草稿被拒、发送被拒、无 binding、传输异常五条失败分支）；
- `dialog.client.test.tsx`：预填、字节计数与超限、两个 footer 动作、新建会话仅草稿、已有会话两种投递、编辑后投递、空文本禁用、新建会话在名单第一行、可搜索名单、失效目标禁用、blocked + error、投递中锁定；
- `entry.client.test.tsx`：request 预填、未知会话忽略、new 投递 + notice + 关闭、带 target 草稿、带 target 直接发送、失败保留文案并区分原因、关闭清 request；
- `message-action.client.test.tsx`：图标按钮渲染、无文字、点击回传 messageId。

E2E（`scripts/e2e-preview.mjs`，只读）：

- D21：从消息条打开，对话框带该消息正文、新建会话是名单第一项、无生成器字样；
- D22：目标名单常驻搜索框、按工作区分组，过滤时新建会话仍留在第一行；
- D23：没有生成 / 停止 / trace / fork 出口，也没有独立投递方式 tab；
- D24：390 宽不横向溢出、footer 三个按钮同一行、搜索框 34px、名单 220px 且内部滚动（手机需先展开侧边栏再开会话）；
- D25：composer 与会话菜单都不再有转交入口；
- D30：`已有会话 → 填入草稿` 后，目标输入框真的带着编辑后的文案；
- D31：`已有会话 → 直接发送` 后，目标会话里真的出现这条消息（首条 prompt 会改写会话标题，按 marker 时间戳重新定位）；
- D27 / D28：composer 工具组按需滚动（既有）。

## 8. 已验证

- 桌面 1440：消息条「转交」→ 对话框预填 100 字、目标名单 104 个 radio、新建会话第一、搜索框 34px、名单 220px，footer 三个动作同一行。
- 手机 390×844：对话框高 674px、`scrollWidth == clientWidth`；搜索框 34px，名单 220px（`scrollHeight 4298 / clientHeight 218`），footer 三个按钮同一行；筛选后新建会话仍留在第一行。
- 已有会话选中后 `直接发送` / `填入草稿` 都可用；切回新建会话后 `直接发送` 禁用并显示「新建会话只能填入草稿。」
- 源会话零写入：读消息只 retain 后 release。
- 单测 51 例、dev-kit 全量 3686 passed / 2 skipped、`tsc -p tsconfig.client.json`、`build:fast`、`pack:fast` 全绿。
- E2E 脚本 D21/D22/D24 已改到 radio + label 断言；本轮用 3091 隔离实例上的等价 Playwright 脚本核对上述尺寸与交互，未重跑 e2e-preview 全套。

## 9. 风险与未决

- **只有消息条入口**：不再有 composer / 会话菜单入口；如果有人习惯从输入框发起，需要先在主会话里把话聊出来。
- **新建会话不能直接发送**：新会话在草稿落地前没有 binding，`直接发送` 对它禁用；若以后要支持，需要先创建会话再排队一轮，属于新的投递路径。
- **手机上的可达性依赖宿主的消息操作条**：390 宽下按钮存在且可见，但宿主若将来在触屏上默认隐藏操作条，需要再评估。
- **读消息依赖事件窗口**：窗口是「近期」的，极老的消息在窗口外会明确提示「不在已加载的窗口里」，不会再误报成没有文字；要读全历史得让 Host 暴露按 id 取消息的接口。
- **直接发送无幂等**：重复点击会排两轮。
- **新会话只有草稿**：没有「新会话直发」。
- **草稿投递必然切换会话**：Host 契约限制。
- **归档目标不可预判**：client 拿不到归档集合，只能投递时校验。
