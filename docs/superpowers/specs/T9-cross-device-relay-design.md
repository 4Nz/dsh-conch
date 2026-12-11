# T9 跨设备接力设计

状态：**三方评审修订定稿版（基于海螺 0.4.0 基线，已吸纳大肥鱼 / Claude / Codex 评审意见，待排期拆解）**  
前置调研：[T9 跨设备接力调研](../../research/T9-cross-device-relay-research.md)（其中“由海螺托管 ngrok 启停、首版仅 ngrok”等早期草案假设已被本文取代）

## 1. 目标与总体原则

在不影响现有单机（本地）能力的前提下，让主控设备上的海螺能够安全连接最多 **3 台** 远程设备，按 **「设备 → Agent → 会话」** 定位目标，完整复用现有会话桥梁、主动通知和跨 Agent 接力语义：

- **默认始终为本地（零回归）**：本机固定 `device_id = 'local'`；未配置任何远程连接时，UI、工具、Skill、路由和单测行为与 `0.4.0` 完全一致。
- **连通即通信、穿透解耦**：配置阶段先做分层连通性诊断；可直连（局域网、Tailscale/ZeroTier/WireGuard、自有反代等）则跳过 Tunnel；直连不可达时再由用户自选穿透方式。
- **手动 + LLM 引导双轨配置**：设置页手动操作与 DSH 对话引导共用同一后端服务和诊断码；若用户选择 ngrok，通过独立辅助 Skill/脚本承接，不将 ngrok 写死在插件核心依赖中。
- **面向公网暴露的纵深安全**：独立端口 + 带 TTL 与闲置休眠的总闸、非配对期及陌生请求不泄露业务与身份信息（静默空 `404`）、Ed25519 双向请求/响应签名、X25519 + AES-256-GCM 应用层端到端加密（E2EE）、6 位独立计算 SAS + Commit-Reveal 握手、异常探测分层熔断与严格 Schema 校验。

---

## 2. 整体架构与现有链路集成

```mermaid
flowchart LR
    A["主控设备 A · 海螺<br/>(local + 最多 3 个远程配置)"] -->|"1. 优先直连 / 私有组网<br/>LAN / Tailscale / WireGuard / 自有反代"| B["工作机 B · 独立设备接口<br/>(:37422，带 TTL 远程访问总闸)"]
    A -.->|"2. 临时外出走外部 Tunnel<br/>(自选：ngrok 独立 Skill / 其他)"| T["外部穿透通道<br/>(仅见单一 /rpc 入口与 E2EE 密文)"]
    T -.-> B
    B --> C["工作机 B · 本机 Adapter<br/>(Claude / Codex / Agy / Hermes)"]
```

### 2.1 分派与代理模型（`RemoteTransport` + `RemoteAdapterProxy`）

为复用现有 `bridge`、`subscriptions`、`checks`、`relay` 服务而不复制第二套状态机，引入与本机 `AdapterRegistry`、`DeliveryTransport` 同级的 `RemoteTransport` 抽象：

- **按 `(device_id, agent)` 解析执行端口**：
  - `device_id === 'local'`：直接走本机 `AdapterRegistry.get(agent)`，行为与 `0.4.0` 零差异；
  - `device_id !== 'local'`：由 `AdapterResolver(device_id, agent)` 返回 `RemoteAdapterProxy(remoteTransport, device_id, agent)`，实现现有 `AgentAdapter` 的只读与发送子集（`capabilities`、`listSessions`、`snapshot`、`incremental`、`sendMessage`、`messageProgress`），`createSession` / `startVisibleSession` / `runPrompt` 固定返回不支持。
- **单向状态归属（B 不建影子订阅）**：
  - **订阅与增量检查**：订阅记录、24h 硬截止、增量 `SessionCursor`、`relay_bridge`、`relay_bridge_event`、`relay_bridge_batch`、宿主持久提醒和侧栏未读全部仅在**主控 A** 维护。A 触发 `relay_check` 时将本地保存的 `baseline` `SessionCursor` 经 `/api/remote/v1/rpc` 传给 B；B 校验权限与白名单后直接调本机对应 `AgentAdapter.incremental()` / `snapshot()` 返回标准 `IncrementalPage` / `Snapshot`。
  - **跨机发送与状态查询**：A 先在本机落库 `relay_message(device_id = B, ...)`，再调用 B 的 `message.send`。B 侧**不进入 B 本机的 `relay_bridge_batch` 或 DSH 接收会话**，而是将请求持久登记在 B 的 `relay_remote_inbound(peer_device_id, request_id)` 后，在权限二次复核通过时直接交接给 B 本机 `AgentAdapter.sendMessage(..., { visibleOnly: true })`。
  - **主动通知（Outbox）**：B 本机外部 Agent 发给 B 的非私密定向 `dsh-notify`（且 `origin_device_id === 'local'`）按授权规则扇出写入 B 的 `relay_remote_outbox_item`；A 通过 `outbox.pull` 拉取并在单事务内落库 A 的 `relay_bridge`（`device_id = B`）与 `relay_bridge_event` 后，再调用 `outbox.ack` 推进 B 游标。A 侧收到未订阅远程会话的首条通知时，沿用现有默认桥梁规则在 A 的 Agent Relay workspace 自动创建接收会话并绑定 `(B, agent, external_session_id)` 路由（不自动创建订阅）。**领取、A 侧宿主确认投递、A/B 各自用户已读**分别独立记账。
- **角色对称与防回环**：一台设备可同时作为 A（最多 3 个远程配置）和 B（最多 5 个已授权主控）。所有跨机同步写入的通知事件均携带 `origin_device_id`；B 的 Outbox 扇出器**仅接收 `origin_device_id === 'local'` 的本机原生事件**，从根源杜绝双向对称配对后的广播回环。

### 2.2 独立端口、三档监听与总闸断流

