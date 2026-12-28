import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createClaudeChannelService, NOT_ENABLED } from "../../lib/services/claude-channel.js";
import { createChannelRoutes, CHANNEL_POLL_PATH, CHANNEL_ACK_PATH } from "../../lib/services/channel-http.js";

const S1 = "11111111-2222-3333-4444-555555555555";
const S2 = "66666666-7777-8888-9999-000000000000";

const noProcessArgs = async () => null;

function fixture(t, agents) {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  const state = { agents };
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => state.agents,
    readProcessArgs: noProcessArgs,
    now: () => clock.now,
    onlineMs: 60_000,
    ackTimeoutMs: 600_000,
    queueTimeoutMs: 3_600_000,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const queue = (id, sessionId = S1, created_at = clock.now) =>
    store.messages.create({ id, agent: "claude", external_session_id: sessionId, content: `消息 ${id}`, created_at, status: "queued" });
  return { store, channel, clock, state, queue };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test("未登记或离线的会话拒绝，登记后接受入队", async (t) => {
  const { channel, clock } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });
  const pending = channel.poll({ pid: 10, session_id: S1, version: "0.1.0" }, 50);
  assert.deepEqual(await channel.accept(S1), { status: "queued" });
  assert.deepEqual(await channel.accept(S2), { status: "rejected", reason: NOT_ENABLED });
  await pending;
  clock.now += 120_000;
  assert.equal((await channel.accept(S1)).status, "rejected", "超过在线时间视为离线");
});

test("状态查询失败时拒绝并带原因", async (t) => {
  const { channel } = fixture(t, "claude agents 超时");
  const result = await channel.accept(S1);
  assert.equal(result.status, "rejected");
  assert.match(result.reason, /无法确认会话状态/);
});

test("会话空闲时推送一条，等 ack 后再推下一条", async (t) => {
  const { channel, store, queue } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  queue("a");
  queue("b");
  const first = await channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  assert.deepEqual(first, [{ msg_id: "a", content: "消息 a" }]);
  assert.equal(store.messages.get("a").status, "sent");
  assert.equal(store.messages.get("a").external_ref, "channel:a");
  // a 未 ack 时不推 b
  const waiting = channel.poll({ pid: 10, session_id: S1, version: null }, 50);
  assert.deepEqual(await waiting, []);
  assert.equal(store.messages.get("b").status, "queued");
  assert.deepEqual(channel.ack({ msg_id: "a", summary: "完成" }), { ok: true, message: "已确认" });
  assert.equal(store.messages.get("a").ack_summary, "完成");
  const second = await channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  assert.deepEqual(second.map((m) => m.msg_id), ["b"]);
  assert.deepEqual(channel.ack({ msg_id: "a", summary: null }), { ok: true, message: "此前已确认" });
  assert.equal(channel.ack({ msg_id: "missing", summary: null }).ok, false);
});

test("会话忙碌时保持 queued，空闲后推送", async (t) => {
  const { channel, store, state, queue } = fixture(t, [{ pid: 10, sessionId: S1, status: "busy" }]);
  queue("a");
  assert.deepEqual(await channel.poll({ pid: 10, session_id: S1, version: null }, 50), []);
  assert.equal(store.messages.get("a").status, "queued");
  state.agents = [{ pid: 10, sessionId: S1, status: "idle" }];
  assert.deepEqual((await channel.poll({ pid: 10, session_id: S1, version: null }, 1000)).map((m) => m.msg_id), ["a"]);
});

test("/clear 后按 pid 解析当前会话 ID", async (t) => {
  const { channel, store, queue } = fixture(t, [{ pid: 10, sessionId: S2, status: "idle" }]);
  // channel server 仍以启动时的 S1 登记，进程当前会话已是 S2
  queue("old", S1);
  queue("new", S2);
  const pushed = await channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  assert.deepEqual(pushed.map((m) => m.msg_id), ["new"]);
  assert.equal(store.messages.get("old").status, "queued");
  assert.deepEqual(await channel.accept(S2), { status: "queued" });
});

