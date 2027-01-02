# 变更记录

## 0.4.5 - 2027-01-02

- **WorkBuddy 飞书远程通道卡片 AST 完整解析（合入 #69）**：
  - 完整解析飞书 `raw_card_content` 卡片 AST 节点（包含行内文本、`code_span`、链接、换行、`@`、图片以及段落、标题、列表、代码块、引用、分隔线与容器等块级结构），修复复杂富文本卡片消息解析丢失或格式错乱的问题。
- **Conch 海螺面板交互与展示细节修复（合入 #70）**：
  - 修复窄屏布局与表单校验（订阅连续失败阈值实时校验并支持回车提交），切换抽屉时清理残留错误提示，并为配置页安装/登录命令补充「已复制」状态反馈。
  - 修复 WorkBuddy 订阅详情页自动触发状态核对与只读/发送条件提示，修复别名编辑失焦误触发与接力详情在无标题场景下展示多余空行的问题；存在待处理配置项时点击「配置」优先定位到需处理的 Agent 视图。

## 0.4.4 - 2026-12-30

- **Conch 海螺界面重塑、接力历史与 SQLite v14 迁移（合入 #65）**：
  - **升级与回滚注意（SQLite v14 迁移）**：追加 v14 迁移在 `relay_message` 表新增 `request_id`、`source_agent`、`source_session_id`、`trace_id`、`trace_title`、`parent_request_id` 字段及索引，并在事务内安全回填可核实的 `[接力来源]` 记录，完整保留原消息、订阅与队列数据。旧版插件无法打开 v14 数据库；升级前请停止宿主并离线备份 `$DSH_HOME/agent-relay` 与宿主状态，如需回滚至 v13 及以下版本，须先停止宿主并配套恢复旧版插件及同一时点的 v13 快照。
  - 将面板重塑为「Conch 海螺」三页签布局（订阅、接力、配置），新增按任务组聚合的接力历史、多级树状分支、可编辑 Agent 昵称与历史清理设置（`cleanup-settings.json`，损坏或读取异常时按失败关闭自动停用定时清理并记 warn 日志）。
  - 为接力后台任务新增 Desktop 进度自动刷新与超时陈旧判定，并在保留策略中增加 7 天陈旧未决宽限期出口，防止陈旧 `running`/`unknown`/`queued` 或损坏任务目录永久固定整组 trace。
- **WorkBuddy 双模式接入、双向技能安装与配置页交互统一（合入 #67）**：
  - 支持复用本机 WorkBuddy 助理已打通的飞书远程通道自动发现（零手填凭据、一键单聊连通测试），也保留开放平台 API 模式（应用凭据、OAuth 2.1 PKCE 授权与 REST 轮询）；两种模式二选一互斥并共用单一共享会话、单飞串行锁与超时 `unknown` 防重发保护。
  - 新增 WorkBuddy 官方 Logo 全链路展示，接入本地技能目录 `~/.workbuddy/skills` 的 `dsh-notify`、`create-agent-notify` 与可选 `workbuddy-notify` 双向接力技能标准勾选安装，并统一 7 个 Agent 配置页交互。
- **Grok 双向适配器与无头接力（合入 #62）**：
  - 新增 `GrokAdapter`，只读解析 `~/.grok` 会话与历史，支持活跃 TUI 持有保护、订阅进度查询与无头新建/续接（`grok-notify`）；前置安装接入新增 Grok 页签，支持向 `$GROK_HOME/skills/` 安装通知与接力 Skill，并加入默认中文昵称。
- **豆包云端网页与本地 CLI 双模式接入（合入 #63）**：
  - 前置安装「豆包」页签支持在云端网页模式（默认）与本地 CLI 模式间二选一互斥切换，两套登录态物理隔离；CLI 模式新增 `doubao` 检测、扫码登录引导、会话发现/订阅与新会话/续聊能力，模型与权限默认保持安全策略。
- **Hermes 新建无头会话与续接修复（合入 #64）**：
  - 实现 `HermesAdapter.createSession({ cwd })`，修复 Hermes 1.1.1 下 `sendHeadless` 的 `--accept-hooks` / `--pass-session-id` 冻结策略校验与冲突重试，并对已结束/只读会话给出明确拒绝与新建引导。
