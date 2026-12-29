# 本地预览实例

开发与验收插件时，建议单独跑一个**隔离的预览 Host**，不要用你日常使用的那个 profile。
隔离实例可以随便重启、装开发版插件、清空数据，而不会碰到真实会话和已登录状态。

`scripts/local-test-instance.mjs` 负责这个实例：用一个独立的 `DSH_HOME` 加独立的 npm 安装，
监听一个独立端口，按需启动/停止。

## 默认值

| 项 | 默认 |
| --- | --- |
| 地址 | `http://127.0.0.1:3090` |
| 端口 | `3090`（拒绝 `3080`，那是日常 profile 的约定端口） |
| profile 名 | `preview` |
| `DSH_HOME` | `~/.dsh-preview` |
| npm 前缀 | `/tmp/dsh-lab-npm-runtime` |
| 日志 | `/tmp/dsh-<profile>-<port>.log` |

全部可用环境变量覆盖：`DSH_TEST_PORT`、`DSH_TEST_HOST`、`DSH_TEST_PUBLIC_URL`、
`DSH_TEST_PROFILE`、`DSH_TEST_HOME`、`DSH_TEST_TLS_CERT`、`DSH_TEST_TLS_KEY`、
`DSH_TEST_VERSION`（`provision` 的默认版本，缺省用 `latest` dist-tag）。
HTTPS 需要同时给出证书与私钥，公开仓不内置任何证书路径。

`start` 与 `upgrade-host` 发现前缀里没有运行时，会先按 `DSH_TEST_VERSION`（缺省 `latest`）
装一份再继续；`provision` 可以把这一步单独跑，幂等。

## 进程归属

实例由 `start` 交给**它自己的用户级 unit**（`dsh-test-<端口>.service`）托管，而不是作为调用方
的直接子进程：普通子进程会继承调用方的 cgroup，从 Agent 会话里启动就会落进那个 Agent 所属的
服务里，产品侧维护重启随后读到的是别人的 unit（还往往需要 root），重启既不生效也不报错。
如果你在这台机器上放了持久 unit 文件（`~/.config/systemd/user/dsh-test-<端口>.service`）并 `enable`，
`start` 直接复用它；否则 `start` 发现同名 unit 已存在就复用它——`systemctl --user start` 起停掉的、`systemd-run` 起
新的；只有没有用户级 systemd 会话时才退回 `detached` 子进程。对应地，`stop` 走
`systemctl --user stop`，`restart` 走 `systemctl --user restart|start`。

## 命令

```sh
pnpm preview:instance status --redacted   # 实例、版本、归属与锁（只读）
pnpm preview:instance busy                # 锁持有者与活动信号（只读）
pnpm preview:instance lock --reason "…"   # 为整个验证流程取锁
pnpm preview:instance provision           # 安装运行时并初始化 profile（缺省 latest）
pnpm preview:instance start               # 启动
pnpm preview:instance stop                # 停止
pnpm preview:instance restart             # 重启
pnpm preview:instance reconcile-presets   # 重建 preset-manager 的 stale 预设源快照
pnpm preview:instance unlock              # 释放锁
```

`status` 默认隐藏启动 token；需要私密 URL 时显式加 `token`。安装开发版插件：

```sh
pnpm run pack                              # 产出 tarball
pnpm preview:instance install ./artifacts/xxx.tgz
```

## 升级 Host 与预设源快照

```sh
pnpm preview:instance upgrade-host <version> [--plugin <tarball>]... [--replace <name>]...
pnpm preview:instance reconcile-presets
```

`upgrade-host` 把独立 npm 安装升到精确版本，失败时回滚运行时与改动过的 profile 依赖。
`--plugin <tarball>` 把本地构建的插件包装进 profile，并自动视同 `--replace`：不再向 registry
查询该插件的升级版本，也不必重复写 `--replace <name>`；`--replace` 只用于不通过 tarball 替换的包。
升级成功后逐条打印 profile 依赖的变化（例如手工装过的 tarball 被本分支构建替换）。

preset-manager 的预设源快照带 engineHash（覆盖插件自身发布的文件）。升级或重装插件后哈希变化，
旧快照会被标成 `stale`（`Retained historical snapshot; synchronize to validate current skill roots
and preset source`），设置页与预设相关 E2E 都要先同步一次才恢复。`upgrade-host` 在 Host 就绪后经
Host 的 `/api` 通道调用 `presetSource/view` 检查状态，遇到这种历史快照就用 `presetSource/sync`
重建并确认回到 `ready`；没装 preset-manager 的 profile 直接跳过。也可单独运行
`reconcile-presets`（先持有租约；仍为 `stale` 或读不到状态时退出码 1）。

## 并行工作时的租约

多个 worktree 共用一个预览实例时，用 `preview-lock` 取租约，避免互相打断：

```sh
pnpm preview:instance lock --reason "验证 dev-kit 侧栏宽度"
```

