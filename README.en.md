# Conch 海螺

![Conch 海螺的 Logo，大肥鱼吹响海螺](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/conch-cover.png)

[简体中文](README.md) · English · [Installation](docs/operations/T0-T1-T3-T7-plugin-release.md) · [Star](https://github.com/4Nz/dsh-conch) · [Issue](https://github.com/4Nz/dsh-conch/issues/new)

**🐚 Sound the conch and the agents come running.**

Call an agent by nickname and pass the baton with a single message. Need backup? Bring in a few more. Subscribe to progress updates and get results back in the chat where you asked. No more playing messenger.

P.S. Supports Claude Code, Codex, Antigravity, Hermes, Grok, Doubao and WorkBuddy (dual-mode: remote channel auto-discovery via Feishu or Open Platform Local Assistant API with OAuth 2.1, plus bidirectional handoff skills).

## One request, two agents

In this example, 大肥鱼 is DSH, 小克 is Claude Code, and 哈基米 is Antigravity. The team is checking a login page before release.

> Ask 小克 to check keyboard navigation and error messages while 哈基米 tests the login flow on small screens. 哈基米 can ask 豆包 about on-screen keyboards. Have both agents report back here.

![在 DSH 的登录页发布前检查会话里，同时通知小克和哈基米，并追问两边的进展](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/session-handoff.png)

Ask “Can we ship tonight?” in the same conversation. 小克 confirms keyboard navigation works, but 哈基米 finds that the on-screen keyboard covers the login button. Ask 哈基米 to follow up in the original session with the reproduction steps already at hand.

![同一个 DSH 会话汇总两边的检查结果，用户让哈基米在原会话继续修复小屏登录问题](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/session-results.png)

*Both screenshots come from the same DSH demo conversation. The conversation and the three panel views use sample data in the Chinese interface.*

## Getting started

1. Search and install **`@nz_in_dva/dsh-conch`** (大肥鱼吹海螺) directly from the DSH plugin market, or install and enable the [prebuilt `.tgz` package](https://github.com/4Nz/dsh-conch/releases/latest) via DSH's plugin manager, then restart DSH.
2. Open **Conch 海螺 → 配置**, select each agent you want to use and check its installation status. Follow the prompts to install or repair the integration. For Doubao, choose a mode and sign in.
3. Follow the [project setup guide](docs/operations/T0-T1-T3-T7-plugin-release.md) (in Chinese) and check the names under **配置 → 昵称与维护**. Identify an existing session by its unique full title or ID. Confirm the working directory before launching a new local session.

## 订阅 · Follow external sessions

> Check the Codex session “Login regression tests” every five minutes. Let me know if a test fails, all tests pass, or you need a decision.

![订阅页按会话列出订阅中、接收中、已暂停和已结束的记录](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/subscriptions.png)

Subscribe using natural language or **订阅 → 新建订阅**. Let DSH plan or apply your check interval. Pause directly from the DSH sidebar session row. A top banner in the chat lets you resume with one click within the 24-hour window.

- One DSH conversation can follow multiple external sessions, while each external session (`agent + external_session_id`) has at most one active topic at a time. Stop the current subscription before switching topics. Pausing still holds the slot.
- Monitoring lasts at most 24 hours from creation (pausing or restarting does not extend it).
- Send investigation results or additional instructions directly from DSH back to the original external session with explicit delivery receipts.

> *"Tell that Codex session to add regression tests for login failures first and hold off on committing."* / *"Stop following this session."*

### Ask external agents to notify DSH

External agents send results or troubleshooting requests back to DSH (default route or targeted to a named DSH session), displaying an unread marker on receiving sessions in the sidebar.

> *"Send the build and load-test summary to the DSH conversation 'Release Discussion'."*

Other DSH clients must connect to the same DSH service and have access to the conversation. The machine running DSH and the external agents must stay powered on and awake with required local services running.

## 接力 · Track each branch

The first conversation shows the login check in progress. Claude has reported back and Antigravity is still testing, so the task shows **1/2 已回传**. Doubao’s research appears under Antigravity, the agent that requested it.

![接力页展开登录页发布前检查，显示 DSH 交给 Claude 和 Antigravity 的两个分支，以及 Antigravity 交给豆包的下游任务](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/relay-tree.png)

Select a branch to review the request, delivery, and reply. The first page refreshes every five seconds while visible. Paging through older tasks pauses automatic refresh. Choose **回到最新** to resume it.

"Sent" or HTTP `202` only confirms acceptance or delivery. When an outcome is `unknown`, inspect the original request or session instead of retrying with a new `request_id`.

Direct handoffs between external agents use the local Relay HTTP endpoint. See the [T7.6 validation notes](https://github.com/4Nz/dsh-conch/blob/main/docs/research/T3.4-T6.6-T7.6-visible-handoff-validation.md) (in Chinese).

## 配置 · Nicknames and history

**配置 → 昵称与维护** and **DSH 设置 → Conch 海螺** share the same settings. Here 小克 is an alias for Claude Code and 哈基米 is the primary nickname for Antigravity.

![配置页左侧列出六个 Agent 的接入状态，右侧显示大肥鱼、哈基米、小克等昵称和历史清理设置](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/aliases-maintenance.png)

| DSH 设置 → Conch 海螺 | Key | Default |
| --- | --- | --- |
| 昵称与别名 | `aliases` | 3 visible, up to 20 per agent |
| 自动清理历史 | `auto_cleanup` | On startup and every 24 hours |
| 接力记录保留期 | `relay_retention_days` | 30 days, with pending chains retained |
| 订阅记录保留期 | `subscription_retention_days` | 7 days, manual cleanup of ended or expired subscriptions only |

### Agent setup

Install the bundled `dsh-agent-relay` skill in your DSH project for conversational subscription management. Local agent setup installs `dsh-notify` and `create-agent-notify` by default.

For handoffs between external agents, select the sender on the left and enable the skill named after the recipient. For example, enable `claude-notify` for Codex to send to Claude and `codex-notify` for Claude to reply to Codex.

| Agent | Skill | Prerequisite setup |
| --- | --- | --- |
| Claude Code | `claude-notify` | Forwarding to terminal-held sessions requires enabling channel. Open a new terminal (or reload your shell profile after exiting Claude), start `claude` / `claude --resume`, and run the connectivity test to verify `ack`. |
| Codex | `codex-notify` | If you only have Codex Desktop installed without the standalone CLI, the first Install / Repair run automatically installs `@openai/codex` globally via npm. Sending and desktop-visible session creation require an available local daemon. |
| Antigravity | `agy-notify` | Enable **`DSH Agent Relay Bridge`** in Antigravity's **Automations (Sidecars)** panel for sending to existing desktop/IDE sessions or desktop-visible creation. |
| Hermes | `hermes-notify` | Checks `hermes --version` and installs skills into `$HERMES_HOME/skills/` without channel, Sidecar, or modifying `config.yaml`. |
| Grok | `grok-notify` | Checks `grok --version` and `~/.grok/auth.json` (or `XAI_API_KEY`), installs skills into `~/.grok/skills/`, checks `~/.grok/active_sessions.json` to prevent concurrent writes with active TUI processes, and preserves local permission policies. |
| Doubao · 云端网页模式 | `doubao-notify` | Multi-turn continuation is restricted to Relay-created Doubao sessions. Reuse the same `session_id` for follow-ups. No directory is required. |
| Doubao · 本地 CLI 模式 | `doubao-notify` | `doubao login` · `--cwd` · Session discovery, history subscriptions and multi-turn follow-ups. |
| WorkBuddy · 双模式（远程通道 / 开放平台 API） | `workbuddy-notify` | Two mutually exclusive modes under **Conch 海螺 → 配置 → WorkBuddy**: **(1) Remote Channel (default & recommended)** auto-discovers WorkBuddy's enabled remote channel (currently Feishu via local `lark-cli` DM, extensible to DingTalk) with zero manual credential inputs and one-click connectivity test; **(2) Open Platform API** uses manual `open.workbuddy.cn` credentials with OAuth 2.1 PKCE. Supports bidirectional handoff skills by installing `dsh-notify`, `create-agent-notify`, and other notify skills into `~/.workbuddy/skills`. Both modes share the single `local-assistant` session, single-flight serial lock, and `unknown`-on-timeout protection. |

## Starting a handoff from Claude Code

With the Agent Relay channel enabled, Claude Code can ask DSH for help and receive a reply in the same terminal session.

> Ask 大肥鱼 to fix the two sample issues and report back here so I can rerun the tests.

![旧版实测截图节选，Claude 发出请求后等待，DSH 修复并回传，Claude 在原终端会话收到回复](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/claude-handoff.png)

*These excerpts from three earlier screenshots show Claude waiting, DSH reporting a fix, and Claude receiving an update.*

## Usage notes and boundaries

- Node.js 24 or later. DSH and local agents run on the same machine under the same user account. Declared DSH range `>=0.2.0 <0.5.0`.
- Relay credentials are generated locally in a private directory and used only over `127.0.0.1` with redirects disabled and no external telemetry. External session content is treated strictly as data, never as authorization for new actions.
- Uninstalling keeps local data. Back up offline per the [upgrade guide](docs/operations/T0-T1-T3-T7-plugin-release.md) before upgrading across schema migrations.
- The built-in `TeamRelay` task-routing engine is disabled and hidden in the UI by default starting in `0.4.1` while standalone Doubao handoff and historical tool cards remain supported.

## Contributing

Issues and PRs are welcome—especially new agent adapters (via `create-agent-notify` + backend adapters), OS/environment compatibility fixes (macOS, Windows, Linux), and documentation improvements.

The bundled **`create-agent-notify`** skill helps scaffold, register (`scripts/register.mjs`), and safely install (`scripts/install.mjs`) new `<agent>-notify` handoff skills following the [integration contract](skills/create-agent-notify/references/contract.md). Full new-agent support also requires implementing the corresponding backend adapter, schema validation/migration, and tests before marking it `ready`.

Merging to the default branch requires a PR, resolved review discussions, and passing package checks on Linux, macOS, and Windows. Locally, run `npm ci` and `npm run release:prepare` with Node.js 24+. Real-agent smoke tests create dedicated sessions and may incur model costs, so they are not required for ordinary PRs. Never commit credentials or private session transcripts.

Licensed under the [Apache License 2.0](LICENSE). Third-party dependencies follow their respective licenses.
