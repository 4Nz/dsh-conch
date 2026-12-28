# DSH Conch

[简体中文](README.md) | English

One conch from the big fish 🐚 summons Claude Code, Codex, Antigravity, Hermes, Grok, Doubao, and more: quiet when nothing's new, bubbles up when it matters, less window-switching and copy-pasting — heavy work runs on your desk while you chat from your phone.

1. **Follow external sessions:** Tell DSH in natural language which session to watch, what matters, and how often to check. Receive updates when relevant changes happen and stay quiet otherwise; hover a receiving session in the DSH sidebar to pause monitoring immediately and resume from the top chat banner with one click.
2. **Send messages back to external sessions:** Add follow-up requirements directly in DSH and forward them to a specific Claude Code, Codex, Antigravity, Hermes, Grok, or other external session, backed by a zero-pollution readiness probe before enqueueing.
3. **Receive proactive notifications:** Ask an external agent to notify DSH when a run finishes or hits a blocker—either to its default DSH session or to a specific named session—with unread indicators in the DSH sidebar.
4. **Cross-agent & peer-session handoff (optional):** Install `claude-notify`, `codex-notify`, `agy-notify`, `hermes-notify`, `grok-notify`, or `doubao-notify` so agents can message each other (or another session of the same agent, with self-send guards) or start new tasks with viewing guidance and read-only progress checks (Codex and Antigravity prefer desktop-visible creation, Hermes and Grok run headless in the background, and Doubao supports one-way cloud sessions with continuous multi-turn follow-ups and optional deep thinking).
5. **Compose freely with DSH tools:** Combine Relay updates with tools already configured in DSH—such as team IM, SMS alerts, internal logs/database checks, ticket creation, or forwarding to another agent.
6. **TeamRelay mode (experimental, hidden by default):** Built-in `TeamRelay` task-routing engine is disabled and hidden in the UI by default starting in `0.4.1` while standalone Doubao handoff and historical tool cards remain supported.

## When to use it

- **Follow long tasks after leaving your desk:** Keep agents fixing bugs or running tests on your work computer while you check progress from another DSH client or route alerts through your configured IM / SMS tools.
- **Minimize interruptions during meetings:** Watch only failures, blockers, and decisions that need your input, and review updates when you are ready.
- **Bridge internal troubleshooting with local coding:** Let DSH check production service errors and query databases (or file a permission ticket when access is missing), then forward findings back to local Claude, Codex, or agy to draft the fix.
- **Add instructions mid-task:** Send follow-up requirements from DSH to an ongoing review or refactor without switching windows.
- **Chain multiple agents freely:** Hand a design off from Codex to Claude for review, have agy debug a build script, run Hermes headlessly in the background, or ask Doubao for research—and notify DSH when done.

> Other DSH clients must connect to the same DSH service and have access to the conversation. The machine running DSH and the external agents must stay powered on and awake with required local services running.

## Supported agents and capabilities

| Agent | Supported surfaces | Session discovery & subscription | Sending to existing sessions | Proactive notify to DSH | Cross-agent handoff & new sessions |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | **CLI** | Supported (read-only local transcripts) | Terminal-held sessions require **Agent Relay channel** (queued, delivered when idle, waits for `ack`); unheld sessions can use `claude -p --resume` from DSH | `dsh-notify` | `claude-notify` (direct send to visible sessions; CLI background launch after directory confirmation, with optional macOS visible terminal launcher) |
| **Codex** | **Desktop / CLI** | Supported (prefers local daemon; read-only fallback via `codex app-server --listen stdio://`) | Existing desktop/CLI sessions via local daemon official queue (`queue/add`); fallback history reader is read-only; Relay dedicated sessions support `turn/start` | `dsh-notify` | `codex-notify` (direct send to visible sessions; prefers desktop-visible creation with optional lock-free queue, automatic CLI fallback when offline) |
| **Antigravity (`agy`)** | **Desktop / CLI (incl. IDE)** | Supported (read-only `conversation_summaries.db` and `transcript.jsonl`; bridge not required) | Desktop/IDE sessions require enabling **`DSH Agent Relay Bridge`** in Antigravity Automations (Sidecars); exited idle CLI sessions support CLI continuation with lock-file concurrency guards | `dsh-notify` | `agy-notify` (direct send to online desktop/IDE sessions or exited CLI sessions; prefers desktop-visible creation via online Sidecar, automatic `agy` CLI background fallback when offline) |
| **Hermes** | **Headless CLI** | Supported (read-only `$HERMES_HOME/state.db`; no interactive terminal/desktop required) | Serialized headless `hermes chat -Q --resume` continuation without channel or Sidecar | `dsh-notify` | `hermes-notify` (direct send to existing sessions; headless `hermes chat -Q --in <cwd>` background creation after directory confirmation) |
| **Grok (`grok`)** | **Headless CLI** | Supported (read-only `$GROK_HOME/sessions/session_search.sqlite`, `summary.json`, `chat_history.jsonl`, and `active_sessions.json`) | Per-session serialized headless `grok -r <id> --output-format json -p` via stdin (preserves local permissions without `--always-approve`); blocks writes when held by an active TUI process | `dsh-notify` | `grok-notify` (direct send to idle existing sessions; headless `grok -s <uuid> --cwd <cwd> --output-format json -p` background creation after directory confirmation) |
| **Doubao (`doubao`)** | **Web / Cloud (one-way receiver)** | Tracks Relay-created Doubao sessions and turns locally (no full cloud history scraping) | Multi-turn continuation restricted to Relay-created Doubao sessions | N/A (cloud one-way) | `doubao-notify` (no working directory required; creates a cloud session with web URL, reuses the same `conversation_id` for multi-turn follow-ups, supports optional `--deep-think` off by default) |

