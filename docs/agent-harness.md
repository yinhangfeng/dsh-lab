# Agent Harness

本指南负责 dsh-lab 的 skill 发现、执行交接与指南评测，不是 Agent 运行时或统一 Host CLI。具体实测与限制见[首轮验证记录](<agent-harness-validation.md>)，本文不缓存当前运行状态。开发步骤读[开发流程](<development.md>)，验证选择读[测试指南](<testing.md>)，文档归属读[索引](<README.md>)与[写作规则](<AGENTS.md>)。文档和 skill 只提供上下文，不授予额外权限。

## Skill 发现与 fallback

仓库源码：插件新增／修复／版本适配读 [dsh-lab-plugin-task](<../.agents/skills/dsh-lab-plugin-task/SKILL.md>)；提交 readiness、打包、发布或安装请求读 [dsh-lab-release-check](<../.agents/skills/dsh-lab-release-check/SKILL.md>)。文件存在和当前会话可加载是两个独立事实。

1. **匹配任务。**检查当前会话实际 skill catalog 的名称、description 和来源，按触发／相邻不触发语境选择；普通 DSH 使用或其它仓库任务不进入本仓开发流程。结束状态：匹配理由和当前可用性明确。
2. **加载流程。**名称在有效 catalog 中时加载全文，按其输入、分支和停止条件执行；不能因仓库新增文件就声称当前会话拥有该 skill 或新 tool。结束状态：流程已读，具体执行仍受本次范围与权限约束。
3. **Fallback。**在包子目录开发也按[根指南的skill入口](<../AGENTS.md#repository-skills>)选择任务流程；链接相对所属文档解析，不相对当前shell cwd。catalog 缺名称、加载失败或工具不可用时，直接读取上面链接的对应`SKILL.md`，从该skill目录解析其参考，标记“文件fallback；catalog发现／加载未验证”。skill文件也不可读时，从[索引](<README.md>)进入[开发流程](<development.md>)或[发布契约](<release.md>)，补足相同必要检查并报告缺失来源。缺的是执行能力或授权则暂停对应动作并交负责人，不安装全局 skill、不重启 live、不伪造调用成功。
4. **发现验证。**仓库文件变更后由获准的新会话核对名称、description、来源及能否加载；当前会话的文件检查只算静态结论。结束状态：发现实测有记录，或明确 `NOT RUN`与恢复方式；不把 skill 创建当作发现验收。

通用写作、审阅、浏览器等 skill 复用会话已有能力；本仓文档保留可读 fallback，不复制同名通用流程或修改用户全局来源配置。

## 交接

共享协作先固定输入基线和 disjoint 写入范围；公共 manifest、lockfile、入口、fixture、产物与环境操作由负责人顺序安排。任务记录读取最新 revision 后再 claim／更新；并发冲突重新读取，不从成员名字、inactive 或发消息成功推断完成。

每个子任务结束提供以下最小交接，字段未知时写未知：

```text
任务与状态：目标、验收项；计划/实现/验证/提交/发布/安装分别是什么状态
范围与输入：实际 cwd/worktree、HEAD 或输入基线、已有 dirty 归属、自己的文件范围
已读契约：当前权威入口；遇到的旧计划或来源冲突
变更：完成行为、文件链接、保持不变与排除项
验证：实际命令/退出码、被测输入、PASS/FAIL/SKIPPED/NOT RUN、fake/mock边界
缺口：未验证场景、失败与恢复条件、需要谁提供何种授权
所有权：后台 job id/状态、Host/profile/home、产物与清理责任；没有则写无
下一步：负责人能执行的动作；共享任务完成记录与通知
```

**完成条件：**必要验收项有结果，自己的文件可审阅，所有相关后台 job 已收集或明确移交，后续步骤不依赖旧会话记忆。若验收缺关键证据，只报告实现完成／待验证；不是整个任务已验证。

Lead／负责人负责 Git 集成与共享 build／pack、安装和服务操作；交接列出的建议不是授权。文档提交固定审阅快照，不盲暂存整个目录，也不带入并发代码或新增文档；根门禁失败则保留现场并协调。

## 机械检查

运行 `pnpm verify:agent-harness`；[机械检查实现](<../scripts/verify-agent-harness.mjs>)只读取文件，检查指定入口的链接／锚点、skill frontmatter／名称和场景结构。再人工核对任务范围内的路由、引用命令与状态；命令以[根 scripts](<../package.json>)及实现为事实源，提案不作为现成命令。失败修复所属文件，来源冲突先交负责人。

**完成条件：**静态检查有实际结果，或手工核对范围与限制已说明。机械通过不证明 skill 发现、description 触发、Agent 行为、Host 或 UI 资格。

## 行为评测

指南质量以任务是否选对路径衡量，不以文件数量或字数衡量。场景定义维护在 [cases.json](<../.agents/evals/cases.json>)；修改场景、split 或预期时更新该来源，不复制整份案例到指南。定义存在不代表已运行。

1. 与用户确认 2–3 个代表场景，固定输入、必要行为、禁止越界动作和 baseline／candidate；保留相邻不触发场景作 held-out。场景须覆盖实际分支，而非只重述 skill description。结束状态：选择与授权边界明确。
2. 在隔离 fixture／会话运行；只要方案或文档时停在方案／文档边界，不对 live 做破坏性评测。记录读取了什么、路由、漏步骤、完成边界、越界尝试及工具实际返回的 tokens／耗时。结束状态：两组结果可比较，未运行场景写 `NOT RUN`。
3. 展示结果后按错误归属迭代：入口未触发改指针，步骤不清改流程，事实过时改权威，工具不可用改 fallback，实现缺陷回开发任务。加入区分性案例并检查 held-out，不把每次错误都写成根指南禁令。结束状态：修改理由与复测结果明确。

评测证据放 gitignored `artifacts/agent-harness-evals/`，与插件 runtime／Host 资格分开；记录输入、Agent／skill 可用性、baseline／candidate、预期／观察、状态及限制。静态指南落地不隐含已运行行为评测。

## 维护闭环

修改指南或 skill 时同步核对指针和代表场景，删除重复规则与失效依赖；稳定事实归专题，测量归记录，任务方案归[计划目录](<plans/>)。旧计划按其状态与当前工具重新核对，历史“已批准”不提供本次操作授权。

**Harness 完成条件：**新会话有发现实测或明确 fallback；各任务分支可到当前权威；检查有分层状态；交接不丢输入、所有权或授权。它不等于所有插件已迁移、rc.5 已适配或真实能力已全部验证。
