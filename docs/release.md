# 发布

本仓库把两个 DSH 插件发布到 npmjs，这样别的 `dsh` 安装可以直接按名字装：

```sh
dsh plugin add @vuact/dsh-preset-manager
dsh plugin add @vuact/dsh-dev-kit
```

发布分两类：

- **正式版（`latest`）**：只有版本兼容适配 PR（`chore/host-*`，由每日兼容巡检发出）的最后一个 commit 是正式发版 commit（`chore(release): v<version>`，只改可发布包版本），随 PR 合入 `main` 后由 GitHub Actions 自动发布；普通 PR 不发版、不改包版本，改动累积到下一次适配 PR 一起发布（或手工打 tag 补发）。
- **预发布版（`alpha` / `beta` / `rc` / `next`）**：版本提交不进入 `main` 或开发分支；在临时 release 分支里提交版本号并打 `v*` tag，由 tag 触发 CI 发布。临时分支在推送后删除，tag 保留并指向完整的发布提交。

所有 npm 发布都由 GitHub Actions 完成，不在开发机直接 `npm publish`。

## 发布什么

`packages/development/*` 下所有 `"private" !== true` 的包一起发布，且共用同一个版本号（lockstep）。
当前可发布包：

| 包 | 说明 |
| --- | --- |
| `@vuact/dsh-preset-manager` | 预设同步与自定义预设 |
| `@vuact/dsh-dev-kit` | 任务目录、会话分类与转交、节点网络等十七个模块 |

包必须声明这些字段才可发布：

- `name`：合法 npm 名称，scope 必须在可发布范围内
- `version`：精确 SemVer，所有可发布包一致
- `files`：非空列表，避免 tarball 变成整个 checkout
- `publishConfig.registry`：`https://registry.npmjs.org/`，指向别处会直接判失败
- `engines.dsh`：支持的 DSH 版本区间（semver range，如 `>=0.4.0-rc.1 <0.5.0-0`）；安装和 profile 启动会拒绝不在此范围的宿主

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

正式发版只在版本兼容适配 PR（`chore/host-<目标版本>`）里准备：发版 commit 必须是该 PR 的最后一个 commit。普通 PR 不要运行 `release:prepare`。推荐用脚本生成：

```sh
pnpm release:prepare                 # 默认 patch：0.4.7 -> 0.4.8
pnpm release:prepare --bump minor    # 0.4.7 -> 0.5.0
pnpm release:prepare --version 0.5.0 # 显式指定正式版本号
pnpm release:prepare --dry-run       # 只打印目标版本，不修改文件
```

`release:prepare` 会：

1. 检查工作区干净、当前在功能分支（不在 `main`），且当前可发布包版本是稳定的 lockstep 版本。
2. 把所有可发布包的 `version` 改成目标正式版本。
3. 只提交这些 `package.json`，提交信息为 `chore(release): v<version>`。

操作顺序：

1. 完成全部代码、文档改动并跑完整门禁（`pnpm check` / 打包验证）。
2. 在分支上运行 `pnpm release:prepare`；确认 `git log -1` 是刚刚的 `chore(release): v<version>`，且 `git show --stat HEAD` 只包含可发布包 `package.json`。
3. push 分支并开 PR。`release-pr` 检查对 `chore/host-*` 适配 PR 校验发布契约：改动涉及发布相关路径时，最后一个 commit 必须是 `chore(release): v<version>`，只能改可发布包 `package.json`，且版本高于 `main` 基线（纯文档、`.github/`、`.agents/` 等非产物路径可豁免）；普通 PR 不要求发版 commit，但必须保持可发布包版本与 `main` 一致，也不能带发版 commit。
4. 合入 `main` 后，CI 比较 `main` 与父提交的可发布包版本。版本推进时发布 `latest`；版本未推进时直接跳过，不会自动发布 `next`。

如果在 `release:prepare` 之后又改了代码，必须把发版 commit 移到最后：先 `git reset --hard HEAD~1` 去掉旧发版 commit，提交新的代码改动后再重新运行 `pnpm release:prepare`（基于最新 `main` rebase 后同样要重做）。不要出现发版 commit 后面还有普通提交的 PR。

需要绕过合入路径或补发时，也可以手工打 tag（tag 名必须与 tag 所指提交里的包版本一致）：

