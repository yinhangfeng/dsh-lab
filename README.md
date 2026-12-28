# dsh-lab e2e preset source (`e2e/preset-source`)

这是 `dsh-lab` 浏览器 E2E（`scripts/e2e-preview.mjs` 的 `preset-writes` 阶段）专用的仓库预设来源，
只用来验证 `@vuact/dsh-preset-manager` 的技能源同步、预设导入、激活与工具组合变体切换。

- 本分支是 orphan 分支，不带 `main` 的源码与 CI 工作流。
- 不要合并进 `main`，也不要往这里放真实配置或凭据。
- 目录结构按 preset-manager 的仓库约定：
  - `dsh/presets/*.yaml`：仓库预设，文件名即预设 ID；
  - `skills/<name>/SKILL.md`：预设引用的仓库技能。

当前仓库提供：

| 预设 ID | 名称 | 工具组合 | 技能 |
| --- | --- | --- | --- |
| `e2e-standard` | E2E 标准预设 | standard | `e2e-skill-alpha`、`e2e-skill-beta`、`e2e-skill-gamma` |
| `e2e-ptc` | E2E PTC 预设 | ptc | `e2e-skill-alpha`、`e2e-skill-beta`、`e2e-skill-gamma` |

改动这个分支时，同步更新 `scripts/e2e-preview.mjs` 里对预设名称、技能数量和技能名的断言。