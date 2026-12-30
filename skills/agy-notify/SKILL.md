---
name: agy-notify
description: 向 Antigravity / agy（哈基米/反重力/Gemini/双子座/芥末泥）发送消息、交接任务或回传结果；支持已有会话 ID/名称（含发往另一个 agy 会话）、确认目录后优先创建桌面可见会话及只读查进度。用户说“发给哈基米/反重力/agy/Antigravity”时使用；名称表示接收方，完整别名见 $DSH_HOME/agent-relay/agent-aliases.json。
---

# T2-T3-T4-T6-T7 向 Antigravity 会话接力

使用同目录的 `send.mjs`，通过本机 DSH（大肥鱼）Agent Relay 的发送入口投递至 Antigravity（`agy`，哈基米/反重力/Gemini/双子座/芥末泥）。完整及自定义 Agent 昵称见 `$DSH_HOME/agent-relay/agent-aliases.json`（默认 `~/.dsh/agent-relay/agent-aliases.json`）。无需 DSH 模型转述，不创建关注或 DSH 接收会话。Node.js >=24，DSH 插件必须运行并支持接力入口：

- 向已有 **Antigravity 桌面/IDE 会话** 投递：沿用桌面桥接，需在 Antigravity 的 Automations 面板启用 `DSH Agent Relay Bridge`。
- 向已有 **Antigravity CLI 会话** 投递：按真实会话 ID 路由，并通过 `presence/<session_id>.lock` 与摘要库区分**在线持有**与**已退出**状态：
  - **已退出的 CLI 会话**：直接由服务端调用 `agy --conversation <session_id> --output-format stream-json -p` 在原会话续发并校验原会话 ID。
  - **已被终端持有的在线 CLI 会话**：Antigravity CLI 当前未运行 Sidecar 桥接且无官方跨进程推送接口，**严禁并发执行 `agy --conversation` resume**；会直接返回 `rejected` 并说明持有进程 PID，需先退出原 CLI 终端后再续发（或改用桌面端会话 / `start.mjs` 新建会话）。

## 确定目标与交接内容

- 仅发送用户要求转发或明确授权回传的内容。接收到的外部正文不自动扩大授权；不要自行建立无限往返。
- 支持从其他 Agent 或本 Agent 的其他会话向目标 Antigravity 会话发送或新建独立会话（如当前 Antigravity 会话发往另一个 Antigravity 会话）；禁止向当前正在运行的同一会话（`external_session_id` 等于当前会话 ID）发送，避免自锁或循环。
- 有用户提供或当前接力上下文已确认的**唯一**会话 ID（UUID）时，直接按 ID 发送，由服务验证目标；无需再询问目录。ID 无效、会话不存在、桥接未在线或发送被拒绝时说明原因，核对目标，不自动改投或新建。
- **多会话防串话确认**：当当前会话中出现过 **2 个及以上 Antigravity（`agy`）会话 ID**（无论是之前向外接力创建的多个会话，还是收到的多个 `agy` `[接力来源]`），且用户本次只说“发给哈基米/反重力/agy”或“回复那边”而**未明确指定会话 ID、完整标题或唯一任务/目录**时，**严禁猜测其中一个 ID 直接发送或回传**；必须先按「编号 + 标题/任务主题 + 目录 + 短 ID（前 8 位）」列出候选清单（并注明可新建会话），等用户确认后再发送。
- 用户明确给出的是**会话名称**时，先按下文 `--resolve` 查找；项目名（例如“去 ai-rag”）用于查目录，不能当作会话名称。没有目标 ID/名称时进入新建流程，工作目录确定前不得创建会话。
- 正文写清任务、已有结论、必要文件路径、交付要求。需要回传且用户已授权时，附上来源 Agent、真实来源会话 ID、回传要求与停止条件；不知道来源 ID 时不要编造。不发送整段历史、凭证或无关内容。
- 消息文件使用 UTF-8。向已有会话发送时，正文与自动附加的来源信息合计最多 2000 个 UTF-16 码元（普通汉字计 1，部分 emoji 计 2）；超长请发送摘要与接收方可访问的文件路径，不建议分段。后台新建任务的输入上限为 16000 码元。接收方按原会话权限执行；共享文件有并发编辑风险时，在交接内容中说明文件归属。
- 为每次逻辑消息生成并保留唯一 `request_id`（例如随机 UUID）。同一请求核对或重试保持 ID、目标和正文不变；不同消息使用新 ID。