- 原 `127.0.0.1:37421` 仅服务本机 `dsh-notify`、本机 `*-notify`、Claude channel 与 Agy bridge，绝不暴露给跨设备入口。
- 对外设备接口监听独立端口（默认 `37422`，支持环境变量/配置调整），仅挂载 `/api/remote/v1/*`。
- **监听范围三档可选**（适配局域网与 Tailscale / WireGuard）：
  1. `仅本机回环（127.0.0.1:37422）`（默认，供本机 ngrok / Cloudflare / SSH 隧道转发，暴露面最小）；
  2. `指定网卡多选`（自动枚举本机非回环网卡并标识 LAN / Tailscale `100.64.0.0/10` / WireGuard 网卡，仅绑定选中网卡）；
  3. `全部网卡（0.0.0.0:37422）`（需用户二次确认并明示本机防火墙风险）。
- **总闸真正断流**：关闭总闸或 TTL 到期时，先置拒收标记停止受理新请求，再调用 `server.close()` 并配合 `server.closeAllConnections()` 立即断开已有 keep-alive 连接；已交接给本机 Adapter 执行的任务不强杀，保留 `relay_remote_inbound` 状态供后续核对。

---

## 3. 交互设计

### 3.1 设置页：「设置 → 设备连接」

新增独立 `settings.section`（与 TeamRelay 设置页平级），分为上下两块：

#### 区块 A：本机远程访问（被访问端 B，最多授权 5 台主控）

- **本机展示名**：可编辑（如“公司 MacBook”）。
- **远程访问总闸（带自动关闭 TTL + 闲置休眠）**：
  - 默认关闭；DSH 启动时不自动开启；处于 `acquireRuntimeLock` 待机模式时禁止开启。
  - 开启时必选有效期：`2 小时` / `8 小时（默认）` / `24 小时` / `手动关闭（需二次确认并提示公网长期暴露风险）`。
  - **闲置自动关闭**（默认开启，默认 2 小时）：仅真实业务访问（读取会话、增量检查、发送、Outbox 拉取）重置闲置计时；A 的自动保活 `ping` 或无新事件的空心跳**不重置**闲置计时（且 UI 提示若订阅周期大于闲置时长，请调大闲置时长或关闭闲置休眠）。到期前向两端展示提醒并支持手动续期。
  - 提供本机密钥文件权限自检项（macOS/Linux 检查 `0600`/`0700`，Windows 检查用户目录 ACL 并提示残余风险）。
- **配对与审批（三阶段受控窗口）**：
  - 平时配对入口关闭；点击「生成配对码」进入 5 分钟配对窗口，生成 8 位去混淆一次性配对码（仅支持专用表单/受控输入，避免出现在公开 URL 或日志中）。
  - 收到配对请求后展示待审批卡片：申请方设备名 + **B 侧本地独立计算的 6 位 SAS 核对码**；用户与 A 侧界面上各自独立显示的 6 位 SAS 人工比对一致后，勾选权限与范围并点「同意配对」或「拒绝」：
    - **能力位（默认最小权限）**：`读取会话与进度`（默认勾选）、`领取主动通知`（默认勾选）、`向已有会话发送消息`（**默认不勾选**，需显式开启）；
    - **会话范围**：
      - `全部本机已有会话（动态含后续新建的可见会话，UI 明确标注范围说明）`；或
      - `仅指定会话白名单`（按会话 ID 显式勾选，且列表/搜索/Outbox 均受白名单硬过滤）。
    - **字段脱敏开关**：`隐藏本机路径（external_cwd）`（默认开启，防止泄露本机目录结构）。
- **已授权主控列表与安全审计**：
  - 最多授权 **5 台** 主控设备（超限返回 `grant_limit_reached`）。
  - 支持「调整权限」（即时生效）、「撤销配对」（二次确认，立即转为撤销墓碑并销毁 `e2ee_key`）。
  - 提供「安全审计」只读抽屉：记录配对、审批/拒绝、撤销、验签失败、熔断、远端发送（仅记事件类型、设备 ID/指纹、结果与时间，不记标题/cwd/正文/密钥；保留 30 天且上限 2000 条滚动清理）。

#### 区块 B：远程连接（主控端 A，最多保存 3 条）

- **连接列表（0～3 条，按 `remote_device_id` 唯一约束防同机重复占槽）**：
  - 状态徽章：`已连接` / `暂时不可达`（含总闸关闭/穿透断开/网络抖动，指数退避重试） / `已手动断开`（暂停，保留配对与游标，不自动重连） / `凭证已失效`（收到 B 签名的 `credential_revoked`，停重试并提示重配或移除）。
  - 操作：「测试连接」「编辑」「断开 / 重新连接」「移除」（满 3 条时「新增」置灰，并发完成配对时由 SQLite 唯一与容量约束保证不超过 3 条；禁止自连本机 `device_id`）。
- **新增连接流（分层诊断 → 按时长分流穿透）**：
  1. 输入备注名与目标地址 → 点击「测试连接」（服务端按**地址解析 → TCP/TLS → HTTP 代理/拦截页特征 → 协议/验签**逐层返回诊断结果）。
  2. 可直连：直接进入配对码输入与 6 位 SAS 人工核对流程，**跳过 Tunnel**。
  3. 不可达：先提示核对 B 侧总闸是否开启、监听网卡是否覆盖当前网段、防火墙是否放行；确认跨公网不可直连后再分流：
     - **长期 / 日常高频跨设备（推荐，零公网暴露）**：优先使用局域网直连或私有组网（Tailscale / ZeroTier / WireGuard）；内网自有 HTTPS 反代支持可选配置私有 CA 文件或证书 SHA-256 指纹固定。
     - **临时外出 / 应急**：选择 **ngrok**，通过独立配套的 ngrok 辅助 Skill/脚本获取 HTTPS 地址后回填复测（并明确提示免费版重启换 URL 与配合总闸 TTL 使用）。
- **修改已有连接（高频换地址场景）**：
  - 改备注名、自动重试策略：立即生效。
  - 改目标地址（如 LAN IP ↔ ngrok URL）：保存前必须通过**对端双向签名 `ping` 校验**（证明对端持有原 `B_sign_public_key` 且 `device_id` 一致），校验通过后原子切换地址与连接代次 `endpoint_generation`（旧连接上的晚到回执按代次丢弃，不覆盖新状态），无缝续接订阅、游标与 Outbox；验签不通过直接拒绝，防止串台与误连。