- **接力进度调度、创建时间排序与多 Agent 筛选（合入 #66）**：
  - 接力列表刷新改为按创建时间倒序，不再因进度查询触发旧任务上浮；订阅与接力支持 Agent 多选筛选并在分页前执行。
  - 宿主仅运行一个进度调度器，每 15 秒检查最多 5 个到期任务，按 15/30/60/120 秒退避，终态停查，连续失败 3 次、未知 5 次或 30 分钟无进展后转人工核对；查询计划与结果持久化，重启保留退避。
- **停用 TeamRelay 后的旧默认模式迁移（合入 #60）**：
  - 仅在旧默认值仍指向未注册的 TeamRelay 时，通过带版本检查的设置接口恢复宿主默认模式，必要时回退到可用的 standard，保留手动启用的 TeamRelay、其他默认选择和历史会话。
- **DSH `0.4.x`（含桌面端 `0.4.0-rc.1`）兼容适配（合入 #61）**：
  - 将 `engines.dsh` 放宽至 `>=0.2.0 <0.5.0`，同步扩展 `peerDependencies` 中 `@deepseek-ai/dsh-home-paths` 与 `@deepseek-ai/dsh-tools` 的版本范围至覆盖 `<0.5.0` 并包含 `^0.4.0-rc.1`，消除 DSH `0.4.0-rc.1` 下的 `pnpm` peer 告警并兼容未来 `0.4.0` 正式版及 `0.4.x` 系列。
  - 开发依赖同步更新至 `@deepseek-ai/dsh-home-paths@0.4.0-rc.1`、`@deepseek-ai/dsh-tools@0.4.0-rc.1` 与 `@deepseek-ai/cordis@^4.3.0`。
  - 清理 `package.json` 的 `dsh.client.inject` 中已不再使用的冗余声明 `@deepseek-ai/dsh-client-ui-settings`。
  - 同步更新中英文 README、发布与升级说明及发布校验回归测试。

## 0.4.3 - 2026-12-22

- **主动只读进度查询、滞留诊断与 `--progress --wait` 轮询（合入 #58）**：
  - 新增只读接口 `POST /api/agent-relay/notifications/progress` 与 `dsh-notify --progress`，只读检查目标 DSH 会话日志（`user/message`、`agent/inbox/spliced`、`assistant/message`、`turn/end`）、归档/缺失状态与实时运行态，返回回复正文（超 8000 字符截断并标记 `truncated`）、`target_runtime`、`elapsed_seconds`、`suspected_unreceived` 与 `delivery_hint`，绝不触发重发、模型唤醒或关注变更。
  - 为 `claude`、`codex`、`agy`、`hermes` 的 `message_progress` 补充只读滞留诊断（已送达且空闲超过 60 秒未观测到时标记 `suspected_unreceived: true` 并给出核对/重发建议；终态跳过额外 `snapshot`；豆包保持原样不附加诊断）。
  - 为 `dsh-notify` 及 4 个本地 `*-notify` Skill 的 `--progress` 新增可选 `--wait <1-120>` 本地只读轮询（约 3 秒间隔），进入终态、投递失败/屏蔽、目标关闭/归档/缺失或命中疑似未收到时提前返回，超时返回 `wait_timed_out: true`；`doubao-notify` 明确拒绝 `--wait`。
- **双向发送与推送投递可靠性加固及缺失接收会话恢复（合入 #57）**：
  - DSH 侧推送排空新增忙时无惩罚快速复检、2.5 秒自适应排空与 `drainAgain` 防漏事件机制，消除推送并发窗口丢失。
  - 加固 Antigravity Sidecar 长轮询（中止感知、异步派发、30 秒超时）与 Claude 通道（`ack` 重试与 5 秒重连退避），跨 Agent 发送按目标会话串行加锁防止并发错乱。
  - `dsh-notify` 与 `*-notify` 客户端脚本仅对 `ECONNREFUSED` 做短退避重试，按目标分级设置请求超时，发送超时后自动只读复核 `/status` 避免把已受理请求误报为未知。
  - 默认接收 DSH 会话被删除后自动静默重建新接收会话并附带通知；显式定向发送遇到已删除或已归档会话时明确拒绝并引导用户选择新建或改投其他会话。