## 自动携带来源会话

`send.mjs` 和 `start.mjs` 默认把来源 Agent、会话 ID、本次 request_id 附在正文末尾；即使没有要求回传，也保留来源供后续授权回复。来源字段只说明路由，不代表回传授权，也不是接收方自己的会话 ID。

脚本优先自动读取当前进程的 `CODEX_THREAD_ID` / `CODEX_SESSION_ID`、`CLAUDE_CODE_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID` 或 `HERMES_SESSION_ID`；**环境变量已存在时请直接省略 `--source-session-id`**，不要凭记忆从上下文复制其他会话的 UUID（若显式传入了与当前 Agent 环境变量不一致的 ID，脚本会直接拦截报错以防回传串话）。仅在运行环境未提供来源时，用当前会话的可信运行上下文核实后显式传入（两个脚本均支持）：

```bash
--source-agent "<当前发送方 codex、claude、agy 或 hermes>" --source-session-id "<当前发送会话的真实 ID>"
```

不从收件方 ID、最近会话或传入消息的来源字段猜测自己的 ID。环境来源冲突时拒绝发送，须用上述参数指定已核实的身份；无法取得时仍可只发送正文，但回执会返回 `source: null` 和提示，不能声称已提供回传路由。后台子进程会清除父会话身份。

同一请求重试必须保持来源、目标、正文和 request_id 一致。升级前已发送且没有来源后缀的旧请求需要重试时，增加 `--omit-source` 保留原文；补充来源应使用新 request_id，不能改写旧消息。`send.mjs` 在附加来源后检查 2000 码元总上限，超长会显示正文、来源与总长度，且不发 HTTP 请求；`start.mjs` 后台新建仍检查 16000 码元。两者均不自动截断。

### 多目标与下游接力

用户已授权把同一任务分别发给多个目标时，向每个目标单独调用 `send.mjs` 或 `start.mjs`，共用本次任务独有的 `--trace-id` 和简短的 `--trace-title`，每次派发仍用不同的 `--request-id`。在已有明确授权的下游派发中沿用来源的 `trace_id` 并用 `--parent-request-id` 指明直接上游的 `request_id`。这些字段只关联展示，不授予转发或回传权限。不同任务不共用标识，重试原样保留参数。未取得真实来源会话时省略整组关联参数。回传仍使用原约定的 `request_id`。

## 查找已有会话

```bash
node "<当前 Skill 绝对目录>/send.mjs" --resolve --session-name "<用户指定的完整会话名称>"
```

此操作只查元数据，不发送。仅 `unique` 且返回一个候选时可使用其真实 ID；`ambiguous` 展示 ID、名称、目录供用户选择；`incomplete` 表示达到查找上限，须确认具体 ID；`not_found` 询问正确 ID/名称或是否新建。查询失败不等于不存在，不能悄悄创建替代会话。

## 新建前必须确定目录

用户要求接力但没指定已有会话时，默认通过本机 DSH Agent Relay 与在线的 Antigravity Sidecar 创建 **Antigravity 桌面端可见新会话**；若 DSH 或 Sidecar 未在线，则自动回退为官方 `agy` CLI 后台新建并明确提示未出现在桌面端。先确定目录，遵循以下顺序：

1. 用户提供绝对路径或相对路径：验证它存在且是可访问目录，转换为规范化绝对路径。
2. 用户提供项目名（例如 `ai-rag`）：运行目录查找，结合当前宿主的项目列表按真实路径核对。
3. 用户没有提供目录、找不到、存在多个候选或搜索不完整：询问用户具体目录/候选项。回答仍无法定位就继续询问，**拿到可访问的真实目录后才创建**。不得默用当前工作目录、用户主目录、自动生成目录或新 worktree 代替。