### 3.2 任务跟踪面板（最小侵入）

- 无远程连接时界面与 `0.4.0` 零差异；存在远程连接时顶部筛选栏增加「设备」下拉。
- 远程条目带设备名角标与在线态；设备 `已手动断开` / `暂时不可达` / `凭证已失效` 时，检查/发送按钮置灰并显示具体原因。
- 远程会话的 `external_cwd` 仅作为只读展示文本（脱敏时隐藏），严禁在 A 侧当作本机路径打开或用于本地目录推断。

### 3.3 对话工具、本机防降级入口与外部 Skill

#### DSH 对话工具
- 现有 `relay_list_sessions`、`relay_inspect`、`relay_subscribe`、`relay_send`、`relay_list` 增加可选参数 `device_id`（缺省 `'local'`）；新增只读工具 `relay_message_status` / `relay_message_progress`（支持按 `device_id + request_id` 对账，覆盖非 `*-notify` 的对话/面板跨机发送）。
- 新增 4 个远程管理工具：`relay_list_devices`、`relay_remote_probe`、`relay_remote_config`、`relay_remote_access_status`。
- **防提示词注入与操作绑定**：所有远程会话正文、通知摘要进入 DSH 时明确标记为「远程设备资料」，不可作为触发 `relay_remote_config` 或 `relay_send` 的授权依据；高危写操作（开总闸、改地址、删连接、跨机发送）的确认必须绑定具体操作、设备 ID、目标会话和配置版本号。

#### 外部 Agent Skill 与 0.4.0 防静默降级
- **`dsh-notify`**：保持不变，仍只打本机 `127.0.0.1:37421`；仅默认路由（非显式定向本机私密 DSH）且 `origin_device_id === 'local'` 的通知进入 B 侧 Outbox。
- **`*-notify --device <device_id|唯一设备名>`**：
  - 缺省无 `--device` 继续走原有 `/api/agent-relay/messages*`（本机零回归）。
  - **显式携带 `--device` 时，必须改打独立本机 HTTP 入口**（旧版 `0.4.0` 插件将明确返回 `404`，彻底杜绝旧版白名单丢弃 `device_id` 后静默发给本机的严重隐患）：
    - `POST /api/agent-relay/remote/messages`
    - `POST /api/agent-relay/remote/messages/status`
    - `POST /api/agent-relay/remote/messages/progress`
    - `POST /api/agent-relay/remote/sessions/resolve`
  - **本机 Token 跨机转发门控**：为防止本机任意持有 `notification-client.json` 的进程无感知横向操作远程设备，主控 A 在「设置 → 设备连接」中提供每台远程设备的「允许本机外部 Agent Skill 转发到此设备」开关（**默认关闭**，需用户显式打开；未打开时上述 `/api/agent-relay/remote/*` 返回 `403`）。
  - 任何显式远端目标解析失败（重名、未找到、未开启转发开关）均直接报错终止，绝不回退本机。

#### 独立穿透辅助 Skill 交接契约（ngrok 示例）
- 独立 Skill（如 `remote-tunnel-ngrok`）仅在用户明确选择 ngrok 时调用，与插件核心解耦：
  - 负责在工作机 B 检查 `37422` 是否监听（严禁误指向 `37421`）、检测/安装官方 ngrok CLI、仅启停本 Skill 拉起的 ngrok 实例、返回最新公网 HTTPS URL 及结构化状态（`running` / `stopped` / `gate_closed` / `error`）；
  - 明确提示用户：海螺关闭总闸仅停 `37422` 端口，不会自动杀外部 ngrok 进程，可通过该 Skill 一键停止或随总闸提醒收尾；
  - 插件侧仅负责对拿到的 URL 执行应用层复测、验签与保存，且对经 ngrok 的请求默认附带 `ngrok-skip-browser-warning: 1` 头（若仍命中 `ERR_NGROK_*` 特征页，归类为 `gate_closed_or_tunnel_down` 而非 `wrong_service`）。

---

## 4. 密钥、配对握手与端到端加密（零外部依赖）

全套密码学使用 Node.js 24 内置 `node:crypto` 实现。

### 4.1 密钥体系与隔离
- **传输层凭据**（ngrok Authtoken 等）：完全由穿透工具本地管理，海螺不读不存。
- **本机凭据**（`notification-client.json`、`claude-channel-credential.json`、`agy-bridge-credential.json`）：仅限本机 `37421`。
- **本机设备身份**（`$DSH_HOME/agent-relay/device-identity.json`）：首次启用生成不可变 `device_id`（UUID）+ Ed25519 长期签名密钥对 `sign_keypair`（私钥永不出本机）。启动时若检测到本机 `device_id` 与任意已存远端/已授权设备撞车（如云盘同步拷贝了 `$DSH_HOME`），拒绝启动远程模块并提示重置本机身份。
- **配对代次（`grant_generation`）**：每次配对或轮换生成递增代次，SQLite 授权记录与独立密钥文件绑定同一 `grant_generation`，用于检测崩溃半写、备份回滚与撤销一致性。
- **密钥文件权限**：macOS/Linux 使用 `atomicWrite`（目录 `0700`，文件 `0600`）；Windows 上 `chmod` 不生效，实现上显式记录为依赖当前用户目录 ACL（可选通过 Windows DPAPI / `icacls` 收紧并在设置页自检暴露状态）。

### 4.2 三阶段防篡改配对握手（Commit-Reveal + 6 位独立 SAS + 密钥确认）

配对入口统一使用 **`POST`**（严禁在 GET query 中传递配对码或 `poll_secret`，防止泄漏进代理/访问日志），拆分为三阶段防止中继篡改公钥、在线穷举 SAS 或关窗导致半配对孤岛：

