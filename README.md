# dsh-lab

DeepSeek Harness 生态的插件 monorepo。把 DSH 变成一个更好用的日常开发工作台。

> Out-of-tree capability packages for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ecosystem.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/header-directories.png" alt="会话头的目录菜单">
<p align="center"><sub>会话头直接切换工作目录，最近用过的一目了然</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/settings.png" alt="DevKit 设置">
<p align="center"><sub>每个能力都能单独开关，按需打开</sub></p>
</td>
</tr>
</table>

## 包

| 包 | 一句话 |
| --- | --- |
| [`@vuact/dsh-dev-kit`](packages/development/dsh-dev-kit/README.md) | 会话头的目录菜单、终端与 code-server 入口、会话整理、常用模型等一整套日常提效 |
| [`@vuact/dsh-preset-manager`](packages/development/dsh-preset-manager/README.md) | 从任意 Git 仓库同步 DSH 预设（提示词 + 技能组合），也支持本地自定义预设 |

## `@vuact/dsh-dev-kit`

DSH 默认把「在哪个目录里干活」藏在工作区列表里。Dev Kit 把它搬到会话头：换目录、换分支、开终端、
开编辑器，都不用离开当前对话。

### 会话头的目录菜单

点一下会话标题下方的目录名，就能在最近用过的目录之间切换，或者直接添加新目录。
它复用你已经确认过的 checkout，不会因为切目录重复 clone。

### 能力一览

| 能力 | 说明 |
| --- | --- |
| **Directories & branches** | 会话头切换工作目录与分支；最近目录一键直达 |
| **Agent file tree** | 把 Agent 实际读写过的文件聚成一棵树，顺着它看改动 |
| **code-server** | 在应用内或外部打开 code-server，指向当前会话目录 |
| **Native terminal** | 同一目录的终端入口，不用自己 `cd` |
| **Session organization** | 会话分组、拖拽排序、标记、自动整理，长会话列表不再失控 |
| **Quick commands** | 把常用指令做成一条命令，随时唤起 |
| **Session documents** | 会话内的文档视图，和对话并列 |
| **Outline** | 长回答的大纲，跳转而不是滚动 |
| **Repository references** | 在会话里引用仓库，配合 `gwm` 定位本地 checkout |
| **Favorite models** | 常用模型置顶，默认显示 8 个 |
| **Left sidebar width** | 记住你拖出来的侧栏宽度 |
| **Phone side-panel gestures** | 手机上侧滑拉出侧栏，回到桌面继续同一个任务 |
| **GWM workspace manager** | 与 [`gwm`](https://github.com/yinhangfeng/gwm) 集成，按 `host/owner/repo` 找仓库 |
| **Idle restart** | Host 闲置后自动重启，长跑不占着资源 |

每一项都可以在 **设置 → DevKit** 里单独关掉，互不影响。

### 安装

```bash
dsh plugin add @vuact/dsh-dev-kit
```

需要与 DSH 版本匹配：插件声明 `engines.dsh` 兼容范围，不满足时安装和启动都会直接拒绝，
而不是降级加载。当前验证到 `0.2.2-rc.5`。

### 它不会做什么

- 不 fork DSH，不改 DSH 源码；只用公开扩展 API
- 不接管你的编辑器和终端，只是把入口放近一点
- 不隐藏风险操作：删除、覆盖这类动作仍然走 DSH 原本的权限模型

## 开发

```bash
git clone https://github.com/yinhangfeng/dsh-lab.git
cd dsh-lab
corepack enable pnpm
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm check
```

想在接近真实的 Host 里试插件，仓库自带一个隔离的本地预览实例（独立的 `DSH_HOME` 与端口，
不会碰到你日常使用的 profile）：

```bash
pnpm preview:instance start        # 默认 127.0.0.1:3090
pnpm run pack                      # 打包
pnpm preview:instance install ./artifacts/<name>.tgz
pnpm e2e:preview                   # playwright 驱动真实浏览器
```

细节见 [本地预览实例](docs/preview-instance.md)。

## 文档

- [开发流程](docs/development.md) · [测试选择](docs/testing.md) · [发布](docs/release.md)

## 许可

MIT。结构与 provider 生命周期改编自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），
版权与署名保留在 [LICENSE](LICENSE) 与各包 `THIRD-PARTY-NOTICES.md`。
