# dsh-lab

DeepSeek Harness（DSH）插件与扩展的 monorepo：在 DSH 之上提供预设管理、开发工作台等能力。
本仓库是 DSH 的外挂扩展工作区，不是 DSH 本体的 fork。

> Out-of-tree capability packages for the DeepSeek Harness ecosystem.

## 包

| 包 | 作用 |
| --- | --- |
| [`@vuact/dsh-preset-manager`](packages/development/dsh-preset-manager/README.md) | 从任意 Git 仓库同步 DSH 预设（提示词 + 技能组合），并支持本地自定义预设 |
| [`@vuact/dsh-dev-kit`](packages/development/dsh-dev-kit/README.md) | 会话头的最近目录菜单：复用已确认的 checkout，打开目录树、终端或 code-server |

当前不包含：模型 provider、CLI 协议实现、DSH 本体代码。这些在 DSH 上游维护。

## 安装

```sh
dsh plugin add @vuact/dsh-preset-manager
dsh plugin add @vuact/dsh-dev-kit
```

插件声明的是 Host 兼容范围而不是钉死某个版本；安装时 `dsh` 会校验 peer 依赖，不满足会直接拒绝而不是降级加载。详见各包 README。

## 开发

要求 Node `^24.11.0 || >=26.0.0`、pnpm 12.22.0（见根 `package.json` 的 `packageManager`）。
用 `corepack pnpm` 或 `npx pnpm@12.22.0`，不要让本地其它 pnpm 版本改写 lockfile。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm check            # format:check → build → typecheck → lint → test → verify:packages
pnpm test:coverage
pnpm run pack         # 打包并做全新解包/导入校验
```

安装刻意跳过依赖脚本；`verifyDepsBeforeRun: false` 避免脚本执行触发隐式重装。改了依赖声明就显式跑一次冻结安装。

宿主相关的验证需要本机真实的 DSH 安装，缺宿主时会跳过并在输出里说明：

```sh
pnpm verify:host <tarball> <absolute-dsh-installation> [linked-package-directory]
```

## 目录结构

```text
packages/development/dsh-preset-manager/   预设同步与自定义预设
packages/development/dsh-dev-kit/          会话头目录菜单与终端/code-server 入口
docs/                                      架构、插件开发约定、测试与发布
scripts/                                   构建、打包、元数据门禁
apps/                                      预留的应用/CLI 装配位
```

工作区使用 `packages/*/*` 与 `apps/*` 两层布局、ESM TypeScript project references、
esbuild/tsdown 打包、Vitest、oxlint、oxfmt 与 lefthook。新增能力放到 `packages/<domain>/<package>`。

## 文档

- [架构与 Host 基线](docs/architecture.md)
- [插件开发约定](docs/plugin-development.md)
- [开发流程](docs/development.md) 与 [测试选择](docs/testing.md)
- [发布](docs/release.md)
- [Agent Harness](docs/agent-harness.md)

## 发布

打 `v*` tag 触发 GitHub Actions：先跑完整检查，再校验 tag 与包版本一致，最后用 npm Trusted
Publishing（OIDC，无长期 token）发布到 npmjs。细节见 [docs/release.md](docs/release.md)。

## 来源与许可

结构与 provider 生命周期改编自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），
版权与署名保留在 [LICENSE](LICENSE) 与各包 `THIRD-PARTY-NOTICES.md` 中。上游源码是独立的参考 checkout，不随本仓分发。