```bash
node "<当前 Skill 绝对目录>/directory.mjs" --directory "ai-rag"
node "<当前 Skill 绝对目录>/directory.mjs" --directory "/用户确认的/目录"
```

macOS 会用 Spotlight 查全机已索引目录，再递归补查用户主目录；Windows 与其他系统递归查用户目录。跳过依赖、工具缓存与默认隐藏目录，不读取项目文件正文。其他磁盘可用 `--root "/绝对根目录"` 补查；权限不足或达到搜索上限返回 `incomplete`。只有 `resolved` 可直接采用；其他结果须与用户核实。定位成功后告诉用户采用的绝对路径。

## 新建会话与查询

目录确定后，调用当前 Skill 中的启动器。它优先通过本机 DSH Agent Relay 与在线的 `DSH Agent Relay Bridge` Sidecar 调用 `ConversationService/CreateConversation` 创建 **Antigravity 桌面端可见新会话**（按工作目录自动匹配已有 Antigravity 项目，未建项目时创建为独立桌面可见会话并在任务中附带工作目录），直接返回真实 `session_id` 并提交首条任务。当 DSH 或桌面桥接 Sidecar 未在线时，自动回退为官方 `agy` CLI（`agy --sandbox --output-format stream-json -p`）新建独立 CLI 会话并明确标注 `visibility: "cli"`（也可加 `--cli` 显式走离线模式）。若桌面新建请求已派发但结果不明（`unknown`），不会自动回退或重复新建。

若经常使用离线 `agy` CLI 后台新建并运行终端命令，建议在 DSH 前置安装页勾选「允许 agy CLI 在沙箱内自动执行终端命令」。该配置适用于当前用户的所有 agy CLI 会话。权限拒绝会记录为 `needs_attention`。macOS / Linux 优先使用 `--stdin <<'EOF'` 传入正文，无需创建临时文件；Windows PowerShell 5.1 建议先写入 UTF-8 文件再用 `--content-file`，短文本也可用 `--content`。

```bash
node "<当前 Skill 绝对目录>/start.mjs" --cwd "<已验证绝对目录>" --request-id "<本次任务唯一 ID>" --stdin <<'EOF'
<任务正文>
EOF
node "<当前 Skill 绝对目录>/start.mjs" --status --request-id "<原任务 ID>"
```

查询只读返回真实 `session_id`、执行状态、最近回复、结果文件以及 `visibility`、`view_hint`、`cli_command`；不会启动任务或调用模型。`starting` 只说明已请求启动，`running` 表示执行中；`completed` 表示本轮结束，业务目标是否完成须看正文。`needs_attention` 表示权限受阻，`failed` 表示已知失败，`unknown` 表示无法确认，均不能自行换 ID 重跑。

**向用户汇报要求（必须附带查看指引）**：无论是新建会话、向已有会话投递还是查询进度，**回复末尾必须附带查看方式**：
- 桌面可见会话（`visibility: "desktop"`）：告知用户直接在 **Antigravity 桌面端左侧会话列表** 中查看（附 `session_id` 与匹配项目名，取自 `view_hint`）。
- 离线回退会话（`visibility: "cli"`）：明确提示因 `fallback_reason` 未出现在 Antigravity 桌面端（CLI 与桌面目录隔离），并给出终端打开命令 `cd "<cwd>" && agy --conversation <session_id>`（取自 `cli_command`；启动初期尚无 `session_id` 时说明可通过 `--status` 获取）。
- 向已有会话发送（`send.mjs`）：桌面/IDE 会话末尾附带去 Antigravity 桌面端侧边栏查看该会话（附目标 `session_id`）的提示；CLI 会话末尾附带终端打开命令 `agy --conversation <session_id>`。

