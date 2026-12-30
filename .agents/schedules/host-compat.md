# 定时任务：DSH 新版本兼容巡检

这是每日定时任务投递给新会话的指令正文。定时任务记录里只保存一句指针，指向本文件，
因此流程随仓库一起版本化，改动走 MR。

## 环境

- 工作目录是开源仓 `github.com/yinhangfeng/dsh-lab` 的 checkout（`github/yinhangfeng/dsh-lab`）。
- 预设为标准预设；本任务只属于 dsh-lab，不涉及其它仓库或角色设定。
- 流程依据：[runbook](<../skills/dsh-lab-host-compat/SKILL.md>)、[设计与授权](<../../docs/host-compat-automation.md#4-授权与边界>)。

## 步骤

0. **同步基线。** 让主 checkout 追上远端：

   ```sh
   git fetch origin
   git merge --ff-only origin/main    # ff 失败 = 有本地改动，报告后结束
   ```

   再确认 [runbook](<../skills/dsh-lab-host-compat/SKILL.md>) 存在且是当前版本。

1. **检测。** 在仓库根运行：

   ```sh
   node scripts/host-compat-watch.mjs --json
   ```

   读 `action` 和退出码：

   | action | 退出码 | 做什么 |
   | --- | --- | --- |
   | `none` | 0 | 用一行结论结束，不写文件、不建分支 |
   | `report` | 11 | 把报告版本与逐包结论写进 `artifacts/host-compat/<日期>-<目标版本>.md`，结束 |
   | `pending` | 12 | 目标版本的分支已存在且未合入：报告分支与 MR 链接后结束，不建新分支 |
   | `adapt` | 10 | 按 runbook 继续 |
   | 错误 | 2 | 报告 registry/检测错误，不当作「无新版本」 |

2. **读 runbook。** 打开 [runbook](<../skills/dsh-lab-host-compat/SKILL.md>) 全文，从第 2 步起按它执行；
   本文件只负责启动它。

3. `pnpm host:compat` 不存在时，只报告一句并结束，不建分支、不改文件。

## 边界

- 授权范围见[设计与授权](<../../docs/host-compat-automation.md#4-授权与边界>)第 4 节。合入 `main` 由真人完成。
- 发布按 runbook：发 PR 前先从分支头发布 `next`，再用 `pnpm release:prepare` 准备 PR 最后一个正式发版 commit；合入后只发布 `latest`（不再自动发 `next`）。合入前可通过删除发版 commit + `skip-release` label 取消正式发版。
- 任一门禁失败就停在报告：不放宽版本区间、不跳过 hook、不加版本豁免。
- 产出报告后，把结论摘要写进当天的会话结尾。
