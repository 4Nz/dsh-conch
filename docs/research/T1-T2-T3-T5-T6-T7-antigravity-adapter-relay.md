# T1-T2-T3-T5-T6-T7 Antigravity 接入与双向接力适配

## 背景与目标

在已有 Claude、Codex 接入的基础上，扩展 `dsh-agent-relay` 支持 Google Antigravity（统一标识 `agy`，界面名称 `Antigravity`），满足以下要求：

1. **跨平台前置安装接入（Windows / macOS）**：在 DSH「前置安装接入」页面直接检测并安装 Antigravity 所需的全局 Skill 与桌面桥接 Sidecar 配置。
2. **会话订阅与通知（`poll` / `push` / `relay_send`）**：支持发现 Antigravity 本机会话、按增量或快照订阅检查进度、接收 `dsh-notify` 主动通知，并从 DSH 向原会话补充消息。
3. **四方双向接力（`agy-notify`）**：基于 `create-agent-notify` 规范实现并登记 `skills/agy-notify/`，打通 Claude、Codex、Antigravity 与 DSH 之间的已有会话消息投递、原请求进度查询和 CLI 后台新建会话。

## 本机实测依据（2026-11-26）

- **验证环境**：macOS（Darwin），Node.js `v24.14.0`，Google Antigravity 2.0 桌面端，`agy` CLI `1.1.14`。
- **数据目录与历史库**：
  - 桌面端、IDE 与 CLI 分别位于 `~/.gemini/antigravity`、`~/.gemini/antigravity-ide`、`~/.gemini/antigravity-cli`（Windows 对应 `%USERPROFILE%\.gemini\...`）。
  - `conversation_summaries.db` 包含 `conversation_summaries`（`conversation_id`、`title`、`preview`、`step_count`、`last_modified_time`、`workspace_uris`、`status`、`parent_conversation_id`、`not_fully_idle`、`killed`）及 `conversations_fts`（`archived`）。Relay 仅以 `{ readOnly: true }` 打开读取，不写外部数据库。
  - 会话记录位于 `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`；当步骤包含 `truncated_fields` 时按行读取 `transcript_full.jsonl` 还原完整正文。
- **Sidecar 与 `agentapi` 投递实测**：
  - Antigravity Sidecar 运行时自动注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 与 `ANTIGRAVITY_AGENTAPI_EXE`。
  - 专用会话实测确认：调用 `ConversationService/GetConversation` 可查询实时 `run_state` 与归档标记；对已初始化的非归档会话执行 `$ANTIGRAVITY_AGENTAPI_EXE agentapi send-message <conversation_id> <content>` 返回退出码 `0` 后，会话自动从 `RUN_STATE_RUNNING` 运行至 `RUN_STATE_IDLE`，且 `transcript.jsonl` 写入 `SYSTEM_MESSAGE`（`[Message] ... content=...`）及后续 `PLANNER_RESPONSE`。
  - 未初始化的空会话（仅调用无 `prompt` 的 `CreateConversation`）会拒绝发送，需先完成首轮初始化或改用 CLI 后台新建。
- **`agy` CLI 后台执行实测**：
  - 前置安装支持可选的「允许 agy CLI 在沙箱内自动执行终端命令」，适用于主动创建后台会话。选择 Antigravity 或发送方的 agy-notify 后可勾选。安装器备份并合并当前用户 CLI 设置中的 `enableTerminalSandbox: true` 和 `toolPermission: "proceed-in-sandbox"`。此设置适用于当前用户的其他 agy CLI 会话，可在 agy 的 `/config` 中调整。
  - `-p` 为带参选项，后台启动器使用 `agy --sandbox --output-format stream-json -p "<prompt>"`。
  - 输出 NDJSON 事件流：`init`（含 `conversation_id`）、`step_update`、`result`（`status: "SUCCESS" | "ERROR"` 与最终 `response`）。不能传未识别的模型别名（如 `flash_lite`），默认沿用用户配置的模型。