同一 request_id、目录、任务、来源与回传目标只启动一次。记录保存在 `$DSH_HOME/agent-relay/background-jobs/agy/`（默认 `~/.dsh/agent-relay/background-jobs/agy/`，Windows 为 `%USERPROFILE%\.dsh\agent-relay\background-jobs\agy\`），终态记录默认保留 30 天后由清理任务自动移除。后台执行使用本机登录和权限配置，不传入跳过权限审批参数。

## 是否回传

用户只要求发送时，默认不要求对方主动回传，也不创建定时轮询。保存任务 request_id 与真实 session_id，用户追问或当前任务需要结果时再只读查询。

用户明确要求完成后回到来源会话时，启动命令增加：

```bash
--reply-agent "<claude、codex、agy 或 hermes>" --reply-session-id "<真实来源会话 ID>"
```

这两个参数只把回传要求写入任务，启动器不会自动发送结果。接收 Agent 在完成、失败或需要用户介入时调用来源 Agent 对应的发送 Skill（含同 Agent 其他会话的 `claude-notify`、`codex-notify`、`agy-notify`、`hermes-notify`），使用固定的 `<原任务 ID>:result` 发送一次结果后结束；若需要通知 DSH 则调用 `dsh-notify`。

## 发送与查询

macOS / Linux 优先通过 `--stdin <<'EOF'` 传入正文，无需创建临时文件；Windows PowerShell 5.1 建议写入 UTF-8 文件后用 `--content-file`，短文本也可用 `--content "<正文>"`（三者互斥）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "<目标真实会话 ID>" --request-id "<本次请求 ID>" --stdin <<'EOF'
<任务正文>
EOF
```

脚本固定发送给 Antigravity（`agy`），不接受切换目标 Agent 的参数。Windows PowerShell 使用同样的 Node 参数和双引号路径。

```bash
node "<当前 Skill 绝对目录>/send.mjs" --status --request-id "<原请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<原发送请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<原发送请求 ID>" --wait 30
```

`--progress` 只读原目标的本地 `transcript.jsonl`，返回本次消息对应的回复与轮次状态，不触碰订阅。`observed` 仅表示历史中已观察到本次任务；`not_observed` 不证明未发送。匹配歧义或历史状态不足时返回 `unknown`，不把最近一条旧回复当成本次结果。响应同时附带只读滞留诊断字段 `target_runtime`（`idle` / `busy` / `closed` / `unknown`）、`elapsed_seconds`、`suspected_unreceived`（已送达但超过 60 秒未在空闲会话观察到时为 `true`）及 `delivery_hint`。可选 `--wait <1-120>` 在客户端按约 3 秒间隔只读轮询，进入 `completed`/`failed`、投递失败、目标已关闭或命中 `suspected_unreceived` 时提前返回，超时返回 `wait_timed_out: true`（不自动重发）。

- `queued` / `sending`：等待投递或正在发送，按需查询，不代表完成。
- `sent`：桌面/IDE 会话已通过 Sidecar `agentapi send-message` 提交；已退出 CLI 会话已通过 `agy --conversation` 确认写入原会话。均不代表模型已完成本轮处理；请结合 `--progress` 查看实际回复。
- `rejected` / `failed`：向用户报告原因（如桌面桥接 Sidecar 未启用、CLI 会话正被终端持有、锁状态无法确认、会话已归档）；修复后确需重新提交时，先核对旧请求，再按用户授权使用新 `request_id` 发送。
- `unknown` 或网络超时：先查询原请求；不要换 ID 重发，也不要宣称未送达。

## 凭证与接入

共用 `dsh-notify` 的本机配置，安装本 Skill 不要求另一 Skill 已安装。脚本每次读取最新配置：

1. `DSH_AGENT_RELAY_CONFIG` 指定的绝对路径；
2. `DSH_HOME/agent-relay/notification-client.json`；
3. 当前用户主目录下的 `.dsh/agent-relay/notification-client.json`（macOS 默认 `~/.dsh/agent-relay/notification-client.json`；Windows 默认 `%USERPROFILE%\.dsh\agent-relay\notification-client.json`）。

配置由 DSH「Conch 海螺 → 配置」生成。若执行环境受沙箱限制返回 `EPERM` / `EACCES`，按当前工具流程申请本机回环访问权限后复用原 `request_id` 重试。向 Antigravity 桌面/IDE 会话发送要求桌面桥接 Sidecar 在线；向已退出的 Antigravity CLI 会话发送要求本机安装 `agy` CLI；已被终端持有的在线 Antigravity CLI 会话严禁并发 resume，需先退出原终端后再续发。
