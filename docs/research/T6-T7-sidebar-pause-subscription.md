# T6 / T7 侧栏快捷暂停订阅与聊天窗口系统提示（Issue #49）

记录日期：2026-12-17。

## 背景与宿主边界

DSH 侧栏会在拥有活跃定时任务的会话行左侧展示宿主时钟标记（`dsh-client-ui-schedule` 的 `SessionScheduleMark`，位于 `sidebar.session.row.leading`），但该组件由宿主私有渲染且点击仅执行 `stopPropagation`，插件无法直接拦截或覆盖其点击回调。同时，DSH 后端公开接口中 `agent.followup` 会立即唤醒模型执行一轮，而 `agent.inject` 仅静默写入上下文不触发额外模型检查。

为在不改动 DSH 宿主源码的前提下提供完整闭环体验，本功能在插件侧采用「侧栏悬停快捷暂停 + 聊天窗口系统提示条 + `agent.inject` 静默上下文记录」组合方案。

## 实现要点

1. **后端只读状态与批量/单条暂停接口**（`src/services/relay/subscription-handlers.ts`、`src/services/delivery.ts`）：
   - 新增内部 Web RPC `session_subscriptions`（不暴露给模型工具）：返回全部 `active` 与 `paused` 的 Relay 订阅摘要（按 `dsh_session_id` 供侧栏与聊天窗共享）。
   - 新增内部 Web RPC `pause_session_subscriptions`：仅暂停属于目标 `dsh_session_id` 的 **active Relay 订阅**（支持按 `subscription_ids` 指定单条或全停），严格通过 `bridge.pause` 删除 Relay 自己的 `schedule_task_id`，**绝不触碰非 Relay 自动化任务**，保持固定 24 小时截止时间不顺延，保留全部事件与消息记录。
   - 新增 `createDshDelivery.injectNotice`：调用 `agent.inject(...)`（带 `source: { kind: "agent-relay" }` 与 `[Agent Relay · 系统提示]` 前缀）静默记入上下文，**绝不调用 `followup`**，不伪装为用户提问、不触发额外模型轮次。
2. **前端侧栏暂停与聊天窗口系统提示条**（`src/client/subscription-controls.ts`、`src/client.ts`）：
   - `sidebar.session.row.hover` 注册 `RelaySubscriptionHover`：仅在会话存在 **active Relay 订阅** 时出现（已暂停、已结束或非 Relay 定时会话完全不显示）；单条订阅一键暂停，多条订阅展开列表支持按来源单条暂停或全部暂停。
   - `shell.overlay` 注册 `RelaySubscriptionOverlay`：当前打开的接收会话存在 `paused` 状态 Relay 订阅时，在聊天窗口顶部渲染非侵入式系统提示条（`role="status"`），展示受影响的外部来源、固定 24 小时不顺延说明，并提供一键「继续关注」恢复按钮与关闭按钮；刷新页面或断线重连后从 `session_subscriptions` 恢复准确状态。

## 限制与后续演进

- 若未来 DSH 宿主在 `SessionScheduleMark` 开放点击回调或菜单扩展点，可直接复用本仓已落地的 `pause_session_subscriptions` 与 `createSessionSubscriptionController` 接入时钟图标本身。
