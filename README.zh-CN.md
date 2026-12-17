# dsh-mattermost

[English](./README.md) | **简体中文**


一个原生的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件，把 Mattermost 变成 DSH agent 的任务入口。

`dsh-mattermost` 不是外部桥接进程：它**加载在 DSH Web 进程内部**，驱动一个同进程内的 agent。只要 DSH Web 进程在运行，Mattermost 与 DSH Web GUI 就在同一个进程里操作同一个活跃 agent/session。

```
Mattermost  ──WebSocket──▶  dsh-mattermost  ──▶  DSH Web 进程
                                                      │
                                                      ▼
                                                  活跃 Agent
                                                      ↕
                                                 DSH Session
                                                      ↕
                                                 DSH Web GUI
```

---

## 安全模型（0.3.2）

- **工具 Allowlist（默认拒绝）**：Mattermost agent 只能调用白名单内的工具；未知工具、`bash`/`pwsh`/`write`/`edit`/`plugin_manager`/`subagent`/`workflow`/宿主 `schedule_*`/MCP 资源工具等默认拒绝。
- **网络工具默认关闭**：`web_fetch`/`web_search` 需显式 `agentNetworkEnabled: true`；插件无法做域名/IP/私网/重定向级别的出口控制。
- **路径边界**：`read`/`read_image`/`glob`/`grep`/`present` 仅允许插件 workspace 内的路径；`~`、`..`、符号链接逃逸、workspace 根被替换均拒绝。
- **审批**：审批卡只允许发起人或显式配置的审批人处理。
- **插件策略不是 OS 隔离**：进程、用户、文件系统、网络仍共享宿主权限。
- **已知残余风险**：TOCTOU、硬链接、opt-in 后的网络出口、adoption 窗口。0.3.1 将 agent 工作目录对齐到 workspace、加固根身份检查，并压缩 `/dsh-help`；0.3.2 将 DSH 兼容范围更新为 `>=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0`（已在 DSH 0.2.2-rc.5 与 0.3.0-rc.3 上验证）；仍为 **CONDITIONAL**，不是生产安全认证。

详见英文 README 的 “Security model (0.3.2)” 一节。

### 安全配置项

`agentPolicyEnabled`（总开关）、`agentAllowTools`/`agentAllowExtra`（默认拒绝白名单）、`agentDenyExtra`（额外拒绝）、`agentSandboxMode`（默认 `read-only`）、`agentApprovalPolicy`（默认 `ask`）、`requireAgentPolicy`（安装失败即拒绝）、`agentNetworkEnabled`/`agentNetworkTools`（网络工具默认关闭）、`singleConsumer`/`consumerStaleMs`（单消费者锁）、`inboundInbox`（入站收据）、`allowCrossUserApproval`（跨用户审批，默认关闭）、`cwd`（默认 `<stateDir>/workspace`）。环境变量映射见 `cordis.patch.yml`。

### 可选 Task Service 命令

`/dsh-task` 需要可选的外部 Task Service（`DSH_TASK_URL`、`DSH_TASK_TOKENS`、`DSH_TASK_HUMANS`、`DSH_TASK_ACTION_SECRET`、`DSH_TASK_ACTION_PORT`、`DSH_EXEC_URL`、`DSH_RECOVERY_URL`）；未配置时命令报告不可用；本地回环回调端点（默认 `127.0.0.1:8741`，可用 `DSH_TASK_ACTION_PORT` 覆盖）由 `apply()` 绑定，受进程级 secret 保护，仅在端口不可用时禁用。

### 运行公开测试

```bash
export DSH_INSTALL_ROOT=/path/to/dsh
export DSH_PACKAGES=$DSH_INSTALL_ROOT/node_modules/@deepseek-ai
bash tests/r6/run.sh .
```

`ws` 由上面的 DSH 安装提供，或单独安装。

---

## 功能特性

- **Mattermost WebSocket 入站** —— 不轮询，插件自己持有连接。
- **同进程 agent** —— agent 在 DSH Web 进程内创建，不另起子进程。
- **与 GUI 共享活跃会话** —— 进程运行期间，Mattermost 与 DSH Web GUI 解析到同一个 agent 对象。
- **每线程独立会话** —— 每个 Mattermost 线程拥有自己隔离的对话。
- **`/task` 命令** —— 显式开启一个独立任务会话。
- **排队而非隐式打断** —— 发给忙碌会话的消息会作为后续消息排队。
- **显式转向** —— `/steer` 是改变已在运行之任务方向的唯一方式。
- **不绑定请求生命周期** —— 回复不依附于入站 WebSocket 帧或某个打开的 HTTP 请求。
- **重连恢复** —— WebSocket 重连 + REST 回补 + 去重。
- **投递韧性** —— 临时发送失败会重试；线程根不可用时可回退为频道消息。
- **空闲 agent 回收** —— 闲置一段时间后释放运行时 agent，同时保留持久化会话。
- **默认拒绝的授权模型** —— 用户与频道白名单。
- **机器人环路防护** —— 每频道预算限制机器人之间的往复。
- **审批桥（Approval Bridge）** —— DSH 原生的一次性审批请求会以 Mattermost 卡片发出，通过原生 `approval/request` 瀑布由表情回应或回复命令决定。失败即拒绝：没有卡片、没有决定，就没有授权。
- **会话导航（Session Navigator）** —— `/sessions`、`/session`、`/switch` 列出并切换当前对话自己的会话；不会触碰其它线程、其它用户或其它 Bot。
- **多 Bot** —— 一个插件实例可驱动多个 Mattermost 机器人账号，各自拥有独立 token、WebSocket、状态文件、授权集合与会话命名空间。

