# 发布

本仓库把两个 DSH 插件发布到 npmjs，这样别的 `dsh` 安装可以直接按名字装：

```sh
dsh plugin add @vuact/dsh-preset-manager
dsh plugin add @vuact/dsh-dev-kit
```

发布分两类：

- **正式版（`latest`）**：版本提升提交随 MR 合入 `main`，合入后由 GitHub Actions 自动发布。
- **预发布版（`alpha` / `beta` / `rc` / `next`）**：版本提交不进入 `main` 或开发分支；在临时 release 分支里提交版本号并打 `v*` tag，由 tag 触发 CI 发布。临时分支在推送后删除，tag 保留并指向完整的发布提交。

所有 npm 发布都由 GitHub Actions 完成，不在开发机直接 `npm publish`。

## 发布什么

`packages/development/*` 下所有 `"private" !== true` 的包一起发布，且共用同一个版本号（lockstep）。
当前可发布包：

| 包 | 说明 |
| --- | --- |
| `@vuact/dsh-preset-manager` | 预设同步与自定义预设 |
| `@vuact/dsh-dev-kit` | 会话头目录菜单与终端 / code-server 入口 |

包必须声明这些字段才可发布：

- `name`：合法 npm 名称，scope 必须在可发布范围内
- `version`：精确 SemVer，所有可发布包一致
- `files`：非空列表，避免 tarball 变成整个 checkout
- `publishConfig.registry`：`https://registry.npmjs.org/`，指向别处会直接判失败
- `engines.dsh`：支持的 DSH 版本；安装和 profile 启动会拒绝不在此范围的宿主

`scripts/verify-packages.mjs` 与 `scripts/package-check.mjs` 负责静态门禁，CI 在发布前重跑同一套规则。

`main` 上的 `package.json.version` 保留正式版本基线；预发布版本号不会写回 `main`。

## 预发布版本号规则

预发布版本统一为：

```text
<base>-<channel>.<N>
例如 0.4.4-alpha.1、0.4.4-next.0
```

版本号完全由发布时的 npm registry 已发布版本和远端 `v*` tag 计算，不读取 `package.json`：

- `base` 默认取所有已知版本中最高的 `major.minor.patch` 版本线。
- 如果 `latest` dist-tag 已经正式发布到这条最高版本线，默认改用 patch+1 作为新 `base`，避免预发布版本低于正式版。
- 需要跨 minor / major 时，用 `--base X.Y.Z` 或 `--bump minor|major` 显式指定。
- `N` 取同一 `base` 和同一 channel 已存在的最大序号（同时汇总 npm 版本与远端 tag）加一；没有则从 `0` 开始。
- 生成前同时检查 npm 版本与远端 tag；tag 一旦发布永不移动、也不覆盖。

## 正式版 `latest`

1. 把所有可发布包的 `version` 改成同一个正式版本号。
2. 跑完整门禁：

```sh
pnpm check
pnpm run pack
```

3. 提交版本提升，走 MR 合入 `main`（不需要手工打 tag）：

```sh
git commit -am "chore(release): v0.4.4"
git push origin <branch>
```

合入后 CI 比较 `main` 与父提交的可发布包版本，只有版本推进且版本映射到 `latest` 时自动发布；其它 `main` 推送不会发布 `latest`。

需要绕过合入路径或补发时，也可以手工打 tag（tag 名必须与 tag 所指提交里的包版本一致）：

```sh
git tag v0.4.4
git push origin v0.4.4
```

## 预发布版 `alpha` / `beta` / `rc`

在干净的仓库检出中执行 release 命令，例如：

```sh
pnpm release:alpha
pnpm release:alpha --base 0.5.0
pnpm release:beta --bump minor
pnpm release:rc --dry-run
```

通用入口是 `pnpm run release:pre -- <channel>`，支持 `--base <X.Y.Z>`、`--bump patch|minor|major`、`--from <git-ref>`（默认 `HEAD`）和 `--dry-run`。`--base` 与 `--bump` 不能同时使用。

