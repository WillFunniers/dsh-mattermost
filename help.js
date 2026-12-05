/**
 * Command metadata — the SINGLE source of truth for command names, usage and
 * help text.
 *
 * Before this module there were already two lists: the dispatch chain in
 * `index.js` and `KNOWN_COMMANDS` for the unknown-command reply. A third list
 * inside a help handler would have been the one that silently drifts. So:
 *
 *   - `COMMAND_SPECS` below is the only place a command is described;
 *   - `COMMAND_NAMES` (derived) is what the parser accepts;
 *   - `renderHelp()` (derived) is what `/dsh-help` sends;
 *   - `unknownCommandText()` (derived) is what an unknown command replies.
 *
 * `tests/feature/help-command.test.mjs` asserts this module and the dispatch
 * chain in `index.js` cannot drift apart.
 *
 * Every claim in the `help` text below is checked against the implementation in
 * `index.js`; when a branch changes, its spec here must change with it.
 */

/** @typedef {{ sig: string, required: boolean, desc: string }} ArgSpec */

/**
 * @typedef {object} CommandSpec
 * @property {string} name              canonical command name, without the slash
 * @property {string[]} aliases        additional accepted spellings
 * @property {string} usage            one-line syntax
 * @property {string} summary          what it does, one sentence
 * @property {ArgSpec[]} args          positional arguments (empty = none)
 * @property {string} context          where it applies (thread / channel / DM)
 * @property {string} sideEffects      what it changes; "无" when read-only
 * @property {string} errors           what commonly goes wrong
 * @property {string[]} examples       real, valid examples
 */