- **DSH `0.3.0-rc.4` 桌面端 UI 适配（合入 #55）**：
  - 适配 `0.3.0-rc.4` 侧栏快捷暂停插槽、深色 HoverCard 配色、持久常驻的聊天窗 `shell.overlay` 通知监听、动态图标 `size` 与顶栏 `--dsh-frame-overlay-top` + `no-drag` 避让。
- **中英文 README 同步更新（合入 #56）**：
  - 同步更新 `README.md` 与 `README.en.md` 至最新能力矩阵与 DSH `0.3.0-rc.4` 兼容说明。

## 0.4.2 - 2026-12-18

- **侧栏快捷暂停订阅与聊天窗系统提示（合入 #53，关闭 #49）**：
  - 服务端新增 `session_subscriptions` 与 `pause_session_subscriptions` 接口，仅暂停本插件在对应 DSH 会话上的活跃订阅并清理 Relay 定时提醒，固定 24 小时截止不顺延、历史记录完整保留，绝不触碰非 Relay 宿主定时任务。
  - DSH 投递层新增 `injectNotice`，仅通过 `agent.inject()` 静默写入系统提示上下文，绝不调用 `agent.followup()` 唤醒模型或触发额外检查。
  - 客户端通过官方 `sidebar.session.row.hover` 插槽为有活跃 Relay 订阅的会话提供快捷暂停按钮（单订阅一键暂停，多订阅展开来源单条或「全部暂停」），并通过 `shell.overlay` 在聊天窗顶部展示持久化系统提示条，支持一键「继续关注」或关闭提示条。
- **发送前零污染接收探针与队头解阻（合入 #52，关闭 #48）**：
  - `relay_send` 在向外部 Agent 发送前执行零污染接收探针，`unready` 时快速拒绝不入队并返回明确原因与下一步修复提示；`inspect` 同步附带 `receive_probe` 诊断。
  - Claude 通道新增进程启动参数检测（仅对真实 Claude 进程判定是否缺少 `--dangerously-load-development-channels` / `--channels`）、进程健康态与队头阻塞快速失败收敛，不伪造 `acked_at`；Codex、Antigravity 与 Hermes 同步接入只读接收探针，豆包保持 `receiveProbe: false`。
- **六方 Agent 别名扩展、动态同步与多会话防串话（合入 #51）**：
  - 扩充 DSH、Antigravity、Claude、Codex、Hermes、豆包六方默认中文/英文常用昵称与别名，支持旧版未改动配置自动平滑升级及跨 Agent 撞名检测与隔离。
  - 升级 Claude 常驻规则至 `SETUP_VERSION = 3`，拆分为 `~/.claude/agent-relay.md` 与动态引用的 `~/.claude/agent-relay/aliases.md`（监听 `agent-aliases.json` 实时同步，解决 Claude Skill 预算裁剪与压缩后遗忘「大肥鱼」等昵称及调用方式的问题）。
  - 在 `dsh-notify` 与全部双向 `*-notify` 发送器加入环境变量跨 Agent 防呆拦截，并在规则与 Skill 中强化同 Agent 多会话防串话确认约束。
- **Claude 反向通知提示词补齐与双向跨本 Agent 会话支持（合入 #50）**：
  - 明确 Claude channel `ack` 仅用于推送确认，向 DSH（大肥鱼）回报或求助须调用 `dsh-notify` Skill（非 MCP 工具）。
  - 双向接力 Skill（`claude-notify`、`codex-notify`、`agy-notify`、`hermes-notify`，豆包除外）支持跨同 Agent 其他会话发送并本地拦截向当前同一会话 ID 自发；前置安装自动推荐勾选包含本 Agent 自身的接力 Skill。

## 0.4.1 - 2026-12-16

