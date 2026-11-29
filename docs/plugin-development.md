# DSH 插件开发约定

本文是 dsh-lab 的开发与评审约定，适用于所有领域包中的 Host 和浏览器插件，不仅是 `packages/client` 路径。它吸收官方可复用的插件与 UI 规则，保留本仓库独立的构建、发布和测试流程。

## 依据与适用范围

本次查阅的官方源码版本是 `e8f7b93a344964de3dca1ace9e72b6e4d6de87cb`（DSH `0.2.2-rc.2`），不是最新远端版本或当前 Host 兼容性的声明。以下链接固定到该版本；升级时重新核对受影响的文档、导出和实际 Host。

| 官方依据 | 本仓库采用的内容 |
| --- | --- |
| [贡献指南](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/CONTRIBUTING.md#L13-L19) | 官方仓库是社区插件的参考，不是强制照搬的模板 |
| [客户端指南](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/packages/client/AGENTS.md) | 组件目录优先、声明式注册、依赖注入、组件与服务分离、locale 归属 |
| [primitives 组件目录](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/packages/client/ui-primitives/README.md#component-catalog) | 按控件用途选组件；已有控件不另复制；业务特有组合由功能包持有 |
| [Web 样式规范](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/docs/web-styling.md#component-rules)与[圆角规范](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/docs/ui-radius.md) | 语义主题 token、共享菜单材质、按角色和尺寸选择几何、键盘与触摸可达 |
| [客户端架构](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/docs/subsystems/web-client.md#package-boundaries)与[分层规则](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/docs/defensive-patterns/client-components.md#each-shared-layer-keeps-its-own-isolation-level) | 行为经注入服务、UI 经 slots；业务规则留在功能包 |
| [UI 开发与评审流程](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/.agents/skills/dsh-client-ui-ux/SKILL.md#required-review-loop) | 按改动风险验证实际组装页面，报告未验证状态；文档修改不需要新截图 |

官方 monorepo 的工作区依赖、tsdown/CSS Modules 构建、全文件 100% 覆盖率、生成文档和内部审批流程不自动成为本仓库要求。本仓库的包约束由现有构建与校验脚本决定，发布由[发布约定](release.md)决定。下述规则约束新增及修改部分，不代表已有插件已全部符合，也不要求顺带重写无关实现。

## 开发前先核对

1. 确认包归属、当前改动和实际 Host 版本。源码参考、包声明的支持版本和实际运行版本是三个独立事实；兼容范围以包声明和验证证据为准。参考[架构基线](architecture.md)，不要仅因新源码存在某个 API 就对旧 Host 使用它。
2. 选择公开的服务、事件、slot、tab 注册或工具接口，读取相应声明及同类官方消费者。组件代码只接收数据和操作回调；把 Cordis 服务访问、鉴权、持久化和操作编排留在注册层或 Host。
3. UI 先查 primitives 目录，再确认目标 Host 的实际导出、props、主题 token 和图标资源。源码检查或 mock 成功不能代替目标 Host 加载与渲染验证。

## 组件优先

浏览器标准控件优先使用 `@deepseek-ai/dsh-client-ui-primitives`，而不是重复实现它的外观、焦点、键盘导航或菜单行为。选择现有角色和变体，不能仅按外观相似选择组件。

| 用途 | 优先核对的组件 |
| --- | --- |
| 普通操作、搜索或开关 | `Button`、`Input`、`Switch`、`Checkbox` |
| 下拉、上下文菜单、自定义列表菜单 | `Menu`；仅需要自定义菜单容器时核对 `MenuSurface` |
| 只读小标签 | `Tag` |
| 可选择的独立筛选项 | `Pill`；互斥模式核对 `SegmentedControl`／`SegmentedTabs` |
| 状态、提示、弹窗 | `StateDot`、`Tooltip`、`Modal`；状态图形另配可访问名称 |
| 标准功能图标或链接标记 | 已导出的 `Icon*` 或链接图标；先核对名称、尺寸、字重和 sprite 是否存在 |
| 模型输出或文档 | 对应的 Markdown／代码／JSON／工具输出 renderer；保留其不可信输入处理 |

业务特有的行、卡片和字段组合可以在功能包内实现，用标准控件组成。确实没有合适控件时，记录缺失能力、选定的本地实现及其交互测试；不要导入另一功能插件的私有组件，也不要修改 Host 的共享组件来适配单一插件。需要跨 dsh-lab 包复用时，将通用逻辑放入独立共享包。

### 浏览器加载不是 Host 安装依赖

DSH 的浏览器模块表提供 React 和 primitives 的共享身份。现有客户端入口由严格类型的 `src/client` 源码经 [tsdown 预设](<../scripts/tsdown-preset.ts>)编译为 `lib/*.js`，仍在 `window.__ModuleLoader__.load` 的 factory 内取得共享模块；这不等于 Node 的 `require`，也不等于 Cordis 服务注入。Host 入口同样由该预设输出 ESM 到 `lib/`，声明由 TypeScript 单独生成。

- 保留宿主提供的共享模块身份；浏览器构建不要内联第二份 React 或 primitives。
- `dsh.client.inject` 的包名元数据、模块请求和插件 `inject` 的服务名各司其职；实际服务使用必须声明注入，不能靠模块到达顺序保证激活。
- 如果编译需要组件类型或实现作为构建输入，按所选版本声明开发依赖。是否需要额外 npm 安装取决于构建与消费方式；不能笼统声称 primitives 没有类型、无需任何依赖声明，或可以从 Host TS 入口导入浏览器运行时。
- 加载包内附加浏览器模块时，保持模块 ID、asset 路由、版本、`exports` 与 `files` 一致，并验证打包后的文件；沿用本包已经验证的加载方式。

官方机制参考[共享模块表](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/packages/client/web/src/platform.ts)及[客户端加载指南](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/packages/client/AGENTS.md#shared-modules-and-the-module-graph)。具体导出以目标版本为准，不把本文中的组件名称当作兼容承诺。

## 样式、文案与交互

- 颜色使用目标 Host 已提供的 `--dsw-alias-*` 语义 token；几何、字体和浮层使用已有主题角色或组件变体。普通控件不另设调色板、全局主题或随意圆角；品牌 artwork 的局部颜色单独说明。
- 新样式由功能包局部持有，并隔离选择器。客户端构建支持 **CSS Modules**：`x.module.css` 经 lightningcss 编译为哈希类名映射，并在 factory 执行时注入一个带 `data-plugin-css` 标记的 `<style>`（重复加载只注入一次）；`x.css?inline` 导出文本，普通 `x.css` 副作用导入只注入样式。实现见 [css-modules.ts](<../scripts/css-modules.ts>)，类型声明见 [client-css.d.ts](<../types/client-css.d.ts>)。当前限制：相对 `url()` 不会重写（不产出 CSS 资源），包内 CSS（如 `@xterm/.../xterm.css`）仍交给打包器，不要依赖它做样式注入。
- 仓库统一用 `pnpm format` / `pnpm format:check`（oxfmt）格式化代码与配置；构建产物、第三方资源、历史 fixture 与文档不参与，规则见 [`.oxfmtrc.json`](<../.oxfmtrc.json>)。
- 菜单采用 `Menu` 或目标版本已提供的 `MenuSurface`，保留共享材质与交互。自定义内容仍须具备准确语义、可访问名称、焦点恢复、外部点击／Escape 关闭和视口边距；不得把按钮嵌进按钮。
- 用户可见的标题、按钮、空态、错误、tooltip、ARIA 名称和格式化文案归插件 locale 管理，中英键集同步。用户数据、路径、命令与业务字段原样显示，不作为匹配标识。
- 图标操作提供本地化的可访问名称及适当 tooltip；触摸用户无需 hover 即可找到操作。布局与菜单不裁剪焦点环；长路径、长文案和窄视口仍可操作。

## 注册与生命周期

UI 经公开 slot／tab 入口注册，跨插件行为经已声明的服务调用；保持可选能力真正可选，并显示不能执行的原因。插件只拥有自己的视图和操作，不接管原 Files／Git／Terminal 的私有状态。

注册、监听、定时器、请求、样式节点与自有视图都有明确的卸载／取消路径。使用 Cordis 管理的 effect、事件或返回 disposer 的注册 API；操作结果只更新发起它的有效会话和视图。会话切换、组件卸载或插件重载后的迟到结果不能写回另一会话，也不能关闭非本插件拥有的终端或服务。

外部输入在工具 JSON、配置、HTTP、文件和持久化记录处校验；数据错误局部显示，不把未知结果当作成功。涉及 provider／权限／进程生命周期时继续以[架构](architecture.md)和[CLI 协议](cli-protocol.md)为准。

## 完成与评审检查

1. 说明选用的公开 API、标准组件和必要例外；修改对应包 README 的行为与限制，不复制全部组件 props 或官方 token 清单。
2. 回归行为、失败、取消和卸载路径。手写 JS harness 的 primitives mock 与实际用到的导出同步；hook／factory 测试只证明该层行为，不证明真实组件 props、DOM、样式或浏览器加载。
3. 按仓库根指南执行检查；发布前验证 tarball、fresh import 和消费端。使用[本地测试 Host 流程](local-test-instance.md)核对版本与所有权，再进行安装或生命周期操作。
4. UI 改动在实际页面查看受影响控件及邻居：颜色／透明度检查明暗主题；布局检查窄容器、长内容及改动断点两侧；交互检查相关焦点、禁用、加载、错误、展开和关闭路径。无需机械穷举所有状态，但缺失必要场景必须说明。
5. 分别报告本地单测、覆盖率统计范围、打包、Host 加载、浏览器实际行为、真实 CLI、发布和 live 安装。仅文档修改无需重新拍 UI；既有测试不能背书未运行的场景。

详细验证记录留在各包的验证文档，规范只保留长期适用的规则。版本或上游 API 变化时更新受影响规则与证据链接，不把历史测试环境描述当作当前环境。