test("pid 对不上时按启动会话 ID 兜底匹配", async (t) => {
  const { channel, queue } = fixture(t, [{ pid: 99, sessionId: S1, status: "idle" }]);
  queue("a");
  assert.deepEqual((await channel.poll({ pid: 10, session_id: S1, version: null }, 1000)).map((m) => m.msg_id), ["a"]);
});

test("ack 超时记 unknown 不重发，迟到 ack 改回 sent；排队超时记 failed", async (t) => {
  const { channel, store, clock, queue } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  queue("a");
  await channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  clock.now += 700_000;
  await channel.tick();
  assert.equal(store.messages.get("a").status, "unknown");
  assert.match(store.messages.get("a").error, /结果未知/);
  channel.ack({ msg_id: "a", summary: "迟到" });
  assert.equal(store.messages.get("a").status, "sent");
  queue("stale", S2, clock.now);
  clock.now += 3_700_000;
  await channel.tick();
  assert.equal(store.messages.get("stale").status, "failed");
});

test("连通测试：等待测试开始后新登记的 channel，推送探测并等 ack；未登记返回 not_registered", async (t) => {
  const { channel, clock } = fixture(t, []);
  const since = clock.now;
  assert.deepEqual(await channel.probe((r) => r.registered_at > since, () => "x", { registerTimeoutMs: 50, ackTimeoutMs: 50 }), { status: "not_registered" });
  clock.now += 1;
  const polling = channel.poll({ pid: 10, session_id: S1, version: null }, 2000);
  const probing = channel.probe((r) => r.registered_at > since, (id) => `探测 ${id}`, { registerTimeoutMs: 1000, ackTimeoutMs: 1000 });
  const pushed = await polling;
  assert.match(pushed[0].msg_id, /^probe-10-/);
  assert.equal(pushed[0].content, `探测 ${pushed[0].msg_id}`);
  channel.ack({ msg_id: pushed[0].msg_id, summary: "OK" });
  assert.deepEqual(await probing, { status: "acked", summary: "OK" });
});

test("dispose 结束挂起的长轮询", async (t) => {
  const { channel } = fixture(t, []);
  const pending = channel.poll({ pid: 10, session_id: null, version: null }, 60_000);
  await tick();
  channel.dispose();
  assert.deepEqual(await pending, []);
});

test("HTTP 接口校验凭证与输入，返回消息与 ack 结果", async (t) => {
  const { channel, queue } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  const routes = createChannelRoutes({ channel, credentials: { verify: (x) => x === "secret" }, pollWaitMs: 1000 });
  const call = (path, payload, token = "secret") =>
    routes[path](new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    }));
  assert.equal((await call(CHANNEL_POLL_PATH, { pid: 10 }, "wrong")).status, 401);
  assert.equal((await call(CHANNEL_POLL_PATH, { pid: -1 })).status, 400);
  assert.equal((await call(CHANNEL_POLL_PATH, { pid: 10, session_id: "bad" })).status, 400);
  queue("a");
  const polled = await call(CHANNEL_POLL_PATH, { pid: 10, session_id: S1, version: "0.1.0" });
  assert.deepEqual(await polled.json(), { messages: [{ msg_id: "a", content: "消息 a" }] });
  assert.equal((await call(CHANNEL_ACK_PATH, { msg_id: "" })).status, 400);
  const acked = await call(CHANNEL_ACK_PATH, { msg_id: "a", summary: "完成" });
  assert.equal(acked.status, 200);
  assert.equal((await call(CHANNEL_ACK_PATH, { msg_id: "missing" })).status, 404);
});