## 架构与实现要点

### 1. T1 存储迁移（SQLite v11）

- `src/storage/types.ts` 将 `Agent` 扩展为 `"claude" | "codex" | "agy"`。
- `src/storage/schema.ts` 新增 v11 迁移：在事务内启用 `PRAGMA defer_foreign_keys=ON`，重建 `relay_subscription`、`relay_message` 与 `relay_targeted_notification` 的 `CHECK(agent IN ('claude','codex','agy'))` 约束，完整保留既有数据、外键、索引与触发器。

### 2. T2 / T5 Antigravity Adapter 与 Sidecar 桥接

- **跨平台路径解析（`src/adapters/agy/paths.ts`）**：统一处理 macOS 与 Windows 的 `.gemini/config/skills`、`.gemini/config/sidecars/dsh-agent-relay`、`bridge-token`、`agy` / `agy.exe`（含 `%LOCALAPPDATA%\agy\bin\agy.exe`、`~/.local/bin/agy`、`DSH_AGY_BIN`）、桌面端 `language_server` 探测与 `file://` 工作区 URI 转换。
- **只读会话发现与增量解析（`src/adapters/agy/index.ts`、`transcript.ts`）**：合并三个运行面历史摘要，排除已归档、`killed` 及子代理会话；过滤 `/task-`、`/schedule-` 等内部唤醒消息，提取用户输入、外部注入消息与模型回复，支持增量游标与原消息进度关联。
- **桌面/IDE 会话桥接（`src/services/agy-bridge.ts`、`agy-bridge-http.ts`、`src/agy-bridge/`）**：
  - 宿主侧提供仅监听 `127.0.0.1` 的鉴权长轮询端点 `/api/agent-relay/agy-bridge/poll` 与回执端点 `/api/agent-relay/agy-bridge/result`。
  - Sidecar 客户端（`lib/agy-bridge/main.js`）读取私有 `bridge-token` 长轮询宿主指令，转发 `GetConversation` 与 `agentapi send-message`。派发后若等待回执超时，统一返回 `status: "unknown"`，防止盲目重发。
  - CLI 会话路由与状态区分（`src/adapters/agy/cli-presence.ts`、`src/adapters/agy/rex.ts`）：
    - Antigravity 2.0 桌面端 `conversation_summaries.db` 会镜像 CLI 摘要行（`source="CORTEX_TRAJECTORY_SOURCE_CLI"`），Adapter 定位与列表合并优先命中真正持有 `transcript.jsonl` / `presence/<id>.lock` 的权威 `antigravity-cli` 运行面，避免将 CLI 会话误路由至桌面 Sidecar。
    - 通过 `<cliDataDir>/presence/<session_id>.lock` 的操作系统文件锁持有检查（macOS/Linux 经 `lsof -F pn`，Windows 经独占只读检查，检查失败时保守判为 `unknown`）区分**在线持有**与**已退出** CLI 会话；即便数据库显示 `CASCADE_RUN_STATUS_IDLE`、`not_fully_idle=0`，只要终端进程持有 `.lock` 即判为 `held`，严禁并发执行 `agy --conversation` resume。
    - **已退出的 CLI 会话**：`agy-notify/send.mjs` 与 `relay_send` 均通过 `agy --conversation <id> --output-format stream-json -p <text>` 续发原会话，实时校验流事件中的 `conversation_id` 与目标一致，在 `user_input` 落盘确认后返回 `sent` 并让后台进程完成本轮回复。
    - **在线持有的 CLI 会话**：Antigravity CLI 当前不启动 `~/.gemini/config/sidecars/` 下的 Sidecar，且其内部 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` 仅对子进程可见，无官方跨进程推送接口；默认路径一律拒绝并说明持有 PID 与原因。提供显式可选参数 `--rex`（HTTP `cli_delivery: "rex"`）：跨 Rex 会话按真实持有 PID（及父进程链）匹配唯一终端面板，校验 `rex capture` 处于空闲输入提示符（拒绝运行中 `esc to cancel`、工作区信任/权限弹窗或已有草稿）且正文不含 ESC/控制字符，经 Bracketed Paste（`ESC[200~...ESC[201~`）+ `rex send-key enter` 投递并等待 `transcript.jsonl` 确认（注入后超时记 `unknown`，不回退、不重发）。

### 3. T6 前置安装接入与面板适配

- `src/services/setup.ts` 新增 `agy` 检查与安装：
  - 将 `dsh-notify`、`create-agent-notify` 及勾选的 `claude-notify` / `codex-notify` / `agy-notify` 安装到全局 `.gemini/config/skills/`（桌面端、IDE、CLI 共用）。
  - 生成 `.gemini/config/sidecars/dsh-agent-relay/sidecar.json` 与 `.gemini/config/dsh-agent-relay/bridge-token`（升级前自动备份，用户自定义非本插件配置判为 `conflict` 不覆盖；绝不自动修改用户的 `~/.gemini/config/config.json`）。
  - 安装后提示用户在 Antigravity `Settings -> Customizations -> Sidecars` 启用 `DSH Agent Relay Bridge`。
- `src/client.ts`、`src/services/relay.ts`、`src/services/push.ts`、`src/tools.ts` 同步开放 `agy` 筛选、新建订阅、详情展示与前置安装选项；实验性 `TeamRelay` 仍保持原有 `claude` / `codex` 范围不变。

### 4. T3 / T6 `agy-notify` 与四方接力

- 新增 `skills/agy-notify/`（`SKILL.md`、`send.mjs`、`directory.mjs`、`start.mjs`、`agent-notify.json`），支持：
  - 向已有可见 Antigravity 会话发送消息（`send.mjs`）、按完整标题消歧（`--resolve`）、查询投递状态（`--status`）与原请求进度（`--progress`）。
  - 无目标会话时先用 `directory.mjs` 定位真实项目目录（支持 macOS Spotlight 与 Windows PowerShell/递归回退），经用户确认后由 `start.mjs` 调用 `agy --output-format stream-json -p` 后台新建会话并按 `request_id` 防重落盘。
- 同步升级 `dsh-notify`、`claude-notify`、`codex-notify`：自动识别 `ANTIGRAVITY_CONVERSATION_ID` 作为 `agy` 来源身份（多环境变量共存时报冲突拒绝猜测），允许 `--reply-agent agy`，并在后台子进程中清理 `ANTIGRAVITY_*` 环境变量避免串味。

## 验证结果与剩余限制

- **类型检查与全量单测**：`rtk npm run typecheck` 与 `rtk npm test` 通过（覆盖路径解析、Transcript 截断恢复、Adapter 列表/快照/增量/进度、Sidecar 长轮询端到端、SQLite v10→v11 迁移、macOS/Windows 前置安装、四方接力脚本与后台启动防重）。
- **打包与隔离安装冒烟**：`rtk npm run release:prepare` 验证干净构建、文件白名单、`agy-notify` 随包清单及隔离 tarball 安装冒烟。
- **剩余未验证项（不以单测代替 T7）**：
  - 真实 DSH 宿主加载新包后的完整 T7 端到端链路（含重启对账、页面交互与 Sidecar 在线投递）需在独立 `DSH_HOME` 中另行验收。
  - Windows 真实机器上的 Antigravity 桌面端 Sidecar 连通、`agy.exe` 后台新建及文件权限继承需在 Windows 宿主实测确认。

### 2026-11-27 后台主动新建会话沙箱验收

- macOS，agy CLI 1.1.14。通过前置安装服务更新 Claude、Codex、Antigravity 已安装的 agy-notify，并启用用户级终端沙箱。比对备份后确认仅两个沙箱字段发生变化，配置权限保持 0600。
- 从 Claude 已安装的启动器创建专用 CLI 会话，在临时 Git 仓库执行 `git status --short && git log -1 --oneline`。事件流记录了实际命令及成功终态，最终回复包含独立生成的测试提交，启动记录为 `completed`。
- 另一专用会话尝试读取工作区外的目录，agy 返回明确的权限拒绝，启动器记录为 `needs_attention`。早期启动器在辅助进程持有输出管道时延迟写入完成时间；更新后增加该场景的回归测试。
- 本次验证覆盖本机 CLI 和安装服务，Windows 实机及 DSH 页面点击安装仍待单独验证。

### 2026-12-11 已有 Antigravity CLI 会话发送实测验收

- **验证环境**：macOS（Darwin），Node.js `v24.14.0`，`agy` CLI `1.5.20`，Rex `1.0.1`（API revision 31），隔离临时 `DSH_HOME` 与本机 HTTP `RelayService` + `skills/agy-notify/send.mjs`，专用 CLI 会话 `1d2d22d4-17f2-4a2f-8b0a-9eb5e54f75d8`（工作目录 `/tmp/agy-cli-exp-chv6Ad`）。
- **投递机制核实**：
  - 实测确认桌面端 `language_server` 带 `--enable_sidecars` 仅启动桌面面 Sidecar，打开的 `agy` CLI 进程不加载 Sidecar，也不向外部暴露持久 LS/IPC 端口；活跃 CLI 进程（含空闲提示符态）在 `~/.gemini/antigravity-cli/presence/<conversation_id>.lock` 持有 `flock` 文件锁，退出后由内核立即释放。
  - 实测发现 Antigravity 2.0 桌面端 `conversation_summaries.db` 会镜像 CLI 摘要行（`source="CORTEX_TRAJECTORY_SOURCE_CLI"`）且 CLI 续发会在 `USER_INPUT` 与 `PLANNER_RESPONSE` 之间写入 `sender=system` 重启提示；已修复权威运行面优先解析与 `sender=system` 过滤，并补充回归单测。
- **专用会话端到端验证结果**：
  1. **已退出 CLI 会话默认发送**：`send.mjs` 经 `agy --conversation <id> --output-format stream-json -p` 返回 `status: "sent"`（`external_ref: "agy:11"`）；同 `request_id` 重试返回 `duplicate: true` 且不重复执行；`--progress` 返回 `completed`，回复同时包含本轮口令与上一轮历史口令，确认命中原会话身份。
  2. **已退出 CLI 会话显式 `--rex`**：返回 `status: "rejected"`，明确提示会话已退出应去掉 `--rex` 直接续发。
  3. **在线持有 CLI 会话默认发送（不带 `--rex`）**：在临时 Rex 标签打开原会话后，`snapshot` 识别 `held: true` 与真实 PID，`send.mjs` 返回 `status: "rejected"`，明确拒绝并发 resume 并说明可用 `--rex` 或退出终端后再续发。
  4. **在线持有 CLI 会话显式 `--rex` 发送（含多行来源后缀）**：按持有 PID 定位唯一 Rex 终端面板并校验空闲提示符，经 Bracketed Paste + `enter` 投递后在 `transcript.jsonl` 确认落盘，返回 `status: "sent"`、`cli_delivery: "rex"`（`external_ref: "agy:14"`）；同 `request_id` 重试返回 `duplicate: true`，`--status` 与 `--progress` 只读返回 `completed` 及原会话上下文回复。测试结束后关闭临时 Rex 标签并确认 `.lock` 释放。
- **当前限制**：
  - 若已打开的 Antigravity CLI 会话运行在非 Rex 终端（如 macOS Terminal.app / iTerm2 / VS Code 集成终端）、处于运行中（`esc to cancel`）、等待工作区信任/权限审批弹窗、或输入框已有未发送草稿，当前机制会明确拒绝投递，不会并发 resume；需退出原终端后再续发或在空闲的 Rex 终端中使用 `--rex`。
  - Windows 实机下的 `presence/<id>.lock` 独占检查与非 macOS 环境上的 Rex 终端投递尚未在对应真机验收。
