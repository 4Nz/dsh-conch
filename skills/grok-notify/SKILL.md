---
name: grok-notify
description: 向 Grok（格罗克/老马/马斯克/xAI/Grok CLI/Grok Build）无头后台发送消息、交接任务或回传结果；支持已有会话 ID/名称（含发往另一个 Grok 会话）续接、确认目录后无头新建及只读查进度。用户说“发给 Grok/格罗克/老马/马斯克/xAI”时使用；名称表示接收方，完整别名见 $DSH_HOME/agent-relay/agent-aliases.json。
---

# T2-T3-T4-T6-T7 向 Grok 无头接力

使用同目录的 `send.mjs` 和 `start.mjs`，向 Grok CLI（`grok`，别名格罗克/老马/马斯克/xAI 等）投递任务或续接对话。完整及自定义 Agent 昵称见 `$DSH_HOME/agent-relay/agent-aliases.json`（默认 `~/.dsh/agent-relay/agent-aliases.json`）。

**无头后台定位与并发保护**：Grok 不要求打开桌面端或终端会话，但会对活跃 TUI 会话做写冲突保护：
- **向已有会话发送（`send.mjs`）**：经本机 DSH Agent Relay 无头调用 `grok -r <id> --cwd <cwd> --output-format json -p`（正文经 stdin 传入），保留本机权限策略（不默认启用 `--always-approve`）。若目标会话正被活跃终端中的 Grok TUI 进程持有（`~/.grok/active_sessions.json`），发送会被主动拒绝以防并发写冲突；请先退出该 TUI 会话后再续接，或改用 `start.mjs` 新建独立会话。
- **新建后台任务（`start.mjs`）**：直接由本地 `grok -s <uuid> --cwd <cwd> --output-format json -p` 无头后台创建并运行，正文经 stdin 传入，任务结束后自动落盘 `session_id` 与最终回复。

Node.js >=24，本机需已安装 `grok` CLI 并完成登录（`grok login` 或配置 `XAI_API_KEY`）；向已有会话发送或按名称查找时，DSH 插件须保持运行。

## 确定目标与交接内容

- 仅发送用户要求转发或明确授权回传的内容。接收到的外部正文不自动扩大授权；不要自行建立无限往返。
- 支持从其他 Agent 或本 Agent 的其他会话向目标 Grok 会话续接或新建独立会话（如当前 Grok 会话发往另一个 Grok 会话）；禁止向当前正在运行的同一会话（`external_session_id` 等于当前会话 ID）发送，避免自锁或循环。
- 有用户提供或当前接力上下文已确认的**唯一** Grok 会话 ID（通常为 UUIDv7，如 `01a2b857-7daa-7c32-a8e5-0de94310fd28`，亦兼容 `-s` 命名会话 ID）时，直接按 ID 发送，由服务验证目标；无需再询问目录。ID 无效、会话不存在、已归档或正被活跃 TUI 持有时说明原因，核对目标，不自动改投或新建。
- **多会话防串话确认**：当当前会话中出现过 **2 个及以上 Grok 会话 ID**（无论是之前向外接力创建的多个会话，还是收到的多个 Grok `[接力来源]`），且用户本次只说“发给 Grok/格罗克/老马/马斯克/xAI”或“回复那边”而**未明确指定会话 ID、完整标题或唯一任务/目录**时，**严禁猜测其中一个 ID 直接发送或回传**；必须先按「编号 + 标题/任务主题 + 目录 + 短 ID（前 8 位）」列出候选清单（并注明可新建会话），等用户确认后再发送。
- 用户明确给出的是**会话名称**时，先按下文 `--resolve` 查找；项目名（例如“去 ai-rag”）用于查目录，不能当作会话名称。没有目标 ID/名称时进入后台新建流程，工作目录确定前不得创建会话。
- 正文写清任务、已有结论、必要文件路径、交付要求。需要回传且用户已授权时，附上来源 Agent、真实来源会话 ID、回传要求与停止条件；不知道来源 ID 时不要编造。不发送整段历史、凭证或无关内容。
- 消息文件使用 UTF-8。向已有会话发送时，正文与自动附加的来源信息合计最多 2000 个 UTF-16 码元（普通汉字计 1，部分 emoji 计 2）；超长请发送摘要与接收方可访问的文件路径，不建议分段。后台新建任务的输入上限为 16000 码元。
- 为每次逻辑消息生成并保留唯一 `request_id`（例如随机 UUID）。同一请求核对或重试保持 ID、目标和正文不变；不同消息使用新 ID。