test("无排队消息时 poll 与 tick 不空转调用 listAgents", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-empty-"));
  const store = openRelayStore({ dataDir });
  let listCalls = 0;
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => {
      listCalls++;
      return [{ pid: 10, sessionId: S1, status: "idle" }];
    },
    readProcessArgs: noProcessArgs,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  assert.deepEqual(await channel.poll({ pid: 10, session_id: S1, version: "0.3.2" }, 30), []);
  await channel.tick();
  assert.equal(listCalls, 0);
});

test("ack 时会话仍忙，回落 idle 后由 ack 跟进检查迅速推出下一条", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-ack-followup-"));
  const store = openRelayStore({ dataDir });
  const state = { agents: [{ pid: 10, sessionId: S1, status: "idle" }] };
  const freshCalls = [];
  const channel = createClaudeChannelService({
    store,
    listAgents: async (options) => {
      freshCalls.push(Boolean(options?.fresh));
      return state.agents;
    },
    readProcessArgs: noProcessArgs,
    ackFollowUpDelaysMs: [30, 80],
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const t0 = Date.now();
  store.messages.create({ id: "m1", agent: "claude", external_session_id: S1, content: "第一条", created_at: t0, status: "queued" });
  store.messages.create({ id: "m2", agent: "claude", external_session_id: S1, content: "第二条", created_at: t0 + 1, status: "queued" });
  assert.deepEqual((await channel.poll({ pid: 10, session_id: S1, version: null }, 500)).map((m) => m.msg_id), ["m1"]);

  // 模拟 Claude 正在工具回合调用 ack：此时进程仍为 busy，ack 立刻触发的 tick 推不出去。
  state.agents = [{ pid: 10, sessionId: S1, status: "busy" }];
  const waiting = channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.equal(channel.ack({ msg_id: "m1", summary: "已完成" }).ok, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.messages.get("m2").status, "queued");

  // 随后 Claude 输出结束语变为 idle，不靠 5s 定时器，由跟进检查迅速送出第二条。
  state.agents = [{ pid: 10, sessionId: S1, status: "idle" }];
  const second = await waiting;
  assert.deepEqual(second.map((m) => m.msg_id), ["m2"]);
  assert.ok(freshCalls.includes(true));
});

test("watchSession 在存在队列时挂载，文件变更立即唤醒推送并在清空后释放", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-watch-"));
  const store = openRelayStore({ dataDir });
  const state = { agents: [{ pid: 10, sessionId: S1, status: "busy" }] };
  const watched = new Map();
  let closedCount = 0;
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => state.agents,
    readProcessArgs: noProcessArgs,
    watchSession: (sessionId, onChange) => {
      watched.set(sessionId, onChange);
      return () => {
        watched.delete(sessionId);
        closedCount++;
      };
    },
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "w1", agent: "claude", external_session_id: S1, content: "等空闲", created_at: Date.now(), status: "queued" });
  const pending = channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  await tick();
  assert.equal(watched.has(S1), true);
  assert.equal(store.messages.get("w1").status, "queued");

  state.agents = [{ pid: 10, sessionId: S1, status: "idle" }];
  watched.get(S1)();
  const pushed = await pending;
  assert.deepEqual(pushed.map((m) => m.msg_id), ["w1"]);
  await tick();
  assert.equal(watched.size, 0);
  assert.equal(closedCount, 1);
});