> Support for additional external agents is planned—PRs adding new adapters as well as OS/environment fixes (macOS, Windows, Linux, terminals, shells, paths, and sandboxes) are very welcome.

## Showcase

The screenshots below show the Chinese interface with sensitive project details sanitized.

### Subscribe to progress and quick-pause from the sidebar

Subscribe using natural language, let DSH plan or apply your check interval, and pause directly from the DSH sidebar session row (or pick individual subscriptions in the hover card) without triggering extra model turns or touching non-Relay schedules. A top banner in the chat lets you resume with one click within the 24-hour window.

![Subscribing to an external session and pausing monitoring in DSH](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/dsh-subscribe-and-pause.png)

### Multi-agent handoff in action

DSH, Claude, Codex, and Antigravity can hand off tasks back and forth without manual copy-pasting:

- DSH receiving the execution request from Claude, fixing both issues, and sending results back to Claude:

![DSH receiving a handoff request from Claude, fixing issues, and replying back](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/relay-handoff-dsh-fix.png)

- Claude CLI receiving the live `agent-relay` channel update and immediately running follow-up verification:

![Claude CLI receiving a live agent-relay channel message and continuing execution](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/relay-handoff-claude-receive.png)

- Claude CLI coordinating while waiting for DSH fixes and Codex runner updates:

![Claude CLI waiting for DSH and Codex handoff updates](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/relay-handoff-wait.png)

### Task Tracking and Prerequisite Setup

Monitor Claude, Codex, Antigravity, Hermes, and Doubao sessions, topics, planned check intervals, and recent checks in Task Tracking (任务跟踪), and open the two-column Prerequisite Setup (前置安装接入) drawer to auto-detect local agents and check/install skills, local credentials, Doubao sign-in and distribution, bridge configs, optional relay skills, and Antigravity CLI sandbox settings.

![DSH Task Tracking panel and Prerequisite Setup drawer for Claude, Codex, and Antigravity](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/prerequisite-setup.png)

### Proactive notifications, targeted delivery, and sidebar unread indicators

External agents send results or troubleshooting requests back to DSH (default route or targeted to a named DSH session), displaying an unread marker on receiving sessions in the sidebar.

![External agent proactive notification delivered to DSH with sidebar unread marker](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/dsh-notify-and-unread.png)

### Forward findings or follow-up instructions from DSH

Send investigation results or additional instructions directly from DSH back to the original external session with explicit delivery receipts.

![Forwarding troubleshooting findings from DSH back to an external session](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/dsh-send-to-external.png)

### TeamRelay mode (experimental, hidden by default)

> Starting in `0.4.1`, `preset-team-relay` and the **Settings → TeamRelay (Experimental)** entry are disabled/hidden by default while historical tool cards and standalone Doubao handoff remain supported. Preview below:

![DSH TeamRelay experimental settings for routing task types across agents](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/team-relay.png)

## Getting started

### 1. Requirements and installation