1. **阶段一：承诺与交换（Commit → Reveal）**
   - B 点击「生成配对码」，开放 5 分钟新申请窗口，生成 8 位去混淆配对码 `P` 与本次随机挑战 `salt_B`。
   - **Step 1a（Commit）**：A 生成本次配对的**临时 X25519 密钥对** `eph_A`、随机串 `nonce_A` 与一次性 `poll_secret`，向 `POST /api/remote/v1/pair/commit` 提交 `A.device_id`、`A.name`、`P`、承诺 `C_A = sha256(A_sign_pub || eph_A_pub || nonce_A)` 与 `sha256(poll_secret)`。
     - 配对窗口未开或 `P` 错误：B 直接返回空 `404`（per-source 限速；单窗有效配对码累计错 5 次作废并提示 UI 原因，防止静默卡死）。
     - 校验通过：B 生成临时 X25519 密钥对 `eph_B` 与随机串 `nonce_B`，返回 `pair_request_id`、`B.device_id`、`B.name`、`B_sign_pub`、`eph_B_pub`、`nonce_B`。
   - **Step 1b（Reveal）**：A 向 `POST /api/remote/v1/pair/reveal` 提交 `pair_request_id`、`poll_secret`、`A_sign_pub`、`eph_A_pub`、`nonce_A` 及 `Ed25519.sign(A_sign_priv, transcript_hash)`。B 校验 `sha256(...) === C_A` 与 A 签名无误后，进入待人工审批状态。
   - **两端独立计算 6 位 SAS（不经网络回传）**：A 和 B 各自在本地计算：
     `SAS = trunc_6_digits(HKDF-SHA256(ikm = P, salt = nonce_A || nonce_B, info = "conch/t9/v1/sas|" + A.device_id + "|" + B.device_id + "|" + A_sign_pub + "|" + B_sign_pub + "|" + eph_A_pub + "|" + eph_B_pub))`
     两端界面**各自独立显示 6 位数字**，由用户人工比对一致后，在 B 侧点「同意配对」。
     > Commit-Reveal 确保中继即使看到 `P` 也无法在收到 B 公钥后再在线枚举自己的密钥对去碰撞 6 位 SAS。
2. **阶段二：审批落盘与短时幂等领取（停止新申请，保留原申请领取）**
   - B 用户点「同意配对」后：
     - B **立即停止接受新的 `pair/commit` 申请**，但为当前已审批的 `pair_request_id` 保留 **90 秒幂等领取期**（解决“一审批就关窗导致 A 拿不到确认”的竞态）；
     - B 以 `status = 'pending_confirm'` 写入授权记录，本地通过 `X25519(eph_B_priv, eph_A_pub)` + `HKDF-SHA256`（`info = "conch/t9/v1/keys|" + A.device_id + "|" + B.device_id + "|" + grant_generation`）派生两个方向独立的 256-bit AES-GCM 密钥：`key_a2b`（A→B）与 `key_b2a`（B→A）；
   - A 后端通过 `POST /api/remote/v1/pair/poll`（body 携带 `pair_request_id + poll_secret`）幂等获取 B 的批准结果与 `grant_generation`，本地独立派生相同的 `key_a2b`、`key_b2a` 并落盘。
3. **阶段三：密钥确认与正式激活（解决半配对孤岛）**
   - A 拿到批准后立即使用新密钥发起一次签名的 `POST /api/remote/v1/rpc`（`action: "pair.confirm"`）。
   - B 验签并成功解密后，将授权记录从 `pending_confirm` 原子切换为 `active` 并关闭该配对申请的领取期；若 90 秒内未收到 A 的 `pair.confirm`（如 A 在 poll 前崩溃重启），B 自动清理该 `pending_confirm` 授权与临时密钥，避免留下半配对孤岛。
- **前向保密边界声明**：首版采用每次配对/轮换生成临时 X25519 派生长期方向密钥（同一对密钥在 IV 随机计数达 $2^{30}$ 或满 90 天时提醒/触发轮换），未在首版实现逐请求/逐会话棘轮前向保密，作为明确记录的已知边界，二期可基于 `grant_generation` 无缝演进会话级 ECDH 轮换。

### 4.3 运行期单一 `/rpc` 入口、双向签名与 E2EE 规范

为避免将接口路径（读还是发送）以明文暴露给 ngrok 等中继，所有已配对业务请求收口到**单一入口 `POST /api/remote/v1/rpc`**，具体操作名 `action` 全部封装在 AES-256-GCM 密文中：

- **传输层请求头（A → B）**：
  - `Content-Type: application/json`
  - `X-Conch-Peer`: `A.device_id`
  - `X-Conch-Gen`: `grant_generation`
  - `X-Conch-Timestamp`: Unix 毫秒时间戳（默认校验 ±5 分钟，诊断层面遇到时钟偏差返回带 B 签名服务器时间的 `replay_detected` 供用户核对 NTP）
  - `X-Conch-Nonce`: 128-bit Base64URL 随机串
  - `X-Conch-Signature`: `Ed25519.sign(A_sign_priv, canonical_req_string)`，其中 `canonical_req_string` 固定编码为 `"REQ\n1\nPOST\n/api/remote/v1/rpc\n" + A.device_id + "\n" + B.device_id + "\n" + grant_generation + "\n" + timestamp + "\n" + nonce + "\n" + sha256_hex(raw_body)`
- **防重启重放**：B 侧 `nonce` 去重表设内存上限（10,000 条 / 窗口）并**持久化最近窗口记录或启动时记录 `boot_epoch_ms`、拒收 `timestamp < boot_epoch_ms` 的旧时间戳请求**（两者择一或并用，彻底堵死 B 重启后 5 分钟窗口内被重放的缺口）。
- **加密信封（Base64 编码，明确上限）**：
  - 请求与响应 HTTP body 均为 JSON：`{ "v": 1, "iv": "<12B base64>", "ct": "<base64>", "tag": "<16B base64>" }`。
  - 请求使用 `key_a2b`，AAD 绑定 `"REQ|1|" + A.device_id + "|" + B.device_id + "|" + grant_generation + "|" + timestamp + "|" + nonce`；
  - 响应使用 `key_b2a`，AAD 绑定 `"RES|1|" + B.device_id + "|" + A.device_id + "|" + grant_generation + "|" + req_nonce + "|" + http_status`。
  - **体积上限核算**：首版仅面向已有会话发送，正文严格对齐基线 **`2000` UTF-16 码元**（UTF-8 最坏约 6KB，JSON 包装 + AES-GCM + Base64 膨胀约 1.35×，远小于上限）；请求密文 HTTP body 硬上限设为 **`128KB`**，响应密文硬上限设为 **`1.5MB`**（对应明文 ≤ 1MB，超出必须分页）。
