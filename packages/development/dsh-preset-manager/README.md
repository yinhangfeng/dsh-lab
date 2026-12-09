# 仓库预设管理插件

`@vuact/dsh-preset-manager` 在 DSH 的 **设置 → 预设管理** 里提供两项能力：从任意 Git 仓库同步预设，以及在本地创建、编辑自定义预设。

仓库只提供数据（提示词、技能组合、技能资源），插件负责同步、校验、注册和用户数据。两者通过 commit 绑定：清单与资源来自同一次同步的同一个 commit。

## 使用

1. 安装插件，打开 **设置 → 预设管理 → 技能源**。
2. 默认预设仓库为 `git@github.com:your-org/dsh-presets.git`，分支 `master`，预设目录 `dsh/presets`。可按需修改来源，保存后点击「立即同步」。旧版示例默认地址自动迁移到该仓库，其它已配置的仓库不变；明确清空地址时不访问网络。已保存来源与当前有效来源不同时，「立即同步」同步已保存来源，成功后才切换；失败仍保留当前有效来源。
3. 在「预设」页查看仓库候选，勾选要导入的项，保存选择。首次同步和新增项都不会自动导入。
4. 新建会话时即可选择已导入的预设。仓库更新后已选预设在下次成功同步时更新；能力扩大时要求确认。
5. 点「从空白创建」，或查看模板后「基于此创建」，得到独立的本地副本，可编辑名称、描述、提示词与技能选择。

## 工具组合（standard / ptc）

一个仓库预设可以同时提供两种工具组合，导入后的预设与本地副本各有勾选框，可多选，至少保留一个：

- **standard**：官方基础工具组合。
- **ptc**：同样的工具，只能通过 `run_code` 调用，需要沙箱内可达的 PTC 运行时；解析不到运行时会提示「可注册但执行会失败」。

默认组合沿用记录的稳定 runtime ID，其它组合使用 `<id>-standard` / `<id>-ptc`，ID 与组合固定绑定，勾选变化只注册或退役对应条目。两种组合共享同一份提示词、技能和来源 commit，仓库更新或本地编辑会一起重发布。

DSH 一个 scope 只允许一个工具执行器，因此两种组合是两条独立预设，而不是会话内开关。

## 仓库预设格式

预设目录默认是 `dsh/presets`（`presetManifestPath` 可改），目录下每个 `.yaml` / `.yml` 是一项预设，文件名即稳定 `id`；指向 `.json` 时改为读取单个清单文件。

```yaml
# dsh/presets/example.yaml
name: 日常开发
description: 模块与页面开发
toolset: standard
skills:
  - module-router
  - url-path-resolver
instructions: |-
  # 日常开发
  ...
```

JSON 清单形态：

```json
{
  "schemaVersion": 1,
  "presets": [
    {
      "id": "example",
      "name": "日常开发",
      "description": "模块与页面开发",
      "promptFile": "dsh/preset-definitions/example/prompt.md",
      "toolset": "standard",
      "skills": ["module-router", "url-path-resolver"]
    }
  ]
}
```

规则：

- `instructions` 与 `promptFile` 必须恰好提供一个；显式写出的 `id` 必须与文件名一致。
- 目录形态只读取该目录第一层定义，子目录与其它扩展名不参与。
- 解析失败或字段非法的定义会保留为不可用候选并附诊断，不会静默消失。
- 组件扩展只允许受控模块与参数，不能在仓库里声明任意 JS 表达式、本地插件路径或安装脚本。

## 行为约定

- 取消导入或停用自定义项会使其退出新会话选择器，已运行的会话不受影响。
- 仓库定义错误、缺依赖或注册失败时保留上次有效版本，并在界面上显示诊断。
- 项目技能与用户技能仍走 DSH 原生发现；预设内的技能选择按预设过滤，项目同名项优先。
- 选择技能集合不等于权限策略，例如带终端的组合并不强制只读。

## 包结构

```text
src/
  config.ts               配置规范化与校验
  repository-cache.ts     仓库同步与缓存
  skill-materializer.ts   技能与提示词落盘
  provider.ts             预设与技能注册
  client/                 设置页与预设选择器
skills/                   随包分发的核心技能
```