- **DSH `0.3.0`（桌面版与浏览器版）兼容适配（合入 #44）**：
  - 将 `engines.dsh` 放宽至 `>=0.2.0 <0.4.0`，同步扩展 `peerDependencies` 中 `@deepseek-ai/dsh-home-paths` 与 `@deepseek-ai/dsh-tools` 兼容范围至覆盖 `0.2.x` 与 `0.3.x`（含 `0.3.0-rc.2`），开发依赖升级至 `0.3.0-rc.2` / `@deepseek-ai/cordis` `4.2.0`。
  - 适配 DSH `0.3.0` 的 `system-prompt/assemble` 与工具目录分离变更：在 TeamRelay 作用域注册轻量过滤 `ToolRegistry` root，外部分工时从模型工具列表隐藏 `web_search` 并保留 `tools.guard` 兜底提示，同时保持对 `0.2.x` 的向下兼容；已在 DSH `0.3.0-rc.2` 与 `0.2.1-rc.2` 双版本隔离宿主验证通过。
- **前置安装接入重构、豆包独立 Agent 接入与智能默认勾选（合入 #45）**：
  - 将「豆包」提升为前置安装接入中的独立 Agent 项，独立承接豆包登录态管理（扫码/短信登录、检测、退出）与 `doubao-notify` 跨 Agent 分发矩阵（支持一键补装到各本地 Agent）；将 `agy` CLI 终端沙箱开关归回 Antigravity 专属页，消除跨 Agent 配置串台。
  - 重设计前置安装抽屉为宽双栏 Master-Detail 布局（左侧 5 个 Agent 实时状态导航 + 顶部全局就绪汇总与一键修复；右侧分层展示状态总览、专属配置、2 列接力 Skill 开关卡片、外露待处理项与固定底部操作栏，窄屏自适应）。
  - 服务端 `setup_overview` 新增各 Agent 本机环境探测（`detected_agents`）与豆包独立摘要（`doubao`），前端按本机实际检测到的 Agent 自动默认勾选对应的可选接力 Skill。
- **Antigravity CLI 已有会话续发与防并发 resume（合入 #42）**：
  - `agy-notify` 支持向已退出的 Antigravity CLI 会话直接续发（经 `agy --conversation <id> --output-format stream-json -p` 校验原会话 ID），并通过跨平台 `presence/<id>.lock` 文件锁检测严格拦截正被终端持有的在线 CLI 会话与锁状态未知会话，严禁并发 resume；桌面库存在 CLI 镜像摘要行时自动路由至权威 CLI 运行面。
- **接力失效会话提示优化（合入 #43）**：
  - 当接力目标会话已归档、不存在或未登记时，在拒绝原因中明确提示向用户确认改用可接力的已有会话或新建会话。
- **前端默认隐藏 TeamRelay 模式入口（合入 #46）**：
  - 在 `cordis.patch.yml` 中默认禁用 `preset-team-relay` 并在前端移除「设置 → TeamRelay（实验）」入口，保留历史会话工具卡片兼容与豆包独立接力能力不受影响。

## 0.4.0 - 2026-12-11

- **Hermes Agent 无头接入（合入 #39）**：
  - 新增 `HermesAdapter` 与只读 `$HERMES_HOME/state.db` 会话解析，无需打开桌面端或终端交互会话即可支持会话发现、进度订阅、增量游标与原消息进度关联；支持通过串行队列保护的无头 `hermes chat -Q --resume` 续接已有会话。
  - 前置安装接入新增 Hermes 页签（检测 `hermes --version` 并向 `$HERMES_HOME/skills/` 安装 `dsh-notify`、`create-agent-notify` 与选装接力 Skill，提供模型配置、本地终端与会话加密等环境提示）；`dsh-notify` 新增 `--agent hermes` 支持。
  - 新增 `hermes-notify` 跨 Agent 接力 Skill，支持无头后台新建与已有会话直发，自动识别 `HERMES_SESSION_ID` 来源身份。
- **豆包单向外部 Agent 接力与前置安装登录（合入 #40）**：
  - **升级与回滚注意（SQLite v13 迁移）**：追加 v13 迁移新增 `relay_doubao_session` 与 `relay_doubao_turn` 两张本地登记表，不重建既有表并完整保留历史数据；如需回滚至 v12 及以下旧版插件，须先停止宿主并恢复升级前离线备份。
  - 升级豆包 HTTP/SSE 传输层支持同会话持续多轮续聊与可选深度思考开关（`--deep-think`，默认关闭），保持 TeamRelay 既有无状态调用与懒加载不变。
  - 新增 `DoubaoAdapter` 与单向接力 Skill `doubao-notify`（无需工作目录，首次创建返回豆包 `session_id` 与网页链接，后续复用同一会话持续多轮追问并支持 `--status` / `--progress` / `--resolve`；仅续聊本插件创建的豆包会话）。
  - 在「前置安装接入」抽屉按需校验豆包登录态（仅勾选或已安装 `doubao-notify` 时触发），直接提供扫码/短信登录、检测连接与退出入口，与 TeamRelay 共用私有凭据、无需启用 TeamRelay。