- **响应签名（B → A）**：B 对 `"RES\n1\nPOST\n/api/remote/v1/rpc\n" + B.device_id + "\n" + A.device_id + "\n" + grant_generation + "\n" + req_nonce + "\n" + http_status + "\n" + sha256_hex(raw_res_body)` 用 `B_sign_priv` 签名写入 `X-Conch-Signature`；A 用 `B_sign_pub` 验签后再解密。

### 4.4 隐身 `404` 与撤销墓碑（解决状态机矛盾）

严格划分两类未授权请求的处理策略，彻底消除“撤销 vs 代理 404”的歧义：

| 请求来源 | B 侧响应策略 | A 侧状态机判定 |
| --- | --- | --- |
| 陌生/未知 `X-Conch-Peer`、缺失签名头、非配对期的 `/pair/*` 或未知路径 | **静默返回空体 `404 Not Found`**，不附带任何 `X-Conch-*` 响应头（注：TCP 端口和 HTTP 层本身仍可被探测，准确语义为“不泄露业务与身份信息”） | 仅记录未确认连接失败（不误标为凭证已撤销） |
| **已被撤销的已知设备**（B 侧保留仅含 `peer_device_id + revoked_at + grant_generation` 的轻量墓碑，已删 `e2ee_key` 与业务权限） | 返回 HTTP `403` + **由 `B_sign_priv` 签名的标准错误 JSON** `{ ok: false, error: { code: "credential_revoked", ... } }` | A 用本地保存的 `B_sign_pub` 验签确认真实来自原 B → **立即停止重试，标为 `凭证已失效`，并将对应远程活跃/暂停订阅收敛结束（`end_reason = 'credential_revoked'`）** |
| **已知有效设备但时钟偏差超窗 / `nonce` 重复** | 校验 `A_sign_pub` 签名有效后，返回 HTTP `401` + **B 签名的错误 JSON**（含 `code: "replay_detected"` 与 `server_time_ms`） | A 验签后在 UI 明确提示检查本机与目标机系统时间（NTP） |
| **总闸关闭后 ngrok 仍运行返回 `ERR_NGROK_*` HTML 页** | 由 ngrok 边缘返回 | A 识别特征归类为 `gate_closed_or_tunnel_down`（归入 `暂时不可达`），不误报 `wrong_service` |

---

## 5. 跨设备 API 契约表（`/api/remote/v1/*`）

### 5.1 配对端点（非 E2EE，仅配对窗口内开放）

| 端点 | 方法 | 鉴权 | 入参核心字段 | 出参核心字段 | 限制与幂等 |
| --- | --- | --- | --- | --- | --- |
| `/api/remote/v1/pair/commit` | `POST` | 配对码 `P` | `peer_device_id`, `peer_name`, `pairing_code`, `commit_hash`, `poll_secret_hash` | `pair_request_id`, `device_id`, `device_name`, `sign_public_key`, `eph_public_key`, `nonce_b` | body ≤ 8KB；单窗错 5 次作废；per-source 限速 |
| `/api/remote/v1/pair/reveal` | `POST` | `pair_request_id + poll_secret` + A 签名 | `pair_request_id`, `poll_secret`, `sign_public_key`, `eph_public_key`, `nonce_a`, `signature` | `{ status: "waiting_approval" }` | 校验 `commit_hash` 与签名；幂等重复提交 |
| `/api/remote/v1/pair/poll` | `POST` | `pair_request_id + poll_secret` | `pair_request_id`, `poll_secret` | `status` (`waiting_approval` / `approved` / `rejected` / `expired`), 批准时附 `grant_generation`, `permissions`, `signature` | 批准后保留 90s 幂等领取窗 |

### 5.2 业务 RPC 端点（统一 `POST /api/remote/v1/rpc`，全量双向签名 + E2EE）

解密后的明文请求格式：`{ "protocol_version": 1, "action": "<action>", "params": { ... } }`；  
解密后的明文响应格式：`{ "ok": true, "protocol_version": 1, "data": { ... } }` 或 `{ "ok": false, "protocol_version": 1, "error": { "code", "message", "retryable" } }`。

| `action` | 所需权限位 | 入参 (`params`) | 出参 (`data`) | 校验、分页与幂等规则 |
| --- | --- | --- | --- | --- |
| `pair.confirm` | `pending_confirm` | `{ grant_generation }` | `{ activated: true, permissions, agents }` | 完成密钥确认，将授权转为 `active` |
| `device.ping` | 任意已授权 | `{ probe?: boolean }` | `{ device_id, device_name, plugin_version, grant_generation, permissions, agents, server_time_ms, gate_expires_at }` | 仅验活与改地址验签；**不重置 B 侧闲置关闭计时** |
| `sessions.list` | `read` | `{ agent, limit?, cursor? }` | `{ items: SessionInfo[], next_cursor }` | 分页前按会话白名单过滤；脱敏开启时置空 `cwd`；单页上限 50 |
| `sessions.resolve` | `read` | `{ agent, session_name }` | `{ status: "unique"\|"ambiguous"\|"not_found"\|"incomplete", candidates }` | 仅在白名单范围内匹配；不返回白名单外会话 |
| `sessions.snapshot` | `read` | `{ agent, external_session_id, baseline?, fresh? }` | `Snapshot`（只读） | 校验会话在白名单内；**只读不触发 B 本机订阅结束或标题同步** |
| `sessions.incremental` | `read` | `{ agent, external_session_id, baseline }` | `IncrementalPage` | 游标由 A 持久化与传入；响应明文 ≤ 1MB，超出置 `has_more: true` |
| `message.send` | `send` | `{ request_id, agent, external_session_id, content, deep_think? }` | `{ accepted, duplicate, status, external_ref, error, acked_at, ack_summary }` | `content` ≤ 2000 UTF-16 码元；按 `(peer_device_id, request_id)` 持久幂等；交接 Adapter 前二次复核权限与白名单；强制 `visibleOnly: true`；Claude channel 元数据注入 `remote_source` |
| `message.status` | `send` 或原发起者 | `{ request_id }` | `{ found, status, external_ref, error, acked_at, ack_summary, recorded_at }` | 仅查 `relay_remote_inbound` 中归属当前 `peer_device_id` 的记录 |
| `message.progress` | `read` + 原发起者 | `{ request_id }` | `MessageProgress` | 先核验 `relay_remote_inbound` 归属与当前会话仍在白名单内，再调本机 `Adapter.messageProgress` |
| `outbox.pull` | `notify` | `{ after_seq, epoch?, limit? }` | `{ epoch, items: OutboxItem[], has_more, gap_detected, oldest_available_seq }` | 按当前 `grant_id` 独立连续 `seq` 顺序读取（上限 50 条/页）；拉取**不推进** B 游标；`epoch` 不符或 `after_seq < oldest_available_seq - 1` 返回 `gap_detected: true` |
| `outbox.ack` | `notify` | `{ epoch, ack_seq }` | `{ acked_seq }` | A 本地事务落库后调用；仅单调前移，幂等 |

