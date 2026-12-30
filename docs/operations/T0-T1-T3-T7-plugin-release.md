# T0、T1、T3、T7 插件发布与升级说明

## 给使用者的最短路径

如果你只是安装和使用插件，按下面顺序即可：

1. 确认 Node.js 24 或更高版本、DSH `>=0.2.0 <0.5.0`，并安装、登录你准备接入的 Agent。
2. 在 DSH 插件市场安装并启用 `@nz_in_dva/dsh-conch`，然后重启宿主。离线安装时下载同一版本的 `.tgz` 和 `SHA256SUMS`，校验后通过插件管理入口安装。
3. 打开侧栏「Conch 海螺 → 配置」，选中左侧的 Agent，点击「检查安装状态」，按提示安装或修复。给 Claude 终端会话发消息需要启用 channel，给 Codex 桌面或 CLI 会话发消息需要本机 daemon 在线。
4. 要在 DSH 对话中管理订阅，请将随包的 `dsh-agent-relay` Skill 安装到 DSH 使用的项目。外部 Agent 的 `dsh-notify` 和本机通知凭证由上一步的接入流程配置。
5. 在「Conch 海螺 → 订阅 → 新建订阅」选择外部会话和接收会话，按需填写关注主题和失败阈值。点击创建后的订阅行查看实际规划频率。

创建订阅后，关注期从创建起最多 24 小时；没有变化时不会发送提醒，单轮完成也不会自动结束。结束关注、暂停关注和屏蔽 push 是不同操作，遇到 `unknown_attention` 应先核对原会话和事件详情，不要直接重发。

下面内容主要面向维护者、发布者和需要排查安装问题的使用者。安装包冒烟不会启动真实 DSH 或调用外部 Agent，不能替代真实宿主验收。


## T1-T2-T3-T4-T6-T7 会话桥梁升级注意（2026-11-16）

本轮追加 SQLite v4/v5/v6 迁移，拆分唯一路由、主题关注、事件和持久批次。v6 为批次持久保存原关注主题、状态、规划、频率与截止上下文；旧批次可从仍存在的原关注补齐，原记录已删除时返回空上下文，不能换用新关注主题。旧重复活跃关注确定性收敛，已送事实保留不重放，未知事件不删除。升级前按下文完整备份，旧版不能直接读取更高 schema；回滚须配套同一时点数据库与宿主状态，不能只降插件。

旧“一次通知即结束、默认1分钟/60分钟、可改总时长、活动顺延”已被固定24小时主题关注替代；DSH按用户要求规划频率，未选为pending。页面不再接收时间输入。结束后默认原DSH；push按外部来源复用会话，结束后不自动关注。屏蔽push与结束关注分开。安装/升级两份随包Skill后核对无旧规则残留。

验收时分别核对active/paused/ended、pending/ready/deciding、实际频率，以及批次muted/needs_attention/unknown_attention；不可用旧单条通知判定新事件已处理。事件详情能读取原批次并在原接收会话通过relay_batch/relay_decide恢复。恢复提醒不创建关注，未知先核对、不能盲重发。

`release:prepare`仍只完成类型、单测、包清单与隔离tarball安装；不启动真实DSH，不覆盖新桥梁T7。真实验收必须独立DSH_HOME和专用会话，不能据历史Codex专项通过宣称本轮已验收，也不在本任务自动部署/发布。

## T1-T2-T3-T5-T6 状态与路由修复升级注意（2026-11-17）

追加 SQLite v7 迁移，将 relay_bridge.dsh_session_id 从 UNIQUE 改为普通索引，同一 DSH 可关注多个外部会话。迁移在事务内保留原路由 ID、屏蔽状态、事件顺序、批次、原投递目标及恢复提醒；外键延迟至提交时检查，失败整批回滚。不清空 A 的接收绑定，也不恢复此前已结束的关注。升级后 schema 为 7，旧版插件不能直接读取；回滚仍须恢复升级前配套备份。

Codex 正常 unknown 的说明移至 runtime_note，runtime_error 为 null；新增 status_context 标注历史轮次状态来源和用途。原始 cursor、turn status、事件 ID 和完成检测保留兼容，既有调用方应改读 runtime_note。inspect 附带 observed_at/last_activity_age_seconds，不代表实时空闲；check/batch/通知附带来源身份和观测说明。同步更新 DSH Skill；needs_user 会暂停关注，不能仅因 unknown 或历史 interrupted 触发。

当前工作树中的 release:prepare 产物仅用于本地验证，包版本未提升；不得覆盖已分发的同版本包，正式分发前需按下文更新版本。

## T1-T2-T3-T7 定向消息升级注意（2026-11-23）

追加 SQLite v9 的独立定向消息队列。按既有步骤离线备份；旧插件不能读取升级后的数据库，回滚须恢复同一时点配套数据。插件和 `dsh-notify` Skill 需要一起更新，升级后在「Conch 海螺 → 配置」安装或修复。新脚本定向发送使用 `/api/agent-relay/notifications/targeted`，旧插件 404 时明确拒绝，不向默认会话回退。

