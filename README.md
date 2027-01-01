# dsh-lab

[![npm](https://img.shields.io/npm/v/@vuact/dsh-dev-kit?label=dev-kit)](https://www.npmjs.com/package/@vuact/dsh-dev-kit)
[![npm](https://img.shields.io/npm/v/@vuact/dsh-preset-manager?label=preset-manager)](https://www.npmjs.com/package/@vuact/dsh-preset-manager)

[DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 的 out-of-tree 插件集：
不 fork、不改 DSH 源码，只用公开扩展 API。

主插件 **Dev Kit** 面向跨仓库远程开发：DSH 跑在一台开发机上、通过浏览器使用，日常在多个仓库之间切换，有时还需要借助另一台电脑的桌面和浏览器登录态。它把任务目录、会话归类与会话状态、会话转交、大纲、快捷命令、节点网络、移动端手势等十七个模块收在一起，每个都能单独开关：

- **任务目录与会话整理**——输入框下方就能切工作目录与分支；侧栏多了「待处理」和「分类」两个视图，谁在跑、谁等你回头看，都标在行上
- **会话转交与顺手的工具**——消息可以直接转交到另一个会话；大纲、快捷命令、code-server、仓库引用、会话文档、GWM 工作区管理等入口也在手边
- **把多台机器上的 DSH 连成节点网络**——会话留在原来的实例上，工具调用可以交给另一台机器执行，比如让服务器 DSH 调用本地电脑 DSH 的 computer use、用本地已登录的浏览器；同一工作区的跨节点会话也能在侧栏查看、Fork 到本机
- **手机端也能顺手用**——窄屏侧栏靠手势拉出，会话照旧能读能发

不想先装？[在线预览](https://yinhangfeng.github.io/dsh-lab/) 是跑在浏览器里的一份 DSH，已经装好 Dev Kit。
会话归类与节点网络默认打开（带演示数据与离线节点），终端这类要吃真机的模块在里面不可用，其余的直接点就行。

<p align="center"><sub><a href="README.en.md">English</a></sub></p>

| 包 | 一句话 |
| --- | --- |
| [`@vuact/dsh-dev-kit`](packages/development/dsh-dev-kit/README.md) | 面向跨仓库远程开发：十七个可单独开关的模块（任务目录、会话归类与会话状态、会话转交、大纲、快捷命令、节点网络、移动端手势等） |
| [`@vuact/dsh-preset-manager`](packages/development/dsh-preset-manager/README.md) | 从任意 Git 仓库同步 DSH 预设（提示词 + 技能组合），也支持本地自定义预设 |

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-categories.png" alt="会话分类">
<p align="center"><sub>会话按分类摆开，谁在跑、谁等你回头看，一眼看得出来</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-directories.png" alt="任务目录">
<p align="center"><sub>这个会话动过哪些文件，顺着目录树看，不用去猜</sub></p>
</td>
</tr>
</table>

## 安装

```bash
dsh plugin add @vuact/dsh-dev-kit
```

部分侧栏功能（如 Agent 文件树、RPX 配置页）依赖 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar)，推荐同时安装：

```bash
dsh plugin add dsh-better-sidebar
```

装完在 **设置 → DevKit** 里，十七个模块一列排开，按需开关，保存立即生效。

第一次用，建议先只留这三个：**任务目录**（切目录与分支）、**会话归类**（列表按分类摆开）、
**会话转交**（把一条消息交给另一个会话）。其余模块默认就在，不喜欢可以单独关掉；关掉不会删掉
已经保存的分类、归属和配置。

<table>
<tr>
<td width="60%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-modules.png" alt="DevKit 设置">
<p align="center"><sub>装完第一站：设置 → DevKit，一屏看完十七个模块，逐个开关</sub></p>
</td>
</tr>
</table>

要卸掉：

```bash
dsh plugin remove @vuact/dsh-dev-kit
```

### 版本对得上才装得上

插件在 manifest 里声明 `engines.dsh`。宿主版本不在范围内时，DSH 启动就会报不兼容并跳过它，
不会半加载、也不会降级跑。npm 上按 dist-tag 分线：

| dist-tag | 版本线 |
| --- | --- |
| `latest` | 正式版，默认安装这条 |
| `next` | PR 合入前发布的预发布候选 |
| `alpha` | 上一轮预发布 |

`next` 与 `latest` 支持同一批宿主：`next` 是 PR 合入前的预发布候选，`latest` 是正式版。
刚发出去的版本如果装不上，写完整版本号——pnpm 对 24 小时内的新版本有冷静期。

## 十七个模块，各自一个开关

「默认」列是装好之后的状态：只有会话归类、节点网络、默认侧栏、左侧栏、空闲重启这几项是关着的，
其余开箱即用。

| 模块 | 默认 | 做什么 |
| --- | --- | --- |
| **任务目录** | 开 | 三个入口（输入框下方默认开，会话头与会话「更多」菜单可开）切工作目录与分支，并用宿主终端在新目录里打开；侧栏还有一棵按 Agent 足迹聚合的文件树 |
| **会话归类** | 关 | 侧栏加「待处理」「分类」两个视图：分类、人工调整归属，也可以让辅助模型给新活动自动生成标题与归类；「待处理」跨工作区按状态排，每行带状态标记（运行中 / 等待审批/输入 / 已完成未查看 / 待确认） |
| **会话转交** | 开 | 消息底下的一条操作：文案就是这条消息本身，改一改、挑个去处，直接发送或先填成草稿 |
| **节点网络** | 关 | 一台机器跑内嵌加密网关，其它机器贴邀请码加入；节点间优先局域网 / P2P 直连，连不上再走网关中继 |
| **手机端侧栏手势** | 开 | 窄屏左半边向右滑开会话列表、右半边向左滑开侧卡，手势只观察不拦截 |
| **轮次导航** | 开 | 手机上一个「回到这一轮提问」的按钮；桌面宽度下让右侧轮次索引保持可见 |
| **code-server** | 开 | 在应用内或外部打开 code-server，指向当前会话目录 |
| **快捷命令** | 开 | 常用提示词或本地命令放在输入框旁边，一键填入或运行 |
| **仓库引用** | 开 | 输入框旁插入对某个仓库 checkout 的引用，只读工作区，不改会话的工作目录 |
| **会话文档** | 开 | 侧栏只读查看这个会话产出的文档，子代理和侧栏对话共用同一份 |
| **大纲** | 开 | 侧栏列出当前会话的标题，点一下跳过去 |
| **常用模型** | 开 | 模型菜单顶部列出本机最常用的几个，计数从打开这个模块开始算 |
| **默认侧栏** | 关 | 会话第一次出现时展开右侧栏，展开时打开哪个页面也可以指定 |
| **左侧栏** | 关 | 记住你拖出来的侧栏宽度；侧栏接不住时用最小外壳画官方会话列表 |
| **GWM 工作区管理** | 开 | 与 [`gwm`](https://github.com/yinhangfeng/gwm) 集成，按 `host/owner/repo` 找本地 checkout |
| **RPX（只读）** | 开 | 给有 [`rpx`](https://github.com/yinhangfeng/rpx) 配置或登记的目录打标，点开在侧栏里打开 rpx 配置页；只读，不启动 rpx、不改数据 |
| **空闲重启** | 关 | Host 闲置一段时间后自动重启，长跑不占着资源 |

侧栏里的文件树标签页、RPX 配置页等部分侧栏功能依赖 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar)，
推荐与 Dev Kit 一起安装；没装时这些侧栏入口不出现，菜单和其它功能照常可用。

## 任务目录

DSH 默认把「在哪个目录里干活」藏在工作区列表里。任务目录把它搬到输入框下方那一条：换目录、换分支、
用宿主终端打开，都不用离开当前对话；它只记录你已经确认过的 checkout，不会因为切目录重复 clone。

## 会话列表与会话状态

打开 **会话归类** 后，侧栏在原来的 **会话**（按工作区列最近会话）旁边多出 **待处理** 和 **分类** 两个页签。

- **待处理**：跨工作区一条清单，按状态排：等待审批/输入 → 已完成未查看、待确认 → 运行中 → 空闲；置顶只在同一档里前移。工具条按「待处理 / 运行中 / 总数」顺序给三个计数（`6/0/6`，悬停看全称），可搜索、切换排序（待处理优先 / 手动 / 最近更新）、隐藏已归档。
- **分类**：按「工作区 → 分类 → 会话」摆放，拖拽调整归属；也可让辅助模型给新活动自动生成标题与归类，或给分类预设进入提示词与 Agent preset。

每行左侧的状态标记来自宿主，Dev Kit 只读不改写，刷新或换标签页都一样；标题下方的灰字是分类名，不是状态：

| 标记 | 状态 | 含义 |
| --- | --- | --- |
| 旋转指示器 | 运行中 | 正在跑一轮；有子代理在跑时指示器外圈会多出小圆点 |
| 黄点 | 等待审批 / 输入 | 等你审批、审计划或回答问题 |
| 绿实心点 | 已完成未查看 | 一轮已经跑完，还没打开看过 |
| 绿空心环 | 待确认 | 已经看过，但还没点「标记为已完成」 |
| 无标记 | 空闲 | 没有要你处理的事 |

「把…标记为已完成」清掉待处理标记；只打开会话不算（打开会把「已完成未查看」变成「待确认」）。

<table>
<tr>
<td width="80%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-attention.png" alt="待处理会话列表">
<p align="center"><sub>待处理：跨工作区按状态排；实心点是已完成未查看，空心环是待确认</sub></p>
</td>
</tr>
</table>

## 会话转交

一条消息底下有个「转交」按钮。点开只有两件事：文案（就是这条消息，可以改）和去处（新建会话，
或按工作区列出的已有会话，带搜索框）。底部两个动作：直接发送，或先填成草稿。源会话里不留记录。

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-handoff.png" alt="桌面端的转交弹窗">
<p align="center"><sub>桌面：挑一条已有会话，直接发送或先填草稿</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-handoff.png" alt="手机端的转交弹窗">
<p align="center"><sub>手机：同一个弹窗，同样两步</sub></p>
</td>
</tr>
</table>

## 多设备节点网络

网关跑在其中一台机器上，其它机器用一条 `dsh-net://…` 邀请码加入。连上以后，侧栏会列出其它节点上
同一工作区的会话，可以就地看，也可以 Fork 一份到本机接着做。

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-cross-node.png" alt="其它节点上的会话">
<p align="center"><sub>另一台机器上的会话就列在侧栏，需要时 Fork 到本机</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-network.png" alt="节点网络设置">
<p align="center"><sub>网关、邀请码与成员，都在设置里管</sub></p>
</td>
</tr>
</table>

## 手机上

窄屏不是缩小版桌面：侧栏收成抽屉，靠手势拉出来和收回去，会话照旧能读能发。

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-sidebar.png" alt="右滑拉出侧栏">
<p align="center"><sub>右滑拉出侧栏：分类与计数都在抽屉里</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-session.png" alt="手机会话页">
<p align="center"><sub>会话正文与底部输入区</sub></p>
</td>
</tr>
</table>

## 安全与数据

- 节点网络默认关闭。关着的时候不监听端口、不连任何节点；打开后才起网关监听（默认 `0.0.0.0:39871`，
  绑定地址和端口都可改）。
- 每个节点一把 Ed25519 身份密钥，`nodeId` 由公钥推出，不能冒名。首次连接按 TOFU 记住对端公钥，
  公钥变了会直接拦下，直到你手动重新信任。
- 两台机器之间是端到端加密：Ed25519 签名的 X25519 握手、双向 AES-256-GCM。网关只做成员认证和
  转发加密帧，不持有对端会话密钥，看不到明文。
- 成员要拿邀请码做加入证明，并且分 `待批准 / 已授权 / 暂停 / 吊销` 四态，网关主人随时能停。
- Fork 到本机搬的是会话内容；那台机器上的进程和文件不会跟着搬过来。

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
[性能](docs/performance.md)。每个模块的配置项、路由和边界写在
[`packages/development/dsh-dev-kit/docs/modules.md`](packages/development/dsh-dev-kit/docs/modules.md) 里。

## 反馈

用着不对、想要哪个能力、发现兼容问题，都开个 [issue](https://github.com/yinhangfeng/dsh-lab/issues)。
报问题请带上 DSH 版本和 `设置 → DevKit` 里对应的模块开关状态。

## 许可

MIT。结构与 provider 生命周期改编自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），
版权与署名保留在 [LICENSE](LICENSE) 与各包 `THIRD-PARTY-NOTICES.md`。