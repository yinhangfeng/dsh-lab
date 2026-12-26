# dsh-lab

[DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 的 out-of-tree 插件集：
把「在哪个目录干活、这个会话干到哪一步、换台机器接着干」收进界面。不 fork、不改 DSH 源码，只用公开扩展 API。

| 包 | 一句话 |
| --- | --- |
| [`@vuact/dsh-dev-kit`](packages/development/dsh-dev-kit/README.md) | 十七个可单独开关的模块：会话目录、归类与任务状态、会话转交、多设备组网、移动端手势 |
| [`@vuact/dsh-preset-manager`](packages/development/dsh-preset-manager/README.md) | 从任意 Git 仓库同步 DSH 预设（提示词 + 技能组合），也支持本地自定义预设 |

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session-organization.png" alt="会话归类">
<p align="center"><sub>会话按分类摆开，谁在跑、谁等你回头看，一眼看得出来</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session-directories.png" alt="任务目录">
<p align="center"><sub>这个会话动过哪些文件，顺着目录树看，不用去猜</sub></p>
</td>
</tr>
</table>

## 安装

```bash
dsh plugin add @vuact/dsh-dev-kit@next
```

插件在 manifest 里声明 `engines.dsh`；宿主版本不在范围内时，安装和启动都会直接拒绝，
不会降级加载。当前主线是 `0.4.4-next`，支持 DSH `0.3.0-rc.1` 到 `0.3.0-rc.5`。

npm 上有三条 dist-tag，装之前对一下自己的 DSH：

| dist-tag | 版本线 | 支持的 DSH |
| --- | --- | --- |
| `next` | `0.4.4-next.x` | `0.3.0-rc.1` … `0.3.0-rc.5` — 用这条 |
| `alpha` | `0.4.4-alpha.x` | 同上，上一轮预发布 |
| `latest` | `0.3.0-alpha.0` | 只到 `0.2.2-rc.5` |

`latest` 还停在旧线上，裸写包名会装到一个只支持 `0.2.2-rc.5` 的版本，所以要带 `@next`。

## 十七个模块，各自一个开关

全都在 **设置 → DevKit** 里，一个模块一个开关。关掉一个模块，它自己的界面和后台工作都停，
已经保存的分类、归属和配置留在原处。

| 模块 | 做什么 |
| --- | --- |
| **任务目录** | 会话头、会话「更多」菜单、输入框下方三个入口切工作目录与分支，顺带开终端或在 code-server 里打开；侧栏还有一棵按 Agent 足迹聚合的文件树 |
| **会话归类** | 分类、人工调整归属，也可以让辅助模型给新活动自动生成标题与归类；每行还带任务状态（运行中 / 等待审批 / 已完成未查看 / 待确认） |
| **会话转交** | 消息底下的一条操作：文案就是这条消息本身，改一改、挑个去处，直接发送或先填成草稿 |
| **节点网络** | 一台机器跑内嵌加密网关，其它机器贴邀请码加入；节点间优先局域网 / P2P 直连，连不上再走网关中继 |
| **手机端侧栏手势** | 窄屏左半边向右滑开会话列表、右半边向左滑开侧卡，手势只观察不拦截 |
| **轮次导航** | 手机上一个「回到这一轮提问」的按钮；桌面宽度下让右侧轮次索引保持可见 |
| **code-server** | 在应用内或外部打开 code-server，指向当前会话目录 |
| **快捷命令** | 常用提示词或本地命令放在输入框旁边，一键填入或运行 |
| **仓库引用** | 输入框旁插入对某个仓库 checkout 的引用，只读工作区，不改会话的工作目录 |
| **会话文档** | 侧栏只读查看这个会话产出的文档，子代理和侧栏对话共用同一份 |
| **大纲** | 侧栏列出当前会话的标题，点一下跳过去 |
| **常用模型** | 模型菜单顶部列出本机最常用的几个，计数从打开这个模块开始算 |
| **默认侧栏** | 会话第一次出现时展开右侧栏，展开时打开哪个页面也可以指定 |
| **左侧栏** | 记住你拖出来的侧栏宽度；侧栏接不住时用最小外壳画官方会话列表 |
| **GWM 工作区管理** | 与 [`gwm`](https://github.com/yinhangfeng/gwm) 集成，按 `host/owner/repo` 找本地 checkout |
| **RPX（只读）** | 在 Agent 目录树里显示 RPX 登记信息和入口，只读，不启动 RPX、不改数据 |
| **空闲重启** | Host 闲置一段时间后自动重启，长跑不占着资源 |

## 会话与目录

DSH 默认把「在哪个目录里干活」藏在工作区列表里。任务目录把它搬到会话头：换目录、换分支、开终端、
开编辑器，都不用离开当前对话；它复用你已经确认过的 checkout，不会因为切目录重复 clone。

## 会话转交

一条消息底下有个「转交」按钮。点开只有两件事：文案（就是这条消息，可以改）和去处（新建会话，
或按工作区列出的已有会话，带搜索框）。底部两个动作：直接发送，或先填成草稿。源会话里不留记录。

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session-handoff.png" alt="桌面端的转交弹窗">
<p align="center"><sub>桌面：挑一条已有会话，直接发送或先填草稿</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-handoff.png" alt="手机端的转交弹窗">
<p align="center"><sub>手机：同一个弹窗，同样两步</sub></p>
</td>
</tr>
</table>

## 多设备节点网络

网关跑在其中一台机器上，其它机器用一条 `dsh-net://…` 邀请码加入。节点身份是 Ed25519 密钥对，
第一次连接靠 TOFU 记住，之后按节点端到端加密；两台机器能直连就直连，直连不通才经网关中继。
连上以后，侧栏会列出其它节点上同一工作区的会话，可以就地看，也可以 Fork 一份到本机接着做。

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/node-network.png" alt="其它节点上的会话">
<p align="center"><sub>另一台机器上的会话就列在侧栏，需要时 Fork 到本机</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/node-network-settings.png" alt="节点网络设置">
<p align="center"><sub>网关、邀请码与成员，都在设置里管</sub></p>
</td>
</tr>
</table>

## 手机上

窄屏不是缩小版桌面：侧栏收成抽屉，靠手势拉出来和收回去，会话照旧能读能发。

<table>
<tr>
<td width="30%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-sidebar.png" alt="手机侧栏抽屉">
<p align="center"><sub>分类与计数在抽屉里</sub></p>
</td>
<td width="30%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-session.png" alt="手机会话页">
<p align="center"><sub>会话正文与底部输入区</sub></p>
</td>
<td width="40%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session.png" alt="桌面会话正文">
<p align="center"><sub>回到桌面，同一个任务接着看</sub></p>
</td>
</tr>
</table>

## 它不做什么

- 不 fork DSH，不改 DSH 源码，只用公开扩展 API
- 不接管你的编辑器和终端，只是把入口放近一点
- 不隐藏风险操作：删除、覆盖依旧走 DSH 原本的权限模型
- 不替你猜模型路由：会话里没有记录就拒绝请求

## 开发

```bash
git clone https://github.com/yinhangfeng/dsh-lab.git
cd dsh-lab
corepack enable pnpm
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm check
```

想在接近真实的 Host 里试插件，仓库自带一个隔离的本地预览实例（独立的 `DSH_HOME` 和端口，
不碰你日常用的 profile）：

```bash
pnpm preview:instance start        # 默认 127.0.0.1:3090
pnpm run pack                      # 打包
pnpm preview:instance install ./artifacts/<name>.tgz
pnpm e2e:preview                   # playwright 驱动真实浏览器
```

细节见[本地预览实例](docs/preview-instance.md)。

## 文档

[文档入口](docs/README.md)按任务分流：[开发流程](docs/development.md)、[插件约定](docs/plugin-development.md)、
[测试](docs/testing.md)、[发布](docs/release.md)、[预览实例](docs/preview-instance.md)、
[性能](docs/performance.md)。每个模块的配置项、路由和边界写在包自己的 README 里。

## 许可

MIT。结构与 provider 生命周期改编自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），
版权与署名保留在 [LICENSE](LICENSE) 与各包 `THIRD-PARTY-NOTICES.md`。