新增 `--dsh-session-name` 与 `--dsh-session-id`；仅影响本次，默认通知路由和订阅不变。目标名称重名返回候选，先确认再使用真实 ID。202 仅表示接收；定向回执额外给出 `delivery_status`，delivered 不等于 DSH 处理完成。定向消息目前不进入订阅看板/桥梁事件弹窗，送达后使用已有侧栏未读机制；投递状态可用相同来源、目标、内容与 request_id 重试请求核对，重复请求不会重新投递。

本次产物用于本地预览，版本未提升，不覆盖已分发的同版本包；真实 DSH 宿主验收另行记录。

## T1-T2-T3-T5-T6-T7 Antigravity 接入与接力升级注意（2026-11-26）

追加 SQLite v11 迁移，扩展订阅、消息与定向通知表的 `agent` 约束以支持 `agy`（Google Antigravity），迁移在事务内保留全部历史数据、外键与索引；升级前仍须按下文离线备份，旧版插件不能读取 v11 数据库。

「Conch 海螺 → 配置」新增 Antigravity（`agy`）选项，兼容 macOS 与 Windows：直接向全局 `.gemini/config/skills/`（Windows 为 `%USERPROFILE%\.gemini\config\skills\`）安装 `dsh-notify`、`create-agent-notify` 及勾选的 `claude-notify`、`codex-notify`、`agy-notify`，并写入 `.gemini/config/sidecars/dsh-agent-relay/sidecar.json` 与桥接凭证（不自动修改用户 `config.json`）。安装后需在 Antigravity `Settings -> Customizations -> Sidecars` 启用 `DSH Agent Relay Bridge` 以支持向桌面/IDE 活跃会话发送消息；`agy-notify` 支持向已有在线会话发送、查原请求进度，以及确认真实目录后通过 `agy` CLI 后台新建会话。架构与实测记录见 `docs/research/T1-T2-T3-T5-T6-T7-antigravity-adapter-relay.md`。

## T1-T3.4-T6-T7.6 海螺接力历史与 SQLite v14 迁移升级注意

本阶段将侧栏入口更名为「Conch 海螺」，并在 SQLite v14 迁移中为 `relay_message` 表追加 `request_id`、`source_agent`、`source_session_id`、`trace_id`、`trace_title`、`parent_request_id` 字段及索引。迁移在单个事务内幂等执行，仅对带有可核实 `[接力来源]` 且主键匹配的历史记录回填结构化字段，原消息正文、订阅与队列数据完整保留；无法核实的旧记录保持 `NULL`。

- **升级前备份**：按本文「升级、备份与回滚」步骤，先完全退出使用该数据目录的 DSH 实例，离线备份整个 `$DSH_HOME/agent-relay` 目录（包含 SQLite 主库、可能残留的 WAL/SHM、凭证、`background-jobs`、`conversations` 及 `cleanup-settings.json`）以及对应 DSH 宿主状态与旧版 `.tgz` 包。
- **回退要求（不可逆 Schema 升级）**：升级后数据库 `PRAGMA user_version` 升至 `14`，旧版插件会拒绝打开更高版本的数据库。如需回退至 v13 及以下版本，**不能仅降级插件包**，必须先停止宿主、另存升级后的数据目录，再配套恢复旧版插件及同一时点的 v13 离线快照（快照不包含备份之后产生的新记录，恢复后须人工核对已投递通知与外部请求，切勿盲目重放）。
- **历史保留与清理配置**：清理开关与保留期（默认接力 30 天、已结束订阅 7 天）保存在 `$DSH_HOME/agent-relay/cleanup-settings.json`，可在「Conch 海螺 → 配置 → 昵称与维护」调整；若配置文件损坏或读取异常，系统按失败关闭策略自动停用定时清理并记录警告日志，避免误删历史。未决/未知/损坏的后台任务或消息在保留期之外享有 7 天陈旧宽限期，超期后连同其关联链路一起按策略回收并记入告警日志。

## 交付方式与兼容性

从 0.3.1 起，预编译的插件通过 npm 包 `@nz_in_dva/dsh-conch` 和 GitHub Release `.tgz` 分发。安装时无需编译，Skill 由用户按需安装。运行要求 Node.js >=24；服务端 ESM、浏览器入口为 DSH loader factory，不能用普通 ESM 文件替代。

包声明 DSH 范围 `>=0.2.0 <0.5.0`，Cordis `^4.0.4`（兼容 `4.2.0` / `4.3.0`）；`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-home-paths` 统一声明在 `peerDependencies`（`>=0.2.0 <0.5.0 || ^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-rc.1 || ^0.2.3-rc.1 || ^0.3.0-rc.1 || ^0.4.0-rc.1`），不再放入 `dependencies`，以兼容 DSH Web（`0.2.1-rc.2` / `0.3.0-rc.2` / `0.4.x`）与 DSH Desktop（`0.2.2-rc.5+` / `0.3.0-rc.4` / `0.4.0-rc.1` / `0.4.x`）及其插件市场（官方插件管理与 `dshmarket`）的兼容性校验，避免 pnpm 额外安装旧版宿主包造成遮蔽。包内随附 256 KiB 以内的 `assets/plugin-icon.png` 图标以及 `locale/en.json`、`locale/zh.json` 多语言元数据，供桌面版内置插件管理与发现页展示。Claude、Codex、Antigravity 的可执行文件、socket 和用户授权由本机提供，不随包分发。

在 DSH 桌面版（Electron `ELECTRON_RUN_AS_NODE=1`）运行时，「Conch 海螺 → 配置」安装检查与外部 CLI 命令解析会自动优先定位桌面版内置独立 Node（`$DSH_PRIMARY_RUNTIME/dependencies/node/...`）或 PATH 中的真实 `node`（跳过依赖宿主变量的 `runtime/bin/node` 包装脚本），不会把 Electron 主程序路径写入 Claude MCP 或 Antigravity Sidecar 配置，并在拉起外部 CLI / 浏览器子进程时剥离 `ELECTRON_RUN_AS_NODE` 标记。

## 开发迭代与发布准备

在独立 worktree 开发。包版本仅在 package.json 维护，调整版本时同步 package-lock.json 与 CHANGELOG.md；已分发的相同版本不替换内容。破坏工具、HTTP 字段或 Skill 用法时明确兼容策略；变更数据库结构只追加迁移，不修改已发布的迁移。

```bash
rtk npm ci --cache ./.npm-cache
rtk npm run release:prepare
```

产物位于 `dist/<版本>/`：安装包、`SHA256SUMS` 和 `release.json`。验证包括类型检查、全量单元测试、清空 lib 后构建、exports/Skill/文件白名单、真实 tarball 临时安装（禁用安装脚本）、服务端导入、前端 loader 注册、包版本和临时数据库重开。临时安装依赖 registry 网络或本机缓存。

这些检查不启动真实 DSH，不调用外部 Agent、不产生模型费用，不能替代 T7。发布前另行记录 T7.1～T7.5 的版本、日期、步骤、结果和未验证项；原生设置页、真实 push 投递、重启对账、未知结果防重及忙碌会话转发均需实际验收。

### 市场卡片、截图与插件详情

- **卡片简介**来自社区目录的 [Conch 条目](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/data/plugins/4Nz__dsh-conch.yml)。修改简介时同步更新该条目的 `description.zh`、`description.en` 和插件内 `locale/zh.json`、`locale/en.json` 的 `meta.description`。npm 简介取自 `package.json` 的 `description`。
- **卡片缩略图**来自社区目录的 `plugins.json`。市场定时读取插件默认分支根目录的 [`screenshots.json`](https://github.com/4Nz/dsh-conch/blob/main/screenshots.json)。按[市场规范](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md#L240-L269)填写 1 至 8 条仓库相对路径，图片与清单一起合入 `main` 即可，单独换图无需向市场提 PR 或发布 npm 包。
- **展示顺序**按 `dshmarket` 1.89.1 核对。普通列表卡片最多展示前 3 张可用图，依次为 Logo、昵称分工、接力树。详情图集最多 6 张，另有订阅、配置和回传结果。没有声明截图时，普通卡片不显示缩略图，打开详情才会尝试从 README 提取图片。
- **市场首图**单独使用 `docs/images/market-cover.png`，按卡片缩略图的 3∶2 比例排版。它和 `screenshots.json` 都由市场从 GitHub 读取，无需打进 npm 包。README 保留横幅版 Logo。
- **插件说明**由 `locale/*.json` 的 `meta.detail` 指向 `README.md` 和 `README.en.md`。两份说明另保留旧版 Claude 收发消息合图。图片统一使用 `https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/` 下的 PNG 绝对链接。新增、删除或改名时，同步核对 `screenshots.json`、`scripts/release.mjs` 和 `test/scripts/release.test.js` 的文件清单。

新截图统一使用浅色主题和演示数据。会话里用昵称说明分工，隐藏工具调用细节，避免展示私人会话、本机真实路径或凭证。市场构建后可在 [plugins.json](https://awesome-dsh-plugin.com/plugins.json) 中查找 `4Nz/dsh-conch`，核对简介和 `screenshots`，再刷新市场列表查看卡片。

## 安装

使用 npm 官方源安装到 `web` profile：

```bash
rtk proxy dsh plugin --profile web add --save-exact @nz_in_dva/dsh-conch --registry https://registry.npmjs.org
```

也可下载 GitHub Release 安装包并校验哈希后安装。

先下载同一版本的 tgz 与 SHA256SUMS，在下载目录验证：

```bash
rtk proxy shasum -a 256 -c SHA256SUMS
rtk proxy dsh plugin --profile web add --save-exact /绝对路径/nz_in_dva-dsh-conch-<版本>.tgz
```

通过宿主插件管理启用 bundle，并确认 profile 的 `dsh.profile.bundles` 包含 `@nz_in_dva/dsh-conch`。如果手动配置，只添加一次 bundle 名称，不将插件的 insert 段复制到用户 patch。必要覆盖写为 `- id: agent-relay`，避免重复 entry。退出并重启目标 DSH，刷新浏览器，核对日志版本、看板、设置入口和 push 监听日志。

命令依据本机 DSH `dsh plugin` 转发 pnpm 的接口；上述完整安装/启用/重启流程仍需在目标宿主验收。不要安装到当前运行的业务 profile 来做交付测试。

### DSH 桌面版（Desktop）安装

DSH 桌面版使用独立的 `desktop` profile（默认 `~/.dsh/profiles/desktop`），数据目录仍共享 `$DSH_HOME/agent-relay`（默认 `~/.dsh/agent-relay`，多实例通过运行锁互斥，请勿与 `dsh web` 同时开启同一 `$DSH_HOME` 下的 Relay）。桌面版支持以下三种安装途径：

1. **桌面版 `dshmarket` 社区市场**：直接搜索 `@nz_in_dva/dsh-conch` 或「海螺」一键安装/升级（市场通过桌面内置插件管理器执行，不再调用外部 `dsh plugin --profile desktop`）。
2. **桌面版内置「插件管理 / 发现」**：在桌面应用内「插件 → 安装 / 发现」输入 npm 包名 `@nz_in_dva/dsh-conch` 或本地/Release `.tgz` 路径安装并启用。
3. **桌面版自带 CLI**（需先完全退出正在运行的桌面应用）：
   - macOS：`"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add --save-exact @nz_in_dva/dsh-conch`（或传入本地 `.tgz` 绝对路径）。
   - 注意：npm 全局安装的普通 `dsh` CLI 不能直接管理保留的 `desktop` profile，须使用桌面应用自带的插件管理界面或桌面版内置 CLI。

安装后重启桌面应用。插件启动后会自动校验已接入的 Agent（含此前安装过的可选接力 Skill），并在备份后自动更新插件自有的过期配置与脚本（例如将旧 Electron 路径刷新为独立 Node，绝不触碰未接入的 Agent 或用户手动改过的冲突文件；如需禁用自动更新可设 `DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC=1`）。若有新增缺项、人工改动冲突或需重启 Claude 终端/启用 Antigravity Sidecar，「Conch 海螺」的配置页签与顶部引导横幅会给出明确提示与一键修复入口。

### Windows 安装

使用 Node.js 24 或更新的受支持版本。Windows PowerShell 中校验下载包并安装到专用测试 profile（路径含空格时保留引号）：

```powershell
Get-FileHash -Algorithm SHA256 ".\nz_in_dva-dsh-conch-<版本>.tgz"
dsh plugin --profile web add --save-exact "C:\Downloads\nz_in_dva-dsh-conch-<版本>.tgz"
```

将哈希与 SHA256SUMS 对照；启用、重启及 Desktop 限制与上文相同。安装预编译 tgz 不需要 Git Bash、Python、编译工具链或 RTK。源码开发与发布仍需安装 devDependencies；没有 RTK 时直接运行 `npm ci --cache ./.npm-cache` 和 `npm run release:prepare`。构建直接以 Node 启动本地工具入口，发布检查沿用 npm 提供的 CLI，避免 Windows `.cmd` 启动差异。

Windows 安装 Skill 的示例（在 profile 根目录执行）：

```powershell
node node_modules/@nz_in_dva/dsh-conch/scripts/install-skills.mjs "C:\Projects\我的项目" --scope dsh
```

Windows Skill 目录使用 junction，不要求管理员或开发者模式；其他平台保留目录符号链接。更新只处理安装记录对应的自有链接，Windows 替换失败会尝试恢复旧链接。数据目录和凭证依赖 Windows 用户目录继承的文件权限保护；POSIX 的 0600/0700 不等价于 Windows 权限设置，应避免放在共享可读写目录。

本轮仅适配基础构建、打包和安装，不代表 Windows 上 Claude/Codex 发送、Unix socket 或 shell/channel 自动配置已兼容；完整 DSH 启用流程仍需专用 profile 的 T7 实测。

### Codex 已有会话订阅

「新建订阅」可直接选择已有 Codex 桌面/CLI 会话，不要求先创建 Relay 后台会话。插件优先连接既有 daemon；已有会话的消息通过官方队列发送，daemon 暂时未加载时先入队，打开原聊天后由原实例消费。默认 daemon 不可用时，插件可以使用本机官方 `codex app-server --listen stdio://` 子进程读取历史；这个回退连接只允许列会话和读历史，不执行 resume、新轮次或排队发送，查询后回收自有进程。历史查询可用不代表原桌面会话的实时状态可知，`notLoaded` 仍不能视为空闲或完成。

需要 DSH 启动环境能找到 Codex CLI。若本机仅安装了 Codex Desktop（无独立 CLI），在「Conch 海螺 → 配置 → Codex」首次安装时会默认执行 `npm install -g @openai/codex`；Windows 下若 PowerShell 执行策略拦截 npm 生成的 `%APPDATA%\npm\codex.ps1`（`PSSecurityException`），前置安装会自动备份并移除该标准 npm `.ps1` shim，使 PowerShell 直接解析到同目录 `codex.cmd`（不修改系统执行策略；后续通过 npm 升级重新生成 `.ps1` 时可再次点击「安装 / 修复」或显式运行 `codex.cmd`）。Windows 支持桌面自带 `codex.exe`；npm 安装的 `codex.cmd`/`codex.ps1` 解析到同目录官方包的 `node_modules/@openai/codex/bin/codex.js`，由 Node 启动，不执行 shell。macOS 沿用 PATH 及常见全局目录中的可执行入口。可选 `DSH_CODEX_BIN` 指定官方可执行文件或 JS 入口的绝对路径；不接受带参数的命令字符串。

显式指定自定义 socket 时连接失败不自动切换，防止掩盖错误端点。消息发送和后台会话创建仍要求可用的原 daemon 写连接；历史查询连接不会接管桌面会话。平台与真实链路验收结果另见任务验收文档，CLI 帮助存在不等于真实订阅通过。

## Skill 安装与升级

### T2-T3-T4-T6-T7 跨 Agent 接力

在「Conch 海螺 → 配置」左侧选择发送方，右侧按接收方选择接力 Skill。页面根据本机检测结果预选可用目标。例如在 Codex 页勾选 `claude-notify`，即可在 Codex 内要求“把方案交给 Claude 会话 UUID 审查”。安装遵循 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 等用户目录设置。取消勾选不会卸载已安装的 Skill。

接力 Skill 包含 `SKILL.md`、`send.mjs` 和 `start.mjs`，本地 Agent 另有 `directory.mjs`，`claude-notify` 还包含 `open.mjs`。安装时不会开启模型会话。文件摘要保存在同目录的 `.agent-relay-skill.json` 中。升级前会备份说明和脚本，发现来源不同或用户修改时会报告冲突并保留原文件。项目链接安装脚本只处理 `dsh` / `external` / `all` 范围，可选接力 Skill 在「Conch 海螺 → 配置」中安装。

接力 Skill 与 `dsh-notify` 共用 `notification-client.json` 和 Bearer token。脚本每次读取本机配置，只访问 `127.0.0.1`，不跟随重定向。请保持 DSH 插件运行。直连接力通过本机 HTTP 接口调用 Adapter，无需 DSH 模型转述，也不会自动创建订阅或接收会话。此入口向 Claude 终端会话发送时依赖 channel，终端退出后拒绝发送。向 Codex 会话发送时使用 daemon 官方队列，不接管 Relay 专用后台会话。

向已有会话发送使用 `POST /api/agent-relay/messages`。传入目标 `agent`、真实 `external_session_id`、稳定的 `request_id` 和 `content`。HTTP 202 仅表示接收了请求，仍需读取返回的 `status`。所有接口均要求同一 Bearer token，发送回执不会原样回显正文。

`POST /api/agent-relay/messages/status` 只需原 `request_id`。`POST /api/agent-relay/messages/progress` 按原 ID 只读核对进度与回复，最多返回 16000 字符并标记截断，不调用模型、不发送消息、不改变订阅。超时或 `unknown` 时先查原请求，404 也不能证明从未发送。并发和重启后重试必须保持目标、来源、正文与请求 ID 一致。接力记录默认保留 30 天，可在「配置 → 昵称与维护」调整，记录清理后不保证防重。

发送与新建默认附加来源 Agent、会话 ID 和请求 ID，也支持成对指定 `--source-agent` 与 `--source-session-id`。旧请求未附来源时，重试须以 `--omit-source` 保持原文。来源后缀计入正文上限，转发为 2000 个 UTF-16 码元，新建为 16000 个。用户明确授权同一任务分给多个目标时，各分支使用同一 `--trace-id` 和 `--trace-title`，每次派发使用独立的 `--request-id`。已获授权的下游接力沿用链路 ID，并用 `--parent-request-id` 指向直接上游。关联信息仅用于展示，不授予转发或回传权限。

有明确会话 ID 时直接发送。按标题检索时，`POST /api/agent-relay/sessions/resolve` 接收 `agent` 和 `session_name`，只返回同名候选的 ID、标题、目录和活动时间。重名或达到 1000 条查找上限且结果不完整时，先请用户确认。新建本地会话前需要确认真实目录，可以用 `directory.mjs` 按项目名查找。macOS 可先用 Spotlight 查已索引目录，其他磁盘可指定 `--root`。不得自动用当前目录替代。豆包云端网页模式无需工作目录。

新建本地任务使用 `start.mjs --cwd <绝对目录> --request-id <唯一ID> --content-file <正文文件>`。Claude、Hermes 和 Grok 默认在后台执行。Codex 和 Antigravity 优先尝试桌面端，桌面不可用时可回退到 CLI。已派发且结果未知的任务不会自动重跑。`start.mjs --status --request-id <原ID>` 只读查询执行状态、真实会话 ID 和结果。后台记录位于 `$DSH_HOME/agent-relay/background-jobs/<agent>/`，返回正文截断时可按 `result_file` 读取完整结果。CLI 权限配置仍生效，后台模式无法交互审批时可能拒绝工具。

用户明确要求回传时，可以给 start.mjs 增加 `--reply-agent` 和 `--reply-session-id`。启动器只把用户授权的回传目标和固定结果 request_id 写入任务，执行 Agent 自己调用对应发送 Skill；启动器不自动发送，不承诺模型不会漏发。只要求发送时不默认回传或轮询。回到运行中的 Claude 仍需 channel，发起方提交后应结束当前轮。执行完成与结果发送成功分开判断。

已有目标使用 `send.mjs --progress --request-id <发送ID>`：Claude 按 channel 消息 ID 定位；Codex 核对原正文和消息毫秒时间，同文多轮、缺少证据或分页上限时返回 unknown，不能拿旧回复冒充结果。`--status` 仍只表示投递状态。不同模式的请求记录不互换。

Codex 可选 `--desktop-queue` 排队模式。macOS 上的 Claude 可显式使用 `open.mjs` 打开可见终端。

验证记录见 `docs/research/T3.4-T6.6-T7.6-visible-handoff-validation.md`。安装 Skill 后仍须部署相同构建的插件并重载宿主，使新增 HTTP 查询入口生效；刷新页面不会更新服务端代码。

通知 Skill 已由 `external-agent-notification` 更名为 `dsh-notify`，使用时可说“完成后用 dsh-notify 通知我”。新安装使用短名称；旧项目链接通过 `--scope external --update` 迁移，安装器仅处理记录匹配的自有链接，用户修改过的内容不会被覆盖。迁移后旧路径不再可用，请同步更新自己保存的命令。

Claude/Codex 用户目录内已复制安装的旧 Skill 不会被自动删除，其发送脚本仍可使用。请在「Conch 海螺 → 配置」安装新版 `dsh-notify`，验证后自行移除旧 Skill 目录，避免两个名称同时出现。无安装记录的旧项目链接须人工核对后迁移。

前置安装检查会核对随包 `dsh-notify/SKILL.md`、`send.mjs` 和用户目录中的对应文件。只有旧名称时，新名称仍判为未安装；点击「安装 / 修复」后写入新版文件。随包文件缺失时返回不可用，安装存在未就绪项时不会显示「所有项已就绪」或「安装完成」。检查本身只读，不自动修改用户文件。

本地源码链接到 DSH 的开发环境，更新源码后还需运行 `rtk npm run build` 并重启 DSH 宿主，再执行安装 / 修复；宿主加载的是 `lib`，刷新网页不会重新加载服务端模块。自检不能替代构建，也不能让已加载的旧代码自动获得新版本逻辑。


从 0.1.1 起，外部通知 Skill 包含 `SKILL.md` 和 `send.mjs`，手动安装时必须同时复制两个文件；项目链接安装自动包含整个目录。发送脚本需要 Node.js >=24，在 macOS 与 Windows 使用相同 Node 实现。

通知凭证在「Conch 海螺 → 配置」安装时自动生成，写入 `$DSH_HOME/agent-relay/notification-client.json`，其中包含明文通知凭证和本机 HTTP 地址；外部 Agent 的发送脚本直接读取该文件，不再需要单独设置页或「复制凭证」。凭证为纯明文存储，仅保存在本人私有目录。

发送器每次读取客户端配置，因此凭证变化后无需重启外部 Agent。不把 token 写入环境变量。配置路径优先使用 `DSH_AGENT_RELAY_CONFIG` 指定的绝对路径，否则使用 `DSH_HOME`，最后回退当前用户主目录的 `.dsh`。macOS 默认 `~/.dsh/agent-relay/notification-client.json`；Windows 默认 `%USERPROFILE%\.dsh\agent-relay\notification-client.json`。自定义 home 或端口的实例重新生成后会写入当前实际地址；外部 Agent 未继承自定义 home 时使用「Conch 海螺 → 配置」显示的配置路径。

客户端配置含原文，应只保存在本人私有目录，不加入版本库、日志或备份共享目录。POSIX 文件权限为 0600；Windows 继承父目录权限，用户主目录之外的路径应另行确认 ACL。配置缺失或损坏时，在「Conch 海螺 → 配置」重新执行安装即可修复。

在 profile 根目录执行安装包内脚本，例如：

```bash
rtk proxy node node_modules/@nz_in_dva/dsh-conch/scripts/install-skills.mjs /绝对路径/DSH工作项目 --scope dsh
rtk proxy node node_modules/@nz_in_dva/dsh-conch/scripts/install-skills.mjs /绝对路径/外部Agent项目 --scope external
```

目标为项目 `.agents/skills`。省略 scope 保持旧用法，同时安装两份 Skill；只在 Agent 确实扫描该目录时生效。脚本不会修改 Claude/Codex 的全局配置。

检查与更新：

```bash
rtk proxy node node_modules/@nz_in_dva/dsh-conch/scripts/install-skills.mjs /绝对路径/项目 --scope dsh --check
rtk proxy node node_modules/@nz_in_dva/dsh-conch/scripts/install-skills.mjs /绝对路径/项目 --scope dsh --update
```

`--check` 不写文件；缺失、来源不同或指向旧包时非零退出。安装记录位于 `.agents/skills/.dsh-agent-relay.json`，按 Skill 保存版本和链接目标。`--update` 只替换记录匹配且未被用户改动的符号链接，支持旧包移除后的断链；同名目录或用户改过的链接一律保留并报错。安装后让宿主重新扫描 Skill。

旧脚本没有安装记录：仍指向当前包的链接可以直接重新安装补记；来源不同的旧链接需要人工核对后仅移除符号链接，再重新安装，不递归删除同名目录。项目中的安装记录包含本机路径，通常应加入该项目的本地忽略规则，不提交到公共仓库。

## Claude 配置接入（T6.6）

在「Conch 海螺 → 配置」选择 Claude Code，点击「安装 / 修复」。插件直接写入：用户级 MCP server `agent-relay`（`claude mcp add-json -s user`）、`~/.claude/agent-relay.md` 规则与 `~/.claude/CLAUDE.md` 中的 `@agent-relay.md`、`~/.zshrc` 或 `~/.bashrc` 中带标记的 `claude` 函数、`~/.claude/agent-relay/channel-token`（0600）。修改前在原文件旁生成 `.agent-relay-<时间>.bak` 备份；重复安装只修复不正常的项。插件升级后 channel server 路径变化，自检显示 MCP「需更新」，再次安装即可。

安装后先新开终端，再运行 `claude` 或 `claude --resume <会话 ID>`，启动时在开发 channel 警告框按回车。包装函数会为这两种启动方式自动追加 `--dangerously-load-development-channels server:agent-relay`，管理命令和 `-p` 等非交互入口保持透传。

如果继续使用安装前已打开的终端，需先退出 Claude，再执行安装报告给出的 `source` 命令（默认 zsh 为 `source ~/.zshrc`，bash 为 `source ~/.bashrc`，自定义 `ZDOTDIR` 以报告路径为准），之后再恢复会话。**仅退出 Claude 后在旧窗口执行 `claude --resume`，不会重新加载 shell 配置。** `type claude` 应显示函数，并可检查其中的 channel 参数；启动时应能看到 `server:agent-relay` 的 channel 提示。文件自检通过或 MCP 已连接均不能证明当前 Claude 进程实际接收过 channel 消息，应运行页面中的连通测试并等待 ack。

Claude Code 升级后若自检提示“当前版本 Claude 不支持 channel”，channel 投递不可用，详情见插件日志。

「卸载 channel」删除上述配置并保留通知 Skill。停用插件前建议先卸载，否则 `claude` 函数仍会带 channel 参数启动，channel server 会因连不上 Relay 而静默重试。

## 升级、备份与回滚（T1）

> **更名升级（0.3.1 起）**。从 `dsh-agent-relay` 或 `@4nz/dsh-conch` 升级时，在 profile 的 `dsh.profile.bundles` 和 `dependencies` 中移除旧包，再安装并启用 `@nz_in_dva/dsh-conch`。多个版本同时启用会因 `insert.id` 相同（`agent-relay`、`preset-team-relay`）产生重复入口。

1. 记录旧安装包版本、profile 配置与锁文件，保留旧 tgz。维护期间暂停外部 push 调用。
2. 完全退出使用该数据目录的 DSH 实例。确认退出后，备份整个 `$DSH_HOME/agent-relay` 目录以及该 DSH home 的定时任务和会话持久化数据、profile 配置与锁文件；备份目录设置仅本人可访问。DSH_HOME 默认是 `~/.dsh`，应使用启动实例的实际值。
3. 不在运行期间只复制主 sqlite 文件。离线备份应包含业务库、可能残留的 WAL/SHM、凭证摘要和 conversations 目录；恢复时同样保持宿主停止。运行锁库无需作为业务备份恢复。
4. 安装指定新 tgz，更新 Skill 链接，重启宿主并刷新浏览器；确认原订阅、凭证、定时任务对账以及通知防重状态。
5. 本包数据位于 home 目录，与 node_modules 分离，升级不重置凭证。多 profile 共用 home 时只有一个实例能持有 Relay 锁，不应同时启动两个 Relay。

本次 Codex 专用会话发送将数据库升级为 `user_version=2`，新增专用会话与 daemon socket 绑定；原消息、通知和订阅保留。仅升级程序而不备份数据，之后不能直接换回只支持第一版数据库的旧包。

插件版本与 `PRAGMA user_version` 独立。迁移在事务内完成，失败拒绝启动；旧插件拒绝更高版本数据库。没有结构变化时可安装旧包回退程序；结构变化后不能仅换回旧包，应停止宿主并配套恢复同一时点的插件数据与相关 DSH 状态。恢复旧快照会丢失备份后的变更，必须人工核对已投递通知及外部请求，不能盲目重放。不要自动降级 schema、清库或重新生成凭证。

## 停用与卸载

停用用 profile patch 中 `id: agent-relay` 配合 `disabled:true`，然后重启；恢复启用后由启动对账修复定时任务。停用期间到点的已有提醒可能无法执行工具，长时间停用前应暂停或停止订阅。

卸载先停止订阅、确认提醒清理，再退出宿主，通过插件管理移除 bundle 和依赖。卸载保留 `$DSH_HOME/agent-relay` 数据；需要清除数据时另行人工处理。安装到项目的 Skill 不自动移除，核对链接和安装记录后仅移除本插件创建的链接。

## 上传与草稿 Release

CI 在 main push 和 PR 上生成、验证并保存安装包 artifact。推送 `v<package.json版本>` 标签后，`.github/workflows/release.yml` 会再次运行 `npm run release:prepare` 验证，并将版本化 `.tgz`、固定别名 `4nz-dsh-conch.tgz`、`SHA256SUMS` 与 `release.json` 上传为草稿 Release（`--draft --latest=false`），附带 `CHANGELOG.md`；工作流不会自动公开发布，也不会自动上传 npm registry。重复运行遇到已有 Release 时失败，不覆盖已有版本。

正式发布前应先人工核对 T7 记录与升级说明，再完成下文正式发布步骤。命令行为参考 [npm 生命周期](https://docs.npmjs.com/cli/v11/using-npm/scripts/) 和 [gh release create](https://cli.github.com/manual/gh_release_create)。

## 正式发布与插件市场同步

本插件已收录于社区市场仓库 `awesome-dsh-plugin/awesome-dsh-plugin`（条目文件：`data/plugins/4Nz__dsh-conch.yml`）。日常代码更新与新版本发布按以下四步执行，**不需要向市场仓库提 PR**：

1. **升级版本并合入 `main`**：同步更新 `package.json`、`package-lock.json` 与 `CHANGELOG.md` 中的版本号和变更记录，通过 PR 及 CI 检查后合入 `main`。
2. **发布 npm 包**：从已验证的 `main` 版本执行 `npm publish` 发布新版 `@nz_in_dva/dsh-conch`（市场以 npm `dist-tags.latest` 作为新版本检测依据，并以此生成 DSH 原生 Discover 索引 `index.json` 与 `plugins.json`）。
3. **推送版本标签**：推送对应的 `v<版本>` 标签（如 `v0.3.3`），等待 `.github/workflows/release.yml` 完成验证并生成草稿 Release。
4. **发布正式 Release 为 Latest**：在 GitHub Release 页面手动将草稿点击 **Publish release** 并设为 **Latest**。草稿不会被 `releases/latest` 或市场抓取；正式发布为 Latest 后，固定别名 `4nz-dsh-conch.tgz` 和 Release 更新日志才会对外生效。

### 市场自动同步与更新提醒边界

- **自动同步时延**：`awesome-dsh-plugin` 每日定时全量巡检一次（UTC `02:23`，约北京时间 `10:23`），自动从默认分支 `package.json` 关联 npm 最新版本，并抓取 Latest GitHub Release 与近期提交更新 `index.json`、`plugins.json` 和 `updates.json`。
- **用户端更新提示**：市场同步完成后，通过 DSH 原生插件发现页（Discover，默认缓存 10 分钟）或 `dsh-market` 等市场安装的用户会看到可更新提示与更新日志；离线下载 `.tgz` 手动安装且未配置市场源的用户不会收到自动提醒。升级插件并重启 DSH 后，若随包 Skill 或 MCP 有变化，用户还需在「Conch 海螺 → 配置」执行一次「安装 / 修复」。
- **必须保持不变的关联约束**：
  - `package.json` 中的 `repository` 必须持续指向 `4Nz/dsh-conch`，否则市场探测脚本会断开与 npm 包 `@nz_in_dva/dsh-conch` 的绑定。
  - `.github/workflows/release.yml` 必须持续上传无版本号固定别名 `4nz-dsh-conch.tgz`，否则市场条目的 `tarball` 链接（`releases/latest/download/4nz-dsh-conch.tgz`）会失效。
- **何时仍需向 `awesome-dsh-plugin` 提 PR**：仅当修改仓库地址、中英文简介、分类、图标路径，或更改 `4nz-dsh-conch.tgz` 文件名时，才需要提 PR 更新 `data/plugins/4Nz__dsh-conch.yml`。