租约带 TTL 与持有者信息，`busy` 能看到当前持有者；验证结束后 `unlock` 释放。
租约只是协作约定，不阻止你手动 `stop`——但停之前先看 `busy`。

## 端到端验证

```sh
pnpm run e2e:preview              # 对着当前预览实例跑浏览器 E2E
pnpm run e2e:preview -- --headed  # 需要看界面时
```

E2E 通过 `playwright-core` 驱动真实浏览器，失败时会往工作目录写截图。它默认连
`http://127.0.0.1:3090/`，可以用 `DSH_TEST_PUBLIC_URL` 指向别的实例。

跑之前先确认预览实例装的就是工作区这份代码：安装版本可以是工作区 `package.json`
的版本，也可以是 HEAD 上发布标签的版本——发布提交只改 `version` 字段，该标签的
tarball 与工作区是同一份代码。两者都不匹配时该用例记为 NOT RUN，不会静默通过。

退出码：`0` 表示全部通过，或只剩已登记的已知缺口；`1` 表示有失败；`3` 表示存在列表外的
`NOT RUN`。标准预览 fixture 的已知缺口（编号与原因精确匹配）维护在 `scripts/e2e-preview.mjs`
的 `EXPECTED_NOT_RUN`（当前为 D2、D24、D26、D28），这些用例的 `NOT RUN` 不改变退出码，摘要
里计入 expected 并在结果中照常列出；用例 ID 不在列表里、或同一 ID 的 `NOT RUN` 原因变了，
仍按退出码 3 阻塞。需要登记新缺口时同时更新该列表并在 MR 正文说明。

默认运行只读。显式 opt-in 的预设管理写入阶段（`--with-preset-writes`）会通过设置页把预览
profile 的技能源保存为 `https://github.com/yinhangfeng/dsh-lab.git` 的 `e2e/preset-source`
分支并同步，清空旧来源的预设选择（仅当来源需要变更时），导入 fixture 的 `E2E 标准预设` 与
`E2E PTC 预设`，再切换并恢复两行的工具组合变体；对应 P6–P8 三条用例，结果会带
`[preset-writes]` 阶段标记。该阶段只在预览 profile 内写状态，可重复执行；完成后保留 fixture
导入状态，供随后的只读 P1/P2/P4/P5 断言健康状态。只选写入用例时必须显式带开关，例如：

```sh
pnpm run e2e:preview -- --with-preset-writes --only P6,P7,P8
```

fixture 分支按 orphan 分支维护，目录约定与预设/技能清单见该分支的 `README.md`；同步走 HTTPS
访问 GitHub，网络不可达时阶段会以可见错误失败，不会自动回退到其它来源或跳过断言。

显式 opt-in 的 better-sidebar 降级阶段（`--toggle-better-sidebar` 或
`--only-phase without-better-sidebar`）会翻转 profile manifest 并重启实例，因此先取租约：

- 阶段重启走产品自身的 `POST /dev-kit/api/maintenance/restart`（先 `{force:false}`，忙时
  `{force:true}`），并断言新进程把写前计划对账成 `completed`；
- 产品重启路径拒绝该宿主、或 202 之后计划被宿主自己撤成 `abandoned`/`failed`（例如拓扑判成
  需要 root 的 systemd 单元、`systemctl restart` 静默失败）时，回退到 preview helper，并在
  结果里报 `NOT RUN` 说明原因，不冒充产品路径通过；
- 阶段结束后恢复 manifest 并用 helper 重启，清理不依赖被测对象。

降级阶段会跑同一份用例列表：需要 better-sidebar tab registry 且没有降级实现的用例标为
`NOT RUN`，有降级实现的用例使用 `fallback` 分支。

## 安全边界

- **不要**指向日常 profile 或它的端口（默认约定 `3080`）；脚本会拒绝 `3080`。
- 证书与私钥只从你显式提供的路径读取，绝不复制或提交到仓库。
- `status` / `start` 的输出默认脱敏；日志里不要粘私密 launch URL。
- 预览实例的数据在 `DSH_HOME` 下，属于可丢弃状态；不要为了修一个启动错误去清空它，
  先确认没有需要保留的会话。
- 不得未经允许创建新的 profile 或额外实例。

## 排障

| 现象 | 先看什么 |
| --- | --- |
| 端口被占 | `pnpm preview:instance status --redacted` 看归属；确认不是日常 profile |
| 启动后版本不对 | 实例用的是独立 npm 安装，检查它的 `@deepseek-ai/dsh` 版本而不是全局 |
| 装插件后没生效 | 重启实例；插件在 Host 启动时加载 |
| E2E 连不上 | `DSH_TEST_PUBLIC_URL` 与实例实际监听是否一致 |
| 锁一直不释放 | `busy` 看持有者；确认对方进程已退出后再 `unlock` |