- **双语文档与插件描述更新**：更新中英文 README 能力矩阵、开场白与插件市场元信息（`locale/*.json`、`package.json`），完整覆盖 Claude Code、Codex、Antigravity、Hermes、豆包等各路 Agent。

## 0.3.5 - 2026-12-09

- **Codex 未加载长会话唤醒修复（合入 #37）**：向未加载的 Codex 长会话入队并唤醒消费时，显式排除历史轮次，避免超大会话历史响应触发协议中断。
- **架构解耦、存储 v12 迁移与可扩展性增强（合入 #36）**：
  - **升级与回滚注意（SQLite v12 迁移）**：追加 v12 迁移放开数据库静态 `agent` 枚举限制（改为格式约束并由 `AdapterRegistry` 统一校验），升级保留已有订阅、路由、通知、未读与 TeamRelay 数据；如需回滚至 v11 及以下旧版插件，须先停止宿主并恢复升级前备份。
  - 新增 Antigravity 索引表结构兼容性错误提示，以及 Claude shell 包装逃生开关（`DSH_AGENT_RELAY_DISABLE_CHANNEL=1`）。
  - 将 `relay`、`setup`、`bridge` 核心服务与前端 `client` 状态按领域模块化拆分，精简工具描述并动态读取 `AdapterRegistry`；TeamRelay 豆包凭证与传输改为首次调用懒加载，生产环境旧通知表排空后短路轮询以降低空闲开销。

## 0.3.4 - 2026-12-09

- **运行锁冲突待机模式与热恢复（合入 #34）**：当同一数据目录已被另一个 DSH 实例（例如后台运行中的 `dsh web`）占用时，插件不再在激活阶段抛错导致桌面端插件市场安装回滚，而是进入待机模式（不打开业务库、不写文件、不启监听端口）；任务跟踪面板、侧栏图标与 TeamRelay 设置页统一提示「检测到另一个 DSH 实例正在运行，请先关闭后重试」，关闭另一实例后点击「重试」即可就地热恢复，无需重装或重启桌面端；同步修复本机通知服务快速启停竞态。
- **Antigravity Automations 图文提示与 Codex CLI 跨平台前置安装兼容（合入 #33）**：在「前置安装接入」Antigravity 页签主区域直接展示 `DSH Agent Relay Bridge` 开启指引与内联示意图及在线 Sidecar 数量；支持在仅装 Codex Desktop、未装 `codex` CLI 且具备 `npm` 的环境下一键自动安装 `@openai/codex`（经 Node 直接调用 `npm-cli.js` 绕开 Windows `npm.ps1` 拦截）；在 Windows PowerShell 拦截标准 npm `codex.ps1` 时自动备份移除以解析到同目录 `codex.cmd`，非标准脚本标为冲突不覆盖。

## 0.3.3 - 2026-12-07

