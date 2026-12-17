import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createBridgeService } from "../../lib/services/bridge.js";
import { createDshDelivery } from "../../lib/services/delivery.js";
import { createRelayService } from "../../lib/services/relay.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import {
  createSessionSubscriptionController,
  pausedSignature,
} from "../../lib/client/subscription-controls.js";

test("createDshDelivery.injectNotice 仅调用 agent.inject 不唤醒模型，归档会话静默跳过", async () => {
  const followups = [];
  const injected = [];
  let flushed = 0;
  let archivedIds = [];
  const delivery = createDshDelivery({
    workspaceRegistry: {
      get archivedSessionIds() {
        return archivedIds;
      },
    },
    sessionController: {
      async resolveAgent(id) {
        return {
          agent: {
            status: "idle",
            session: { id },
            followup(msg) {
              followups.push(msg);
            },
            inject(msg) {
              injected.push(msg);
            },
          },
        };
      },
    },
    sessions: {
      async flush() {
        flushed++;
        return true;
      },
    },
    sessionQuery: {
      async readSession() {
        return { events: [] };
      },
    },
  });

  const ok = await delivery.injectNotice("dsh-1", "[Agent Relay · 系统提示] 订阅已暂停");
  assert.equal(ok, true);
  assert.equal(followups.length, 0, "不得调用 followup 触发额外模型检查");
  assert.equal(injected.length, 1);
  assert.deepEqual(injected[0].source, { kind: "agent-relay" });
  assert.equal(injected[0].content[0].text, "[Agent Relay · 系统提示] 订阅已暂停");
  assert.equal(flushed, 1);

  archivedIds = ["dsh-1"];
  const skipped = await delivery.injectNotice("dsh-1", "归档不应写入");
  assert.equal(skipped, false);
  assert.equal(injected.length, 1);
});

