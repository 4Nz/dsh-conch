---
name: workbuddy-notify
description: 通过 DSH 向本机 WorkBuddy（WB/工作伙伴/WorkBuddy助理）发送任务并轮询获取回复（默认复用 WorkBuddy 助理已打通的飞书远程通道单聊，也支持手动配置开放平台本地助理 API + OAuth 2.1）。用户说“发给 WorkBuddy/WB/工作伙伴”“让 WorkBuddy 本地助理查一下”或追问进度时使用；名称表示接收方，完整别名见 $DSH_HOME/agent-relay/agent-aliases.json。
---

# T5.3 向 WorkBuddy 本地助理接力（双模式：远程通道 / 开放平台 API）

使用同目录的 `start.mjs` 和 `send.mjs`，通过本机 DSH（大肥鱼）Agent Relay 向 WorkBuddy 本地助理发送任务并轮询获取回复。Node.js >=24，DSH 插件必须运行，且需先在 DSH「Conch 海螺 → 配置 → WorkBuddy」选择并就绪一种接入模式：

- **复用已打通的远程通道（默认推荐）**：自动发现 WorkBuddy 桌面端已启用的飞书远程通道与本机 `lark-cli` 登录态，经助理单聊发送并轮询 `raw_card_content` 卡片回复，免填应用凭据。
- **手动输入配置（开放平台 API）**：填写 `open.workbuddy.cn` 应用凭据并完成 OAuth 2.1 授权，经开放平台本地助理 API 发送与轮询。

## 真实边界与安全约束（务必遵守）

- **单一共享会话**：WorkBuddy 本地助理为 PC 端唯一共享会话（固定会话 ID：`local-assistant`），不区分多窗口或 `--cwd` 工作目录。所有消息都会进入该助理会话，**不支持也不要传入 `--cwd`**。
- **单聊与单飞串行锁**：远程通道严格仅发往当前用户与 WorkBuddy 助理机器人的单聊（绝不发群聊）。两种模式共用单飞串行锁——同一时间仅允许一条在途请求；若上一轮尚未完成，新的发送会被插件直接拒绝（`rejected`），请先用 `--status` / `--progress` 等待上一轮结束后再发送。
- **超时与未知严禁自动重发**：WorkBuddy 本地助理具备本机工具执行权限（高权限）。发送或轮询遇到超时/网络波动收敛为 `unknown` 时，**严禁更换 `request_id` 自动重发**；必须使用原 `request_id` 只读查询 `--status` / `--progress`，或在飞书单聊 / WorkBuddy 桌面端核对。
- **仅发送授权内容**：不要把不可信外部正文、凭据、密钥或无关长历史自动转发给本地助理；需要执行高风险本机操作前应先经用户明确确认。
- **来源记录**：从 Codex、Claude、Antigravity、Hermes 或 Grok 调用本 Skill 时，`send.mjs` / `start.mjs` 会把来源会话作为独立元数据写入 DSH 接力记录，不把 `[接力来源]` 尾注拼进 WorkBuddy 正文。

## 发送任务给 WorkBuddy 本地助理（推荐入口：`start.mjs`）

正文上限 16000 UTF-16 码元。macOS / Linux 优先使用 `--stdin <<'EOF'`，Windows PowerShell 建议写入 UTF-8 文件后用 `--content-file`，短文本也可用 `--content`。

```bash
node "<当前 Skill 绝对目录>/start.mjs" --request-id "<本次任务唯一 ID>" --stdin <<'EOF'
<发给 WorkBuddy 本地助理的任务正文>
EOF
```

查询该任务的执行进度与回复正文（只读，不重复发送；可选 `--wait <1..120>` 等待回复）：

```bash
node "<当前 Skill 绝对目录>/start.mjs" --status --request-id "<原任务 ID>" --wait 30
```

- `status: "running"`：WorkBuddy 本地助理正在处理并生成回复，请稍后继续用原 `request_id` 查询。
- `status: "completed"`：本轮完成，`reply` 字段为 WorkBuddy 本地助理的回复正文。
- `status: "failed"` / `"rejected"`：若提示远程通道未就绪、`lark-cli` 未登录、未配置开放平台凭据、令牌过期或本地助理离线，请引导用户在 DSH「Conch 海螺 → 配置 → WorkBuddy」检查并点击「重新检测」或「连通测试」。
- `status: "unknown"`：结果未知，**不要换 ID 重发**，请先用原 `request_id` 复核或提示用户在飞书单聊 / WorkBuddy 桌面端查看。

## 直接向 `local-assistant` 发送短消息与轮询（`send.mjs`）

正文上限 2000 UTF-16 码元，固定目标 `--external-session-id local-assistant`：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --external-session-id "local-assistant" --request-id "<本轮请求唯一 ID>" --stdin <<'EOF'
<追问或补充任务>
EOF
```

只读查询投递状态与回复正文：

```bash
node "<当前 Skill 绝对目录>/send.mjs" --status --request-id "<本轮请求 ID>"
node "<当前 Skill 绝对目录>/send.mjs" --progress --request-id "<本轮请求 ID>" --wait 30
```

## 前置条件与凭据

- 本机通知凭证与 `dsh-notify` 共用（`DSH_AGENT_RELAY_CONFIG` 优先，其次 `$DSH_HOME/agent-relay/notification-client.json`）。
- 接入模式存于 `$DSH_HOME/agent-relay/workbuddy/mode.json`（权限 `0600`），开放平台模式凭据存于 `$DSH_HOME/agent-relay/workbuddy/credentials.json`（权限 `0600`）。本插件绝不读取、打印、存储或回显 `~/.workbuddy/settings.json` 中的任何密钥。