test("队头未调 ack 但只读记录已显示本轮结束且会话空闲时，解除后续阻塞且不伪造 acked_at", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-unblock-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  let progressStatus = "observed";
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => [{ pid: 10, sessionId: S1, status: "idle" }],
    readProcessArgs: noProcessArgs,
    inspectMessage: async () => ({ status: progressStatus, reply: "已处理" }),
    now: () => clock.now,
    idleInspectGraceMs: 2_000,
    inspectCooldownMs: 3_000,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "a", agent: "claude", external_session_id: S1, content: "第一条", created_at: clock.now, status: "queued" });
  store.messages.create({ id: "b", agent: "claude", external_session_id: S1, content: "第二条", created_at: clock.now + 1, status: "queued" });
  assert.deepEqual((await channel.poll({ pid: 10, session_id: S1, version: null }, 500)).map((m) => m.msg_id), ["a"]);

  // 宽限期内且仅 observed 时仍阻塞 b。
  clock.now += 1_000;
  assert.deepEqual(await channel.poll({ pid: 10, session_id: S1, version: null }, 30), []);
  assert.equal(store.messages.get("b").status, "queued");

  // 超过宽限期且 transcript 显示 completed + 会话 idle：立刻放行 b，同时保留 a 的 acked_at=null。
  clock.now += 5_000;
  progressStatus = "completed";
  const pushed = await channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.deepEqual(pushed.map((m) => m.msg_id), ["b"]);
  assert.equal(store.messages.get("a").status, "sent");
  assert.equal(store.messages.get("a").acked_at, null);
  // 迟到 ack 仍可正常补记。
  assert.equal(channel.ack({ msg_id: "a", summary: "补确认" }).ok, true);
  assert.equal(store.messages.get("a").ack_summary, "补确认");
});

test("推送后会话持续空闲且长期未写入记录，提前转 unknown 解除 30 分钟队头阻塞", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-unreceived-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => [{ pid: 10, sessionId: S1, status: "idle" }],
    readProcessArgs: noProcessArgs,
    inspectMessage: async () => ({ status: "not_observed", reply: null }),
    now: () => clock.now,
    ackTimeoutMs: 30 * 60_000,
    idleInspectGraceMs: 2_000,
    unreceivedTimeoutMs: 60_000,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "lost", agent: "claude", external_session_id: S1, content: "丢弃消息", created_at: clock.now, status: "queued" });
  store.messages.create({ id: "next", agent: "claude", external_session_id: S1, content: "后续消息", created_at: clock.now + 1, status: "queued" });
  assert.deepEqual((await channel.poll({ pid: 10, session_id: S1, version: null }, 500)).map((m) => m.msg_id), ["lost"]);

  clock.now += 30_000;
  assert.deepEqual(await channel.poll({ pid: 10, session_id: S1, version: null }, 30), []);
  assert.equal(store.messages.get("lost").status, "sent");
  assert.equal(store.messages.get("next").status, "queued");

  clock.now += 35_000;
  const pushed = await channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.deepEqual(pushed.map((m) => m.msg_id), ["next"]);
  assert.equal(store.messages.get("lost").status, "unknown");
  assert.match(store.messages.get("lost").error, /未启用 channel/);
});

test("start 在队列等待忙转闲期间使用自适应快轮询", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-fastpoll-"));
  const store = openRelayStore({ dataDir });
  const state = { agents: [{ pid: 10, sessionId: S1, status: "busy" }] };
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => state.agents,
    readProcessArgs: noProcessArgs,
    fastPollIntervalMs: 50,
  });
  const stop = channel.start(5_000);
  t.after(() => {
    stop();
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "fast1", agent: "claude", external_session_id: S1, content: "快轮询", created_at: Date.now(), status: "queued" });
  const waiting = channel.poll({ pid: 10, session_id: S1, version: null }, 1000);
  await new Promise((r) => setTimeout(r, 30));
  state.agents = [{ pid: 10, sessionId: S1, status: "idle" }];
  const startedAt = Date.now();
  const pushed = await waiting;
  assert.deepEqual(pushed.map((m) => m.msg_id), ["fast1"]);
  assert.ok(Date.now() - startedAt < 500, "应在快轮询窗口内送达而非等待 5 秒慢周期");
});

