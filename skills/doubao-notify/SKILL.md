---
name: doubao-notify
description: 向豆包（小豆包/豆宝/豆子/豆姐/豆糕/包子/doubao）单向提问、调研并复用会话 ID 持续多轮追问；支持可选 --deep-think 深度思考及只读查回复。用户说“问豆包/豆姐/豆糕”“发给豆包”“让豆包查一下”或继续追问时使用；名称表示接收方，完整别名见 $DSH_HOME/agent-relay/agent-aliases.json。
---

# T2-T3-T4-T6-T7 向豆包单向会话接力

使用同目录的 `start.mjs` 和 `send.mjs`，通过本机 DSH（大肥鱼）Agent Relay 向豆包（`doubao`，别名小豆包/豆宝/豆子/豆姐/豆糕/包子）创建新会话或继续多轮对话。无需工作目录，不创建订阅关注或 DSH 接收会话。Node.js >=24，DSH 插件必须运行且已在「前置安装接入」（勾选 `doubao-notify`）或「设置 → TeamRelay」中完成豆包登录。

## 单向与会话归属边界

- **单向接收**：豆包为云端对话助手，无法主动调用 `dsh-notify` 或回传给来源 Agent；不需要也不支持 `--reply-agent`、`--reply-session-id` 或来源会话参数。发送后由当前 Agent 通过 `--status` / `--progress` 主动获取豆包回复。
- **仅续聊本插件创建的会话**：不支持向你在豆包 App/网页里自行创建的历史会话发消息。首次针对某个话题向豆包提问时用 `start.mjs` 新建会话；拿到 `session_id` 后，**同一话题的后续追问必须复用该 `session_id` 调用 `send.mjs`**，避免一问一会话。
- **多会话防串话确认**：当当前会话中已创建过 **2 个及以上豆包会话**且用户未明确指出继续追问哪一个话题（或是否新开会话）时，**严禁猜一个 `session_id` 直接发送**；必须先按「编号 + 标题/话题 + 短 ID（前 8 位）」列出已有豆包会话（并注明可新建会话），等用户确认后再发送。
- **同会话串行**：同一豆包会话上一轮回复仍在生成时，续聊会被拒绝；请先查询上一轮完成再发下一条。
- **深度思考开关（默认关闭）**：默认使用豆包快速模型（不开启深度思考）。仅在需要复杂逻辑推理、方案对比或用户明确要求时，附加 `--deep-think` 参数开启深度思考；同一会话内可按轮次自由开关。
- **仅发送授权内容**：不要发送凭证、内部密钥或无关整段历史。为每次逻辑消息生成唯一 `request_id`（例如随机 UUID），同一请求重试或查询保持 ID 不变。

## 新建豆包会话（首轮）

当当前任务还没有已创建的豆包会话 ID 时，调用 `start.mjs` 创建豆包会话并发送首条消息（正文上限 16000 UTF-16 码元）。macOS / Linux 优先使用 `--stdin <<'EOF'`，Windows PowerShell 建议写入 UTF-8 文件后用 `--content-file`，短文本也可用 `--content`：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --title "<简短中文标题>" --stdin <<'EOF'
<发给豆包的问题正文>
EOF
```

需要开启深度思考时增加 `--deep-think`（默认不传）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --title "<简短中文标题>" --deep-think --stdin <<'EOF'
<需要深度思考的问题正文>
EOF
```

创建后会立即返回豆包 `session_id` 和网页打开链接 `view_url`（`https://www.doubao.com/chat/<session_id>`）。随后查询首轮回复（只读，不重复发送）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --status --request-id "<原任务 ID>"
```

- `status: "running"`：豆包仍在生成回复（开启深度思考时通常需要几秒到数十秒），请间隔几秒再次 `--status`。
- `status: "completed"`：本轮完成，`reply` 字段为豆包完整回答。
- `status: "failed"` / `"rejected"`：如提示尚未登录豆包，引导用户在 DSH「前置安装接入」（勾选 `doubao-notify`）或「设置 → TeamRelay」完成豆包登录。
- `status: "unknown"`：结果未知，不要换 ID 重发，请提示用户在 `view_url` 核对。

## 在同一豆包会话中持续多轮对话

拿到 `session_id` 后，同一话题的后续追问**必须**调用 `send.mjs` 发往同一个 `session_id`（正文上限 2000 UTF-16 码元）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "<豆包会话 ID>" --request-id "<本轮请求唯一 ID>" --stdin <<'EOF'
<追问或补充要求>
EOF
```

本轮需要开启深度思考时同样加上 `--deep-think`（默认关闭）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "<豆包会话 ID>" --request-id "<本轮请求唯一 ID>" --deep-think --stdin <<'EOF'
<需要深度思考的追问>
EOF
```

查询本轮投递状态与回复正文（只读，不触碰外部网络）：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --status --request-id "<本轮请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<本轮请求 ID>"
```

## 按标题查找本插件创建的豆包会话

如果只记得之前由本插件创建时指定的会话标题，可用 `--resolve` 在本地登记表中查找：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --resolve --session-name "<完整会话标题>"
```

仅 `unique` 且返回单个候选时可直接采用其 `id` 续聊；`ambiguous` 或 `not_found` 时向用户确认，不要猜测 ID。

## 向用户汇报要求

无论是新建豆包会话、同一会话续聊还是返回豆包回答，**回复末尾应附带豆包查看链接** `https://www.doubao.com/chat/<session_id>`（取自 `view_url` / `view_hint`）以及该会话 ID，方便用户在豆包网页或客户端直接查看或继续追问。

## 凭证与接入

共用 `dsh-notify` 的本机通知配置（`DSH_AGENT_RELAY_CONFIG` 优先，其次 `$DSH_HOME/agent-relay/notification-client.json`，默认 `~/.dsh/agent-relay/notification-client.json`），以及本机已保存的豆包登录态（可在「前置安装接入」勾选 `doubao-notify` 直接扫码/短信登录，无需启用 TeamRelay）。
