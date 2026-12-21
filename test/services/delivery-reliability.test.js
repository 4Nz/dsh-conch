import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openRelayStore } from "../../lib/storage/index.js";
import { createBridgeService } from "../../lib/services/bridge.js";
import { createDshSessions } from "../../lib/services/dsh-sessions.js";
import { startRelayRuntime } from "../../lib/services/runtime.js";
import { createAgyBridgeService } from "../../lib/services/agy-bridge.js";
import { startAgyBridgeClient } from "../../lib/agy-bridge/server.js";
import { startChannelServer } from "../../lib/channel/server.js";
import { createRelayService } from "../../lib/services/relay.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";

test("反向推送：会话临时忙碌不消耗失败次数也不进入长退避，drain 并发到达自动补跑", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-reliability-bridge-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let now = 1000;
  let deliverBusy = true;
  let deliverCalls = 0;
  const delivered = [];
  const sessions = createDshSessions({
    listSessions: async () => [{ header: { id: "dsh-a" } }, { header: { id: "dsh-b" } }],
    readTitleSnapshots: async (ids) =>
      ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id }, title: { title: id } } })),
  });
  const bridge = createBridgeService({
    store,
    dshSessions: sessions,
    adapters: { get: () => ({}) },
    scheduler: {},
    transport: {
      idle: async () => true,
      deliver: async (id, notice) => {
        deliverCalls++;
        if (deliverBusy) return { status: "failed", busy: true, error: "接收会话忙碌，稍后重试" };
        delivered.push({ id, key: notice.delivery_key });
        return { status: "delivered" };
      },
      confirm: async () => "not_delivered",
    },
    createSession: async () => "dsh-a",
    now: () => now,
  });

  // 1. 连续 5 次在 deliver 瞬间撞上 busy：不得消耗 3 次硬失败额度，也不设置 60s retry_at。
  await bridge.push({
    agent: "codex",
    external_session_id: "ext-1",
    request_id: "req-busy-target",
    dsh_session_id: "dsh-b",
    summary: "忙时定向通知",
    result: "completed",
  });
  for (let i = 0; i < 4; i++) {
    await bridge.drain();
  }
  const targetedRow = store.targetedNotifications.get("req-busy-target");
  assert.equal(targetedRow.state, "pending");
  assert.equal(targetedRow.attempts, 0, "busy 不应消耗重试次数");
  assert.equal(targetedRow.retry_at, null, "busy 不应进入 60s 长退避");
  assert.equal(bridge.hasPendingDelivery(), true);

  // 空闲后立即可送达（无需快进 60s）。
  deliverBusy = false;
  await bridge.drain();
  assert.equal(store.targetedNotifications.get("req-busy-target").state, "delivered");
  assert.equal(delivered.length, 1);
  assert.equal(deliverCalls, 6);

  // 2. bridge 批次同样在 busy 时不扣 attempts、不进 60s 退避。
  deliverBusy = true;
  await bridge.push({
    agent: "codex",
    external_session_id: "ext-2",
    request_id: "req-busy-batch",
    summary: "忙时默认通知",
    result: "completed",
  });
  for (let i = 0; i < 4; i++) await bridge.drain();
  const route = store.bridge.route("codex", "ext-2");
  const batch = store.bridge.open(route.id);
  assert.equal(batch.state, "pending");
  assert.equal(batch.attempts, 0);
  assert.equal(batch.retry_at, null);
  deliverBusy = false;
  await bridge.drain();
  assert.equal(store.bridge.open(route.id).state, "delivered");
  assert.equal(bridge.hasPendingDelivery(), false);
});