/** @type {CommandSpec[]} */
export const COMMAND_SPECS = Object.freeze([
  {
    name: 'task',
    aliases: [],
    usage: '/task <任务描述>',
    summary: '以本条消息为线程根，新开一个独立任务会话并立即执行。',
    args: [{ sig: '<任务描述>', required: true, desc: '要交给 agent 的任务内容' }],
    context: '频道与私聊均可；结果回复在该消息所在线程。',
    sideEffects: '创建新会话并立即开始一轮执行（不改动当前对话已有的会话）。',
    errors: '缺少任务描述时只回复用法，不创建会话。',
    examples: ['/task 检查昨晚构建失败的原因', '@dsh /task 汇总本周合并的 PR'],
  },
  {
    name: 'new',
    aliases: [],
    usage: '/new',
    summary: '结束当前会话，开启新一代空会话。',
    args: [],
    context: '只影响当前对话（本频道本线程）。',
    sideEffects: '释放当前 agent 并重置会话；旧会话仍可由 /sessions 找回。',
    errors: '无参数；带参数时参数被忽略。',
    examples: ['/new'],
  },
  {
    name: 'stop',
    aliases: [],
    usage: '/stop',
    summary: '请求中断当前正在运行的一轮。',
    args: [],
    context: '只影响当前对话的当前会话。',
    sideEffects: '取消正在运行的轮次；没有运行时也会回复“已请求中断”。',
    errors: '已结束的轮次无法被中断，回复不代表取消成功。',
    examples: ['/stop'],
  },
  {
    name: 'steer',
    aliases: [],
    usage: '/steer <补充指令>',
    summary: '向正在运行的会话追加指令，不打断当前轮次。',
    args: [{ sig: '<补充指令>', required: true, desc: '要在本轮中追加的补充要求' }],
    context: '只影响当前对话的当前会话。',
    sideEffects: '向运行中的 agent 注入一条消息；不新建会话。',
    errors: '缺少补充指令时只回复用法。',
    examples: ['/steer 顺便把日志也贴出来'],
  },
  {
    name: 'session',
    aliases: [],
    usage: '/session',
    summary: '显示当前会话卡片（类型、代次、会话 id、状态、标题）。',
    args: [],
    context: '只读，只显示当前对话自己的会话。',
    sideEffects: '无。',
    errors: '不会切换到其他会话；切换请用 /switch。',
    examples: ['/session'],
  },
  {
    name: 'sessions',
    aliases: [],
    usage: '/sessions',
    summary: '列出本对话最近的若干代会话，供 /switch 选择。',
    args: [],
    context: '只读，只列当前对话自己的会话。',
    sideEffects: '无。',
    errors: '条数受 navigatorLimit 配置限制（默认见 README）。',
    examples: ['/sessions'],
  },
  {
    name: 'switch',
    aliases: [],
    usage: '/switch <序号或会话 id>',
    summary: '把当前对话切换到本对话的某一代会话。',
    args: [{ sig: '<序号或会话 id>', required: true, desc: '序号从 1 开始；也接受会话 id' }],
    context: '只能切换到本对话自己的会话，不能跨线程、跨用户。',
    sideEffects: '改变后续消息归属的会话；当前轮次运行中会被拒绝。',
    errors: '序号越界、目标不存在、目标正在被其他对话使用、当前会话正在运行，都会拒绝并说明原因。',
    examples: ['/switch 1', '/switch 2'],
  },
  {
    name: 'approve',
    aliases: [],
    usage: '/approve <审批编号>',
    summary: '批准一个待处理审批（仅本次）。',
    args: [{ sig: '<审批编号>', required: true, desc: '来自 /approvals 或审批卡片' }],
    context: '只能处理本频道、本对话内、且属于该 bot 的请求；表情回应是主路径，命令是备用。',
    sideEffects: '把一个待决审批置为已批准；操作写入审批审计日志。',
    errors: '编号不存在、已被处理、已过期、无权限、频道不匹配时都会拒绝，并给出原因。',
    examples: ['/approve 3f2a1c9e'],
  },
  {
    name: 'reject',
    aliases: [],
    usage: '/reject <审批编号>',
    summary: '拒绝一个待处理审批（仅本次）。',
    args: [{ sig: '<审批编号>', required: true, desc: '来自 /approvals 或审批卡片' }],
    context: '与 /approve 相同：本频道、本对话、属于该 bot。',
    sideEffects: '把一个待决审批置为已拒绝；操作写入审批审计日志。',
    errors: '同 /approve。',
    examples: ['/reject 3f2a1c9e'],
  },
  {
    name: 'approvals',
    aliases: [],
    usage: '/approvals',
    summary: '列出当前对话里待处理的审批（最多 5 条）。',
    args: [],
    context: '只读，只列本对话自己的待决审批。',
    sideEffects: '无。',
    errors: '没有待处理项时回复“当前没有待处理的审批”。',
    examples: ['/approvals'],
  },
  {
    name: 'dsh-task',
    aliases: [],
    usage: '/dsh-task <子命令>',
    summary: 'Task Domain 入口：创建/查看/审批独立 Task（与 /task 不同）。',
    args: [{ sig: '<子命令>', required: true, desc: 'list | create <描述> | show <task_id> | approve <task_id>' }],
    context: '频道与私聊均可；必须由已授权的人类用户触发；不创建 DSH 会话。',
    sideEffects: '创建/审批 Task Domain 中的 Task；不启动 Agent、不创建 ExecutionIntent。',
    errors: '未知子命令/缺 task_id/Task Service 不可用返回可读错误；无身份 fail closed。',
    examples: ['/dsh-task list', '/dsh-task create 汇总文档', '/dsh-task show task_abc', '/dsh-task approve task_abc'],
  },
  {
    name: 'dsh-help',
    aliases: ['help'],
    usage: '/dsh-help',
    summary: '显示本帮助（所有命令的用途、语法、参数与限制）。',
    args: [{ sig: '[主题]', required: false, desc: 'task / task create / task approve；省略显示总览' }],
    context: '任何能触发本插件的地方都可用；不需要额外权限。',
    sideEffects: '无：不创建任务、不切换会话、不触发审批。',
    errors: '未知主题列出可用主题；不访问 Task Service。',
    examples: ['/dsh-help', '@dsh /dsh-help'],
  },
])

/** Canonical names, in help order. This is what the command parser accepts. */
export const COMMAND_NAMES = Object.freeze(COMMAND_SPECS.map((spec) => spec.name))

/** Every accepted spelling (canonical + aliases), used for parsing. */
export const ALL_COMMAND_NAMES = Object.freeze(
  COMMAND_SPECS.flatMap((spec) => [spec.name, ...spec.aliases]),
)

/** Look up a spec by canonical name or alias. */
export function findCommandSpec(name) {
  return COMMAND_SPECS.find((spec) => spec.name === name || spec.aliases.includes(name))
}

/**
 * Hard ceiling for the rendered help, in characters.
 *
 * Mattermost's default post limit is far larger, but a help message should stay
 * short enough to read on a phone. The test suite asserts the rendered text
 * stays under this, so nobody can quietly grow the help into a wall of text.
 */