test("/clear 切换会话发生在缓存窗口或异步进度核查期间时，不把旧会话消息错投到新会话", async (t) => {
  const { createClaudeAgentList } = await import("../../lib/adapters/claude/agents.js");
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-clear-race-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  let liveAgents = [{ pid: 10, sessionId: S1, status: "idle" }];
  const listAgents = createClaudeAgentList(
    async () => ({ code: 0, stdout: JSON.stringify(liveAgents), stderr: "", timedOut: false }),
    5_000,
    { cacheMs: 1_000, now: () => clock.now },
  );
  // 场景 1：缓存窗口内 PID 10 从 S1 /clear 切到 S2，poll() 不得用缓存把 S1 的消息推给 PID 10。
  await listAgents();
  liveAgents = [{ pid: 10, sessionId: S2, status: "idle" }];
  const channel1 = createClaudeChannelService({
    store,
    listAgents,
    readProcessArgs: noProcessArgs,
    now: () => clock.now,
  });
  t.after(() => {
    channel1.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "stale-s1", agent: "claude", external_session_id: S1, content: "给S1的消息", created_at: clock.now, status: "queued" });
  const res1 = await channel1.poll({ pid: 10, session_id: S1, version: null }, 40);
  assert.deepEqual(res1, []);
  assert.equal(store.messages.get("stale-s1").status, "queued");

  // 场景 2：即使 tick(fresh=true)，在异步 inspectMessage 期间 PID 10 从 S1 /clear 切到 S2，投递前复核应拦下。
  liveAgents = [{ pid: 10, sessionId: S1, status: "idle" }];
  const channel2 = createClaudeChannelService({
    store,
    listAgents,
    readProcessArgs: noProcessArgs,
    now: () => clock.now,
    idleInspectGraceMs: 0,
    inspectMessage: async () => {
      // 模拟异步核查期间用户执行了 /clear 切到 S2
      liveAgents = [{ pid: 10, sessionId: S2, status: "idle" }];
      return { status: "completed", reply: "旧轮已完成" };
    },
  });
  t.after(() => channel2.dispose());
  store.messages.create({ id: "head-s1", agent: "claude", external_session_id: S1, content: "前条", created_at: clock.now - 5000, status: "queued" });
  store.messages.transition({ id: "head-s1", expected_status: "queued", status: "sent", sent_at: clock.now - 5000, external_ref: "channel:head-s1" });
  const waiting = channel2.poll({ pid: 10, session_id: S1, version: null }, 60);
  await channel2.tick({ fresh: true });
  assert.deepEqual(await waiting, []);
  assert.equal(store.messages.get("stale-s1").status, "queued");
});

test("PID 10 /clear 切到 S2 后 PID 11 无 channel 打开 S1，不按 initial_session_id 错投给 PID 10 且 accept(S1) 拒绝", async (t) => {
  const { channel, store, queue } = fixture(t, [
    { pid: 10, sessionId: S2, status: "idle" },
    { pid: 11, sessionId: S1, status: "idle" },
  ]);
  queue("for-s1", S1);
  const poll1 = await channel.poll({ pid: 10, session_id: S1, version: null }, 40);
  assert.deepEqual(poll1, [], "S1 的消息不得错投到已 /clear 切往 S2 的 PID 10");
  assert.equal(store.messages.get("for-s1").status, "queued");
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });
  assert.deepEqual(await channel.accept(S2), { status: "queued" });

  queue("for-s2", S2);
  const poll2 = await channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.deepEqual(poll2.map((m) => m.msg_id), ["for-s2"]);
  assert.equal(store.messages.get("for-s1").status, "queued");
});

test("终端在 listAgents 缓存窗口内退出时，accept 强制实时刷新并拒绝入队", async (t) => {
  const { createClaudeAgentList } = await import("../../lib/adapters/claude/agents.js");
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-accept-fresh-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  let liveAgents = [{ pid: 10, sessionId: S1, status: "idle" }];
  const listAgents = createClaudeAgentList(
    async () => ({ code: 0, stdout: JSON.stringify(liveAgents), stderr: "", timedOut: false }),
    5_000,
    { cacheMs: 1_000, now: () => clock.now },
  );
  const channel = createClaudeChannelService({ store, listAgents, readProcessArgs: noProcessArgs, now: () => clock.now });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const p = channel.poll({ pid: 10, session_id: S1, version: null }, 40);
  // 预热缓存（held=true），并确认在线时可入队
  assert.deepEqual(await channel.accept(S1), { status: "queued" });
  await p;
  // 在 1 秒缓存有效期内终端退出
  liveAgents = [];
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });
});