test("runtime 自适应快排空：有待投递通知时按短周期排空，不频繁触发 reconcile", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-reliability-rt-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let pending = true;
  let drains = 0;
  let reconciles = 0;
  const runtime = startRelayRuntime({
    store,
    subscriptions: {
      reconcile: async () => {
        reconciles++;
        return { created: 0, deleted: 0, errors: [] };
      },
    },
    notifications: {
      hasPending: () => pending,
      drain: async () => {
        drains++;
        if (drains >= 3) pending = false;
      },
    },
    onError: () => {},
    intervalMs: 5_000,
    fastIntervalMs: 30,
  });
  await new Promise((r) => setTimeout(r, 180));
  await runtime.stop();
  assert.ok(drains >= 3, `期望快排空至少执行 3 次，实际 ${drains}`);
  assert.equal(reconciles, 1, "快排空不应额外触发全量 reconcile");
});

test("agyBridge.poll 感知断连立即摘除僵尸 waiter 并下线，不把命令派给已断开连接", async () => {
  const bridge = createAgyBridgeService({ requestTimeoutMs: 500 });
  const abortController = new AbortController();
  const pollPromise = bridge.poll({ pid: 4242, app_data_dir: "/tmp/agy", version: "1.0" }, 5_000, abortController.signal);
  assert.equal(bridge.isOnline(), true);
  abortController.abort();
  assert.deepEqual(await pollPromise, []);
  assert.equal(bridge.isOnline(), false, "断连且无活跃 waiter 时应立即标记离线");
  const sendRes = await bridge.sendMessage("11111111-1111-4111-8111-111111111111", "hello");
  assert.equal(sendRes.status, "rejected");
  bridge.dispose();
});