服务端配额：B 侧对单个已授权设备施加合理频率与并发保护（如单设备并发上限 4，单分钟业务请求上限 120，超限返回 `rate_limited` + `retryable: true`）；匿名/配对错误熔断与已认证设备通道**完全隔离**，避免公网垃圾流量把合法设备挡在门外。

---

## 6. 订阅生命周期、Outbox 与跨机 `unknown` 对账规则

### 6.1 订阅状态与传输不可达解耦
- **设备传输不可达 ≠ 会话检查失败**：当远程设备处于 `已手动断开`、`暂时不可达`（包括 B 总闸关闭/TTL 到期/网络抖动/ngrok 断开）时，A 侧对远程订阅的检查**暂停执行，绝不递增 `consecutive_failures`**，保留原 `cursor` 与固定 24 小时硬截止（到期仍按规则收敛 `expired`）。
- **仅已认证的远端明确结果可驱动终态**：
  - 远端会话 `closed: true` → 结束关注（`session_closed`）；
  - 远端已连通但 B 本机 Adapter 检查持续失败达阈值 → 递增 `consecutive_failures`，达阈值结束（`unreachable`）；
  - 收到 B 签名的 `credential_revoked` → 立即结束该设备下全部活跃/暂停远程订阅（`end_reason = 'credential_revoked'`）。

### 6.2 Outbox 隔离、两阶段投递与防环
- **可跨机通知范围**：
  - 仅 B 本机 `origin_device_id === 'local'` 且走默认路由的 `dsh-notify` 进入 Outbox 扇出；
  - B 上**显式定向给本机私密 DSH 会话的通知（`targeted`）默认绝不向外镜像**；
  - 扇出时逐个检查已授权主控的 `notify` 权限位与会话白名单，**每个目标设备写独立行并维护设备内严格连续的 `seq`**（解决全局过滤后跳号问题）。
- **两阶段 Pull/ACK 与缺口恢复**：
  - B 的 `outbox_epoch` 在首次初始化及数据库重建时生成新值；保留期 ≥ **27 小时**（覆盖 24h 关注上限，默认 72 小时或每设备上限 1000 条滚动清理）；
  - A 收到 `outbox.pull` 后在**单 SQLite 事务**内写入事件（去重键 `remote_outbox:<device_id>:<epoch>:<event_id>`）与本地消费水位，提交成功后再调用 `outbox.ack`；
  - 若 `epoch` 变化或 `gap_detected: true`（如断连超过保留期或 B 重装），A 记录明确缺口提示事件并在 UI 标示“存在已过期的历史通知缺口”，随后从当前 `oldest_available_seq` 恢复而不永久卡死。
- **权限收窄与撤销清理**：B 侧关闭某设备的 `notify` 权限、收窄白名单或撤销配对时，停止为该设备写入新条目，并对已撤销设备同步清理其未领 Outbox。

### 6.3 跨机 `unknown` 核对竞态消除
- A 在发出 `message.send` 网络请求**之前**，先本地落库 `relay_message(device_id = B, id = 'remote:' + B + ':' + request_id, status = 'sending', ...)`（附带原始请求 `timestamp` 与内容摘要指纹）。
- 断网/超时丢回执记 `unknown`（区分传输层 `transport_unknown` 与 B 侧本机 `delivery_unknown` 如 Claude channel ack 超时）。
- 重连后调用 `message.status` 对账：
  - `found: true` → 同步真实状态；
  - **`found: false` 竞态规则**：若当前时间仍在原请求 `timestamp` 的 **±5 分钟防重放窗口内**，原请求可能仍在网络/ngrok 途中，状态保持 `unknown` 不得视为未发送；**只有超过该重放窗口（此时 B 必然拒收原请求）且仍返回 `found: false`，才能确定 B 未收到该请求**。任何情况下均不自动重发，需用户明确决定后使用新 `request_id` 发送。

---

## 7. SQLite v14 迁移蓝图与全链路 `device_id` 改造

当前 `0.4.0` 数据库为 `user_version = 13`（`src/storage/schema.ts`）。**v14 严禁仅靠 `ALTER TABLE ADD COLUMN` 实现**，必须参照 v7 / v12 的成熟模板，在单事务内开启 `PRAGMA defer_foreign_keys = ON`，执行「备份临时表 → 按原表名重建（保留父表名避免改写子表外键目标）→ 回插数据（存量全部赋值 `device_id = 'local'`）→ 重建所有约束/索引/触发器 → 行数与外键完整性校验」。

### 7.1 必须重建的存量表与依赖对象清单