test("session_subscriptions 与 pause_session_subscriptions：支持单/多订阅暂停、不误伤非 Relay 任务、保持 24h 截止并静默写提示", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-sidebar-pause-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 模拟宿主定时任务池，包含一条非 Relay 自动化任务，验证暂停绝不误删它。
  const scheduledTasks = new Map([
    [
      "non-relay-task-1",
      {
        id: "non-relay-task-1",
        sessionId: "dsh-recv-1",
        prompt: "普通用户定时提醒",
        status: "active",
      },
    ],
  ]);
  const deletedTasks = [];
  let nextTaskSeq = 1;
  const scheduler = {
    async create({ sessionId, prompt }) {
      const id = `relay-task-${nextTaskSeq++}`;
      scheduledTasks.set(id, { id, sessionId, prompt, status: "active" });
      return id;
    },
    async delete({ id }) {
      deletedTasks.push(id);
      return scheduledTasks.delete(id);
    },
    async catalog() {
      return [...scheduledTasks.values()];
    },
  };

  const makeAdapter = (agent) => ({
    agent,
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: false,
      runPrompt: false,
    }),
    async listSessions() {
      return [];
    },
    async snapshot(sessionId) {
      return {
        closed: false,
        title: `${agent}-标题-${sessionId.slice(0, 4)}`,
        cwd: "/tmp",
        cursor: { uuid: "c1", timestamp: 1_000 },
        last_activity_at: 1_000,
        runtime: "idle",
        held: false,
        runtime_error: null,
        check_error: null,
        finished_turn: null,
        last_reply: null,
      };
    },
    async sendMessage() {
      return { status: "rejected", reason: "noop" };
    },
    async runPrompt() {
      return { status: "rejected", reason: "noop" };
    },
  });

  const adapters = createAdapterRegistry([
    makeAdapter("claude"),
    makeAdapter("agy"),
  ]);

  const bridge = createBridgeService({
    store,
    adapters,
    scheduler,
    transport: {
      async idle() {
        return true;
      },
      async deliver() {
        return { status: "delivered" };
      },
      async confirm() {
        return "delivered";
      },
    },
    createSession: async () => "dsh-recv-1",
  });

  const notices = [];
  const relay = createRelayService({
    store,
    bridge,
    adapters,
    subscriptions: {},
    checks: {},
    notifications: { drain: async () => {} },
    listDshSessions: async () => [{ id: "dsh-recv-1", title: "接收会话" }],
    hasDshSession: async () => true,
    injectSystemNotice: async (sessionId, text) => {
      notices.push({ sessionId, text });
      return true;
    },
  });

  // 同一 DSH 接收会话挂载 2 个不同外部来源的 active 订阅。
  const sub1 = await relay.call("subscribe", {
    agent: "claude",
    external_session_id: "11111111-1111-4111-8111-111111111111",
    dsh_session_id: "dsh-recv-1",
    check_interval_seconds: 300,
    topic: "关注重构",
  });
  const sub2 = await relay.call("subscribe", {
    agent: "agy",
    external_session_id: "22222222-2222-4222-8222-222222222222",
    dsh_session_id: "dsh-recv-1",
    check_interval_seconds: 300,
    topic: "关注测试",
  });
  assert.equal(sub1.ok, true);
  assert.equal(sub2.ok, true);
  const sub1Id = sub1.value.subscription.id;
  const sub2Id = sub2.value.subscription.id;
  const expires1 = sub1.value.subscription.hard_expires_at;
  const expires2 = sub2.value.subscription.hard_expires_at;

  const list1 = await relay.call("session_subscriptions", {});
  assert.equal(list1.ok, true);
  assert.equal(list1.value.items.length, 2);
  assert.ok(list1.value.items.every((item) => item.status === "active"));

  // 1. 仅暂停其中一条（subscription_ids），另一条保持 active，非 Relay 任务不受影响。
  const pauseOne = await relay.call("pause_session_subscriptions", {
    dsh_session_id: "dsh-recv-1",
    subscription_ids: [sub1Id],
  });
  assert.equal(pauseOne.ok, true);
  assert.equal(pauseOne.value.paused.length, 1);
  assert.equal(pauseOne.value.paused[0].id, sub1Id);
  assert.equal(pauseOne.value.paused[0].status, "paused");
  assert.equal(pauseOne.value.paused[0].hard_expires_at, expires1);
  assert.equal(pauseOne.value.notice_injected, true);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /订阅已暂停/);
  assert.match(notices[0].text, /Claude/);
  assert.equal(scheduledTasks.has("non-relay-task-1"), true, "非 Relay 自动化任务绝不被误删");
  assert.equal(store.subscriptions.get(sub2Id).status, "active");

  // 2. 不传 subscription_ids 暂停剩余全部活跃订阅。
  const pauseRest = await relay.call("pause_session_subscriptions", {
    dsh_session_id: "dsh-recv-1",
  });
  assert.equal(pauseRest.ok, true);
  assert.equal(pauseRest.value.paused.length, 1);
  assert.equal(pauseRest.value.paused[0].id, sub2Id);
  assert.equal(pauseRest.value.paused[0].hard_expires_at, expires2);
  assert.equal(scheduledTasks.has("non-relay-task-1"), true);
  assert.equal(deletedTasks.includes("non-relay-task-1"), false);

  // 3. 全部暂停后再次点击暂停或对无 Relay 订阅的会话暂停，均明确返回 conflict 且不写提示。
  const pauseAgain = await relay.call("pause_session_subscriptions", {
    dsh_session_id: "dsh-recv-1",
  });
  assert.equal(pauseAgain.ok, false);
  assert.equal(pauseAgain.error.code, "conflict");
  const pauseNonRelay = await relay.call("pause_session_subscriptions", {
    dsh_session_id: "other-session",
  });
  assert.equal(pauseNonRelay.ok, false);
  assert.equal(notices.length, 2);

  // 4. 恢复订阅后状态重新回到 active 并重建定时任务。
  const resumed = await relay.call("resume", { subscription_id: sub1Id });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.value.status, "active");
  assert.equal(resumed.value.hard_expires_at, expires1);
  assert.ok(store.subscriptions.get(sub1Id).schedule_task_id);
});