---

## 架构

本插件是一个 Cordis 插件，导出 `name`、`inject`、`Config` 与 `apply(ctx, config)`。

它依赖 DSH 的 `agents` 与 `agentDefaultModel` 服务；若存在，还会读取 `credentials`、`agentPresets`、`sessionQuery` 与 `permissionPresets`。

```
Mattermost Server
      │  WebSocket（Bearer header 认证，应用层 ping）
      ▼
  mattermost.js ── 入站 post ──▶ index.js（准入 + 命令）
                                        │
                                        ▼
                                   mapping.js   chatKey → sessionId
                                        │
                                        ▼
                                   agents.js    复用活跃 agent
                                        │        sessionQuery.observeSession
                                        │        resume / create
                                        ▼
                                  DSH Session / 事件总线
                                        │
                        ┌───────────────┴────────────────┐
                        ▼                                ▼
                  outbound.js                      DSH Web GUI
              （session/event → REST 发送）    （同进程、同 agent）
```

### 为什么不做外部桥接？

|                              | `dsh-mattermost`                      | 外部桥接                            |
| ---------------------------- | ------------------------------------- | ----------------------------------- |
| 运行位置                     | DSH Web 进程内部                      | 独立进程                            |
| 活跃 agent                   | 与 DSH Web GUI 共享                   | 相互独立                            |
| GUI 与 Mattermost 同会话     | 进程运行期间可以                      | 天然做不到                          |
| 长任务与请求生命周期         | 不绑定 Mattermost 请求                | 取决于桥接实现                      |
| 会话归属                     | 同进程                                | 跨进程                              |
| Mattermost WebSocket         | 由插件持有                            | 由桥接进程持有                      |

两种设计都成立。选择这一种，是因为同进程 agent 消除了跨进程会话争用与进程生命周期限制；代价是与 DSH Web 共享同一个故障域。

---

## 会话模型

所有 session id 只在一处派生（`mapping.js`），来源是一个**会话键（chat key）**：

| 来源                            | 会话键                    |
| ------------------------------- | ------------------------- |
| 私聊（DM）                      | `dm:<channel_id>`         |
| 频道根消息                      | `ch:<channel_id>`         |
| 线程内回复                      | `th:<root_post_id>`       |
| 在频道根执行的 `/task`          | `th:<command_post_id>`    |

session id 是会话键的确定性函数，因此映射无需查表即可跨重启保持。磁盘上另有一份持久映射，用于记录会话元数据与 `/new` 的代次（generation）。

### 频道

频道根消息共享同一个会话，形成连续对话：

```
#channel
└── 根消息 ─────────────────────▶ 会话 A
```

### 线程

每个线程都是独立会话：

```
#channel
├── 根消息 ─────────────────────▶ 会话 A
├── 线程 1 ─────────────────────▶ 会话 B
└── 线程 2 ─────────────────────▶ 会话 C
```

在线程内回复始终使用该线程的会话，不同线程之间永不共享。

### `/task`

`/task <提示词>` 会开启一个**新**会话，适合长时间或相互独立的工作：

```
/task 分析当前项目
```

### `/new`

`/new` 提升当前会话键的代次，开启一段全新对话，同时把此前的会话保留在磁盘上。

---

## 并发

不同会话可并发运行。插件本身没有应用层并发上限，实际限制来自机器与模型提供方。

```
会话 A ───── 运行中
会话 B ───── 运行中
会话 C ───── 运行中
```

同一会话内，消息不会互相打断：

```
消息 1 ──▶ 运行中
消息 2 ──▶ followup() ──▶ 排队
```

**发给忙碌会话的消息会作为后续消息排队**，不会被合并进正在运行的任务。

`/steer <文本>` 是显式、需主动开启的转向机制，用于改变已在运行的任务方向。系统不会自动转向。

`/stop` 请求取消当前回合。

---

## 长任务

插件不使用入站 WebSocket 帧或打开的 HTTP 请求来维持任务存活。回复来自持久化会话的事件总线，因此任务可以运行得远比任何请求超时更久。

运行时的归属者仍然是 DSH Web 进程：

```
发送消息 ──▶ agent 运行 ──▶（可能持续很久）──▶ 回复
```

插件不施加固定的单任务超时。

但活跃 agent 是**进程本地**的：重启 DSH Web 进程会终止当前正在进行的回合。会话状态本身是持久化的 —— 对话已落盘、可恢复 —— 但 agent 对象无法跨越重启。

> 会话状态持久化；活跃 agent 是进程本地的，重启后可能需要重新恢复。

---

## 恢复

重连期间，适配器会尽力同时减少消息丢失与重复投递：

