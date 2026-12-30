---
name: doubao-notify
description: 向豆包（小豆包/豆宝/豆子/豆姐/豆糕/包子/doubao）提问、调研或派发本地 CLI 任务并复用会话 ID 持续多轮追问；按前置安装中的豆包模式自动分流（云端网页模式支持 --deep-think；本地 CLI 模式支持 --cwd/--model/--effort 及进度查询）。用户说“问豆包/豆姐/豆糕”“发给豆包”“让豆包查一下”或继续追问时使用；名称表示接收方，完整别名见 $DSH_HOME/agent-relay/agent-aliases.json。
---

# T2-T3-T4-T6-T7 向豆包会话接力（支持云端网页与本地 CLI 双模式）

使用同目录的 `start.mjs` 和 `send.mjs`，通过本机 DSH（大肥鱼）Agent Relay 向豆包（`doubao`，别名小豆包/豆宝/豆子/豆姐/豆糕/包子）创建新会话或继续多轮对话。Node.js >=24，DSH 插件必须运行。

豆包接入在 DSH「Conch 海螺 → 配置 → 豆包」中采用**二选一模式控制**（默认**云端网页模式**，可切换为**本地 CLI 模式**，切换模式不删除另一套凭据）：

## 模式差异与参数边界

| 能力 | 云端网页模式（`web`，默认） | 本地 CLI 模式（`cli`） |
|---|---|---|
| 登录态 | 独立浏览器扫码/短信登录（私有 Cookie） | 本机 `@bytedance/doubao-cli` 终端 `doubao login` 扫码登录（与网页版独立） |
| 新建目录 `--cwd` | **不需要也不接受** | **必填**（须为确认后的真实工作目录） |
| 推理 / 模型参数 | 可选 `--deep-think`（默认关闭） | 可选 `--model <模型>`、`--effort <强度>`、`--permission-mode <模式>`（不使用 `--deep-think`） |
| 会话发现与续聊 | 仅续聊本插件创建的豆包会话 | 支持跨端全量会话发现、续聊、历史导出与会话桥梁订阅 |
| 回传边界 | 单向云端接收，用 `--status` / `--progress` 查回复 | 默认用 `--status` / `--progress` 查回复；可选 `--attach-dsh-notify` 挂载 `dsh-notify` |

## 通用规则

- **复用同一会话 ID**：首次针对某个话题提问用 `start.mjs` 新建会话；拿到 `session_id` 后，**同一话题的后续追问必须复用该 `session_id` 调用 `send.mjs`**，避免一问一会话。
- **多会话防串话确认**：当当前会话中已创建过 **2 个及以上豆包会话**且用户未明确指出继续追问哪一个话题（或是否新开会话）时，**严禁猜一个 `session_id` 直接发送**；必须先按「编号 + 标题/话题 + 短 ID（前 8 位）」列出已有豆包会话（并注明可新建会话），等用户确认后再发送。
- **同会话串行**：同一豆包会话上一轮仍在执行时请等待完成再发下一条。
- **来源记录**：从 Codex、Claude、Antigravity、Hermes 或 Grok 调用本 Skill 时，`send.mjs` / `start.mjs` 会把当前来源会话作为独立元数据写入 DSH 接力记录，不把路由尾注拼进豆包正文。若多来源环境变量冲突且未显式传入 `--source-agent`/`--source-session-id`，会自动降级为省略来源并输出警告，也可用 `--omit-source` 显式跳过。
- **仅发送授权内容**：不要发送凭证、内部密钥或无关整段历史。为每次逻辑消息生成唯一 `request_id`（例如随机 UUID），同一请求重试或查询保持 ID 不变。

## 新建豆包会话（首轮）

正文上限 16000 UTF-16 码元。macOS / Linux 优先使用 `--stdin <<'EOF'`，Windows PowerShell 建议写入 UTF-8 文件后用 `--content-file`，短文本也可用 `--content`。

### 云端网页模式（默认）

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --title "<简短中文标题>" --stdin <<'EOF'
<发给豆包的问题正文>
EOF
```

需要深度思考时增加 `--deep-think`（默认不传）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --title "<简短中文标题>" --deep-think --stdin <<'EOF'
<需要深度思考的问题正文>
EOF
```

### 本地 CLI 模式

先确认真实工作目录后再传 `--cwd`，可选指定 `--model`（默认 `Auto`）、`--effort`（`none|minimal|low|medium|high|xhigh|max`）、`--permission-mode`（`ask_always|ask_risky|always_allow`）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --cwd "<已确认的真实目录>" --title "<简短中文标题>" --model "Auto" --stdin <<'EOF'
<交给豆包 CLI 的任务正文>
EOF
```

查询首轮回复（只读，不重复发送）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --status --request-id "<原任务 ID>"
```

- `status: "running"`：豆包仍在生成回复，请间隔几秒再次 `--status`。
- `status: "completed"`：本轮完成，`reply` 字段为豆包完整回答。
- `status: "failed"` / `"rejected"`：若提示未登录，网页模式引导用户在 DSH「Conch 海螺 → 配置 → 豆包」点击「登录豆包」；CLI 模式引导用户在终端运行 `doubao login` 完成扫码登录。
- `status: "unknown"`：结果未知，不要换 ID 重发，请提示用户核对原会话。

## 在同一豆包会话中持续多轮对话

拿到 `session_id` 后，同一话题的后续追问**必须**调用 `send.mjs` 发往同一个 `session_id`（正文上限 2000 UTF-16 码元）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "<豆包会话 ID>" --request-id "<本轮请求唯一 ID>" --stdin <<'EOF'
<追问或补充要求>
EOF
```

- 网页模式需要深度思考时可加 `--deep-think`。
- CLI 模式可选传 `--cwd`、`--model`、`--effort`、`--permission-mode` 或 `--attach-dsh-notify`。

查询本轮投递状态与回复正文（只读）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --status --request-id "<本轮请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<本轮请求 ID>"
```

## 按标题查找豆包会话

```bash
node "<当前 Skill 绝对目录>/send.mjs" --resolve --session-name "<完整会话标题>"
```

仅 `unique` 且返回单个候选时可直接采用其 `id` 续聊；`ambiguous` 或 `not_found` 时向用户确认，不要猜测 ID。

## 向用户汇报要求

无论是新建豆包会话、同一会话续聊还是返回豆包回答，**回复末尾应附带豆包查看链接** `https://www.doubao.com/chat/<session_id>`（取自 `view_url` / `view_hint`；CLI 模式同时附带 `doubao --resume <session_id>`）以及该会话 ID，方便用户直接查看或接管。

## 凭证与接入

共用 `dsh-notify` 的本机通知配置（`DSH_AGENT_RELAY_CONFIG` 优先，其次 `$DSH_HOME/agent-relay/notification-client.json`，默认 `~/.dsh/agent-relay/notification-client.json`），以及 DSH「Conch 海螺 → 配置 → 豆包」中选择的激活模式与对应登录态。