- **DSH 桌面版与桌面插件市场适配**：将 `@deepseek-ai/dsh-home-paths` 从 `dependencies` 移至 `peerDependencies` 并与 `@deepseek-ai/dsh-tools` 统一声明 `0.2.x` 兼容范围，消除桌面版 `dshmarket` 兼容拦截与 pnpm 宿主包遮蔽；补充 256 KiB 以内的包内图标 `assets/plugin-icon.png` 及中英文 `locale/*.json` 元信息，适配桌面版内置插件管理与发现页展示。
- **桌面版 Electron 运行时隔离**：在 DSH 桌面版（`ELECTRON_RUN_AS_NODE=1`）环境下，前置安装接入与外部 CLI 命令解析自动优先使用桌面版内置独立 Node（`$DSH_PRIMARY_RUNTIME/dependencies/node/...`）或 PATH 中的真实 `node`，避免把 Electron 主程序写入 Claude MCP / Antigravity Sidecar 配置；拉起外部 CLI 与浏览器子进程时剥离 `ELECTRON_RUN_AS_NODE` 标记。
- **版本更新前置自动校验、安全同步与引导**：插件启动后自动校验已接入 Agent（含已安装的可选接力 Skill），仅对插件自有的 `outdated` 项备份并安全更新，绝不触碰未接入 Agent 或用户手工改动的 `conflict` 文件（可通过 `DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC=1` 关闭自动同步）；任务跟踪面板与侧栏图标新增版本更新/待处理引导横幅、一键修复全部已接入项按钮，并在打开「前置安装接入」时自动回填已安装的可选 Skill。
- **Claude / Codex 投递与接力优化（合入 #28 / #29 / #30 / #31）**：降低 Claude 通道忙时与排队投递延迟；Codex 向未加载会话入队后自动唤醒消费并在排空后释放写锁；收口桌面任务记录回收、Codex 连接与通知解析问题；补充正式发版四步流程与社区市场自动同步说明。

## 0.3.2 - 2026-12-02

- GitHub 仓库更名为 `4Nz/dsh-conch`，同步 npm 仓库地址、主页、问题反馈入口和 README 图片链接。

## 0.3.1 - 2026-12-01

- npm 包名与 DSH bundle 更名为 `@nz_in_dva/dsh-conch`。从 `dsh-agent-relay` 或 `@4nz/dsh-conch` 升级时，先停用并移除旧 bundle 及依赖，再安装新包。
- GitHub Release 保留市场使用的固定下载地址 `releases/latest/download/4nz-dsh-conch.tgz`。

## 0.3.0 - 2026-12-01

- **插件更名为 `@4nz/dsh-conch`**：包名、cordis 模块名、发版校验、client 注册 id 同步更名（原 `dsh-agent-relay`），移除 `private` 以准备公开发布。
- **品牌焕新**：README 中英标题与开场描述改为「大肥鱼吹响海螺」意象，替换插件 Logo 与发版工作流标题。
- **升级注意**：升级前先移除旧 bundle（`dsh-agent-relay`）与旧包依赖，只启用 `@4nz/dsh-conch`，否则 `insert.id` 相同会产生重复入口。

## 0.2.0 - 2026-11-27

- **升级与回滚前提（破坏性结构升级）**：本版本包含 SQLite v7 / v9 / v10 / v11 迁移，旧版插件无法直接读取升级后的数据库。升级前请按 [发布与升级说明](docs/operations/T0-T1-T3-T7-plugin-release.md) 停止宿主并离线备份 `$DSH_HOME/agent-relay` 与宿主状态；回滚须配套恢复同一时点备份。
- **T1/T2/T3/T5/T6/T7 Antigravity（`agy`）接入与四方接力**：追加 SQLite v11 迁移，支持 Antigravity 桌面/IDE/CLI 只读会话发现与订阅、桌面桥接 Sidecar 消息发送、全局前置安装接入与可选 `agy` CLI 终端沙箱配置，并新增 `agy-notify` 打通四方跨 Agent 接力。
- **T3/T6/T7 桌面可见新建、无锁排队与默认别名**：无目标会话新建时，Codex 与 Antigravity 优先经 Relay 创建桌面端可见会话（Codex 释放 `active writer` 写锁并支持 `--desktop-queue` 无锁排队），离线不可达时自动回退官方 CLI 后台新建并返回查看指引；内置可自定义 Agent 别名配置（默认支持「大肥鱼」「哈基米」）。
- **T8 TeamRelay（实验）**：新增独立 `TeamRelay` 会话预设与「设置 → TeamRelay（实验）」任务分工页，支持按任务类型单路或最多 4 路并行派发给 DSH、Claude、Codex 与实验性内置豆包。
- **T1/T2/T3/T7 定向通知与侧栏未读提醒**：`dsh-notify` 支持按 DSH 完整会话名或 ID 定向发送（SQLite v9 独立队列），仅影响本次投递；确认送达后持久化独立未读回执并在 DSH 侧栏显示未读标记，支持 `--status` 只读查询投递状态。
- **文档与展示**：重构中英文 README 与脱敏实测展示图，补齐包元数据与市场图标。

