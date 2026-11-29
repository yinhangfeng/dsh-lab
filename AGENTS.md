# Agent guide

本仓库开发 DSH 的外挂能力，不开发 DSH 本体。DSH 源码保持只读，只使用公开扩展 API 和自己拥有的插件代码。

- 实现前先读 [开发流程](docs/development.md) 和目标包的 README。UI/注册类改动走 [插件开发约定](docs/plugin-development.md)；provider、生命周期或权限相关改动再加读 [架构](docs/architecture.md) 与 [CLI 协议](docs/cli-protocol.md)。
- Host 版本相关改动要对照目标 manifest、真实 Host 和该包自己的证据；service peer 一律保持外部依赖。别的包的兼容结论、或一次安装退出码，都不构成兼容性证明。
- 检查与交付前读 [测试说明](docs/testing.md)。提交前 `pnpm check` 与 `pnpm test:coverage` 必须通过；发布产物还要过 pack 与全新导入校验。共享的构建/打包脚本改动要和他人协调，保留别人未提交的改动。
- 需要真实 CLI 的验证一律显式 opt-in：用本机登录、隔离工作区、目标 provider 已核定的权限默认值。不要读取凭据、不要替用户回答权限提示、不要停止共享服务。本地、打包后、Loader、浏览器、原生、发布、在线安装这几类证据分别报告。
- 提交或发布请求先读 [发布](docs/release.md)，并把待办范围固定到已审查的改动；「准备好了」不等于「授权执行」。不要绕过 hook、权限或版本门禁。
- 文档、技能与交接读 [文档索引](docs/README.md) 与 [Agent Harness](docs/agent-harness.md)。
- 能力放在 `packages/<domain>/<package>`，装配放在 `apps/*`，共享逻辑放独立包。设计文档放 `docs/`，只写已经实现的契约，提案走 issue。
- 不要把内部域名、内网地址、个人绝对路径写进代码、测试、文档或提交信息；示例统一用 `git.example.com`、`acme/*`、`my-workdir` 这类占位。

## Git 集成

**只允许 rebase 合入。** 把分支合进 `main` 时先 rebase 到 `main` 再 fast-forward，保证 `main` 保持线性、每条提交保留自己的信息和作者。

- 同步分支用 `git rebase origin/main`，不要 `git merge origin/main`。
- 落地用 `git rebase main && git merge --ff-only <branch>`；会产生 merge commit 的 `git merge` 和压缩成一条的 squash 都不合适。
- 未经明确授权不要重写已发布的历史（force push）。

## 性能

长会话是常态，每个 Session 与 DSH 内核、其它插件共享一个事件循环，随历史增长的工作会拖慢无关任务。单事件的工作要保持常量级；优化前先做 profile，做性能结论时读 [性能](docs/performance.md)。

## 工作流入口

- 插件实现与 Host 版本适配：读 [插件开发约定](docs/plugin-development.md) 与 [架构](docs/architecture.md)。
- 提交就绪、打包与发布：读 [发布](docs/release.md) 与 [测试说明](docs/testing.md)。
- 兼容巡检：读 [Host 兼容自动化](docs/host-compat-automation.md)。

范围不明、归属不清或缺少必要证据时先停下来问，不要凭猜测推进。