- **重连** —— 指数退避自动重连。
- **REST 回补** —— 重连后按上次已见时间戳拉取更新的帖子。
- **去重** —— 有界的已处理 post id 集合，避免同一条帖子被处理两次（例如实时一次、回补一次）。
- **投递重试** —— 临时发送失败按退避重试。
- **线程根回退** —— 若无法回复进线程（例如线程根已不存在），则改为发到频道，而不是丢弃。

这些机制降低丢失与重复，但**不构成正式的恰好一次（exactly-once）保证**。

---

## 空闲回收

活跃 agent 在其存在期间会占用运行时资源，因此插件区分两件事：

```
持久化会话   ≠   活跃 agent 对象
```

闲置超过 `idleAgentTtlMs` 后，清扫器会释放运行时 agent：

```
活跃 agent ──闲置超过 TTL──▶ 释放运行时
                                  │
持久化会话仍保留 ◀─────────────────┘
                                  │
将来消息 ──▶ sessionQuery.observeSession ──▶ resume
```

agent 在运行中、正在创建中、或近期有活动时**永远不会**被回收。清扫按 `idleSweepIntervalMs` 周期执行。

---

## 安全

授权采用**默认拒绝**。

- `allowedUsers` —— 允许使用机器人的 Mattermost 用户 id。
- `allowAll` —— 设为 `true` 接受所有人（仅限开发）。
- `channels` —— 可选频道白名单。为空表示机器人所在的所有频道。
- `freeResponseChannels` —— 无需 `@提及` 即可响应的频道。

当 `allowAll: false` 且 `allowedUsers` 为空时，**任何人都不会被接受**。

**未授权用户会在会话/agent/工作区创建之前被拒绝**：未授权的帖子不会生成会话、不会创建 agent、也不会产生回复，只会记录一条告警：

```
unauthorized inbound userId=<id> channelId=<id> reason=unauthorized
```

机器人也永远不会响应用自己的帖子。

### 报告安全问题

请优先使用本仓库的 GitHub 私密漏洞报告；若未启用，请通过仓库现有的维护者渠道联系。本仓库不公开安全邮箱。

### 机器人环路防护

两个会互相自动回复的机器人可能无限往复：

```
机器人 ──▶ 插件 ──▶ 回复 ──▶ 另一个机器人 ──▶ 插件 ──▶ ...
```

适配器用每频道预算加以限制：

- `allowBotMentions` —— 是否允许机器人发布的帖子触发。
- `botChainMax` —— 每频道允许的连续机器人触发次数。
- `botChainWindowMs` —— 静默一段时间后预算重置。

机器人帖子必须显式指向本机器人（`@提及` 或私聊）才会触发；无关的机器人闲聊会被忽略。频道内任何人类消息也会重置该频道的预算。

### 凭据