export const HELP_MAX_CHARS = 3800

const LINE = '────────────────────────'

/**
 * 036-R1: the actual /dsh-task surface. Keep in sync with task-client.js.
 * `status` is a claim about the REAL implementation, not a roadmap promise.
 */
export const TASK_COMMANDS = Object.freeze([
  { name: 'list', usage: '/dsh-task list', desc: '列出当前用户可见的 Task。', status: 'AVAILABLE' },
  { name: 'create', usage: '/dsh-task create <描述>', desc: '创建 Task（Plan v1 + Approval PENDING）。', status: 'AVAILABLE' },
  { name: 'show', usage: '/dsh-task show <task_id>', desc: '查看 Task 状态、版本、审批状态。', status: 'AVAILABLE' },
  { name: 'approve', usage: '/dsh-task approve <task_id>', desc: '以当前 MM 用户身份批准当前 PlanVersion。', status: 'AVAILABLE' },
  { name: 'run', usage: '/dsh-task run <task_id>', desc: '消费已批准 Task，触发真实 DSH Turn（隔离 bridge）。', status: 'AVAILABLE' },
])

/** Capability status shown by the help command. */
export const CAPABILITY_STATUS = Object.freeze([
  ['Task 列表/创建/详情/命令式审批', 'AVAILABLE'],
  ['审批卡片点击回调', 'NOT IMPLEMENTED'],
  ['Execution / Agent Turn（隔离 bridge）', 'PARTIAL'],
  ['Recovery 命令', 'NOT IMPLEMENTED'],
  ['Notification 集成', 'NOT IMPLEMENTED'],
  ['生产身份桥（021–025）', 'NOT VERIFIED'],
])

/**
 * Render the full help message.
 *
 * Deliberately one message: splitting help across posts makes it impossible to
 * search, quote or forward. If the content ever exceeds HELP_MAX_CHARS the fix
 * is to shorten the text, not to send more posts.
 */
export function renderHelp(topic) {
  const t = String(topic == null ? '' : topic).trim().toLowerCase()
  if (t === 'task' || t === 'dsh-task') return renderTaskHelp()
  if (t.startsWith('task ')) {
    const sub = t.slice(5).trim()
    return renderTaskSubcommand(sub)
  }
  if (t === 'help' || t === 'dsh-help') return renderHelp()
  if (t) {
    const spec = findCommandSpec(t)
    if (spec) return renderCommandHelp(spec)
    return renderUnknownTopic(topic)
  }

  const out = []
  out.push('**dsh-mattermost 命令说明**')
  out.push('在频道或私聊发送；多人频道需 @机器人。')
  out.push('')
  out.push('**命令**')
  for (const spec of COMMAND_SPECS) {
    const summary = String(spec.summary || '').replace(/\s+/g, ' ').slice(0, 70)
    out.push(`**\`${spec.usage}\`** — ${summary}${spec.args.length === 0 ? '（参数：无）' : ''}`)
  }
  out.push('')
  out.push('**入口区别**')
  out.push('· `/task` 是旧的会话/Agent 任务；`/dsh-task` 是独立 Task；两者不是同一个任务对象。')
  out.push('· `/new` 只切换本对话的会话代次，不会删除历史；`/switch` 可回到本对话的某一代。')
  out.push('· `/dsh-task` 需要外部 Task Service；未配置时命令报告不可用。')
  out.push('')
  out.push('**会话与审批**')
  out.push('· `/session`、`/sessions` 查看；`/stop` 中断当前轮；`/steer` 追加指令不打断。')
  out.push('· 审批卡只允许发起人或配置的审批人处理；`/approve`、`/reject`、`/approvals` 为命令入口。')
  out.push('· 多 Bot 共享同一个 DSH 进程与宿主权限；策略按 agent 安装，不是 OS 隔离。')
  out.push('')
  out.push('**能力状态**')
  for (const [name, status] of CAPABILITY_STATUS) out.push(`· ${name} — \`${status}\``)
  out.push('')
  out.push('**权限与安全**')
  out.push('· 只有被授权用户与被允许频道能触发；未授权用户的消息不会被处理。')
  out.push('· 工具默认只允许读取/会话类白名单；bash、write、edit、subagent、workflow 等默认拒绝。')
  out.push('· 文件访问仅限插件 workspace；`~`、`..`、越界绝对路径、符号链接逃逸均拒绝。')
  out.push('· `web_fetch`/`web_search` 默认关闭；插件策略是能力边界，不是 OS 级沙箱。')
  out.push('')
  out.push('**示例**：`/task 修复登录问题`、`/dsh-help switch`、`/dsh-help task`。')
  out.push('**更多**：`/dsh-help <命令>` 查看用法、副作用与示例；`/dsh-help task` 查看 Task 子命令。')
  out.push('帮助不含凭据、内部地址或生产路径。')
  return out.join('\n')
}