| 对象 | 0.4.0 现状（阻碍跨设备） | v14 改造目标 |
| --- | --- | --- |
| `relay_bridge` | 表级约束 `UNIQUE(agent, external_session_id)` | 重建表新增 `device_id TEXT NOT NULL DEFAULT 'local'`；改为 `UNIQUE(device_id, agent, external_session_id)`；保留原 `id` 与 `bridge_receiver` 索引 |
| `relay_subscription` | `subscription_one_live_bridge` 仅按 `(agent, external_session_id)`；`end_reason` 无 `credential_revoked` | 重建表新增 `device_id TEXT NOT NULL DEFAULT 'local'`；`end_reason` CHECK 追加 `'credential_revoked'`；唯一索引升级为 `UNIQUE(device_id, agent, external_session_id) WHERE status != 'ended'`；`subscription_filter` 纳入 `device_id` |
| `relay_message` | 触发器 `message_route_insert/update` 只核对 `(agent, external_session_id)`；`id` 由全局 `request_id` 派生 | 重建表新增 `device_id TEXT NOT NULL DEFAULT 'local'`；触发器同步校验 `device_id = NEW.device_id`；`message_route`、`message_queue` 索引前导纳入 `device_id`；远程消息 ID 统一加命名空间 `remote:<device_id>:<request_id>` 防全局冲突 |
| `relay_targeted_notification` | `request_id` 为全局 `PRIMARY KEY` | 重建表新增 `device_id TEXT NOT NULL DEFAULT 'local'`，主键升级为 `PRIMARY KEY(device_id, request_id)`（存量均为 `'local'`），`delivery_key` 对远端事件加来源命名空间 |
| `relay_bridge_event` / `relay_bridge_batch` / `relay_receipt` / `relay_read_cursor` | 通过 `bridge_id` / `dsh_session_id` / `delivery_key` 关联 | 保留原主键、批次 ID、定时提醒 ID、投递键与未读游标不变；跨机事件 `id` 与 `delivery_key` 强制带 `remote:<device_id>:` 命名空间 |

### 7.2 业务代码全链路 `device_id` 透传清单
- `src/storage/bridge.ts`、`subscriptions.ts`、`messages.ts`、`targeted-notifications.ts`：全部按 `(device_id, agent, external_session_id)` 查询与加锁；
- `src/services/bridge/index.ts`、`checks.ts`、`subscriptions.ts`：通过 `AdapterResolver(device_id, agent)` 获取端口，而非直接 `adapters.get(agent)`；
- `src/services/claude-channel.ts`：待投递队列查询显式限定 `device_id = 'local'`，绝不把发往远端 Claude 的消息误投给本机终端；
- `src/services/session-title-sync.ts`：标题同步按 `(device_id, agent, external_session_id)` 查路由；远端会话标题自动加上 `[设备名]` 前缀避免多机同名会话混淆；
- `src/services/relay/*` 与 `src/client/*`：全量透传 `device_id`（缺省 `'local'`）。

### 7.3 新增远程表与独立密钥文件

- **SQLite 新增表**：
  - `relay_remote_peer`（主控 A，约束 `remote_device_id UNIQUE` + 触发器强制最多 3 行）：`id`、`name`、`endpoint_url`、`endpoint_generation`、`remote_device_id`、`remote_sign_public_key`、`grant_generation`、`allow_local_skill_relay`（默认 0）、`tls_ca_or_pin`、`status`、`permissions_json`、`last_error_code`、`last_error`、`created_at`、`updated_at`（不含私钥与 `e2ee_key`）。
  - `relay_remote_grant`（被访问 B，触发器强制最多 5 行活跃授权）：`id`、`peer_device_id UNIQUE`、`peer_name`、`peer_sign_public_key`、`key_fingerprint`、`grant_generation`、`status`（`pending_confirm` / `active` / `revoked`）、`permissions_json`、`session_scope`（`all` / `allowlist`）、`session_allowlist_json`、`mask_cwd`、`last_seen_at`、`revoked_at`、`created_at`（不含 `e2ee_key`；`revoked` 记录保留轻量墓碑）。
  - `relay_remote_inbound`（被访问 B，`PRIMARY KEY(peer_device_id, request_id)`）：`agent`、`external_session_id`、`content_hash`、`status`、`external_ref`、`error`、`acked_at`、`ack_summary`、`created_at`、`updated_at`（30 天滚动清理）。
  - `relay_remote_outbox_item`（被访问 B，`PRIMARY KEY(grant_id, epoch, seq)`）：每目标设备独立连续递增 `seq`，含 `event_id`、`origin_device_id`、`agent`、`external_session_id`、`summary`、`result`、`external_ref`、`created_at`（保留 ≥ 72 小时）；配合 `relay_remote_outbox_state(grant_id PRIMARY KEY, epoch, acked_seq, next_seq)`。
  - `relay_remote_audit`（被访问 B）：`id`、`event_type`、`peer_device_id`、`result`、`detail_code`、`created_at`（不含标题/cwd/正文/密钥；保留 30 天上限 2000 条）。
- **独立密钥文件**（位于 `$DSH_HOME/agent-relay/`，与 SQLite 共享 `grant_generation` 校验，撤销遵循「先更新 DB 墓碑 → 再删除密钥文件 → 启动时 GC 孤儿密钥」的幂等顺序）：
  - `device-identity.json`：本机 `device_id` 与 Ed25519 密钥对；
  - `remote-peer-secrets.json`：A 侧各 `peer_id` 对应的 `(grant_generation, key_a2b, key_b2a)`；
  - `remote-grant-secrets.json`：B 侧各 `grant_id` 对应的 `(grant_generation, key_a2b, key_b2a)`。

---

## 8. 安全模型与纵深防御汇总