test("createSessionSubscriptionController 管理活跃/暂停快照、侧栏暂停、提示条关闭与恢复刷新", async () => {
  const sessionListeners = new Set();
  const panelListeners = new Set();
  let sessionsState = {
    phase: "ready",
    byId: { "dsh-1": { running: false, retainedBy: { mainView: 1 } } },
  };
  let panelState = { activePanelId: null };
  let serverItems = [
    {
      id: "sub-1",
      agent: "agy",
      external_session_id: "ext-1",
      external_session_title: "测试任务",
      dsh_session_id: "dsh-1",
      status: "active",
      topic: "关注测试",
      hard_expires_at: 9_999_999,
      updated_at: 100,
    },
  ];
  let failRpc = false;

  const rpc = {
    async call(_channel, method, args) {
      if (failRpc) throw new Error("network down");
      if (method === "agent-relay/session_subscriptions") {
        return { ok: true, value: { items: serverItems } };
      }
      if (method === "agent-relay/pause_session_subscriptions") {
        serverItems = serverItems.map((item) =>
          item.dsh_session_id === args.dsh_session_id
            ? { ...item, status: "paused", updated_at: item.updated_at + 10 }
            : item,
        );
        return { ok: true, value: { paused: serverItems } };
      }
      if (method === "agent-relay/resume") {
        serverItems = serverItems.map((item) =>
          item.id === args.subscription_id
            ? { ...item, status: "active", updated_at: item.updated_at + 10 }
            : item,
        );
        return { ok: true, value: serverItems[0] };
      }
      return { ok: false, error: { message: "unknown" } };
    },
  };

  const controller = createSessionSubscriptionController(rpc, {
    sessions: {
      list: {
        getSnapshot: () => sessionsState,
        subscribe: (fn) => {
          sessionListeners.add(fn);
          return () => sessionListeners.delete(fn);
        },
      },
      binding: () => undefined,
    },
    layout: {
      panelInfo: {
        getSnapshot: () => panelState,
        subscribe: (fn) => {
          panelListeners.add(fn);
          return () => panelListeners.delete(fn);
        },
      },
    },
    onVisibilityChange: () => () => {},
    every: () => () => {},
  });

  const stop = controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getSnapshot().activeSessionId, "dsh-1");
  assert.equal(controller.getSnapshot().bySession.get("dsh-1")?.length, 1);
  assert.equal(controller.getSnapshot().bySession.get("dsh-1")?.[0]?.status, "active");

  // 点击侧栏暂停 -> 变为 paused，聊天窗提示条可显示。
  const paused = await controller.pauseSession("dsh-1", ["sub-1"]);
  assert.equal(paused.ok, true);
  assert.equal(controller.getSnapshot().bySession.get("dsh-1")?.[0]?.status, "paused");

  // 关闭当前暂停提示条。
  controller.dismissBanner("dsh-1");
  const sig = pausedSignature(controller.getSnapshot().bySession.get("dsh-1") ?? []);
  assert.equal(controller.getSnapshot().dismissedSignatures.get("dsh-1"), sig);

  // 断线刷新不清空已有快照。
  failRpc = true;
  await controller.refresh();
  assert.equal(controller.getSnapshot().bySession.get("dsh-1")?.length, 1);
  failRpc = false;

  // 在提示条点「继续关注」-> 回到 active。
  const resumed = await controller.resumeSubscription("dsh-1", "sub-1");
  assert.equal(resumed.ok, true);
  assert.equal(controller.getSnapshot().bySession.get("dsh-1")?.[0]?.status, "active");

  stop();
});
