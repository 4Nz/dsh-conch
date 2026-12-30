# Conch 海螺

![Conch 海螺的 Logo，大肥鱼吹响海螺](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/conch-cover.png)

简体中文 · [English](README.en.md) · [安装与升级](docs/operations/T0-T1-T3-T7-plugin-release.md) · [点个 Star](https://github.com/4Nz/dsh-conch) · [反馈 Issue](https://github.com/4Nz/dsh-conch/issues/new)

**🐚海螺一响，Agent 到场。**

喊个昵称就能摇人，发句话就能接力。一个干不完就多叫几个，进度随时订阅，结果原路送回。从此告别人肉传话筒。

Ps：已支持 Claude Code、Codex、Antigravity、Hermes、Grok、豆包与 WorkBuddy（支持复用远程通道自动发现与开放平台 API 双模式及双向通知技能）

手机连到同一台 DSH 主机后也能跟进，主机需要保持唤醒，相关服务需要在线。

## 一句话，让两个 Agent 分头检查

在这个登录页发布前的检查里，「大肥鱼」是 DSH，「小克」是 Claude Code，「哈基米」是 Antigravity。

> 大肥鱼，登录页今晚要上线。通知小克检查键盘操作和报错提示，同时让哈基米测一下小屏登录，软键盘的适配问题可以问豆包。两边都把结果发回这里。

![在 DSH 的登录页发布前检查会话里，同时通知小克和哈基米，并追问两边的进展](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/session-handoff.png)

**两边都回传后，今晚能发吗？** 小克确认键盘操作正常，哈基米却发现软键盘挡住了登录按钮。让哈基米在原会话里跟进，就不用再讲一遍复现步骤。

![同一个 DSH 会话汇总两边的检查结果，用户让哈基米在原会话继续修复小屏登录问题](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/session-results.png)

*这两张图截自同一个 DSH 演示会话。对话和下方三个页签使用示例数据。*

## 快速开始

1. **安装插件。** 在 DSH 插件市场搜索「大肥鱼吹海螺」或 `@nz_in_dva/dsh-conch`，安装并启用后重启 DSH。也可以从 [GitHub Releases](https://github.com/4Nz/dsh-conch/releases/latest) 下载预编译的 `.tgz`。
2. **接入要用的 Agent。** 打开侧栏 **Conch 海螺 → 配置**，逐个选择 Agent，点击「检查安装状态」，按提示完成「安装 / 修复」。使用豆包接力时，推荐选择「本地 CLI 模式」。首次使用可点击「下载安装 CLI」，查看进度，自动检测通过后在终端扫码登录。
3. **在对话里分工。** 按[安装说明](docs/operations/T0-T1-T3-T7-plugin-release.md)完成项目接入，在 **配置 → 昵称与维护** 核对昵称。已有会话可以指定完整标题，重名时请确认目标。新建本地任务前还需确认工作目录。

## 订阅 · 有进展再提醒

打开 **订阅 → 新建订阅**，选择外部会话和接收消息的 DSH 会话。也可以直接告诉 DSH 想关注什么、多久检查一次。

> 帮我关注 Codex 的「登录页自动化回归测试」，每 5 分钟看一次。测试失败、全部通过或需要我决定时再告诉我。

![订阅页按会话列出订阅中、接收中、已暂停和已结束的记录](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/subscriptions.png)

**「订阅中」** 表示按主题跟进会话。你可以指定检查间隔，也可以交给 DSH 规划。频率确定后开始定时检查，没有相关变化就保持安静。点击一行可以查看主题、实际频率和截止时间，也可以立即检查或打开接收会话。

**「接收中」** 表示等外部 Agent 主动通知，无需定时检查。装好 `dsh-notify` 后，可以在外部 Agent 里说「测试跑完或者卡住时，把结果发到 DSH 的『发布讨论』会话」。指定唯一完整标题或会话 ID 只影响这一次投递。消息送达后，接收会话会显示未读标记。

同一个 DSH 会话能接收多个来源。每个外部会话同时只能有一个有效关注主题，最长 **24 小时**，从创建时开始计算。暂停或重启不会延长截止时间。要换主题，先结束原关注。

| 想做的事 | 如何操作 |
| --- | --- |
| 临时停一下 | 在订阅详情或 DSH 侧栏的接收会话上暂停，在截止前点「继续关注」 |
| 给原会话补要求 | 在 DSH 里说「让刚才那个 Codex 会话补一条密码错误的回归测试，先别提交」 |
| 停止定时检查 | 在订阅详情的「更多操作」里选择「结束关注」，后续主动通知仍可送到原会话 |
| 暂停默认主动通知 | 选择「暂停接收 Agent 消息」，单独指定接收会话的通知仍可送达 |

## 接力 · 看每个分支的进展

第一张会话图里，小克已回传，哈基米还在复测。这时「登录页发布前检查」显示 **1/2 已回传**。展开任务后，能看到哈基米请豆包查资料的那一步。它属于哈基米的分支，进度仍按最初分给两人的任务计算。

![接力页展开登录页发布前检查，显示 DSH 交给 Claude 和 Antigravity 的两个分支，以及 Antigravity 交给豆包的下游任务](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/relay-tree.png)

点击分支打开右侧详情，核对任务内容和回传结果。展开「接力过程」能按时间查看往来记录。「只读刷新」不会再次派发任务。

- **翻页与刷新。** 列表按任务分页。第一页在前台时每 5 秒刷新一次。翻到历史页后自动刷新暂停，点「回到最新」即可恢复。
- **筛选与计数。** 只要一个分支符合条件，就会显示整个任务。图中的登录检查同时出现在「进行中」和「有结果」里，在「全部」里只算一次。
- **分组与来源。** 同一来源会话发起、带有相同链路 ID 的分支归为一组。下游任务还要能匹配上游请求和会话。缺少关联信息的旧记录会独立显示，无法确认发起方时显示「来源未知」。
- **结果核对。** 「已送达」只确认消息送到，任务可能还在执行。遇到「待核对」，先按原 `request_id` 查询，避免换新 ID 重发。

## 配置 · 昵称与维护

在 **配置 → 昵称与维护** 里可以改主昵称、增删别名和设置历史保留期。**DSH 设置 → Conch 海螺** 也能改，两个入口共用一份本机配置。

![配置页左侧列出六个 Agent 的接入状态，右侧显示大肥鱼、哈基米、小克等昵称和历史清理设置](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/aliases-maintenance.png)

- **主昵称和别名**都能用来指代 Agent。图中「小克」是 Claude Code 的别名，「哈基米」是 Antigravity 的主昵称。每个 Agent 最多 20 个别名，默认显示前 3 个。点击标签即可增删，批量粘贴支持逗号、顿号和换行。处理重名提示后点「保存昵称」。
- **接力记录**默认保留 30 天。自动清理默认开启，插件启动时执行一次，之后每 24 小时执行一次。关联链路上仍有未决任务或近期活动时，会保留整条链。
- **订阅记录**默认保留期为 7 天，按创建时间计算。只有手动点击「立即清理订阅」并确认后，才会清理超过保留期且已结束或到期的订阅。更改保留期后先点「保存清理设置」，保存本身不会删除记录。

### 各 Agent 的接入要求

在 DSH 项目里安装随包的 `dsh-agent-relay` Skill，即可用对话管理订阅。本地 Agent 接入时默认安装 `dsh-notify` 和 `create-agent-notify`。

外部 Agent 之间接力时，在配置页左侧选 **发送方**，右侧按 **接收方** 勾选 Skill。例如要让 Codex 找 Claude，就在 Codex 页安装 `claude-notify`。如果还要 Claude 把结果发回 Codex，在 Claude 页安装 `codex-notify`。取消勾选会保留已安装的 Skill。

| 接收方 | 接力 Skill | 接入要点 |
| --- | --- | --- |
| Claude Code | `claude-notify` | 给终端中的会话发消息需要 Agent Relay channel。安装后重开终端，启动 Claude，再做连通测试。 |
| Codex | `codex-notify` | 向已有桌面或 CLI 会话发消息需要本机 daemon 在线。仅有 Desktop 时，首次修复会通过 npm 全局安装 `@openai/codex`。 |
| Antigravity | `agy-notify` | 给桌面或 IDE 会话发消息前，在 Automations → Sidecars 启用 `DSH Agent Relay Bridge`。只读订阅无需开启。 |
| Hermes | `hermes-notify` | 配好本机 CLI 和模型即可在后台新建或续接会话。 |
| Grok | `grok-notify` | 先运行 `grok login` 或配置 `XAI_API_KEY`。活跃终端占用会话时，插件会阻止并发写入。 |
| 豆包 | `doubao-notify` | 默认网页模式免安装，可续聊 Conch 创建的会话。本地 CLI 模式支持跨端会话发现、续聊和历史订阅。自动安装需要 Node.js 18+ 和 npm，会全局安装 `@bytedance/doubao-cli`。两种方式分别登录。 |
| WorkBuddy | `workbuddy-notify` | 支持**双模式二选一**：① **复用已打通的远程通道（默认推荐）**——自动只读发现 WorkBuddy 助理已接通的飞书远程通道与本机 `lark-cli` 登录态，零手填凭据并支持一键单聊连通测试（预留钉钉等通道扩展口）；② **手动输入配置（开放平台 API）**——填写 `open.workbuddy.cn` 凭据并经 OAuth 2.1 授权调用本地助理 API。支持双向通知技能：在 WorkBuddy 页签可直接向 `~/.workbuddy/skills` 安装 `dsh-notify`、`create-agent-notify` 及其他 Agent 通知技能；两种模式共用单一共享会话（固定 ID `local-assistant`）、单飞串行锁与超时 `unknown` 防重发保护。 |

**已有会话**可以按 ID 或完整标题查找，重名时先确认。接力也支持把任务交给同一 Agent 的另一个会话。直接接力不会自动创建订阅。向豆包追问同一话题时，复用原会话 ID。

**新建本地任务**前需要确认真实工作目录。Codex 和 Antigravity 优先在桌面端创建可见会话，桌面端不可用时可回退到 CLI。Claude Code、Hermes 和 Grok 默认在后台执行。豆包网页模式无需工作目录，CLI 模式需要。

## 从 Claude 发起接力

在 Claude Code 终端里也可以请大肥鱼帮忙。启用 Agent Relay channel 后，DSH 能把处理结果发回正在运行的 Claude 会话。

> 大肥鱼，帮我修一下这两处样例问题。修好后发回这里，我接着跑测试。

![旧版实测截图节选，Claude 发出请求后等待，DSH 修复并回传，Claude 在原终端会话收到回复](https://raw.githubusercontent.com/4Nz/dsh-conch/main/docs/images/showcase/claude-handoff.png)

*旧版实测截图节选，分别展示 Claude 等待回复、DSH 完成修复和 Claude 终端收到更新。*

## 运行与数据

- 需要 Node.js 24 及以上版本，声明兼容 DSH `>=0.2.0 <0.5.0`。插件面向本机单用户，DSH 与本地 Agent 应在同一台机器、同一用户下运行。
- 数据和通知凭证保存在 `$DSH_HOME/agent-relay/`。卸载插件会保留数据。升级前请按[备份与回滚说明](docs/operations/T0-T1-T3-T7-plugin-release.md)离线备份，数据库迁移后降级需要恢复配套数据。
- 外部消息仅作为参考。转发内容、调用其他工具或执行敏感操作仍需用户授权。请勿在截图或 Issue 中附带凭证、Cookie 或真实会话正文。
- 实验性的 TeamRelay 默认隐藏。日常接力和豆包接入都可以独立使用。

## 反馈与贡献

遇到问题可以[提交 Issue](https://github.com/4Nz/dsh-conch/issues/new)，请附系统、DSH 和插件版本、复现步骤以及脱敏截图。欢迎提交新 Agent 适配和跨平台修复。

扩展接力 Skill 可参考 [`create-agent-notify` 接入契约](skills/create-agent-notify/references/contract.md)。接入新 Agent 还需实现后端 Adapter、校验和存储兼容，完成测试后才能标为 `ready`。

本地运行 `npm ci` 和 `npm run release:prepare`。真实 Agent 验收可能创建会话并产生费用，普通贡献无需运行，详见 [T7.6 验收记录](https://github.com/4Nz/dsh-conch/blob/main/docs/research/T3.4-T6.6-T7.6-visible-handoff-validation.md)。

合入主分支需提交 PR，解决所有审阅讨论并通过 Linux、macOS、Windows 三个平台的安装包检查。外部贡献需维护者批准运行 GitHub Actions，并至少获得一位维护者批准合并。追加提交后需要重新审阅。仅仓库所有者 `4Nz` 可在 PR 中跳过他人审批，仍需通过 CI。

本项目采用 [Apache License 2.0](LICENSE)。