test("agy-bridge 客户端异步派发慢命令，主循环立即回池不阻塞并发 get_conversation 探针", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-agy-concurrency-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, "agy-bridge-token");
  writeFileSync(tokenPath, "A".repeat(43));

  const results = [];
  let pollCount = 0;
  let releaseSend;
  const sendStarted = new Promise((resolve) => {
    releaseSend = resolve;
  });
  let finishSend;
  const sendGate = new Promise((resolve) => {
    finishSend = resolve;
  });

  const client = startAgyBridgeClient({
    env: {
      AGENT_RELAY_AGY_TOKEN_FILE: tokenPath,
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
      ANTIGRAVITY_AGENTAPI_EXE: "agentapi",
    },
    resultRetryDelaysMs: [0],
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith("/poll")) {
        pollCount++;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({
              commands: [
                {
                  request_id: "cmd-send",
                  action: "send_message",
                  payload: { conversation_id: "11111111-1111-4111-8111-111111111111", content: "慢消息" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (pollCount === 2) {
          return new Response(
            JSON.stringify({
              commands: [
                {
                  request_id: "cmd-probe",
                  action: "get_conversation",
                  payload: { conversation_id: "11111111-1111-4111-8111-111111111111" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        await new Promise((resolve) => {
          init?.signal?.addEventListener("abort", resolve, { once: true });
        });
        throw new DOMException("aborted", "AbortError");
      }
      if (target.endsWith("/result")) {
        results.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (target.includes("GetConversation")) {
        return new Response(
          JSON.stringify({ conversation: { id: "11111111-1111-4111-8111-111111111111", annotations: { archived: false } } }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url ${target}`);
    },
    runAgentApi: async () => {
      releaseSend();
      await sendGate;
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    log: () => {},
  });

  await sendStarted;
  // 等待并发探针在慢 send_message 尚未结束前就完成上报。
  const deadline = Date.now() + 2_000;
  while (!results.some((r) => r.request_id === "cmd-probe") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(results.some((r) => r.request_id === "cmd-probe" && r.ok === true), "慢发送期间探针应立即并发完成");
  assert.equal(results.some((r) => r.request_id === "cmd-send"), false);
  finishSend();
  while (!results.some((r) => r.request_id === "cmd-send") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(results.some((r) => r.request_id === "cmd-send" && r.value?.status === "sent"));
  client.stop();
  await client.running;
});

test("claude-channel ack 遇到瞬时 503 自动重试成功，遇到 400 不重试", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-ch-ack-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, "channel-token");
  writeFileSync(tokenPath, "C".repeat(43));

  const input = new PassThrough();
  const output = new PassThrough();
  const outLines = [];
  output.setEncoding("utf8").on("data", (chunk) => {
    for (const line of chunk.split("\n")) if (line.trim()) outLines.push(JSON.parse(line));
  });

  let ackCalls = 0;
  const server = startChannelServer({
    input,
    output,
    env: { AGENT_RELAY_CHANNEL_TOKEN_FILE: tokenPath },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/ack")) {
        ackCalls++;
        if (ackCalls === 1) return new Response("busy", { status: 503 });
        return new Response(JSON.stringify({ ok: true, message: "已确认" }), { status: 200 });
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    },
    log: () => {},
  });

  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ack", arguments: { msg_id: "m1", summary: "done" } } })}\n`);
  const deadline = Date.now() + 3_000;
  while (outLines.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  server.stop();
  assert.equal(ackCalls, 2);
  assert.equal(outLines[0].result.isError, undefined);
  assert.match(outLines[0].result.content[0].text, /已确认/);
});

test("relay.send 同会话两条不同消息并发进入时串行顺延发送，不再直接误拒", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-serial-send-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const firstGate = new Promise((resolve) => {
    finishFirst = resolve;
  });
  const sent = [];

  const adapters = createAdapterRegistry([
    {
      agent: "codex",
      capabilities: () => ({ listSessions: true, snapshot: true, sendMessage: true, runPrompt: false }),
      listSessions: async () => [],
      snapshot: async () => ({
        closed: false,
        title: "t",
        cwd: "/tmp",
        cursor: null,
        last_activity_at: 1000,
        runtime: "idle",
        held: true,
        runtime_error: null,
        check_error: null,
        finished_turn: null,
        last_reply: null,
      }),
      sendMessage: async (_id, content) => {
        sent.push(content);
        if (sent.length === 1) {
          releaseFirst();
          await firstGate;
        }
        return { status: "sent", external_ref: `ref-${sent.length}` };
      },
      runPrompt: async () => ({ status: "rejected", reason: "noop" }),
    },
  ]);

  const relay = createRelayService({
    store,
    adapters,
    subscriptions: {},
    checks: {},
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
    sendLockWaitMs: 2_000,
  });

  const p1 = relay.call("send", {
    agent: "codex",
    external_session_id: "11111111-1111-4111-8111-111111111111",
    request_id: "serial-1",
    content: "第一条",
  });
  await firstEntered;
  const p2 = relay.call("send", {
    agent: "codex",
    external_session_id: "11111111-1111-4111-8111-111111111111",
    request_id: "serial-2",
    content: "第二条",
  });
  await new Promise((r) => setTimeout(r, 30));
  finishFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.value.message.status, "sent");
  assert.equal(r2.value.message.status, "sent");
  assert.deepEqual(sent, ["第一条", "第二条"]);
});

test("dsh-notify 与 *-notify：ECONNREFUSED 自动恢复，发送超时自动只读复核真实状态", async (t) => {
  const { sendNotification } = await import("../../skills/dsh-notify/send.mjs");
  const { sendMessage } = await import("../../skills/claude-notify/send.mjs");
  const dir = mkdtempSync(join(tmpdir(), "relay-cli-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "notification-client.json");
  const token = "Z".repeat(43);
  writeFileSync(configPath, JSON.stringify({ endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications", token }));

  // 1. dsh-notify 遇到 1 次 ECONNREFUSED 后自动重试成功。
  let dshCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/api/agent-relay/notifications") {
      dshCalls++;
      if (dshCalls === 1) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
      }
      return new Response(JSON.stringify({ accepted: true, duplicate: false, subscription_id: "s", dsh_session_id: "d1" }), { status: 202 });
    }
    if (pathname === "/api/agent-relay/messages") {
      const err = new Error("timeout");
      err.name = "TimeoutError";
      throw err;
    }
    if (pathname === "/api/agent-relay/messages/status") {
      return new Response(
        JSON.stringify({
          accepted: true,
          duplicate: false,
          message_id: "ext:timeout-req-1",
          status: "queued",
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${pathname}`);
  });

  const dshRes = await sendNotification(
    { agent: "codex", external_session_id: "11111111-1111-4111-8111-111111111111", request_id: "retry-ok-1", summary: "完成" },
    { env: { DSH_AGENT_RELAY_CONFIG: configPath }, retryDelaysMs: [0, 0] },
  );
  assert.equal(dshRes.accepted, true);
  assert.equal(dshCalls, 2);

  // 2. *-notify 发送超时时不重发，自动查只读 status 恢复真实 queued 状态。
  const msgRes = await sendMessage(
    {
      external_session_id: "22222222-2222-4222-8222-222222222222",
      request_id: "timeout-req-1",
      content: "你好",
      omit_source: true,
    },
    { env: { DSH_AGENT_RELAY_CONFIG: configPath }, retryDelaysMs: [0] },
  );
  assert.equal(msgRes.accepted, true);
  assert.equal(msgRes.status, "queued");
  assert.equal(msgRes.recovered_from_timeout, true);
});

test("方案 A：默认推送遇原 DSH 会话已删除自动新建承接并写系统提示；定向缺失明确引导询问用户", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-missing-receiver-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const existingIds = new Set(["dsh-old"]);
  const archivedIds = [];
  const delivered = [];
  const notices = [];
  const sessions = createDshSessions(
    {
      listSessions: async () => [...existingIds].map((id) => ({ header: { id } })),
      readTitleSnapshots: async (ids) =>
        ids.map((id) => ({
          sessionId: id,
          status: "fulfilled",
          value: { session: { id }, title: { title: id } },
        })),
    },
    {
      get archivedSessionIds() {
        return archivedIds;
      },
    },
  );

  const bridge = createBridgeService({
    store,
    dshSessions: sessions,
    adapters: { get: () => ({}) },
    scheduler: {},
    transport: {
      idle: async () => true,
      archived: (id) => archivedIds.includes(id),
      injectNotice: async (id, text) => {
        notices.push({ id, text });
        return true;
      },
      deliver: async (id, notice) => {
        delivered.push({ id, summary: notice.summary });
        return { status: "delivered" };
      },
      confirm: async () => "not_delivered",
    },
    createSession: async () => {
      existingIds.add("dsh-new");
      return "dsh-new";
    },
    now: () => 2000,
  });

  // 1. 历史路由绑定了 dsh-old，随后 dsh-old 被用户删除。
  store.bridge.ensure("claude", "ext-deleted-dsh", "dsh-old");
  existingIds.delete("dsh-old");

  // 默认推送应自动新建 dsh-new 接住消息，并静默写入系统提示。
  const pushed = await bridge.push({
    agent: "claude",
    external_session_id: "ext-deleted-dsh",
    request_id: "req-missing-default",
    summary: "后台构建已完成",
    result: "completed",
  });
  assert.equal(pushed.accepted, true);
  assert.equal(pushed.dsh_session_id, "dsh-new");
  assert.equal(store.bridge.route("claude", "ext-deleted-dsh").dsh_session_id, "dsh-new");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, "dsh-new");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].id, "dsh-new");
  assert.match(notices[0].text, /原绑定的 DSH 接收会话已删除/);

  // 2. 定向通知指定已删除会话或已归档会话时，报错明确引导询问用户改选会话或改用默认通知。
  await assert.rejects(
    sessions.resolve({ dsh_session_id: "dsh-old" }),
    (error) => error.code === "target_missing" && /询问用户/.test(error.message) && /默认通知/.test(error.message),
  );
  await assert.rejects(
    sessions.resolve({ dsh_session_name: "不存在的会话" }),
    (error) => error.code === "target_missing" && /询问用户/.test(error.message) && /默认通知/.test(error.message),
  );
  archivedIds.push("dsh-new");
  await assert.rejects(
    sessions.resolve({ dsh_session_id: "dsh-new" }),
    (error) => error.code === "target_archived" && /询问用户/.test(error.message) && /默认通知/.test(error.message),
  );
});

