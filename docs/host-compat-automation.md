# DSH 新版本兼容巡检与自动发版

仓库：`github.com/yinhangfeng/dsh-lab`

本文是这条自动化的选择、授权和停止条件；命令与门禁以[根指南](<../AGENTS.md>)、[发布契约](<release.md>)、[本地预览实例](<preview-instance.md>)为准。

## 1. 意图

DSH 每发一个版本，本仓库的可发布包（`dsh-dev-kit`、`dsh-preset-manager`）都要重新确认兼容性。人工做法是「想起来才做」，代价是新 Host 上装不上插件、或在浏览器里发现坏掉。这条自动化把动作固定为：**检测 → 逐包结论 → 针对性修复 → 隔离预览真机验证 → 合入 main 并发布**，在没有新版本时保持零成本。

## 2. 规则

| 项 | 取值 | 说明 |
| --- | --- | --- |
| 调度形态 | DSH 内置定时任务（Host Schedule） | 每天投递到新会话，正文在 `.agents/schedules/host-compat.md` |
| 检查渠道 | `next` 自动适配，`alpha` 仅报告，`latest` 只作参考 | `latest` 线的 Client 包不发布 `/client` 子路径；试验版不为它改基线 |
| 覆盖范围 | 全部非 private 包 | 当前是 `@vuact/dsh-dev-kit`、`@vuact/dsh-preset-manager` |
| 兼容窗口 | 各包在 `engines.dsh` / DSH peers 声明 semver 区间（如 `>=0.4.0-rc.1 <0.5.0-0`），`host-compat.json` 记录已实测通过的具体版本 + 目标版本 | 目标已在区间内时不改区间，只更新编译基线与登记版本；落在区间外才放宽边界（上界写成 `<下一条线>-0`，避免把下一条线的预发布算进当前线）；已登记版本只追加不删除，确需收窄时在 MR 正文说明原因并经人工确认 |
| 发布渠道 | 跟随 DSH dist-tag | 预发布版本号按 npm/tag 计算为 `x.y.z-next.N`，PR 合入前由 `pnpm release:next --from <分支>` 在临时 release 分支提交并打 tag 发布 `next`，不向 main 写版本提交；正式发版 commit 由 `pnpm release:prepare` 生成并作为 PR 最后一个 commit，随 MR 合入 main 后发布 `latest` |
| 失败策略 | fail-closed | 任一门禁不过就停在报告，不放宽区间、不跳过 hook、不加版本豁免 |

检测脚本 `scripts/host-compat-watch.mjs`（`pnpm host:compat`）只读：读仓库基线、`host-compat.json` 与 registry 发布信息，给出 `none`（0）、`adapt`（10）、`report`（11）、`pending`（12）、`error`（2）。兼容声明只写 semver 区间、不逐版本枚举；检测脚本沿用 DSH 的 `includePrerelease` 规则判定目标是否在区间内，所以同一条线内的新版本只触发编译基线更新，被区间排除的版本才触发区间适配。

## 3. 组成

| 件 | 位置 | 职责 |
| --- | --- | --- |
| 检测 | `pnpm host:compat`（[实现](<../scripts/host-compat-watch.mjs>)） | 判定 `action` 与逐包准入结论；只读，不安装、不构建、不提交 |
| runbook | `.agents/skills/dsh-lab-host-compat/SKILL.md` | 七步流程与停止条件；定时任务只投递一句指针 |
| 适配 | `packages/**/package.json` 的 `engines.dsh` / peers（同一个 semver 区间）、根 `package.json` devDependencies、`host-compat.json` | 目标在区间内只更新编译基线与登记版本；目标被区间排除时放宽区间并同步 peers |
| 本地验证 | `pnpm check`、`pnpm test:coverage`、`pnpm pack`、`pnpm verify:host` | 改动与产物的门禁 |
| 预览验证 | `scripts/local-test-instance.mjs`、`scripts/e2e-preview.mjs` | 隔离预览实例升级、租约与浏览器 E2E |
| 定时任务 | Host Schedule | 每日投递到新会话，目标为仓库 checkout |

## 4. 授权与边界

- 定时任务应在新会话中执行；所有适配改动走 MR，**合入 `main` 由真人完成**。
- 定时任务不直接推 `main`；可在发 PR 前通过 `pnpm release:next --from <分支>` 发布 `next`（脚本创建临时 release 分支与 tag，不修改分支版本号），并运行 `pnpm release:prepare` 把正式发版 commit 放到 PR 最后一个 commit。MR 合入 `main` 由真人完成；合入后 `.github/workflows/release.yml` 检测到可发布包版本推进时发布 `latest`，未推进时跳过（不会再自动发布 `next`）。合入前可通过删除发版 commit 并给 PR 加 `skip-release` label 取消正式发版；已发布的 `next` 保留，两者都不修改已发布版本。适配 MR 正文固定注明：已发布的 `next` 版本、目标正式版本与上述发布行为。
- 任一门禁失败、slot/worktree 不干净、分支已存在或 registry 查询失败时停止并报告；不绕过门禁、不放宽版本区间、不加版本豁免。
- 预览实例的升级、重启和 E2E 必须按[本地预览实例](<preview-instance.md>)在隔离配置内执行；不要改动日常 profile 或其它实例。

## 5. 定时任务

- 投递正文：`.agents/schedules/host-compat.md`（随仓库版本化），定时任务记录里只保存一句指向该文件的指针。
- 任务名：`DSH 新版本兼容巡检`。
- 频率：每天一次（Asia/Shanghai）或按项目安排；记录中的 `status` 决定是否启用。
- 目标：仓库 checkout（cwd 为 `github/yinhangfeng/dsh-lab`）。

## 6. 失败与回滚

| 场景 | 行为 |
| --- | --- |
| registry 不可达 | 检测退出码 2，记录 `NOT RUN`，不当作「无新版本」 |
| 某包区间排除新版本 | 进入适配：目标在声明区间外时放宽区间边界并更新编译基线，跑根门禁 |
| 适配后门禁失败 | 停在任务分支，报告失败包与契约依据，不发版 |
| E2E 有 `NOT RUN` | 编号与原因都命中 `scripts/e2e-preview.mjs` 的 `EXPECTED_NOT_RUN` 才视为已知缺口：退出码 0、摘要标 expected，报告里仍逐条列出；列表外或原因变化的 NOT RUN 退出码 3，阻塞并写明原因 |
| 预览升级后 Host 起不来或版本不符 | 按预览 helper 的回滚/恢复流程处理并报告 |
| 发布失败 | 不改版本号重试；报告流水线现场 |

## 7. 验证记录

实测结果归各次巡检的 issue 或提交记录，本文不再复制一份。

## 8. 未覆盖与限制

- 定时任务每天消耗一次会话；没有新版本时也应只花一轮很短的对话。
- 预览是隔离实例；历史数据与旧链路的覆盖需单独验证并在报告中写明。
- 第三方插件不在本仓库维护；它们不兼容时自动化停下报告需要谁更新。
- 首次真实适配尚未发生，本文不声称任何新 Host 版本已通过。
