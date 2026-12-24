# 文档入口

本仓库开发 DSH 的独立扩展，不是 DSH 产品源码。按当前任务选择入口；文档入口不授予安装、服务、Git 或发布权限。

## 按任务进入

| 任务 | 入口 |
| --- | --- |
| 新增／修复插件 | [开发流程](development.md)、目标包 README |
| UI、菜单、组件 | [插件约定](plugin-development.md)，验证选择读[测试指南](testing.md) |
| Host 版本或支持范围 | [开发流程](development.md)、目标包 manifest 与逐层验证证据 |
| Host 新版本兼容巡检 | [兼容自动化](host-compat-automation.md)、`.agents/schedules/host-compat.md` |
| 本地预览实例、插件安装与 E2E | [预览实例](preview-instance.md) |
| 提交、打包、发布准备 | [测试指南](testing.md)、[发布契约](release.md) |
| 优化热路径或给出性能结论 | [性能要求](performance.md) |

## 已实现方案（设计记录）

- [DevKit 节点能力与工具目录：状态驱动的多节点能力平面](plans/dev-kit-node-capability-plane.md)
- [DevKit 会话转交：side fork 生成与三路投递](plans/dev-kit-session-handoff.md) — 3090 实测通过；余项见该文 §9

## 待实现方案（提案，非现行契约）

- [DevKit 节点网络 v2：单端口、自动配置与 Hub 中继](plans/dev-kit-node-network-v2.md)

## 事实归属

| 事实 | 权威来源 |
| --- | --- |
| 仓库边界与提交门禁 | [根指南](../AGENTS.md) |
| 可执行命令、依赖与检查范围 | [根 package.json](../package.json) 与 [scripts](../scripts/) |
| 包配置、公开行为与支持声明 | 目标包 README、源码、manifest 的 `engines.dsh` 与 peers |
| 发布契约 | [发布](release.md) |
| 测量结果与缺口 | 标明版本、源码／产物及环境的验证记录 |

来源相互冲突、缺少工具或授权时，记录差异并交给负责人，不自行扩大范围。
