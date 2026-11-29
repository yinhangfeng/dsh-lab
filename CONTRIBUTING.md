# Contributing

## 开发环境

```bash
git clone https://github.com/yinhangfeng/dsh-lab.git
cd dsh-lab
corepack enable pnpm          # 版本由 package.json 的 packageManager 锁定
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm check
```

`pnpm check` 依次跑 `format:check → build → typecheck → lint → test → verify:packages`，
CI 对 PR 执行同一条链路。

改动依赖声明后要显式重跑冻结安装；安装刻意跳过依赖脚本，`verifyDepsBeforeRun: false`
防止脚本执行触发隐式重装。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `pnpm build` | 生成 `lib/` 与客户端 bundle |
| `pnpm check` | 完整校验链，提交前必跑 |
| `pnpm test` / `pnpm test:coverage` | 单元测试 / 覆盖率 |
| `pnpm run pack` | 打包并做全新解包与导入校验 |
| `pnpm verify:host <tarball> <dsh 安装目录>` | 在真实 Host 上验证安装与加载（需要本机 DSH） |

## 改动的边界

- 一个事实只有一个权威来源：命令与配置以 `package.json` 和 `scripts/` 为准，包行为以包 README 和源码为准。
- 新增能力放在 `packages/<domain>/<package>`，装配放 `apps/*`。
- 设计文档写在 `docs/`，只描述**已经实现的契约**；提案走 issue。
- 不要提交内部域名、内网地址、个人绝对路径；示例统一用 `git.example.com`、`acme/*`、`my-workdir`。

## 提交

- 信息遵循 Angular 规范：`feat:`、`fix:`、`docs:`、`chore:`、`perf:`、`test:`。
- 合入只用 rebase：`git rebase main && git merge --ff-only <branch>`，保留每条提交的信息与作者。
- 改完跑通 `pnpm check`；涉及打包或发布路径时再跑 `pnpm run pack`。

## 发布（维护者）

见 [docs/release.md](docs/release.md)：版本号 lockstep、tag 触发 CI、npm Trusted Publishing 一次性配置。
