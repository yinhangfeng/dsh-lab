# 测试选择与证据

用于选择 dsh-lab 的开发、提交与产物检查。规则以[根指南](<../AGENTS.md>)、命令以[根 package scripts](<../package.json>)及对应实现为准；本指南不授权 build、真实 CLI、Host 或发布操作。

## 按影响选择

| 影响 | 开发内循环 | 交付前需要的独立结论 |
| --- | --- | --- |
| 纯逻辑、provider 或 Host 行为 | 目标回归，尤其失败、超时、取消、迟到与清理 | 根提交门禁；按变化补产物与 Host 证据，真实 CLI 另行 opt-in |
| UI、locale、注册／卸载 | 逻辑／factory 回归及受影响资源检查 | [插件约定](<plugin-development.md>)要求的实际页面、相关主题／窄容器／状态验证，并交付[对应 E2E 用例](<#ui-改动要交-e2e-用例>) |
| 依赖、构建、exports、files、patch | 静态包与相关脚本测试 | 打包、fresh extracted import／类型消费及目标 Host 加载；安装验证另列 |
| Host 版本或支持范围 | 精确版本的类型与包声明检查 | 对每个目标版本分别证明 peer 身份、Loader、浏览器及关键行为；不继承其它包结论 |
| 提交／发布 | 协调冻结被测输入与审阅范围 | [根指南](<../AGENTS.md>)的完整 check／coverage；产物再 pack／fresh import，发布按[发布契约](<release.md>) |

未知影响升级到完整检查并请负责人确认。focused 回归是内循环，不替代现行提交门禁；缺依赖、授权或环境时写 `NOT RUN`，保留范围与恢复条件。

## UI 改动要交 E2E 用例

改到用户能看见的东西——控件、布局、菜单、设置项、locale 文案、注册／卸载带来的入口增减——就在
[playwright E2E](<preview-instance.md#端到端验证>)（`scripts/e2e-preview.mjs`）里新增或更新用例；只改逻辑、
不改界面的改动不需要。这条是评审要求，不进 CI：`.github/workflows/check.yml` 只跑 `pnpm check`，
浏览器证据由提交者在隔离预览实例上跑出来并随提交交出。

- 一条 case 断言一个用户可见结果，沿用现有分段（`H*` host 层、`D*` dev-kit、`P*` preset-manager）。
  面板、标签页这类面按会话或作用域定位，不靠 `.last()` 依赖挂载顺序。
- 用例要能失败：断言正文、状态、数量这类可观察事实，不用「渲染出来就行」兜底；不断言模型输出、
  权限提示与远端任务停止——那些不在本仓的证明范围内。
- 修 bug 时若落在已有用例覆盖的面上，先用该用例复现再修，用例就是回归证明。
- 交付时附 `pnpm e2e:preview` 的 passed／failed／not run 与实际 `NOT RUN` 原因。跑不起来（无浏览器、
  预览实例被他人占用）写 `NOT RUN` 和恢复条件，不省略、不把未执行算通过。

## 当前工具的证明边界

执行前读取对应实现；普通测试显式保持 native／E2E opt-in 开关关闭，不从 ambient 环境承接真实能力授权。

- [check 与 typecheck scripts](<../package.json>)包含 `tsc -b`，会生成产物；不是只读预检。`check` 先 build 再跑 `typecheck:built`，避免同一套类型检查跑两遍。本地 pre-commit 只用 oxfmt 格式化暂存文件；`pnpm check`／`test:coverage` 由开发者在提交前自行执行，CI 再兜一遍。全仓 build／coverage／pack 在共享工作树由负责人协调。
- [静态包检查](<../scripts/verify-packages.mjs>)使用显式包列表。新增包需核对列表和[打包专项断言](<../scripts/verify-packed.mjs>)，不能仅凭目录被构建发现就认定所有门禁覆盖。
- [覆盖率配置](<../vitest.config.ts>)统计包内 `src/**/*.{ts,tsx}`，包含严格类型的客户端源码；脚本测试与历史终端 fixture 仍不计入该数字。全局阈值 statements/functions/lines 80、branches 70，客户端目录 `src/client/**` 另设 70 下限。手写 JS 客户端已迁移，factory/hook 测试只证明该层，不等于真实组件 DOM 或浏览器加载。
- [pack](<../scripts/pack.mjs>)会生成 tarball 并调用[packed verifier](<../scripts/verify-packed.mjs>)。它证明新解包内容、runtime import 和相对文件类型消费者，使用已有已校验依赖／peers；不是 fresh registry 安装，也不是完整公开包名／subpath 消费资格。factory mock 不能证明真实 primitives、DOM 或样式。
- [Host verifier](<../scripts/verify-dev-kit-host.mjs>)（`pnpm verify:host`）把 Dev Kit 的 tarball 装进一份真实安装的 DSH，用真实 resolver／Loader 验证注册、卸载与 peer 边界；要求目标版本落在包声明的兼容范围内。它不证明其它包、其它 Host 版本、native 终端或真实浏览器，也不代替隔离环境里的手工验收。
- provider 级别的原生 smoke（需真实 CLI 登录与隔离 cwd）随各 provider 包一起维护，不在本仓。本仓的浏览器验证走 [playwright E2E](<preview-instance.md#端到端验证>)（`pnpm e2e:preview`），它证明页面可交互，不证明模型输出、权限提示或远端任务停止。
- [本地预览实例](<preview-instance.md>)描述默认预览与历史观察；当前状态仍须实测。[helper](<../scripts/local-test-instance.mjs>)是 detached 启动与直接 PID signal，不具备 service 管理资格或完整任务／PTY 空闲证明。发现 service-managed Host 时停在只读预检，交给管理方与负责人按授权处理；不 direct kill 再起 CLI。

## 证据与结束状态

每次检查记录：任务／被测源码或输入指纹、包／产物版本与 hash（适用时）、实际 Host／peers、命令、退出码、fake／mock 能力、结果、未验证场景、清理责任。工具没有返回的耗时、tokens 或指纹写未知。

| 结果 | 结束条件 |
| --- | --- |
| `PASS` | 对指定输入执行完成，必要断言和退出码成功；只覆盖记录的场景 |
| `FAIL` | 断言、执行或清理失败；保留脱敏失败与下一步，不自动扩大权限重试 |
| `SKIPPED` | 实际工具明确跳过，写出原因；不合并进 PASS |
| `NOT RUN` | 未执行或缺前置条件；说明负责人、需要的授权／环境与恢复条件 |

**完成条件：**每项必要检查都有上述状态和可核对边界，源码／产物／Host身份一致，失败与清理缺口均已报告。代码、依赖、构建输入或 Host 变化使相关证据待重验；纯文档变更可复用同一 runtime 输入的已有结果，但不能冒称本轮运行。

本地测试、packed 检查、Loader、浏览器、native、远端发布和 live 安装逐项报告。安装成功还须读回实际版本、激活与 assets，在原 URL 刷新核对；build/watch 或另起服务器不证明原页面更新。历史结果按被测对象在 issue 或提交记录里查阅，源码与证据的比较规则见[开发流程](<development.md#源码与证据基线>)。
