# 发布

本仓库把两个 DSH 插件发布到 npmjs，这样别的 `dsh` 安装可以直接按名字装：

```sh
dsh plugin add @vuact/dsh-preset-manager
dsh plugin add @vuact/dsh-dev-kit
```

一次发布 = **一个版本提升提交随 MR 合入 `main`**。合入后由 GitHub Actions 自动比较版本并发布；
手工推 `v*` tag 仍可补发。正常流程不从开发机直接 `npm publish`。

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

## 准备一次发布

工作区必须干净，因为发布要改包清单里的版本号。

1. 先把所有可发布包的 `version` 改成同一个值（预发布用 `0.3.0-beta.0` 这种形式）。
2. 跑完整门禁：

```sh
pnpm check
pnpm run pack          # 打包并做全新解包 / 导入校验
```

3. 提交版本提升，走 MR 合入 `main`（不需要手工打 tag）：

```sh
git commit -am "chore(release): v0.3.0"
git push origin <branch>
```

   需要绕过合入路径或补发时，也可以手工打 tag（tag 名必须与版本号一致）：

```sh
git tag v0.3.0
git push origin v0.3.0
```

## CI 做什么

`.github/workflows/release.yml` 在两种事件上运行：

- **push 到 `main`**：比较 `main` 版本提交与父提交的可发布包版本。版本未推进时直接跳过；
  版本推进且 dist-tag 为 `latest` 或 `next` 时，自动跑完整门禁并发布（例如 `0.4.4-next.0` → `next`）。
  其它预发布渠道不从 `main` 自动发布，避免把分支渠道的构建带进 `latest`。
- **push `v*` tag**：手工/补发路径，校验 tag 去掉 `v` 后与每个可发布包的 `version` 完全一致；
  预发布版本按 tag 自动落到同名 dist-tag（`beta` / `rc` / `alpha` / `next`），正式版落 `latest`。

发布任务都会：

1. 用**不可变 SHA** checkout，避免排队期间引用变化导致「发的是 A、校验的是 B」
2. `pnpm install --frozen-lockfile` → `pnpm check` → `pnpm run pack:verify`
3. 校验计划版本与每个可发布包的 `version` 完全一致，不一致直接失败
4. 用 **npm Trusted Publishing（OIDC）** 发布，不依赖任何长期 token
5. 已发布过的同名版本跳过而不是报错，重跑 CI 是安全的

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
npx -y @vuact/dsh-preset-manager --help    # 或按包 README 的安装方式
```

npm 上版本元数据的传播有几秒到几分钟的延迟，刚发布完查不到是正常的。

## 回滚

已经发布的版本不能改内容。要回退的是 **dist-tag**，不是版本：

```sh
npm dist-tag add @vuact/dsh-preset-manager@0.2.9 latest
```

这不会发布新版本，也不会删除版本，随时可以再指回来。