| 威胁场景 | 潜在后果 | 设计防御措施 |
| --- | --- | --- |
| **1. 本机高权限接口暴露** | 公网打到 `37421` 的免设备鉴权通知、Claude channel 或 Agy bridge | 独立端口 `37422`，仅挂 `/api/remote/v1/*`；总闸默认关闭、待机模式禁启、关闸调用 `closeAllConnections()` 立刻断流 |
| **2. 公网扫描与指纹探测** | 扫描器识别海螺版本、设备名或配对入口 | 非配对期关闭 `/pair/*`；陌生/未验签请求统一静默空 `404`（零自定义头、零业务与身份信息泄露）；撤销与时钟偏差仅对已知设备返回签名错误 |
| **3. 忘记关闭导致长期暴露** | 临时外出开启 ngrok 后连挂数天无人值守 | 总闸默认带 8h 自动关闭 TTL（2h/8h/24h/二次确认手动）+ 默认 2h 闲置自动关闭（自动 ping 不重置闲置） |
| **4. 第三方中继窥探载荷与元数据** | ngrok 边缘终结 TLS 后看到业务内容或操作类型 | 单一 `/api/remote/v1/rpc` 入口隐藏操作名；全量业务载荷经 X25519 + AES-256-GCM 端到端加密（方向密钥 + AAD 绑定）；长期场景优先引导 Tailscale/私有组网 |
| **5. 公网明文窃听、DNS 重绑定与改地址漏凭证** | 公网 HTTP 裸奔或填错 URL 泄露凭证 | `http://` 仅放行**解析后实际 IP** 属于私网/Tailscale/回环的地址，禁自动重定向，公网强制 `https://`；Ed25519 双向签名永不传明文 Token，改地址须双向验签通过才原子切换 |
| **6. 配对码爆破、中继换公钥与半配对孤岛** | 猜配对码、替换公钥碰撞 SAS、审批后失联 | Commit-Reveal + 两端独立计算 6 位 SAS + B 侧人工核对；`pair/poll` 走 POST + `poll_secret`；三阶段激活（90s 幂等领取 + `pair.confirm` 密钥确认 + 超时自动清理） |
| **7. 重放、重启重放与匿名熔断 DoS** | 重放发送指令或垃圾请求锁死合法主控 | `timestamp`（±5 分钟）+ `nonce` 防重放（防重启丢失）；匿名/配对限流与已认证流量物理隔离，绝不因匿名扫描阻断已配对设备 |
| **8. 远端发送 ≈ RCE 与横向越权** | 提示词注入借道在 B 执行命令，或本机进程借 `notification-client.json` 操控远端 | 审批默认只读+通知，发送默认关闭；Claude channel 标注 `remote_source` 区分本机本人指令；本机 Skill 跨机转发默认关闭且走旧版会 404 的独立入口；B 侧逐接口在交接点二次复核权限与白名单 |
| **9. 凭证落盘/日志/LLM 泄露与数据串台** | 密钥外泄、备份冲突或跨机路由污染 | 私钥与 `e2ee_key` 不进 SQLite/前端/日志/LLM；启动检测 `device_id` 撞车；A 侧强制覆写归属 `peer.device_id`；`origin_device_id` 杜绝双向通知回环 |

---

## 9. 首版不做（Out of Scope）

- 不做跨设备远程新建会话（`sessions/start` / `relay_create_session`），首版仅面向远端已有可见会话。
- 不做多跳级联转发（A → B → C）。
- 不做 TeamRelay 跨设备编排。
- 不在插件核心内置或托管 ngrok 二进制与账号体系（ngrok 由独立辅助 Skill/脚本承接）。
- 不做逐请求棘轮前向保密（首版采用配对/轮换级临时 X25519，并设 IV/周期轮换提醒）。
- 不做手机端无主控直连工作机（手机仍通过访问主控 DSH 间接使用）。

---

## 10. 三道验收门槛

### 门槛一：v13 → v14 迁移与单机零回归
1. 构造含活跃订阅、待处理桥梁批次、定向通知、侧栏未读、未知发送记录和 TeamRelay 数据的 v13 真实库，执行 v14 迁移并核对行数、外键完整性、原未读/批次保留与配套备份回滚。
2. 同机与远端构造**相同 `external_session_id`** 的会话，验证路由、唯一索引、触发器、标题同步和本机 Claude channel 队列（仅 `local`）互不串台。
3. 未配置远程连接时，0.4.0 全量单测、看板、抽屉、工具、TeamRelay 与本机 Skill 零回归；混装 0.4.0 插件时验证新版 `*-notify --device` 被 404 拒绝、绝不静默降级为本机发送。

### 门槛二：三路径连接、只读互操作与公网安全专项
1. 分别验证 **局域网直连**、**Tailscale/WireGuard 指定网卡直连**（跳过 Tunnel）与 **ngrok 独立 Skill 穿透**（覆盖 `ERR_NGROK_*` 特征识别、总闸关闭而 Tunnel 仍在、误指 `37421` 检测）。
2. 安全专项：
   - 非配对期匿名/未知路径静默空 `404`；配对码错 5 次锁定；Commit-Reveal 篡改公钥导致 6 位 SAS 不一致；`pair/poll` 走 POST 且无 `poll_secret` 不可领取；A 在 `pair.confirm` 前重启后 B 90s 自动清理 `pending_confirm`；
   - 抓包确认 `/api/remote/v1/rpc` 密文 Base64 不可读、操作名不可见；重放旧 `nonce` / 过期时间戳 / B 重启后 5 分钟内重放均被拒；
   - 匿名高频错误触发限流时，已验签设备不受影响；公网明文 `http://` 与 DNS 重绑定/自动重定向被拒；
   - 改地址验签不通过拒收且无路由串台；总闸 TTL / 闲置到期与手动关闭均触发 `closeAllConnections()` 立刻断流；撤销配对后 B 返回签名 `credential_revoked`，A 停重试并结束对应远程订阅；
   - macOS `0600` 与 Windows ACL 自检，确认日志、SQLite、前端与 LLM 返回均无私钥与 `e2ee_key`。

### 门槛三：跨机投递、双主控对账与真实 Adapter 闭环（macOS ↔ Windows）
1. 两台主控同时连接同一工作机，注入 **Outbox 丢页、丢 ACK、超保留期（`gap_detected`）、B 重装重建（`outbox_epoch` 变更）**，验证按设备独立游标补领、幂等防重、私密定向通知不外泄、双向对称配对无通知回环。
2. 验证总闸关闭/TTL 到期时订阅暂停检查且不计入 `consecutive_failures`，重连后在 24h 内无缝恢复。
3. 验证默认只读拦截发送；显式开启发送权限后，完成 macOS ↔ Windows 真实已有会话接力、撤权交接点拦截、丢回执 `unknown` 在 ±5 分钟窗内外对 `not_found` 的正确判定，以及 `relay_remote_inbound` 跨机归属隔离。
