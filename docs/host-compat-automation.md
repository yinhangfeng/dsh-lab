# DSH 新版本兼容巡检与自动发版

日期：2026-11-26
状态：已实施（检测脚本、3090 升级子命令、runbook skill 与每日定时任务）；首次真实适配与发布尚未发生
仓库：`github.com/yinhangfeng/dsh-lab`
任务分支：`feat/host-compat-automation`
归属：`scripts/host-compat-watch.mjs`、`scripts/local-test-instance.mjs`、`.agents/skills/dsh-lab-host-compat/`

本文是这条自动化的选择、授权和停止条件；命令与门禁仍以[根指南](<../AGENTS.md>)、[发布契约](<release.md>)、[本地测试实例](<local-test-instance.md>)为准。

## 1. 意图

DSH 每发一个版本，本仓库的四个可发布包都要重新确认兼容性。人工做法是「想起来才做」，代价是新 Host 上装不上插件、
或装上了才在浏览器里发现坏掉。这条自动化把动作固定为：**检测 → 逐包结论 → 针对性修复 → 3090 真机验证 →
合入 main 并打 tag 发版**，并且在没有新版本时保持零成本。

## 2. 已确认的决定

| 决定 | 取值 | 说明 |
| --- | --- | --- |
| 调度形态 | DSH 内置定时任务（Host Schedule） | 不引入额外常驻进程；投递到新会话执行 runbook |
| 落地 Host | live `3080` 的 `web` profile，每天一次 | 编排会话必须比被升级对象更稳定；3090 会在流程中被重启 |
| 检查渠道 | `latest` + `next` 自动适配，`alpha` 仅报告 | 试验版不为它改基线，避免频繁发版 |
| 覆盖范围 | 全部非 private 包，逐包独立结论 | dev-kit、preset-manager、subagent-doubao、subagent-genius |
| 兼容窗口 | 已登记的受支持版本集合（`host-compat.json`），只增不减 | 记录在仓库里而不是按发布时间猜；每加一条意味着真的在那个 Host 上验过。最近发布只作参考，不参与判定 |
| 发布渠道 | 镜像 DSH：每个自动渠道各自发一次 | 报告的 `triggers` 每个自动渠道版本一条；`latest` 走 MR + 合并后自动发，`next` 合入后在 `main` 打 tag。版本号独立于 DSH：`0.2.10` → `0.2.11-next.0` → `0.2.11`，只用 dist-tag 跟随 |
| 真机验证 | 3090 上跑 `pnpm e2e:3090:providers`，含 provider 真实调用 | 退出码 0 才放行；1（用例失败）与 3（provider 未跑）都算失败 |
| 自动化终点 | 改动全部走 MR；`next` 可直接发，`latest` 由合并后流水线自动发 | 合入由真人完成；`latest` 的版本提升随 MR 一起提交，合并即触发发布 |
| 3090 用法 | 自动升级运行时并在 lease 内验证 | 失败自动回滚到上一运行时 |
| 失败策略 | fail-closed | 任一门禁不过就停在报告，不放宽区间、不跳过 hook、不加版本豁免 |

## 3. 组成

| 件 | 位置 | 职责 |
| --- | --- | --- |
| 检测 | `pnpm host:compat`（[实现](<../scripts/host-compat-watch.mjs>)） | 读仓库基线、[受支持版本记录](<../host-compat.json>)与 registry dist-tags，给出 `none`／`report`／`adapt` 与逐包准入结论；只读，退出码 0／10／11／2 |
| runbook | [dsh-lab-host-compat](<../.agents/skills/dsh-lab-host-compat/SKILL.md>) | 七步流程与停止条件；定时任务只投递一句指针 |
| 3090 升级 | `pnpm local:instance upgrade-host <version>` | 安装前按 DSH 自身规则预检已装插件、安装指定版本、装替换 tarball、重启并核对实际版本；失败回滚运行时与插件 spec |
| 真机 E2E | `pnpm e2e:3090[:providers]`（[实现](<../scripts/e2e-3090.mjs>)） | 按插件 × 功能的用例表（下表），一条用例一个编号；`--only <ids>` 单跑，`--report` 落 JSON |
| 定时任务 | live profile 的 Host Schedule | 每天 10:00（Asia/Shanghai）投递到新会话 |

检测脚本不安装、不构建、不提交。判定规则与 DSH 一致：`engines.dsh` 存在时单独决定，否则看 DSH peers；
空区间或非法区间视为不满足；区间内的预发布版本算满足。判定要求每个包同时准入 `host-compat.json` 里的每个
版本与当前自动渠道目标；适配时只往该文件追加，不删旧条目。

## 3.1 E2E 用例表

用例编号即报告里的标签。`NOT RUN` 必须带原因，不能算通过；写操作类用例必须在用例内恢复原值。

