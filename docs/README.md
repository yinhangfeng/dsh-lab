# 文档入口

本仓库开发 DSH 的独立扩展，不是 DSH 产品源码。按当前任务选择入口；文档入口不授予安装、服务、Git 或发布权限。

## 按任务进入

| 任务 | 入口 |
| --- | --- |
| 新增／修复插件 | [开发流程](development.md)、目标包 README |
| UI、菜单、组件 | [插件约定](plugin-development.md)，验证选择读[测试指南](testing.md) |
| provider、权限、进程生命周期 | [架构](architecture.md)、[CLI 协议](cli-protocol.md) |
| Host 版本或支持范围 | [开发流程](development.md)、目标包 manifest 与逐层验证证据 |
| Host 新版本兼容巡检 | [兼容自动化](host-compat-automation.md) |
| 提交、打包、发布准备 | [测试指南](testing.md)、[发布契约](release.md) |
| 文档或 Agent 交接 | [文档写作规则](AGENTS.md)、[Agent Harness](agent-harness.md) |
| 优化热路径或给出性能结论 | [性能要求](performance.md) |

## 事实归属

| 事实 | 权威来源 |
| --- | --- |
| 仓库边界与提交门禁 | [根指南](../AGENTS.md) |
| 可执行命令、依赖与检查范围 | [根 package.json](../package.json) 与 [scripts](../scripts/) |
| 包配置、公开行为与支持声明 | 目标包 README、源码、manifest 的 `engines.dsh` 与 peers |
| 插件设计规则与 provider 契约 | [插件约定](plugin-development.md)、[架构](architecture.md)、[CLI 协议](cli-protocol.md) |
| 发布契约 | [发布](release.md) |
| 测量结果与缺口 | 标明版本、源码／产物及环境的验证记录 |

来源相互冲突、缺少工具或授权时，记录差异并交给负责人，不自行扩大范围。