脚本流程：

1. 查询 npm registry 和远端 `v*` tag，计算下一个版本号。
2. 在临时目录从目标提交切出 `release/<channel>-<version>` worktree，不修改当前工作区。
3. 只在临时分支把可发布包版本改成目标版本，提交 `chore(release): v<version>`，创建 tag `v<version>`。
4. 原子推送临时分支和 tag；随后删除临时分支。
5. tag 触发 release workflow 完成校验、门禁和发布。

预发布命令不需要 npm token，只需要能 `git push` 到 `origin` 的权限。工作区不干净时脚本会拒绝执行。

`next` 也可以按同样方式手工补发（`pnpm release:next`），但正常流程会自动发布，见下一节。

## `next` 自动发布

`main` 收到推送时：

- 如果可发布包版本相对父提交推进，按正式版流程只发布 `latest`，不会在同一次推送再发 `next`。
- 版本未推进时，只有 release 相关路径发生变化才发布 `next`（例如 `packages/`、`scripts/`、`patches/` 或根配置文件）。纯文档、`.github/`、`.agents/` 和根目录 Markdown 变更会跳过。
- 计算下一个 `next` 版本号后，CI 在运行器内创建临时 release 分支，写入版本提交并打 tag；完成全部门禁后推送 tag 和临时分支，发布 `next`，最后删除临时分支。`main` 提交历史不会出现版本提交。

## CI 做什么

`.github/workflows/release.yml` 在两种事件上运行：

- **push 到 `main`**：比较 `main` 与推送前提交的可发布包版本。版本推进时走 `latest` 发布；未推进且存在产物相关变更时计算 `next` 版本并在临时 release 提交/分支/tag 上发布；其余情况跳过。
- **push `v*` tag**：校验 tag 去掉 `v` 后与 tag 所指提交里每个可发布包的 `version` 完全一致；预发布版本按版本后缀落到同名 dist-tag（`alpha` / `beta` / `rc` / `next`），正式版落 `latest`。

发布任务都会：

1. 用**不可变 SHA** checkout，避免排队期间引用变化导致「发的是 A、校验的是 B」
2. `pnpm install --frozen-lockfile` → `pnpm check` → `pnpm run pack:verify`
3. 校验计划版本与每个可发布包的 `version` 完全一致，不一致直接失败
4. 用 **npm Trusted Publishing（OIDC）** 发布，不依赖任何长期 token
5. 已发布过的同名版本跳过而不是报错，重跑 CI 是安全的；`next` 自动发布失败后保留 tag，可重跑工作流，重试成功后清理临时分支

## 一次性配置：Trusted Publisher

首次发布前，在 npmjs 上给每个包配一次：

1. 包 → **Settings** → **Trusted Publisher** → **GitHub Actions**
   - Organization or user: `yinhangfeng`
   - Repository: `dsh-lab`
   - Workflow filename: `release.yml`
   - Environment: **留空**（本仓库不使用 GitHub Environment，填了会导致 OIDC 交换 404）
2. 同一页把 **Publishing access** 设成 **Require two-factor authentication and disallow tokens**

配好之后该包拒绝任何 token 发布，只认 OIDC，CI 里不需要 `NPM_TOKEN`。

## 验证一次发布

```sh
npm view @vuact/dsh-preset-manager version dist-tags
npm view @vuact/dsh-dev-kit version dist-tags
npx -y @vuact/dsh-preset-manager --help    # 或按包 README 的安装方式
```

npm 上版本元数据的传播有几秒到几分钟的延迟，刚发布完查不到是正常的。

## 回滚

已经发布的版本不能改内容。要回退的是 **dist-tag**，不是版本：

```sh
npm dist-tag add @vuact/dsh-preset-manager@0.3.0 latest
```

这不会发布新版本，也不会删除版本，随时可以再指回来。预发布 tag 已推送但发布失败时，不修改或移动 tag；已发布成功的包会被跳过，修复门禁后重跑同一工作流即可。