| 编号 | 插件／功能 | 观察什么 | 类 |
| --- | --- | --- | --- |
| H1 | 基线 | 启动页从 launch URL 引导，token 被 shell 消费 | 只读 |
| H2 | 基线 | `/dev-kit/api/maintenance` 返回 200 且 `enabled` 合法 | 只读 |
| H3 | 基线 | 全流程无 pageerror、无 console error。允许的噪声：本机 ingest 端点、第三方 `/_dsh/dsh-crew/` 路由、核心 `api/changes.summary` 对无变更会话的 404 | 只读 |
| H4 | 基线 | 预览里装的 dev-kit 版本等于仓库版本 | 不等即 NOT RUN：装的是别的 worktree 的构建时，UI 结论不能算作本仓库的资格 |
| D1 | dev-kit × better-sidebar | 任务目录入口把 dev-kit 的元数据行注入 explorer：目录行 + `agent-tree-meta`（分支/状态） | 只读 |
| D2 | dev-kit × better-sidebar | 树里的 RPX 徽标点击后打开 RPX 面板 | 只读 |
| D3 | dev-kit 终端 | 右栏「新标签页」guide 里的「新建终端」开出终端 tab（tab 名取自 shell，如 `zsh`） | 写：占一个 PTY |
| D4 | dev-kit code-server | guide 里的 code-server 开出编辑器 tab | 只读 |
| D7 | dev-kit 会话文档 | 新开会话 → 让 agent 把 Markdown 写进 `.dsh/<session>/docs/` → 文档 tab 列出该文档 | 写：一次模型回合 |
| D8 | dev-kit 大纲 | guide 里的「大纲」开出大纲 tab 并渲染索引 | 只读 |
| D5 | dev-kit 设置页 | 源码里声明的模块分组全部注册（期望值从 `settings.tsx` 读取，不写死） | 只读 |
| D9 | dev-kit 常用模型 | 模型选择器打开并列出模型与推理等级 | 只读 |
| D10 | dev-kit 快捷命令 | 快捷指令面板打开并列出命令 | 只读 |
| D11 | dev-kit Agent 文件树 | 任务目录树渲染出行与 RPX 入口 | 只读 |
| D12 | dev-kit GWM | 分组报告内置/全局来源与版本 | 只读 |
| D13 | dev-kit 空闲重启 | 分组暴露开关与限额控件 | 只读 |
| D14 | dev-kit 手机端 | 390px 视口无横向溢出 | 只读 |
| D15 | dev-kit 会话归类 | 归类分组暴露两个以上开关，侧栏有「分类」页 | 只读 |
| D16 | dev-kit 默认侧栏 | 分组有自动展开选项，默认页下拉列出完整页面集（含文件、Git） | 只读 |
| D17 | dev-kit 左栏宽度 | 宽度记忆有独立开关，且说明记忆位置与关闭后的行为 | 只读 |
| D18 | dev-kit 仓库引用 | 输入区暴露「引用仓库」按钮，点击后打开选择器 | 只读 |
| D19 | dev-kit 手机端 | 390px 下侧栏抽屉能打开并关闭 | 只读 |
| D20 | dev-kit 分类视图 | 切到「分类」页后按分类分组，并保留「未分类」桶与计数徽标 | 只读 |
| P1 | preset-manager | 预设页列出仓库预设与技能源 tab | 只读 |
| P2 | preset-manager | 每条预设都有状态与「查看定义」 | 只读 |
| P4 | preset-manager | 每个预设都提供 标准/PTC/OPS PTC | 只读 |
| P5 | preset-manager | 定义弹窗列出工具组合、仓库技能与预设身份 | 只读 |
| B1 | subagent-doubao | 预览 profile 组合出 provider 与工具 | 只读 |
| B2 | subagent-doubao | 原生 one-shot 真实调用返回结果 | 真调用 |
| B3 | subagent-doubao | 不可用 cwd 被拒绝且不启动子进程（跑 `tests/run.test.ts` 的该用例） | 只读，零成本 |
| G1 | subagent-genius | CLI 契约成立 | 真调用 |
| G2 | subagent-genius | provider 级真实调用（`GENIUS_E2E=1` 跑 `tests/smoke.test.ts`） | 真调用，仅 `--providers` |
| G3 | subagent-genius | `is_error`/`permission_denials` 判为失败（跑 `tests/real-process.test.ts`） | 只读，零成本 |

## 4. 授权范围

用户于 2026-11-26 明确要求“DSH 每发一个版本就本地自动更新、验证、修复，然后插件发一个版本”，并选择全自动到打 tag。
这是 2026-11-26 那次请求记录下来的授权，适用于该请求描述的自动化，而不是一条无限期的通用许可；
它可随时撤销，撤销后定时任务停在报告、不执行下列动作。在该授权仍然有效期间，定时任务唤起的会话在下列范围内
不需要逐次确认：

