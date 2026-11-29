---
name: workspace-execution
description: 工作区执行入口。查询代码仓库、开始或续接开发、切换任务 worktree、跨仓库协作，以及调用共享工具时使用；管理 gwm 配置上下文、会话 CWD、技能来源和交付范围。
user-invocable: true
---

# 工作区执行

共享技能由预设从已配置仓库的成功缓存提供；代码仓库自己的规则和技能来自实际任务 checkout。默认直接处理当前对话，不把预设里的示例流程当成必须执行的步骤。

技能源不可用或收到更新提示时，用 `preset_source` 的 `status` 查看仓库、分支、当前 commit 和错误，必要时 `sync` 同步，`cancel` 取消进行中的同步。已有共享技能更新时，先重新用 skill 工具加载再继续，并采用新返回的资源基目录。缓存资源保持只读，不在业务工作目录安装共享技能。

## 1. 固定仓库管理上下文

1. 查询 `working_directory` 得到会话 CWD，运行 `gwm skills get core`；需要解释配置时运行 `gwm skills get config`。
2. 用 `gwm --cwd <context-dir> config show-chain --json` 确认生效配置，把该目录固定为本任务的 `gwm_context`；之后即使会话切到别的仓库，gwm 操作仍显式使用它。
3. 用户已有明确工作区时使用它；在已有 checkout 启动时核对实际配置链。没有适用配置时报告需要初始化及缺失字段，不改全局配置，不把安装包路径当 cloneDir。
4. 仓库身份使用用户给的 URL、exact 名称或模块映射，调用 `gwm --cwd <gwm_context> path <repo-ref> --json`。多义时用 search 展示候选，不根据同名目录自行选择。

完成事实：任务仓库与 gwm 配置上下文明确。读取可用 checkout 不触发更新；缺少 checkout 且任务需要源码时才通过 get 获取。

## 2. 交付

改动完成后跑通目标仓库的检查命令（本仓库是 `pnpm check`），汇报改了什么、验证结果、以及未完成项。需要提交、推送或发布时先取得明确授权。