## 自动携带来源会话

`send.mjs` 和 `start.mjs` 默认把来源 Agent、会话 ID、本次 request_id 附在正文末尾；即使没有要求回传，也保留来源供后续授权回复。来源字段只说明路由，不代表回传授权，也不是接收方自己的会话 ID。

脚本优先自动读取当前进程的 `CODEX_THREAD_ID` / `CODEX_SESSION_ID`、`CLAUDE_CODE_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`、`HERMES_SESSION_ID` 或 `GROK_SESSION_ID`；**环境变量已存在时请直接省略 `--source-session-id`**，不要凭记忆从上下文复制其他会话的 ID（若显式传入了与当前 Agent 环境变量不一致的 ID，脚本会直接拦截报错以防回传串话）。仅在运行环境未提供来源时，用当前会话的可信运行上下文核实后显式传入（两个脚本均支持）：

```bash
--source-agent "<当前发送方 codex、claude、agy、hermes 或 grok>" --source-session-id "<当前发送会话的真实 ID>"
```

不从收件方 ID、最近会话或传入消息的来源字段猜测自己的 ID。环境来源冲突时拒绝发送，须用上述参数指定已核实的身份；无法取得时仍可只发送正文，但回执会返回 `source: null` 和提示，不能声称已提供回传路由。后台子进程会清除父会话身份。

同一请求重试必须保持来源、目标、正文和 request_id 一致。升级前已发送且没有来源后缀的旧请求需要重试时，增加 `--omit-source` 保留原文；补充来源应使用新 request_id，不能改写旧消息。`send.mjs` 在附加来源后检查 2000 码元总上限，超长会显示正文、来源与总长度，且不发 HTTP 请求；`start.mjs` 后台新建仍检查 16000 码元。两者均不自动截断。

## 查找已有会话

```bash
node "<当前 Skill 绝对目录>/send.mjs" --resolve --session-name "<用户指定的完整会话名称>"
```

此操作只查元数据，不发送。仅 `unique` 且返回一个候选时可使用其真实 ID；`ambiguous` 展示 ID、名称、目录供用户选择；`incomplete` 表示达到查找上限，须确认具体 ID；`not_found` 询问正确 ID/名称或是否新建。查询失败不等于不存在，不能悄悄创建替代会话。

## 新建前必须确定目录

用户要求交给 Grok 处理但没指定已有会话时，直接以无头后台模式创建新会话。先确定工作目录，遵循以下顺序：

1. 用户提供绝对路径或相对路径：验证它存在且是可访问目录，转换为规范化绝对路径。
2. 用户提供项目名（例如 `ai-rag`）：运行目录查找，结合当前宿主的项目列表按真实路径核对。
3. 用户没有提供目录、找不到、存在多个候选或搜索不完整：询问用户具体目录/候选项。回答仍无法定位就继续询问，**拿到可访问的真实目录后才创建**。不得默用当前工作目录、用户主目录、自动生成目录或新 worktree 代替。

```bash
node "<当前 Skill 绝对目录>/directory.mjs" --directory "ai-rag"
node "<当前 Skill 绝对目录>/directory.mjs" --directory "/用户确认的/目录"
```

只有 `resolved` 可直接采用；其他结果须与用户核实。定位成功后告诉用户采用的绝对路径。

## 无头新建会话与查询

目录确定后，调用当前 Skill 中的启动器。它直接后台派生 `grok -s <uuid> --cwd <cwd> --output-format json -p` 执行任务，正文通过 stdin 传入，保留本机权限策略（不默认启用 `--always-approve`）；任务结束后自动记录 `session_id` 与最终回复。macOS / Linux 优先使用 `--stdin <<'EOF'` 传入正文；Windows PowerShell 5.1 建议先写入 UTF-8 文件再用 `--content-file`，短文本也可用 `--content`。

```bash
node "<当前 Skill 绝对目录>/start.mjs" --cwd "<已验证绝对目录>" --request-id "<本次任务唯一 ID>" --stdin <<'EOF'
<任务正文>
EOF
node "<当前 Skill 绝对目录>/start.mjs" --status --request-id "<原任务 ID>"
```