切勿把 Mattermost 凭据提交到仓库。请通过 DSH 凭据库或环境变量提供 token，详见[配置](#配置)。

---

## 安装

本仓库是**在 DSH 内以源码安装的插件**，不是独立 Node 应用。它需要：

- **DSH 0.2.2-rc.5 或 0.3.0-rc.3**（声明范围 `>=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0`）：宿主提供声明为 `peerDependencies` 的六个 `@deepseek-ai/dsh-*` 运行时包。
- **Node.js `^24.22.3 || >=26.13.1`**（DSH 0.3.0 要求；生产使用 Node 24.24.0）与 **pnpm**（已验证的工具链）。
- 一个由插件自行安装的依赖：`@deepseek-ai/schemastery`（`~3.18.5`）。

插件不会自行安装六个 DSH 运行时 peer 包，DSH 会从自身安装中解析它们。`pnpm-workspace.yaml` 设置 `autoInstallPeers: false`，避免本地安装生成第二份可能不兼容的副本。不要把这些 peer 包加入 profile。

1. 克隆并安装插件自有依赖：

   ```bash
   git clone https://github.com/WillFunniers/dsh-mattermost.git
   cd dsh-mattermost
   pnpm install --prod --ignore-scripts
   ```

   这一步只安装 `@deepseek-ai/schemastery`。请在链接 checkout 之前运行：`dsh plugin add` 记录的是 `link:` 依赖，不会安装链接目标的依赖。

2. 安装到 DSH profile。对于全新的 `DSH_HOME`，最简单的是使用内置 `web` profile：

   ```bash
   dsh plugin --profile web add /path/to/dsh-mattermost
   ```

   另一个 profile 就替换 `web`。新初始化且要启动 Web UI 的 profile，`dsh.profile.bundles` 必须包含 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`。

   手动替代（开发）：

   ```bash
   dsh plugin --profile web list   # 初始化 profile
   mkdir -p "$DSH_HOME/profiles/web/node_modules"
   ln -s /path/to/dsh-mattermost "$DSH_HOME/profiles/web/node_modules/dsh-mattermost"
   # 在 profiles/web/package.json 的 dsh.profile.bundles 中追加 "dsh-mattermost"
   ```

3. 插件自带的 `cordis.patch.yml` 会插入自己的 loader 行。若要写入 profile 专属配置，从 profile 的 `cordis.patch.yml` 覆盖其 `config`（见下）。

4. 重启 DSH Web，使 profile 被重新读取。

5. 验证激活：

   ```bash
   tail -n 20 "$DSH_HOME/mattermost/plugin.log"
   dsh --profile web --dump-config | grep -A2 'dsh-mattermost'
   ```

   应看到 `apply() entered`、`web approval routing enabled=no`，且没有 `failed to import` / `ERR_MODULE_NOT_FOUND`。若凭据缺失，插件会等待并说明原因，而不会拖垮 DSH。

### 安装排错

- `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`：第 1 步未执行或失败。在 checkout 中运行 `pnpm install --prod --ignore-scripts`。
- `Cannot find package '@deepseek-ai/dsh-*'`：DSH 宿主不在支持范围（0.2.2-rc.5 线或 0.3.0-rc.3 线），或没有提供声明的 peer 包。安装匹配的 DSH 版本。
- `--dump-config` 中没有插件行：它不在 `dsh.profile.bundles` 中；追加它。
- 其它模块的 `failed to import`：运行干净安装冒烟测试并附上完整日志。

### DSH 兼容性

`engines.dsh` 声明 `>=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0`，六个 `@deepseek-ai/dsh-*` peer 范围与之一致。插件已在 DSH **0.2.2-rc.5**（上一生产版本/回滚基线）与 **0.3.0-rc.3**（当前生产版本）上验证：加载、策略安装、Mattermost WebSocket 连接与离线测试套件均通过。DSH 的兼容性检查会把预发布版本计入匹配；存在 `engines.dsh` 时由它单独决定，peer 范围只影响包管理器。0.2.2 正式版及 0.2.2-rc.5 之后的 0.2.2 预发布、0.3.0 正式版及 0.3.0-rc.3 之后的 0.3.0 预发布在范围内但未单独测试；0.2.2-rc.5 以下、0.2.3+、0.3.0-rc.3 之前的预发布、0.3.1+ 与 0.4.0+ 会被拒绝。DSH 升级前后运行 `bash tests/r6/run.sh`（含兼容性检查）。

### 干净安装冒烟测试

`tests/feature/clean-install-smoke.sh` 会新建临时 `DSH_HOME`，按上面的命令安装 checkout、启动 DSH，并断言插件行已激活且 Web Approval 关闭。它需要 `dsh`、`pnpm` 和 registry 访问；不会读取生产配置或凭据。

已知限制：真实 Mattermost E2E 与 scheduler 套件需要隔离 Mattermost 实例；冒烟测试不会连接。

---

## 配置

以下字段均来自插件的 `Config` schema，全部可选且有默认值。

| 键 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `baseUrl` | string | `''` | Mattermost 服务器基础 URL。 |
| `tokenRef` | string | `'MATTERMOST_TOKEN'` | 要解析的凭据引用名。 |
| `token` | string（secret） | `''` | 内联 token。请优先使用凭据库。 |
| `cwd` | string | `''` | 本插件创建的 agent 的工作目录。 |
| `channels` | string[] | `[]` | 频道白名单。为空表示机器人所在的所有频道。 |
| `freeResponseChannels` | string[] | `[]` | 无需 `@提及` 即响应的频道。生产环境请保持为空。 |
| `requireMention` | boolean | `true` | 频道内是否必须 `@提及`。 |
| `allowedUsers` | string[] | `[]` | 已授权的 Mattermost 用户 id。 |
| `allowAll` | boolean | `false` | 接受所有用户。仅限开发。 |
| `allowBotMentions` | boolean | `true` | 是否允许机器人发布的帖子触发。 |
| `botChainMax` | number | `5` | 每频道允许的连续机器人触发次数。 |
| `botChainWindowMs` | number | `120000` | 机器人预算重置的静默期。 |
| `idleAgentTtlMs` | number | `1800000` | 释放活跃 agent 前的闲置时长。 |
| `idleSweepIntervalMs` | number | `60000` | 空闲清扫的执行间隔。 |
| `stateDir` | string | `''` | 状态目录。为空表示 `$DSH_HOME/mattermost`。 |
| `backfill` | boolean | `true` | 重连后是否回补错过的帖子。 |
| `maxReplyChars` | number | `12000` | 单条出站消息的最大字符数，超出则拆分。 |
| `approvalEnabled` | boolean | `true` | 是否从 Mattermost 回应原生审批请求。设为 `false` 时所有请求都会交给下一个 answerer（Web 界面），与本功能存在之前完全一致。它不会覆盖 DSH 自身的策略。 |
| `approvalTimeoutMs` | number | `300000` | 审批卡片的最长有效时间。无人处理的卡片解析为 `unavailable`，即操作被拒绝。 |
| `webApproval` | object | 全部关闭 | DSH **Web** 会话发起的审批请求「通知到哪里」。`approvers` 为空即关闭；可裁决卡片仅限一对一私聊。 |
| `approvalCardArguments` | string | `off` | `off` 时 **Web 来源**卡片不展示工具参数；`masked` 时掩码展示。Mattermost 来源不受影响。 |
| `navigatorLimit` | number | `8` | `/sessions` 显示的当前对话会话数量上限。 |
| `bots` | object[] | `[]` | 额外的 Bot 账号。为空表示上面的扁平字段描述的就是唯一的 Bot，见[多 Bot](#多-bot)。 |
| `debug` | boolean | `false` | 输出更详细的适配器日志。 |

### 示例

写入 DSH profile 的 `cordis.patch.yml`，会整体替换插件行的配置：

```yaml
- id: mattermost
  name: dsh-mattermost
  config:
    baseUrl: "<YOUR_MATTERMOST_URL>"
    tokenRef: MATTERMOST_TOKEN
    cwd: "/path/to/your/workspace"

    channels:
      - "<YOUR_CHANNEL_ID>"
    freeResponseChannels: []
    requireMention: true

    allowedUsers:
      - "<YOUR_USER_ID>"
    allowAll: false

    allowBotMentions: true
    botChainMax: 5
    botChainWindowMs: 120000

    idleAgentTtlMs: 1800000
    idleSweepIntervalMs: 60000

    backfill: true
    maxReplyChars: 12000
    debug: false
```

随附的 `cordis.patch.yml` 还会从若干 `MATTERMOST_*` 环境变量读取配置，便于容器或服务化部署。

### 凭据

token 解析顺序：

1. 插件配置中的内联 `token`（若已设置）；
2. DSH 凭据库，经 `ctx.credentials.resolve(credentialRef(tokenRef))`；
3. 由 `tokenRef` 命名的环境变量（例如 `MATTERMOST_TOKEN`）。

推荐使用 DSH 凭据库：密钥不进入配置文件，轮换无需改配置即可生效。

> 切勿把 Mattermost 凭据提交到仓库。

凭据提供方在启动期间异步加载存储，因此适配器会等待（最多 60 秒）凭据解析，超时后保持待机。

---

## 使用

### 普通消息

在允许的频道中 `@提及` 机器人，或直接给它发私聊：

```
@dsh 你好
```

```
@dsh 分析这个文件
```

同一频道内的消息共享一段连续会话。

### 线程

在线程内回复，即在隔离会话中工作：

```
根消息
└── @dsh 分析这个模块     ← 它自己的会话
```

为不相关的工作另开线程；两者永不共享上下文。

### `/task`

开启一个独立任务会话：

```
/task 分析当前项目
```

该任务拥有自己的会话，与所在频道的对话相互分离。

### `/steer`

改变当前正在运行任务的方向：

```
/steer 聚焦到认证失败的问题上
```

不使用 `/steer` 时，发给忙碌会话的新消息只会排队，而不会被注入。

### `/stop`

请求取消当前回合：

```
/stop
```

### `/new`

为当前会话开启一段全新对话：

```
/new
```

### Web 来源审批通知（只允许一对一私聊）

DSH **Web** 会话发起的审批请求，主入口始终是浏览器弹窗。插件可以在 Mattermost 里额外提示，但只有一条规则：

> **可裁决的卡片只能发到「经验证的一对一私聊」，且该私聊的唯一对方就是唯一配置的审批人。**

```yaml
webApproval:
  channel: ''        # P1  固定会话（频道 id、ch: 或 dm: 键）
  binding: {}        # P2  { botId: chatKey } 显式指定会话
  auto: false        # P3  单用户推断
  ttlMs: 86400000    # 24h —— 会话最多可以「旧」到什么程度
  approvers: []      # 唯一允许裁决 Web 来源请求的用户

approvalCardArguments: 'off'   # 'off'（默认）或 'masked'，只影响 Web 来源卡片
```

顺序固定：固定会话 → 每 Bot 显式绑定 → 推断 → 不发。显式目标失效时**直接停**，不会退回到猜测，也不会广播或自动创建私聊。

「是不是一对一」由 Mattermost 的**频道类型 + 成员表**判定，**不看 `dm:` 前缀**：群聊私信是 `type: G`，DM 也可能被拉进第三个人。判定结果：

| 目标 | 结果 |
| --- | --- |
| 验证过的一对一 DM，对方 = 审批人 | **可裁决卡片**（✅ / ❌ / `/approve <id>`） |
| 频道、群聊 DM、线程 | **只有提醒**——不含请求编号、工具名、参数，没有任何裁决入口 |
| 多个 approvers、对方 ≠ 审批人、成员不可读 | **什么都不发** |

卡片投递失败**不会**决定这次请求：浏览器弹窗照常可用，无人处理时记录自然超时。若浏览器先裁决，卡片会被改写为「已失效」。

`approvers` 必须是 `allowedUsers` 的子集；越界配置在启动时被拒绝，功能保持关闭。**通知目标不是授权**：卡片落在某个会话里，不代表该会话成员有裁决权。

**Mattermost 来源的卡片完全不受影响**：参数掩码展示、风险说明、频道/线程位置全部保持原样。

裁决被拒绝时返回以下错误码之一，均不会自动重试：

| 错误码 | 含义 |
| --- | --- |
| `unknown` | 没有这个请求（伪造的 id，或本进程从未见过）。 |
| `settled` | 已被裁决过——先到者生效。 |
| `expired` | 已过截止时间，请求以 `unavailable` 关闭。 |
| `forbidden` | Bot 不匹配，或该 Web 来源卡片并非一对一私聊。 |
| `not-allowed` | 未获得该 Bot 的授权，或不是该 Web 请求唯一配置的审批人。 |
| `wrong-channel` | 裁决来自卡片所在会话之外的地方。 |
| `not-posted` | 该请求从未成功投递过卡片（例如 Web 通知投递失败）。 |

待审批记录只存在于当前进程。插件重启后它们即消失：Mattermost 里仍然可见的旧卡片会变成**孤儿卡片**——任何表情回应或命令都无法再裁决它们，也不会与新的请求发生混淆。

---

## 多 Bot

一个插件实例可以驱动多个 Mattermost 机器人账号。每个 Bot 拥有独立的 token 引用、WebSocket 连接、重连循环、去重/回补状态文件、授权集合、频道白名单与会话键命名空间。

```yaml
- id: mattermost
  name: dsh-mattermost
  config:
    cwd: /srv/workspace
    # 扁平字段是每个 Bot 继承的默认值。
    allowedUsers: ['<user-id>']
    bots:
      - id: dsh              # 第一个 Bot：沿用历史键名与 state.json
        tokenRef: MATTERMOST_TOKEN
        channels: ['<channel-id>']
        freeResponseChannels: ['<channel-id>']
      - id: dsh-ops
        tokenRef: MATTERMOST_TOKEN_OPS
        channels: ['<ops-channel-id>']
        allowedUsers: ['<ops-user-id>']
```

未填写的字段继承扁平配置。Bot id 仅允许 `[A-Za-z0-9._-]` 且必须唯一；格式错误或重复的 id 会在加载时直接失败，而不是把两个 Bot 静默合并进同一个命名空间。

### 隔离边界

| 层面 | 是否隔离 | 方式 |
| --- | --- | --- |
| 凭据 | 是 | 每个 Bot 一个 token 引用。 |
| 传输 | 是 | 每个 Bot 一条 WebSocket、一套重连与去重/回补游标；断开其中一个不会连带重连其它。 |
| 会话映射 | 是 | 持久键为 `b<botId>:<chatKey>`，且 bot id 参与 sessionId 的哈希输入，因此同一频道或同一线程下的两个 Bot 绝不会共用会话。 |
| 授权 | 是 | 每个 Bot 有各自的 `allowedUsers` / `allowAll` / 频道白名单。 |
| 审批 | 是 | 请求会记录拥有该会话的 Bot；来自其它 Bot 的决定会被拒绝。 |
| 投递 | 是 | 回复经由拥有该会话的 Bot 发出。 |
| Agent 运行时 | **否** | 所有 Bot 的 agent 运行在同一个 DSH 进程内，共享相同的工具权限、工作目录与文件系统访问。 |

**这是路由与数据隔离，不是安全沙箱。** 多 Bot 不会为各自的用户提供独立的工具权限或独立的文件系统。请勿把多 Bot 部署描述成安全隔离。

### 升级现有的单 Bot 部署

无需任何操作。第一个配置的 Bot 拥有多 Bot 之前的历史命名空间：存放在裸 `<chatKey>` 下的映射仍会被读取，并在首次使用时被**镜像**（不移动、不删除）到 `b<botId>:<chatKey>`，sessionId、代次与历史原样保留。新对话写入新命名空间。

---

## 与 GUI 的集成

插件运行在 DSH Web 进程内部，因此 Mattermost 对话与 DSH Web GUI **可以**操作同一个 DSH 持久化会话 —— 前提是它们指向同一个 session id。

```
Mattermost ──► 会话 mm-…  ◄── DSH Web GUI（打开到同一个会话）
```

这**不代表**两件事：

* **它们不会自动成为同一个会话。** GUI 会话就是你在此 GUI 中打开的那个会话。在**另一个**会话上打开 GUI，得到的是两段独立对话；只有 `sessionId` 相同才会共享。特别地，`mm-…` 会话通常位于侧边栏的 **Ungrouped** 下，而不在工作区分组中。
* **共享的是活跃 agent，而它是进程本地的。** 当该会话存在活跃 agent 时，两个界面触达的是**同一个** agent 对象。一旦 agent 被空闲回收（或进程重启），会话仍然存在 —— 连同完整历史 —— 但共享的活跃对象已消失，直到有东西将其恢复。

因此：

| 条件 | 结果 |
|---|---|
| 相同 session id，存在活跃 agent | Mattermost 与 GUI 驱动同一个共享活跃 agent |
| 相同 session id，无活跃 agent | 同一个持久化会话；任一界面下条消息都会将其恢复 |
| 不同 session id | 两段无关对话，即使在同进程内 |

你可以从 Mattermost 发起任务，在 GUI 中打开同一会话观察并阅读历史，从 GUI 继续，再回到 Mattermost —— 全程针对同一个持久化会话。

> 这要求 Mattermost 插件与 DSH Web 运行在同一个 DSH Web 进程内。

---

## 延迟任务（定时任务）

延迟任务不能依赖活跃 agent。在 agent 内部 `sleep 3600` 恰恰依赖了它：agent 被空闲回收时，其作用域被销毁，后台进程一并被回收，任务于是静默消失。

因此延迟任务**独立于活跃 agent 生命周期持久化**：

```
agent 调用 schedule_job
        │
        ▼
持久化任务  ──►  可跨空闲回收、重启、WebSocket 断开、重启主机
        │
        ▼
到期  ──►  恢复会话  ──►  agent.followup()  ──►  Mattermost
```

* **存储** —— `ctx.storageDomain`（`dsh-storage-json`）：原子、fsync、zod 校验，每个任务一个文档。
* **生命周期** —— 任务可跨越任意次 agent 回收与进程重启。04:00 的 `dsh-web` 重启（若配置）不会丢失待办任务。
* **重复保护** —— 任务以租约方式原子认领；只有在指令已持久写入会话收件箱后才记录完成，且 followup 消息携带确定性 id，使收件箱拒绝重复投递。投递语义为**至少一次**，并有一个已文档化的、亚毫秒级重复窗口。
* **追赶** —— 主机停机期间到期的任务会在启动时补跑，并以有界批次排空，避免长时间中断造成惊群。
* **取消** —— `cancel_job`；**列举** —— `list_jobs`。
* **作用域** —— 任务被围栏在创建它的会话内，且只有与 Mattermost 映射的会话才能调度可投递的工作。

### 工具

| 工具 | 用途 |
|---|---|
| `schedule_job` | 调度一个 `reminder` 或 `agent_followup`（`after_seconds` 或 `at`） |
| `list_jobs` | 列出本对话的任务 |
| `cancel_job` | 取消一个待办任务 |

### 限制

* 任务 `completed` 的含义是**指令已持久投递到会话**，而不是 agent 的工作已完成；回复通过正常对话路径到达。
* 不是 cron：不支持周期任务，也不支持 cron 语法。
* 投递为至少一次 —— 见上文重复窗口。
* 任务在主机上执行；主机完全断电期间不会运行任何东西，直到恢复。

---

## 故障可观测性

插件不假装知道自己不知道的事。检测到故障时会**持久化**记录；需要人工介入时，插件会在 Mattermost 里说出来。

### 检测到什么，以及它的含义

| 检测情形 | 含义 | 自动动作 |
|---|---|---|
| 任务到期但从未投递 | 什么都没发出 | **重新排队** —— 安全 |
| 任务在重启期间尚未到期 | 尚未尝试任何投递 | 保持已调度 |
| 进程在**尝试投递之后**停止 | **执行结果未知** | 标记为 `unknown`，**永不重放**，并通知 |
| 进程停止时仍有回合在运行 | 工作被切断 | 通知，并与投递进该回合的任务关联 |
| 任务文档损坏 / schema 不兼容 | 该记录已被隔离 | 其他任务不受影响；通知 |
| 通知发送失败 | 通知仍然欠着 | 重试直到 Mattermost 接受 |

关键区别：只有当**存在投递曾被执行过的证据**时，任务才会被标记为 `unknown`。若插件能证明什么都没发，就重新排队；若无法证明，就询问而不是猜测。

### 投递语义（如实陈述）

`completed` 表示**指令已持久交给会话收件箱** —— 不代表 agent 完成了工作。存在一个残余窗口：进程在"已投递"与"已记录完成"之间死亡；该窗口会被**检测到**并报告为 `unknown`，但其执行结果从插件内部确实无从得知。**本插件不宣称恰好一次（exactly-once）。**

### 故障事件

故障存放在独立域（`mattermost_faults`）中，与任务分离，因此故障记录绝不会让任务变得不可读。每个事件携带：

* **稳定、确定性的 id** —— 重跑恢复不会产生重复；
* 插件真正能断言的内容（`unknown` / `interrupted` / `isolated` / `informational`）；
* 最后一次**已确认**的状态、相关会话与任务；
* 是否需要人工介入；
* 通知状态（`pending` / `sent` / `failed`），以及 Mattermost 是否接受。

通知携带事件 id，因此同一事件不会被播报两次；只有成功响应才会记录 `sent`。

### 它做不到什么

* **无法报告一个完全死掉的进程。** 插件运行在 `dsh web` 内部；该进程死亡时插件无法发出任何东西。要检测这种情况需要 systemd/journal 级别监控，超出本插件范围。
* **永不自动重放结果未知的任务。** 该决定留给你。
* **不伪造结果。** `unknown` 是一等公民结局。

---

## MCP 集成

本插件覆盖**入站**路径：Mattermost 消息到达 DSH agent，以及 agent 的回复发回。

它刻意不暴露面向 agent 的工具。若希望 agent 按需操作 Mattermost —— 读历史、搜索、加表情、向任意频道发送 —— 请搭配一个封装 Mattermost REST API 的 MCP 服务器。

两层是互补的：

| 层 | 方向 | 性质 |
| --- | --- | --- |
| `dsh-mattermost`（本插件） | Mattermost → DSH，以及回复返回 | 事件驱动运行时 |
| Mattermost MCP 服务器 | DSH agent → Mattermost | 按需工具 |

---

## 已知限制

当前已知限制：

- **仅文本。** 入站附件、图片与文件不会被处理。
- **无表情回应与交互组件。** 适配器既不加也不发。
- **无流式编辑。** 回复以消息形式投递，没有渐进式消息编辑。
- **无 WebSocket 序列重放。** 恢复采用重连后的 REST 回补，而不是重放缓冲事件。
- **活跃 agent 是进程本地的。** 重启 DSH Web 进程会终止当前进行中的回合。持久化会话状态仍可恢复，但 agent 对象不行。
- **共享故障域。** 插件运行在 DSH Web 内部，插件路径上的未处理失败即该进程的失败。所有异步路径都有防护，但这种耦合是设计本身带来的。
- **无应用层并发上限。** 并发受主机与模型提供方约束。
- **仅频道级授权。** 没有按用户的速率限制。

---

## 开发

插件是纯 ESM JavaScript：没有构建步骤、没有打包器。它有一个自行安装的依赖（`@deepseek-ai/schemastery`）和六个由 DSH 宿主提供的 `@deepseek-ai/dsh-*` peer 包；`node_modules` 不提交到仓库。

`package.json` 声明了 `dsh.bundle.patch` 条目，这才使该包可作为 DSH bundle 加载：

```json
{
  "type": "module",
  "main": "index.js",
  "dependencies": { "@deepseek-ai/schemastery": "~3.18.5" },
  "peerDependencies": {
    "@deepseek-ai/dsh-agent": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0",
    "@deepseek-ai/dsh-llm": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0",
    "@deepseek-ai/dsh-storage-domain": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0",
    "@deepseek-ai/dsh-tools": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0",
    "@deepseek-ai/dsh-credentials": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0",
    "@deepseek-ai/dsh-scope": ">=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0"
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

仓库内没有 lint 或 build 脚本。`tests/scheduler/` 存放一套独立的验收套件（自带 README），针对隔离的测试 harness 运行，不属于插件运行时。

### 部署检查脚本

`deploy/preflight.sh` 与 `deploy/verify.sh` 是生产发布用的**只读**检查脚本。`preflight.sh` 检查配置、凭据引用、Bot 身份、待决审批（对白名单频道做完整分页扫描）、Git 基线与提交链、可选 bundle 以及服务状态；`verify.sh` 检查部署后的提交、工作区、配置哈希、服务稳定性、日志、身份与待决审批。两者都输出 `PASS`/`FAIL`/`UNKNOWN`，非 `PASS` 时以非零码退出；它们不会 merge、reset、重启服务或发送 Mattermost 消息——这些动作始终需要人工单独授权。

`tests/deploy/run-tests.sh` 使用本地 mock Mattermost 与临时 Git 仓库运行隔离测试。路径与 profile 可通过 `AB_REPO`、`AB_CFG`、`AB_CRED`、`AB_LOG` 覆盖。

### 目录结构

```
index.js       插件入口：配置、准入、命令、生命周期
bots.js        Bot 集合解析：扁平配置与 bots[] 是同一个模型
mapping.js     会话键派生与持久化 chat → session 映射
agents.js      同进程 agent 解析、恢复/创建、空闲回收
mattermost.js  Mattermost 传输：WebSocket 入站、REST 出站
outbound.js    session/event → 适配器投递
approvals.js   审批桥：卡片、状态机、幂等、审计
navigator.js   会话导航：选择、渲染、切换守卫
redact.js      展示期敏感值遮蔽与截断
markdown.js    回复拆分
cordis.patch.yml  bundle 补丁：loader 行及其默认配置
docs/          设计与实现报告（索引：docs/README.md）
tests/         验收套件：feature/、scheduler/、deploy/（索引：tests/README.md）
deploy/        生产发布用的只读 preflight / verify 检查
```

### 贡献约定

- session id 的派生只放在 `mapping.js`，其他任何地方都不应构造 session id。
- 授权检查要始终位于任何可能创建状态的逻辑之前。
- 优先排队，而非隐式打断；`/steer` 是显式路径。
- 若新增配置字段，请同步更新此处文档。

---

## 生产注意事项

- 使用**专用的 Mattermost 机器人账号**。
- 保持 `allowAll: false`，并显式列出 `allowedUsers`。
- 显式列出 `channels`，不要留空。
- 除非确实想要无提及回复，否则保持 `freeResponseChannels` 为空。
- 保持 `debug: false`。
- 凭据存放在仓库之外。
- 只在 DSH Web 进程内运行该机器人。

> **切勿让旧的外部桥接与 `dsh-mattermost` 同时对同一个 Mattermost 机器人运行。**

一个机器人账号上的两个消费者意味着重复的事件消费、重复的回复、重复的任务执行，以及冲突的会话归属。请先停掉旧桥接，确认其进程与 WebSocket 连接都已消失，再启用本插件。

当前基线已在长任务、并发会话、重连恢复、授权检查、线程隔离、GUI/会话共享以及空闲 agent 生命周期等场景下验证。详细验证记录单独保存，不属于本仓库。

---

## 许可证

本仓库包含 `LICENSE` 文件：**MIT License**，Copyright (c) 2026 WillFunniers，与 `package.json` 中的 `"license": "MIT"` 一致。

允许在 MIT 条款下使用、复制、修改、合并、发布、分发、再许可和/或销售本软件的副本，条件是保留上述版权声明与许可声明。