```sh
git tag v0.4.8
git push origin v0.4.8
```

### 取消正式发版（仅合入前）

适用于 `chore/host-*` 适配 PR，且取消只在 PR 合入前有效：

- 在对话中要求 agent 取消，或自己删掉最后一个发版 commit（例如 `git reset --hard HEAD~1`），保留功能改动后 push 分支（必要时 force push）。
- 给 PR 加 `skip-release` label。
- PR 检查会要求 package 版本与 `main` 基线一致；如果仍带着改过版本的 commit，检查会失败并提示先去掉。
- 合入后版本未推进，release workflow 跳过 `latest`；已经发布过的 `next` 预发布保留，不受影响。

合入后不能可靠撤回：npm 已发布的版本不能删除或改内容，只能回退 dist-tag、deprecate，或取消尚未执行到发布步骤的 workflow。

## 预发布版 `alpha` / `beta` / `rc` / `next`

在干净的仓库检出中执行 release 命令，例如：

```sh
pnpm release:alpha
pnpm release:alpha --base 0.5.0
pnpm release:beta --bump minor
pnpm release:rc --dry-run
pnpm release:next --from <branch>
```

通用入口是 `pnpm run release:pre -- <channel>`，支持 `--base <X.Y.Z>`、`--bump patch|minor|major`、`--from <git-ref>`（默认 `HEAD`）和 `--dry-run`。`--base` 与 `--bump` 不能同时使用。

脚本流程：

1. 查询 npm registry 和远端 `v*` tag，计算下一个版本号。
2. 在临时目录从目标提交切出 `release/<channel>-<version>` worktree，不修改当前工作区。
3. 只在临时分支把可发布包版本改成目标版本，提交 `chore(release): v<version>`，创建 tag `v<version>`。
4. 原子推送临时分支和 tag；随后删除临时分支。
5. tag 触发 release workflow 完成校验、门禁和发布。

预发布命令不需要 npm token，只需要能 `git push` 到 `origin` 的权限。工作区不干净时脚本会拒绝执行。

## 在 PR 前发布 `next`

`next` 是给待合入 PR 用的预发布候选，合入 `main` 后不会再自动发 `next`：

- 适配分支完成并通过本地门禁后、开 PR 之前，从分支头发布 `next`：

  ```sh
  pnpm release:next --from <branch>
  ```

- 脚本按预发布规则计算下一个 `x.y.z-next.N`，打 `v<version>` tag；`release.yml` 在 tag 上跑完整门禁并发布到 `next` dist-tag。
- 这一步不会改动当前分支或 `main` 的 `package.json` 版本号。
- 随后再运行 `pnpm release:prepare` 生成正式发版 commit，作为 PR 的最后一个 commit；PR 正文注明已发布的 `next` 版本、目标正式版本与验证证据。
- 如果 PR 最终取消正式发版，已经发布的 `next` 版本保留。

## CI 做什么

`.github/workflows/release.yml` 在两种事件上运行：

- **push 到 `main`**：比较 `main` 与推送前提交的可发布包版本。版本推进时走 `latest` 发布；版本未推进时直接跳过。`next` 不在此自动发布。
- **push `v*` tag**：校验 tag 去掉 `v` 后与 tag 所指提交里每个可发布包的 `version` 完全一致；预发布版本按版本后缀落到同名 dist-tag（`alpha` / `beta` / `rc` / `next`），正式版落 `latest`。

`.github/workflows/check.yml` 还包含 `release-pr` job（仅 PR 事件）：对 `chore/host-*` 适配 PR 校验发布契约（PR 末尾发版 commit、版本只改包清单、基线版本推进），`skip-release` label 用于取消正式发版并校验版本未变；普通 PR 只校验可发布包版本未变且不带发版 commit。

发布任务都会：

1. 用**不可变 SHA** checkout，避免排队期间引用变化导致「发的是 A、校验的是 B」
2. `pnpm install --frozen-lockfile` → `pnpm check` → `pnpm run pack:verify`
3. 校验计划版本与每个可发布包的 `version` 完全一致，不一致直接失败
4. 用 **npm Trusted Publishing（OIDC）** 发布，不依赖任何长期 token
5. 已发布过的同名版本跳过而不是报错，重跑 CI 是安全的；预发布 tag 已推送但发布失败时保留 tag，修复后重跑同一工作流即可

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