- 通知 Skill 更名为 `dsh-notify`，同步安装、打包、使用说明与历史文档引用；支持有记录的旧项目链接通过 `--update` 迁移。

- T2/T3/T5/T6 修复 Codex 历史状态误读：正常 unknown 改用 runtime_note，快照和轮次事件标注状态来源与历史用途；查阅提供观测时间和距可见活动的时间，不据此判断卡住。Skill、工具、检查/恢复批次及提醒明确 needs_user 的暂停后果与证据要求。
- T1/T2/T3 SQLite v7 移除 DSH 接收会话的唯一占用，同一 DSH 可关注多个外部来源；保留外部来源唯一约束、暂停名额及旧路由/push/批次目标。批次事实增加 agent/external_session_id，防止混用 A/B 的判断。

- T1/T2/T3/T4/T6/T7 会话桥梁替代旧一次性 poll/push：唯一外部会话路由、持续主题关注、固定创建后 24 小时截止；同主题复用，冲突由用户选择，结束后默认复用原 DSH 会话。
- 频率改由 DSH 按用户要求和主题规划，未指定不默认每分钟；宿主调度，增量事实由模型判断并用稳定批次/版本确认。无变化静默，检查失败与任务失败分开。
- push 与历史进展合批，忙/未知时落库；停止关注与屏蔽 push 分离，结束后 push 不自动重订阅。持久恢复区分 muted、needs_attention、unknown_attention，未知投递先核对。
- 新建和编辑取消时间输入，新建增加可选主题/默认 3 次失败阈值；页面展示规划状态与实际频率、事件分页、原批次只读恢复。通知轮询采用时间与 ID 双游标，避免同毫秒漏页。
- 更新 DSH 与外部通知 Skill、roadmap 和接入说明；保留 Codex 官方 queue/add 和专用 turn/start，真实宿主验收仍待完成。

以下为此前未发布迭代的历史记录；其中一次性通知、插件默认每分钟检查、可配置总超时和仅专用 Codex 会话可发送的说明已被上述桥梁规则及当前 daemon 能力替代。


- 任务跟踪列表每页 10 条；操作列新增「删除」（删除单条订阅及其关联通知/消息），顶部新增「清理 7 天前」（批量删除创建超过 7 天的订阅及其关联通知/消息）；两者只删数据库记录，不删「Agent 通知」分组里的 DSH 接收会话。
- 修复接收会话继承用户默认预设（如 claude）导致通知运行失败：接收会话固定使用标准预设，不再随预设选择器的 `selectedDefault` 变化；dsh-claude 只在存在直接人工输入时执行，而 Relay 通知以 `agent-relay` 来源注入，会被其判为无人工输入。
- 接收会话默认命名 `<Agent名>-<外部会话标题或ID>-<通知|订阅>`，创建后即写入标题，不再在 DSH 会话列表里显示「未命名」。