test("原终端 PID 10 退出后，新 PID 11 无 channel 打开同一会话时，不回退匹配到旧 PID 且不错投为 sent", async (t) => {
  const { channel, store, state, queue } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  const firstPoll = channel.poll({ pid: 10, session_id: S1, version: null }, 40);
  // 首次在线时 PID 10 已被实时观测
  assert.deepEqual(await channel.accept(S1), { status: "queued" });
  await firstPoll;

  // 原终端 PID 10 退出，另一终端 PID 11 未启用 channel 打开同一会话 S1
  state.agents = [{ pid: 11, sessionId: S1, status: "idle" }];
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });

  queue("for-new-pid", S1);
  // 即使旧 PID 10 的残留长轮询仍在等待，也不得把 S1 的消息错投给 PID 10 并记为 sent
  const stalePoll = await channel.poll({ pid: 10, session_id: S1, version: null }, 40);
  assert.deepEqual(stalePoll, []);
  assert.equal(store.messages.get("for-new-pid").status, "queued");
});

test("长轮询客户端断开（AbortSignal 触发）时立即摘除等待者并置为离线", async (t) => {
  const { channel } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  const ac = new AbortController();
  const pending = channel.poll({ pid: 10, session_id: S1, version: null }, 5_000, ac.signal);
  assert.deepEqual(await channel.accept(S1), { status: "queued" });
  ac.abort();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });
});

test("原登记从未按精确 PID 观测且轮询已正常结束时，新打开同一会话的无 channel PID 仍被拒绝", async (t) => {
  const { channel, state } = fixture(t, [{ pid: 10, sessionId: S1, status: "idle" }]);
  // 空队列下完成一次正常轮询：listAgents 尚未被调用（last_session_id 仍为 null），且轮询结束后 waiters 为空
  assert.deepEqual(await channel.poll({ pid: 10, session_id: S1, version: null }, 20), []);
  // 原终端退出，新 PID 11 未启用 channel 打开同一会话 S1
  state.agents = [{ pid: 11, sessionId: S1, status: "idle" }];
  assert.deepEqual(await channel.accept(S1), { status: "rejected", reason: NOT_ENABLED });
});

test("listAgents 缓存中残留旧 PID 时，有队列投递直接拉取实时列表，不污染 fallback_pid 或误拒新有效 PID", async (t) => {
  const { createClaudeAgentList } = await import("../../lib/adapters/claude/agents.js");
  const dataDir = mkdtempSync(join(tmpdir(), "relay-channel-stale-fallback-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  let liveAgents = [{ pid: 99, sessionId: S1, status: "idle" }];
  const listAgents = createClaudeAgentList(
    async () => ({ code: 0, stdout: JSON.stringify(liveAgents), stderr: "", timedOut: false }),
    5_000,
    { cacheMs: 1_000, now: () => clock.now },
  );
  // 预热 1 秒缓存：缓存里仍是旧 PID 99
  assert.equal((await listAgents())[0].pid, 99);
  // 缓存窗口内真实进程已切换为有效的新 PID 100（与登记 PID 10 不同，走兜底匹配）
  liveAgents = [{ pid: 100, sessionId: S1, status: "idle" }];
  const channel = createClaudeChannelService({ store, listAgents, readProcessArgs: noProcessArgs, now: () => clock.now });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  store.messages.create({ id: "m-fresh", agent: "claude", external_session_id: S1, content: "给新 PID", created_at: clock.now, status: "queued" });
  const pushed = await channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.deepEqual(pushed.map((m) => m.msg_id), ["m-fresh"]);
  assert.equal(store.messages.get("m-fresh").status, "sent");
});