- **Runtime:** Node.js 24 or later; DSH and local agents (Claude Code / Codex / Antigravity / Hermes) run on the same machine under the same user account.
- **Compatibility:** Declared DSH range `>=0.2.0 <0.5.0` (compatible with DSH Desktop and Web `0.2.x` / `0.3.x` / `0.4.x`, tested and adapted through Desktop `0.4.0-rc.1`). Full real-host acceptance across all versions and OSes is ongoing; verify on a dedicated profile first.
- **Install plugin:** Search and install **`@nz_in_dva/dsh-conch`** (DSH Conch) directly from the DSH plugin market, or install and enable the prebuilt `.tgz` package via DSH's plugin manager, then restart DSH.
- **Install DSH skill:** Install the bundled `dsh-agent-relay` skill into the project used by DSH. See the [installation, skill configuration, and upgrade guide](docs/operations/T0-T1-T3-T7-plugin-release.md) (in Chinese) for full details.

### 2. Prerequisite setup

Open Task Tracking → Prerequisite Setup (任务跟踪 → 前置安装接入) to launch the two-column setup drawer: the left rail shows live status for all 6 agents (Claude Code, Codex, Antigravity, Hermes, Grok, and Doubao) with one-click repair across connected agents, and optional handoff skills are pre-selected automatically based on locally detected agents. Clicking Install / Repair (安装 / 修复) generates private local credentials and installs `dsh-notify` and `create-agent-notify` by default.

- **Claude Code (CLI):** Forwarding to terminal-held sessions requires enabling channel. Open a new terminal (or reload your shell profile after exiting Claude), start `claude` / `claude --resume`, and run the connectivity test to verify `ack`. Before sending, a zero-pollution readiness probe checks channel readiness and fails fast with actionable guidance if missing.
- **Codex (Desktop / CLI):** If you only have Codex Desktop installed without the standalone CLI, the first Install / Repair run automatically installs `@openai/codex` globally via npm. On Windows, if PowerShell's execution policy blocks the npm-generated `codex.ps1` (`PSSecurityException`), setup backs up and removes `codex.ps1` so PowerShell resolves to the sibling `codex.cmd` without changing system execution policy (re-run Install / Repair or run `codex.cmd` if a future npm upgrade regenerates `.ps1`). Sending and desktop-visible session creation require an available local daemon; without it, history remains read-only and new tasks fall back to CLI background execution.
- **Antigravity (Desktop / CLI, incl. IDE):** Skills and Sidecar config are written to global `.gemini/config/` (macOS & Windows). Prerequisite Setup includes an illustrated reminder to enable **`DSH Agent Relay Bridge`** in Antigravity's **Automations (Sidecars)** panel for sending to existing desktop/IDE sessions or desktop-visible creation (not required for proactive notifications, history subscriptions, or continuing exited CLI sessions). You can optionally enable `agy` CLI sandbox execution on the Antigravity tab.
- **Hermes (Headless CLI):** Checks `hermes --version` and installs skills into `$HERMES_HOME/skills/` without channel, Sidecar, or modifying `config.yaml`, with read-only checks for model config, local terminal backend, and session encryption.
- **Grok (Headless CLI):** Checks `grok --version` and `~/.grok/auth.json` (or `XAI_API_KEY`), installs skills into `~/.grok/skills/`, checks `~/.grok/active_sessions.json` to prevent concurrent writes with active TUI processes, and preserves local permission policies.
- **Doubao (One-way Cloud Receiver):** No client-side installation is needed on Doubao. Select the standalone **Doubao** tab in Prerequisite Setup to sign in (isolated browser window + private local cookie file, no TeamRelay required), verify status, and distribute `doubao-notify` to your local agents in one click.

> Tip: Customizable nicknames for all 7 agents (DSH, Antigravity, Claude, Codex, Hermes, Grok, and Doubao) are stored in `$DSH_HOME/agent-relay/agent-aliases.json` with conflict isolation and live sync to Claude's persistent rules.

### 3. Follow, forward, and compose workflows in DSH

Speak naturally in DSH—you can combine subscriptions with any notification channels or internal tools already available in DSH:

- **Follow tests after work:** *"I'm heading out. Follow the Codex session fixing the login issue every 5 minutes and let me know about test results or blockers."*
- **Escalate urgent blockers:** *"I'm going into a meeting. Watch the Claude code review session for blockers only; leave normal updates here, and message me via my work IM (or SMS) if tests fail."*
- **Troubleshoot internally, then hand off for a fix:** *"Check the production order service errors and verify the affected records in the prod database (file a read-only access ticket first if needed). Once you have the findings, forward them to my Codex or agy session to draft a fix."*
- **Add instructions / stop following:** *"Tell that Codex session to add regression tests for login failures first and hold off on committing."* / *"Stop following this session."*

