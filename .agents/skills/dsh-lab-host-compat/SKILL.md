---
name: "dsh-lab-host-compat"
description: "在 dsh-lab 中处理「DSH 发布新版本 → 逐包兼容结论 → 针对性修复 → 真机验证 → 合入 main 并发布」的每日巡检与适配时使用；由定时任务唤起，或用户要求检查／推进 Host 版本兼容时使用。普通插件开发、只查状态或发布 readiness 不触发。"
---

# Host 版本兼容巡检

## 开始条件

定时会话的 cwd 是开源仓 checkout；本流程只动 dsh-lab 仓库。授权范围固定在
[自动化设计与授权](<../../../docs/host-compat-automation.md#4-授权与边界>)：为适配在固定 slot 里新建适配分支、升级预览运行时并在 lease 内安装与重启、
把适配改动推成分支并建 MR。合入 `main` 由真人完成。命令与门禁以[根指南](<../../../AGENTS.md>)
和[发布契约](<../../../docs/release.md>)为准，本文不复述。

## 有限流程

1. **检测。** 在仓库根运行 `node scripts/host-compat-watch.mjs --json`，读 `action` 与退出码：
   - `none`（0）：用一行结论结束，不写文件、不建分支。
   - `report`（11）：把报告版本和逐包结论写到 `artifacts/host-compat/<日期>-<目标版本>.md` 后结束。
   - `pending`（12）：目标版本的分支已经存在且尚未合入。报告分支名、分支头 commit 与 MR 链接后结束，不建新分支、不动现场。
   - `adapt`（10）：继续下一步。
   - 完成条件：`action`、目标版本、被排除的包都已列出。

2. **进工作区。** 用固定 slot `host-compat` 承载工作区，分支每次新建（`chore/host-<目标版本>`）。命令都在仓库根执行：
   - 先 `git fetch origin`，起点用 `origin/main`，不用可能落后的本地 `main`。
   - 先拿到 slot：`gwm --cwd . get <repo-ref> --slot host-compat --json`。返回 `ok: true` 就用 `data.path`；报错说明 slot 还不存在，用下一条建。
   - 首次（slot 还不存在）：`gwm --cwd . get <repo-ref> --slot host-compat --branch chore/host-<目标版本> --from origin/main --json`。
   - 之后每次：把 `get` 换成 `switch`，其余参数不变。
   - `<repo-ref>` 使用唯一可解析到 GitHub 仓的引用；短名命中多个仓时先 `gwm search` 消歧。
   - 停下来报告的三种情况：`WORKTREE_DIRTY`（上一轮现场还在）、`BRANCH_ALREADY_EXISTS`（同名分支已存在）、`BRANCH_ALREADY_CHECKED_OUT`（分支被别的 checkout 占着）。
   - `BRANCH_ALREADY_EXISTS` 要先分清是哪一种：`git merge-base --is-ancestor chore/host-<目标版本> origin/main` 成功说明上一轮已合入，报告「已合入、等待发版」并删掉该分支后结束；不成功说明 MR 还开着或上一轮跑挂了，报告分支头 commit 与 MR 链接，不动现场。
   - 还有别的 `chore/host-*` 分支没合入时串行：报告「先合入 <旧版本> 的 MR」后结束，不并发开第二个适配 MR。
   - 完成条件：`gwm status <repo-ref> --slot host-compat --json` 显示 `branch` 是 `chore/host-<目标版本>`、`dirty` 为 `false`，后续命令都在该 `path` 内执行。

3. **适配。** 把根 `devDependencies` 的 `@deepseek-ai/dsh-*` 升到 `trigger.version`；逐包确认 `engines.dsh` 与 DSH peers 的兼容区间覆盖报告里的 `required`（`host-compat.json` 已登记版本 + 目标版本），保持 service peers external。适配成功后把目标版本追加进 `host-compat.json` 的 `supported`——只追加，不删除旧条目；确需收窄已登记区间时不要静默删除，在 MR 正文说明原因并等真人确认。随后 `pnpm install`（更新 lockfile）、`pnpm check`、`pnpm test:coverage`。门禁全绿后提交适配。
   - 兼容声明是 semver 区间（例如 `>=0.4.0-rc.1 <0.5.0-0`），同一包的 DSH peers 必须与 `engines.dsh` 用同一个区间字符串；不要退回 `a || b` 逐版本枚举，也不要用 `*`/`x` 通配。目标已落在区间内时不改区间；只有目标被区间排除（报告 `kind=range`）才放宽对应边界，通常只动上界，并把上界写成 `<下一条线>-0` 以排除下一条线的预发布（DSH 对区间内的预发布版本放行）。
   - 目标版本还要同步进 `pnpm-workspace.yaml` 的 `@deepseek-ai/dsh-*` overrides。
   - 适配提交不改包版本号；预发布 `next` 在第 6 步发 PR 前从分支头发布，正式发版 commit 由 `pnpm release:prepare` 生成并放在 PR 最后一个 commit。
   - `pnpm install` 可能被 pnpm 12 的 release-age 策略自动填入逐包 `minimumReleaseAgeExclude`；只保留一条版本化通配 `'@deepseek-ai/dsh-*@<目标版本>'`（例如 `'@deepseek-ai/dsh-*@0.4.0-rc.2'`），删掉自动生成的逐包条目再提交。
   - 完成条件：`pnpm host:compat` 对 `required` 全部为 yes；每条失败都归到具体包与契约依据；修复只针对目标版本适配。

4. **打包与逐包 Host 证据。** 打包产物才对应发布内容：`DSH_PACK_DESTINATION=artifacts/host-compat/<目标版本> pnpm run pack`。然后对受影响包分别给出结论：dev-kit 用 `pnpm verify:host artifacts/host-compat/<目标版本>/<tarball> <绝对安装目录>`；preset-manager 以 `pnpm pack` 和预览实例安装/浏览器检查为准。
   - 完成条件：每个包都有 PASS／FAIL／NOT RUN 与理由；安装退出码不算兼容证据。

5. **真机验证。** 按 `docs/host-compat-automation.md` 与 `docs/preview-instance.md` 的隔离实例约定，设置 `DSH_TEST_*` 变量指向目标预览实例；先确认 `owner: owned`，取 lease，用 `pnpm preview:instance upgrade-host <目标版本> --plugin <dev-kit tarball> --plugin <preset-manager tarball>` 升级运行时并安装本分支构建的包（`--plugin` 自动替代旧版本，不必再写 `--replace`）。升级后 helper 会检查 preset-manager 预设源快照，因 engineHash 变化而 `stale` 的历史快照会自动用 `presetSource/sync` 重建；仍为 `stale` 时先运行 `pnpm preview:instance reconcile-presets`，再运行 `pnpm e2e:preview`（用 `--only` 运行相关用例，用 `--report` 落证据）。退出码 0=全部通过（或只剩 `scripts/e2e-preview.mjs` 中 `EXPECTED_NOT_RUN` 已登记、编号与原因一致的已知缺口，摘要里计入 expected），1=有失败，3=有列表外的 NOT RUN；列表外 NOT RUN（新用例或原因变化）必须写明原因并阻塞本次资格结论，新增已知缺口要同时更新该列表并在 MR 正文说明。
   - 完成条件：实例版本等于目标版本、lease 已释放、E2E 结果逐项记录。

6. **合入与发布。** 所有适配改动走 MR，不直接推 `main`：
   - 门禁与真机验证通过后，先从分支头发布 `next` 预发布：在仓库根运行 `pnpm release:next --from <分支>`（脚本在临时 release 分支提交版本并打 `v<version>` tag，由 tag 触发的 release workflow 发布到 `next`；不改当前分支版本号）。用 registry 确认 `next` 已上架并记录版本、tag 与 commit。
   - 然后在分支上运行 `pnpm release:prepare` 生成正式发版 commit（默认 patch bump；需要跨 minor/major 时用 `--bump` 或 `--version`），确认它是 PR 的最后一个 commit 且只改可发布包 `package.json`。之后若又改代码，按 `docs/release.md` 删掉旧发版 commit、提交改动后重新运行 `pnpm release:prepare`。
   - push 分支后用 `gh pr create --base main --head <分支> --title <标题> --body-file <正文文件>` 建 PR。正文写清检测结论、逐包结论、E2E 证据、分支头 commit、已发布的 `next` 版本和目标正式版本。
   - 正文固定注明：PR 最后一个 commit 是正式发版 commit（`chore(release): v<version>`），合入 `main` 后由 `.github/workflows/release.yml` 检测版本推进自动发布 `latest`；合入不会自动发布 `next`（`next` 已在 PR 前发布）。合入由真人完成。
   - 若用户在合入前要求取消正式发版：删掉最后一个发版 commit（例如 `git reset --hard HEAD~1`）并 force-push 分支，保持可发布包版本与 `main` 基线一致，再给 PR 加 `skip-release` label；PR 检查通过后合入不会发布 `latest`，已发 `next` 保留。合入后不能可靠撤回 npm 已发布版本。
   - 定时会话不自己合入、不自己创建正式发版 tag；`next` 预发布由上面的 `pnpm release:next` 脚本创建 tag。
   - 完成条件：MR 已建并说明证据、`next` 已上架；合入后用 registry 查询确认正式版已上架。

7. **报告。** 写 `artifacts/host-compat/<日期>-<目标版本>.md`：被测源码／产物指纹、逐包结论、每层证据、发布结果、未验证场景与剩余缺口。`artifacts/` 被 gitignore，报告进不了 MR——把结论与证据摘要同时写进 MR 正文。

## 停止条件

- 任一门禁失败，且不能在不放宽版本区间、不跳过 hook、不加版本豁免的前提下修复。
- 不兼容来自本仓库之外的插件且没有兼容版本可升：停止升级并报告需要谁更新。
- slot 里有未提交改动、同名分支已存在，或 lease 等待超时。
- 检测或 registry 查询失败：记录 `NOT RUN` 与恢复条件，不把网络失败当成「无新版本」。