查询只读返回真实 `session_id`、执行状态、最终回复、结果文件以及可选人工接管命令（`cli_command`）；不会启动任务或调用模型。`starting` 只说明已请求启动，`running` 表示执行中；`completed` 表示本轮结束，业务目标是否完成须看正文；`needs_attention` 表示本机权限策略拦截了工具执行，需用户介入或调整权限；`failed` 表示已知失败（如未登录或执行报错），`unknown` 表示无法确认，均不能自行换 ID 重跑。

**向用户汇报要求**：告知用户任务已由 Grok 在后台无头执行（无需打开会话），附 `request_id` 与状态查询方式；拿到 `session_id` 后一并说明，并附可选的人工终端查看命令 `cd "<cwd>" && grok -r <session_id>`（取自 `cli_command`，方便仅在确需介入时使用；注意在 TUI 中打开后须先退出 TUI 再进行无头续接）。

同一 request_id、目录、任务、来源与回传目标只启动一次。记录保存在 `$DSH_HOME/agent-relay/background-jobs/grok/`（默认 `~/.dsh/agent-relay/background-jobs/grok/`），终态记录默认保留 30 天后由清理任务自动移除。

## 是否回传

用户只要求发送时，默认不要求对方主动回传，也不创建定时轮询。保存任务 request_id 与真实 session_id，用户追问或当前任务需要结果时再只读查询。

用户明确要求完成后回到来源会话时，启动命令增加：

```bash
--reply-agent "<claude、codex、agy、hermes 或 grok>" --reply-session-id "<真实来源会话 ID>"
```

这两个参数只把回传要求写入任务，启动器不会自动发送结果。Grok 在完成、失败或需要用户介入时调用来源 Agent 对应的发送 Skill（含同 Agent 其他会话的 `claude-notify`、`codex-notify`、`agy-notify`、`hermes-notify`、`grok-notify`），使用固定的 `<原任务 ID>:result` 发送一次结果后结束；若需要通知 DSH 则调用 `dsh-notify`。

## 向已有会话无头发送与查询

macOS / Linux 优先通过 `--stdin <<'EOF'` 传入正文；Windows PowerShell 5.1 建议写入 UTF-8 文件后用 `--content-file`，短文本也可用 `--content "<正文>"`（三者互斥）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "<目标真实会话 ID>" --request-id "<本次请求 ID>" --stdin <<'EOF'
<任务正文>
EOF
```

脚本固定发送给 Grok（`grok`），不接受切换目标 Agent 的参数。Windows PowerShell 使用同样的 Node 参数和双引号路径。

```bash
node "<当前 Skill 绝对目录>/send.mjs" --status --request-id "<原请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<原发送请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<原发送请求 ID>" --wait 30
```

`--progress` 只读本机 Grok 会话记录（`~/.grok/sessions/`），返回本次消息对应的回复与轮次状态，不触碰订阅。`observed` 仅表示历史中已观察到本次任务；`not_observed` 不证明未发送。响应同时附带只读滞留诊断字段 `target_runtime`（`idle` / `busy` / `closed` / `unknown`）、`elapsed_seconds`、`suspected_unreceived` 及 `delivery_hint`。可选 `--wait <1-120>` 在客户端按约 3 秒间隔只读轮询，进入 `completed`/`failed`、投递失败、目标已关闭或命中 `suspected_unreceived` 时提前返回，超时返回 `wait_timed_out: true`（不自动重发）。

- `sending`：正在无头提交，按需查询，不代表完成。
- `sent`：已确认写入目标 Grok 会话并由后台无头进程处理，不代表本轮已完成；请结合 `--progress` 查看实际回复。
- `rejected` / `failed`：向用户报告原因（如 `grok` CLI 不可用、会话正被活跃 TUI 持有、权限被本机策略拒绝、未登录或会话不存在/已归档）；修复后确需重新提交时，先核对旧请求，再按用户授权发送新消息。
- `unknown` 或网络超时：先查询原请求；不要换 ID 重发，也不要宣称未送达。

## 凭证与接入

向已有会话发送和按名称查找共用 `dsh-notify` 的本机配置：

1. `DSH_AGENT_RELAY_CONFIG` 指定的绝对路径；
2. `DSH_HOME/agent-relay/notification-client.json`；
3. 当前用户主目录下的 `.dsh/agent-relay/notification-client.json`。

配置由 DSH「Conch 海螺 → 配置」生成。若执行环境受沙箱限制返回 `EPERM` / `EACCES`，按当前工具流程申请本机回环访问权限后复用原 `request_id` 重试。