### 4. Ask external agents to notify DSH

Once installed, simply say so in plain language—the agent automatically invokes `dsh-notify`:

- *"I'm stepping away. Notify DSH when tests finish or if you hit a blocker, with a summary of what needs my confirmation."*
- *"Send the build and load-test summary to the DSH conversation 'Release Discussion'."*
- *"Ask DSH to inspect the production order service errors and check the prod database (filing a ticket if access is needed), then send the findings back so I can draft the fix."*

### 5. Cross-agent handoff (optional)

Enable `claude-notify`, `codex-notify`, `agy-notify`, `hermes-notify`, or `doubao-notify` in Prerequisite Setup (the name indicates the receiver) and describe the handoff naturally:

- *"Send this API proposal to Claude's 'API Review' session and have it send the feedback back to me."*
- *"Have agy open a new task in `my-project` to debug the build script and notify DSH when done."*
- *"Ask Doubao to look up the latest docs and keep following up in the same Doubao conversation (enable deep thinking if needed)."*

Messages route directly through the local Relay HTTP endpoint without going through the DSH model, running a read-only readiness probe before enqueueing. Bidirectional skills (`claude-notify`, `codex-notify`, `agy-notify`, `hermes-notify`) also support messaging another session of the same agent while blocking self-sends to the current session ID. Local agents confirm a real target directory before creating new tasks (Codex and Antigravity prefer desktop-visible creation with automatic CLI fallback; Claude and Hermes create headless CLI sessions; `agy-notify` also supports lock-guarded continuation of exited CLI sessions). `doubao-notify` requires no directory, creates a cloud session with a web link, reuses the same `conversation_id` for continuous multi-turn follow-ups, and supports optional `--deep-think` (off by default) with read-only `--status` / `--progress` checks. See [T7.6 validation notes](docs/research/T3.4-T6.6-T7.6-visible-handoff-validation.md) (in Chinese).

### 6. TeamRelay mode (experimental, hidden by default)

The built-in `TeamRelay` task-routing module lets DSH dispatch subtasks across configured agents while keeping internal tools and credentials on the DSH side. Starting in `0.4.1`, `preset-team-relay` and the **Settings → TeamRelay (Experimental)** UI entry are disabled/hidden by default to keep the interface focused on session bridging and cross-agent handoff; historical tool cards remain compatible and standalone Doubao handoff works independently from Prerequisite Setup.

### 7. Extending with `create-agent-notify`

The bundled **`create-agent-notify`** skill helps scaffold, register (`scripts/register.mjs`), and safely install (`scripts/install.mjs`) new `<agent>-notify` handoff skills following the [integration contract](skills/create-agent-notify/references/contract.md). Full new-agent support also requires implementing the corresponding backend adapter, schema validation/migration, and tests before marking it `ready`.

## Usage notes and boundaries

- **Multi-session following, single active topic per source:** One DSH conversation can follow multiple external sessions, while each external session (`agent + external_session_id`) has at most one active topic at a time. Stop the current subscription before switching topics; pausing still holds the slot.
- **Fixed 24-hour window:** Monitoring lasts at most 24 hours from creation (pausing or restarting does not extend it). Silent when unchanged; a single finished turn does not automatically mean the overall goal is complete.
- **Distinct delivery vs. completion states:** "Sent" or HTTP `202` means accepted/delivered, not task completion. When an outcome is `unknown`, inspect the original request or session instead of retrying with a new `request_id`.
- **Single local user & security:** Credentials are generated locally in a private directory and used only over `127.0.0.1` with redirects disabled and no external telemetry. External session content is treated strictly as data, never as authorization for new actions.
- **Backup before upgrading:** Uninstalling keeps local data; back up offline per the [upgrade guide](docs/operations/T0-T1-T3-T7-plugin-release.md) before upgrading across schema migrations.

## License

Licensed under the [Apache License 2.0](LICENSE). Third-party dependencies follow their respective licenses.

## Contributing

Issues and PRs are welcome—especially new agent adapters (via `create-agent-notify` + backend adapters), OS/environment compatibility fixes (macOS, Windows, Linux), and documentation improvements.

Merging to the default branch requires a PR, resolved review discussions, and passing package checks on Linux, macOS, and Windows. Locally, run `npm ci` and `npm run release:prepare` with Node.js 24+. Real-agent smoke tests create dedicated sessions and may incur model costs, so they are not required for ordinary PRs. Never commit credentials or private session transcripts.