1. 在 dsh-lab 主 checkout 下用 gwm 新建任务 worktree，并在其中提交适配送。
2. 通过 `pnpm local:instance` 在 3090 预览上取 lease、升级运行时、安装重建的插件、重启并做浏览器检查。
3. 代码适配一律推成分支并建 MR，合入 `main` 由真人完成。合入后：`latest` 由 main 流水线自动发布；
   `next` 由人在 `main` 上执行 `pnpm release next` 打 tag 发布——tag 本身不再经过 MR，但代码改动已经过了。

范围外仍需单独请求：live `3080` 的配置与运行时、其它 Host、`dsh plugin allow-version` 之类的版本豁免、
强推或改写已发布历史、删除他人 worktree 或未提交改动、跳过 hook 与根门禁。

## 5. 定时任务

- 投递正文：保存在 [.agents/schedules/host-compat.md](<../.agents/schedules/host-compat.md>)，随仓库版本化；
  定时任务记录里只有一句指向该文件的指针，改动走 MR，不再把正文留在 Host 存储里。
- 目标：新建会话，cwd 为 dsh-lab 主 checkout，预设为标准预设（`standard`）。
  这两项由 Schedule 记录的 `target.create` 决定；模型侧工具不暴露它们，因此记录需要直接改存储并在 Host 重启后生效。
- 任务名：`DSH 新版本兼容巡检`
- 频率：每天 10:00（`Asia/Shanghai`），单次投递，不追赶历史
- 投递内容：一句指针，正文在仓库文件里

新会话继承创建者会话的 preset，因此 prompt 会显式声明本任务属于 dsh-lab、忽略预设角色与来源仓库技能。
暂停、修改或删除用 Host Schedule 的界面或 `schedule` 工具；删除不影响仓库内任何文件。

## 6. 失败与回滚

| 场景 | 行为 |
| --- | --- |
| registry 不可达 | 检测退出码 2，会话记录 `NOT RUN`，不当作“无新版本” |
| 某包区间排除新版本 | 进入适配：改区间与编译基线，跑根门禁 |
| 适配后门禁失败 | 停在任务 worktree，报告失败包与契约依据，不发版 |
| 3090 预检发现第三方插件不兼容 | 不升级运行时，报告需要谁更新 |
| E2E 有 `NOT RUN` | 退出码 3 一律阻塞发布；只有每个 NOT RUN 编号都出现在 §3.1 的已知缺口里时才可继续，并把清单写进发布报告 |
| 3090 升级后 Host 起不来或版本不符 | `upgrade-host` 自动回滚运行时（含安装本身失败）、重装记录的插件 spec、重启并核对上一版本 |
| 发布失败 | 不改 tag、不改版本号重试；报告 pipeline 现场 |

## 7. 验证记录

实测结果归[验证记录](<verification.md#dsh-版本兼容巡检2026-11-26-至-2026-11-28>)，本文不再复制一份。

## 8. 未覆盖与限制

- 定时任务跑在 live profile：它按每天一次消耗一次会话；没有新版本时也应只花一轮很短的对话。
- 新会话继承 Preset preset，persona 与 dsh-lab 无关，靠 runbook 与仓库 `AGENTS.md` 约束范围；这是已知粗糙点。
- 3090 上的第三方插件（dsh-ops、dsh-im、better-sidebar 等）不在本仓库维护；它们不兼容时自动化只能停下报告。
- E2E 的 provider 段是真调用 CLI，但不经过模型回合：它证明 provider↔CLI↔DSH 版本可用，不证明 3090 会话里模型真的调用了 `subagent_*` 工具。
- E2E 的 UI 段依赖设置入口与 `[data-dev-kit-settings-group]`；设置入口在窄壳里藏在左下角账户菜单，选择器已在脚本内兼容两种入口，DSH 大改导航时仍需跟着改。
- better-sidebar 在场时，终端、code-server、文档、大纲都是**右栏的 tab 类型**，通过右栏「新标签页」的 guide 打开；任务目录入口则把 dev-kit 的元数据行注入 better-sidebar 的 explorer。这两条是这套 E2E 对「与 better-sidebar 集成」的定义。
- 预览是共享的：其它 worktree 会把它换成自己的构建（实测期间先后出现过 `0.2.9-sidebar.21`、`0.2.9-sidebar.22`）。所以每次资格结论都要先看 H4；H4 为 NOT RUN 时，dev-kit 的 UI 用例只描述当时装的构建，不能当作本仓库的兼容证据。
- 报告里的 `recent` 只是按发布时间列出的最近发布，供人看上下文；它不参与判定，也不是兼容承诺。
- 首次真实适配尚未发生，本文不声称任何新 Host 版本已通过。