function renderCommandHelp(spec) {
  const out = []
  out.push(`**\`${spec.usage}\`**`)
  out.push(spec.summary)
  if (spec.args.length === 0) out.push('· 参数：无')
  else for (const arg of spec.args) out.push(`· 参数：\`${arg.sig}\`${arg.required ? '（必填）' : '（可选）'} — ${arg.desc}`)
  out.push(`· 范围：${spec.context}`)
  out.push(`· 副作用：${spec.sideEffects}`)
  out.push(`· 常见错误：${spec.errors}`)
  out.push(`· 示例：${spec.examples.map((e) => `\`${e}\``).join('　')}`)
  out.push('')
  out.push('返回总览：`/dsh-help`')
  return out.join('\n')
}

function renderTaskHelp() {
  const out = []
  out.push('**/dsh-task — Task Domain 入口**')
  out.push('与 `/task` 不同：这里创建的是独立 Task，Thread/Session 只是入口/执行上下文。')
  out.push('')
  out.push('**当前可用子命令**')
  for (const c of TASK_COMMANDS) {
    out.push(`· \`${c.usage}\` — ${c.desc} \`${c.status}\``)
  }
  out.push('')
  out.push('**能力状态**')
  for (const [name, status] of CAPABILITY_STATUS) out.push(`· ${name} — \`${status}\``)
  out.push('')
  out.push('**与 `/task` 的关系**')
  out.push('· `/task` 保留旧的会话/Agent 语义；`/dsh-task` 使用 Task Domain。')
  out.push('· 不会自动迁移历史 Session；不会把 Thread 当 Task。')
  out.push('· 命令式审批可用 ≠ 卡片审批可用；Task READY ≠ 已开始执行。')
  out.push('')
  out.push('**子命令帮助**：`/dsh-help task create`、`/dsh-help task approve`')
  return out.join('\n')
}

function renderTaskSubcommand(sub) {
  const safe = String(sub == null ? '' : sub).replace(/[`\\\n]/g, '').slice(0, 32)
  const c = TASK_COMMANDS.find((x) => x.name === safe)
  if (!c) {
    return `⚠️ 未知的 task 子命令 \`${safe}\`。可用：${TASK_COMMANDS.map((x) => `\`${x.name}\``).join('、')}。`
  }
  const out = []
  out.push(`**\`${c.usage}\`**`)
  out.push(c.desc)
  out.push(`状态：\`${c.status}\``)
  out.push('')
  if (c.name === 'create') {
    out.push('参数：`<描述>` 必填；创建后状态为 AWAITING_APPROVAL。')
    out.push('需要先有可用的 Task 身份映射；未映射用户会被拒绝。')
  } else if (c.name === 'approve') {
    out.push('参数：`<task_id>` 必填；仅指定 approver 可批准，creator 会被 403 拒绝。')
    out.push('重复批准返回 409；批准后 Task 变为 READY，但不会自动启动 Agent Turn。')
  } else if (c.name === 'show') {
    out.push('参数：`<task_id>` 必填；只显示当前用户可见的 Task。')
  } else {
    out.push('无参数；只列出当前用户可见的 Task。')
  }
  out.push('')
  out.push('相关：`/dsh-help task` 查看全部子命令与能力状态。')
  return out.join('\n')
}

function renderUnknownTopic(topic) {
  const safe = String(topic == null ? '' : topic).replace(/[`\\]/g, '')
  return `⚠️ 未知帮助主题 \`${safe}\`。可用：\`/dsh-help\`、\`/dsh-help task\`、\`/dsh-help task create\`、\`/dsh-help task approve\`。`
}

/** Reply for a `/`-prefixed message that matched no command. */
export function unknownCommandText(name) {
  const safe = String(name == null ? '' : name).replace(/[`\\]/g, '')
  return `⚠️ 未知命令 \`/${safe}\`。输入 \`/dsh-help\` 查看命令说明。`
}