- 通知凭证不再单独开放设置页：改为「前置安装接入」安装时自动生成，明文存储于 `$DSH_HOME/agent-relay/notification-client.json`，随通知 Skill 一起落地；移除「共享通知凭证」设置页、`credential_*` 四个 RPC 与摘要/复制流程。
- 订阅列表：订阅状态列移除结束原因小字；操作列新增「打开会话」（打开接收通知的 DSH 会话）与「重新订阅」（对已结束订阅按原配置重建）。
- 主动通知（push）不再显示「立即检查」和「重新订阅」：push 不轮询外部会话，「最近检查」改为「等待外部推送」；重建的 push 订阅 ID 外部 Agent 并不知道，按原配置重建只会得到一条收不到推送的订阅。
- 主动通知不再创建定时任务（旧版本遗留的 v2 任务由启动对账清理），push 的最长存活改由每轮对账的到期扫描收敛。
- 「前置安装接入」通知 Skill 改为直接写文件（Claude 与 Codex 一致），移除 Codex 复制提示词流程，Claude 不再开新会话产生费用；两个 Agent 统一为「检查安装状态」+「安装 / 修复」按钮，Claude 额外保留连通测试与卸载 channel，抽屉内补充检查/安装结果反馈。
- 「前置安装接入」Codex 增加命令版本检查（`codex --version`），与 Claude 命令对齐；未安装 Codex CLI 时整体标记不可用，通知 Skill 不覆盖安装。
- 同步 DSH 使用 Skill 的发送说明：已有 Codex 桌面会话按当前 daemon 能力排队发送，未加载聊天打开后消费，移除桌面一律只读的旧说明。
- 修复 Codex 订阅漏报：独立读取把桌面进行中轮次标为 interrupted 时，其后完成仍可识别；扫描基线以来轮次，避免最新轮次开始遮住上一轮完成，摘要与完成轮次一致。
- Windows 使用官方 app-server proxy 字节桥连接本机 daemon，复用现有 WebSocket、发送回执和权限拒绝逻辑；独立历史实例继续只读。
- 新建订阅和会话工具均可独立指定检查频率及订阅总超时：默认 1 分钟／60 分钟，上限 60 分钟／24 小时。总超时从创建起累计；检查周期长于剩余时间仍准时触发超时，支持修改配置和暂停期间硬到期。
- 按来源区分接收提示词：会话订阅仅整理汇报，不重做外部任务；Agent 主动通知由 DSH 结合消息与会话上下文自行判断后续动作，移除统一的「按用户原有要求处理」。
- 主动订阅改为插件默认每分钟直接读取历史，发现新完成轮次立即通知；无活动超时不再阻止检查。「立即检查」可提前检查，升级时清理旧 Relay 模型提醒，重启后恢复插件计时器。
- 补齐已注册但未分发的 Skill 安装与预览 RPC，修复「前置安装接入」同时显示已安装和「不支持的 Relay 操作」；仅缺失或需更新的 Codex Skill 加载安装提示词。

- 新建订阅以选择已有 Codex 桌面/CLI 会话为主，移除专用后台会话创建区和过时发送限制说明。
- Codex 默认 daemon 不可用时，历史查询通过官方 app-server stdio 只读连接完成；不恢复或执行原会话，写入连接不回退。兼容 Windows 桌面 exe 与 npm cmd 安装。
- 订阅基线保存轮次状态，识别订阅时正在执行的同一轮随后完成；旧完成轮次不计作新结果。

- 修复自动新建通知接收会话只设置 cwd、未登记工作区成员导致侧栏落入「未分组」的问题，新建时明确指定「Agent 通知」工作区 ID。

- 共享通知凭证生成、重置时同步本机私有客户端配置；Skill 新增跨 macOS/Windows 的 Node 发送器，每次读取最新凭证，不再需要手动传入明文。
- 设置页将「复制摘要」改为通过 owner RPC 复制原始凭证，调整状态与按钮布局；旧摘要缺少客户端配置时提示重新生成一次。

- Claude 终端持有的会话改用 Claude Code channel（研究预览）排队投递：会话空闲才推送，Claude 调用 ack 确认，ack 超时记 unknown 不重发；`/clear` 后按 claude 进程 pid 路由。数据库迁移 3 为消息新增 `queued` 状态和 ack 字段。
- 「安装通知 Skill」改为「前置安装接入」，按 Agent 区分；Claude 一次配好 MCP 登记、规则、`claude` shell 函数和 channel 凭证，支持自检、逐项修复、卸载和连通测试。

- Codex 支持创建 Relay 专用 daemon 会话、持久绑定和受限发送，其他历史会话继续只读。
- 发送后订阅按目标 turnId 跟踪，修正同秒及后续轮次覆盖；未知回执不自动重发。
- 新增会话级发送提示、专用会话创建工具/页面入口，以及真实 DSH 两轮上下文、重启和唯一通知冒烟。

- 打包前清理旧构建产物并自动构建，移除不存在的客户端类型导出。
- 服务端日志、Codex 握手版本统一读取包版本。
- Skill 支持按用途安装、只读检查和已管理链接更新，支持修复升级断链。
- 增加安装包清单校验、隔离安装冒烟、SHA-256 和版本清单。
- 增加 CI 和标签触发的草稿 Release 工作流，以及安装、升级和恢复说明。

当前 package.json 版本为 0.2.0。Codex 专用后台会话发送专项与隔离宿主冒烟已通过；正式公开发布前请按发布手册完成专用 profile 的 T7 验收记录。
