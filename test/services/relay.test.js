import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createRelayService, endpoints } from "../../lib/services/relay.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createSubscriptionService } from "../../lib/services/subscriptions.js";

test('可见接力拒绝未被终端持有的 Claude，不退回隐藏 resume', async t => {
  const { relay, sendResults } = setup(t);
  const result = await relay.call('send', { agent: 'claude', external_session_id: 'closed-terminal', content: '继续', request_id: 'visible-only', visible_only: true });
  assert.equal(result.value.message.status, 'rejected');
  assert.match(result.value.message.error, /终端/);
  assert.equal(sendResults.length, 0);
});

test('名称查找返回唯一或重名候选，截断不宣称唯一，不执行发送', async t => {
  const { relay, adapters, sendResults } = setup(t);
  const adapter = adapters.get('claude');
  adapter.listSessions = async () => [{ id: 'one', title: '接力测试', cwd: '/tmp/a', last_activity_at: 1, secret: '不得返回' }];
  const unique = await relay.call('resolve_session', { agent: 'claude', session_name: ' 接力测试 ' });
  assert.equal(unique.value.status, 'unique');
  assert.deepEqual(unique.value.candidates, [{ id: 'one', title: '接力测试', cwd: '/tmp/a', last_activity_at: 1 }]);
  assert.equal((await relay.call('resolve_session', { agent: 'claude', session_name: '接力' })).value.status, 'not_found');
  adapter.listSessions = async () => [{ id: 'one', title: '接力测试' }, { id: 'two', title: '接力测试' }];
  assert.equal((await relay.call('resolve_session', { agent: 'claude', session_name: '接力测试' })).value.status, 'ambiguous');
  adapter.listSessions = async () => Array.from({length:1000}, (_,i) => ({ id: String(i), title: i === 0 ? '接力测试' : '其他' }));
  assert.equal((await relay.call('resolve_session', { agent: 'claude', session_name: '接力测试' })).value.status, 'incomplete');
  assert.equal(sendResults.length, 0);
});

test('外部接力稳定请求 ID 防重，查询不重发，换正文拒绝', async t => {
  const { relay, store, sendResults } = setup(t);
  const input = { agent: 'claude', external_session_id: 'ext', content: '审查方案\n'.repeat(200), request_id: 'handoff-1' };
  const first = await relay.call('send', input);
  assert.equal(first.ok, true);
  assert.equal(first.value.message.status, 'sent');
  const retry = await relay.call('send', input);
  assert.equal(retry.value.duplicate, true);
  assert.equal(retry.value.message.id, first.value.message.id);
  assert.equal(sendResults.length, 1);
  assert.equal((await relay.call('send', { ...input, content: '不同任务' })).ok, false);
  const queried = await relay.call('message_status', { request_id: 'handoff-1' });
  assert.equal(queried.value.message.id, first.value.message.id);
  assert.equal(store.subscriptions.list().items.length, 0);
});

test('外部接力并发重试和 unknown 不重复调用 Adapter', async t => {
  const { relay, adapters } = setup(t);
  let release, entered, calls = 0;
  const gate = new Promise(r => { release = r; });
  const ready = new Promise(r => { entered = r; });
  adapters.get('claude').sendMessage = async () => { calls++; entered(); await gate; return { status: 'unknown', error: '结果不明' }; };
  const input = { agent: 'claude', external_session_id: 'ext', content: '接力', request_id: 'concurrent' };
  const pending = relay.call('send', input);
  await ready;
  try {
    const retry = await relay.call('send', input);
    assert.equal(retry.value.duplicate, true);
    assert.equal(retry.value.message.status, 'sending');
  } finally { release(); }
  await pending;
  assert.equal((await relay.call('send', input)).value.message.status, 'unknown');
  assert.equal(calls, 1);
});
import { createBridgeService } from "../../lib/services/bridge.js";
import { createDshSessions } from "../../lib/services/dsh-sessions.js";
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-api-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sendResults = [];
  let nextSendResult = { status: "sent", external_ref: "external-message" };
  const runPromptCalls = [];
  const adapters = createAdapterRegistry([
    {
      agent: "claude",
      capabilities: () => ({
        snapshot: true,
        listSessions: true,
        sendMessage: true,
        runPrompt: true,
      }),
      listSessions: async () => [],
      sendMessage: async (...args) => {
        sendResults.push(args);
        return nextSendResult;
      },
      runPrompt: async (text, options) => {
        runPromptCalls.push([text, options]);
        return { status: "completed", output: "已安装" };
      },
      snapshot: async () => ({
        closed: options.closed ?? false,
        cursor: null,
        title: "测试",
        cwd: null,
        last_activity_at: null,
      }),
    },
    {
      agent: "codex",
      capabilities: () => ({ snapshot: true, listSessions: true, sendMessage: false, runPrompt: false }),
      listSessions: async () => [],
      snapshot: async () => ({
        closed: false,
        cursor: null,
        title: "测试",
        cwd: null,
        last_activity_at: null,
      }),
      sendMessage: async () => ({ status: "rejected", reason: "Codex 第一版不支持发送消息" }),
      runPrompt: async () => ({ status: "rejected", reason: "Codex 开新会话执行安装为后续版本预留" }),
    },
  ]);
  const subscriptions = createSubscriptionService({
    store,
    adapters,
    scheduler: {
      create: async () => {
        throw Error("暂不可用");
      },
      catalog: async () => [],
    },
  });
  const relay = createRelayService({
    bridge: options.bridge ? createBridgeService({
      store, adapters,
      scheduler: { create: async () => "task", delete: async () => {}, catalog: async () => [] },
      transport: { idle: async () => true, deliver: async () => ({ status: "delivered" }), confirm: async () => "delivered" },
      createSession: async () => "new-dsh",
    }) : undefined,
    store,
    adapters,
    subscriptions,
    checks: { check: async () => ({ status: "not_due" }) },
    notifications: { drain: async () => {} },
    skillInstall: {
      preview: async (agent) => ({ agent, skill: "dsh-notify", target_dir: `/tmp/${agent}/skills`, prompt: "请安装", supported: true, reason: null }),
      install: async (agent) => ({ supported: true, prompt: "请安装", result: { status: "completed", output: "已安装" } }),
    },
    setup: {
      check: async (agent) => ({ agent, overall: "ok", version: null, items: [], next_steps: [] }),
      install: async (agent) => ({ agent, overall: "ok", version: null, items: [], next_steps: [] }),
      uninstall: async () => ({ agent: "claude", overall: "ok", version: null, items: [], next_steps: [] }),
      probeStart: () => ({ status: "idle" }),
      probeStatus: () => ({ status: "idle" }),
      requireReady: async (agent) => {
        if (options.requireReadyReject === agent)
          throw new TypeError(`${agent} 前置安装未完成`);
      },
      instructions: [],
    },
    listDshSessions: async () => [{ id: "dsh", title: "接收会话" }],
    hasDshSession: options.dshSessions?.has ?? (async (id) => id === "dsh"),
    dshSessionStatus: options.dshSessions?.status,
    createDshSession: async () => "new-dsh",
    onQueued: options.onQueued,
    observeTitle: options.observeTitle,
  });
  return {
    relay,
    store,
    sendResults,
    runPromptCalls,
    setSendResult(result) {
      nextSendResult = result;
    },
    adapters,
  };
}
test("页面新建默认复用已归档路由时拒绝落库，明确选其他会话后可规划", async (t) => {
  const dshSessions = createDshSessions({
    listSessions: async () => [{ header: { id: "old" } }, { header: { id: "dsh" } }],
    readTitleSnapshots: async () => [],
  }, { archivedSessionIds: ["old"] });
  const { relay, store } = setup(t, { bridge: true, dshSessions });
  const route = store.bridge.ensure("claude", "ext", "old");
  for (const extra of [{}, { dsh_session_id: "old" }]) {
    const result = await relay.call("subscribe", { agent: "claude", external_session_id: "ext", ...extra });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /接收.*已归档/);
    assert.equal(store.bridge.live(route), null);
    assert.equal(store.bridge.pending(route.id).length, 0);
    assert.equal(store.bridge.route("claude", "ext").dsh_session_id, "old");
  }
  const result = await relay.call("subscribe", { agent: "claude", external_session_id: "ext", dsh_session_id: "dsh" });
  assert.equal(result.ok, true);
  assert.equal(result.value.subscription.planning_state, "pending");
  assert.equal(store.bridge.route("claude", "ext").dsh_session_id, "dsh");
  assert.equal(store.bridge.pending(route.id)[0].kind, "planning");
});

test("消息正文支持完整 2K，超长时给出汇总或文档建议且不入库", async (t) => {
  const { relay, store, sendResults } = setup(t);
  const content = "中".repeat(2000);
  const sent = await relay.call("send", { agent: "claude", external_session_id: "s", content });
  assert.equal(sent.ok, true);
  assert.equal(sent.value.message.status, "sent");
  assert.equal(store.messages.get(sent.value.message.id).content, content);
  assert.equal(sendResults[0][1], content);
  for (const content of ["中".repeat(2001), "😀".repeat(1001)]) {
    const rejected = await relay.call("send", { agent: "claude", external_session_id: "s", content });
    assert.equal(rejected.error.code, "invalid_input");
    assert.match(rejected.error.message, /2000/);
    assert.match(rejected.error.message, /汇总.*文档/);
  }
  assert.equal(store.messages.list().items.length, 1);
  assert.equal(sendResults.length, 1);
  for (const content of ["", "   ", null, 42]) {
    const rejected = await relay.call("send", { agent: "claude", external_session_id: "s", content });
    assert.match(rejected.error.message, /非空字符串/);
  }
});

test("订阅使用调用上下文，定时任务未创建时明确返回未就绪", async (t) => {
  const { relay } = setup(t);
  const result = await relay.call(
    "subscribe",
    { agent: "claude", external_session_id: "ext" },
    "dsh",
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.schedule_ready, false);
  assert.equal(result.value.subscription.dsh_session_id, "dsh");
  assert.equal(result.value.subscription.check_interval_seconds,60);
  assert.equal(result.value.subscription.hard_expires_at-result.value.subscription.created_at,3600000);
  const list = await relay.call("list", {});
  assert.equal(list.value.items.length, 1);
});

test('订阅允许1小时检查和24小时超时，拒绝超限；修改超时仍从原创建时间计算',async t=>{
 const {relay,store}=setup(t);
 for(const input of [{check_interval_seconds:3601},{max_lifetime_seconds:86401}]) {
  assert.equal((await relay.call('subscribe',{agent:'claude',external_session_id:'ext',...input},'dsh')).ok,false);
 }
 assert.equal(store.subscriptions.list().items.length,0);
 const created=await relay.call('subscribe',{agent:'claude',external_session_id:'ext',check_interval_seconds:3600,max_lifetime_seconds:86400},'dsh');
 assert.equal(created.ok,true);
 const sub=created.value.subscription;
 assert.equal(sub.check_interval_seconds,3600);
 assert.equal(sub.hard_expires_at-sub.created_at,86400000);
 assert.equal(sub.expires_at,sub.hard_expires_at);
 assert.equal((await relay.call('update',{subscription_id:sub.id,check_interval_seconds:3601})).ok,false);
 const updated=await relay.call('update',{subscription_id:sub.id,max_lifetime_seconds:7200});
 assert.equal(updated.ok,true);
 assert.equal(updated.value.hard_expires_at,sub.created_at+7200000);
});
test("非法 Agent、过短周期、push 及不存在的接收会话在业务边界拒绝", async (t) => {
  const { relay, store } = setup(t);
  for (const args of [
    { agent: "bad" },
    { idle_timeout_seconds: 1 },
    { dsh_session_id: "missing" },
  ]) {
    const r = await relay.call(
      "subscribe",
      { agent: "claude", external_session_id: "ext", ...args },
      "dsh",
    );
    assert.equal(r.ok, false);
  }
  assert.equal(store.subscriptions.list().items.length, 0);
  const push = await relay.call("subscribe", {
    agent: "claude",
    external_session_id: "ext",
    type: "push",
  });
  assert.equal(push.ok, true);
  assert.equal(push.value.subscription.type, "push");
});
test("分页和筛选输入校验，不存在订阅明确返回失败", async (t) => {
  const { relay } = setup(t);
  assert.equal((await relay.call("list", { limit: -1 })).ok, false);
  assert.equal(
    (await relay.call("check", { subscription_id: "missing" })).ok,
    false,
  );
  assert.equal(
    (await relay.call("stop", { subscription_id: "missing" })).ok,
    false,
  );
});

test("转发成功后记录消息、顺延同会话订阅并支持发送后订阅", async (t) => {
  const { relay, store, sendResults } = setup(t);
  const result = await relay.call(
    "send",
    {
      agent: "claude",
      external_session_id: "ext",
      content: "继续处理",
      subscribe_after_send: true,
    },
    "dsh",
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.message.status, "sent");
  assert.equal(result.value.message.external_ref, "external-message");
  assert.equal(result.value.subscription.type, "poll");
  assert.equal(sendResults.length, 1);
  assert.deepEqual(sendResults[0], ["ext", "继续处理"]);
  assert.equal(store.messages.list().items.length, 1);
});

test("Codex 或 Adapter 拒绝发送时只记录 rejected，不创建发送后订阅", async (t) => {
  const { relay, store } = setup(t);
  const result = await relay.call("send", {
    agent: "claude",
    external_session_id: "ext",
    content: "继续处理",
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.message.status, "sent");
  const missing = await relay.call("send", {
    agent: "codex",
    external_session_id: "ext",
    content: "不应发送",
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.value.message.status, "rejected");
  assert.match(missing.value.message.error, /不支持/);
  assert.equal(store.messages.list().items.length, 2);
});

test("外部发送结果未知时保留 unknown 状态且不创建订阅", async (t) => {
  const { relay, store, setSendResult } = setup(t);
  setSendResult({ status: "unknown", error: "接收结果未知" });
  const result = await relay.call(
    "send",
    {
      agent: "claude",
      external_session_id: "ext",
      content: "可能已发送",
      subscribe_after_send: true,
    },
    "dsh",
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.message.status, "unknown");
  assert.equal(result.value.subscription, null);
  assert.equal(store.subscriptions.list().items.length, 0);
});

test("消息 RPC 按 Agent 和外部会话分页查询", async (t) => {
  const { relay } = setup(t);
  await relay.call("send", {
    agent: "claude",
    external_session_id: "ext",
    content: "查询我",
  });
  const result = await relay.call("messages", {
    agent: "claude",
    external_session_id: "ext",
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 1);
  assert.equal(result.value.items[0].content, "查询我");
});

test('所有对外注册的 Relay 操作都有处理分支',async(t)=>{
  const {relay}=setup(t);
  for(const endpoint of endpoints){
    const result=await relay.call(endpoint,{});
    assert.notEqual(result.error?.message,'不支持的 Relay 操作',endpoint);
  }
});

test("前置安装门控：未安装的 Agent 订阅与发送被拒绝", async (t) => {
  const { relay } = setup(t, { requireReadyReject: "codex" });
  const sub = await relay.call("subscribe", { agent: "codex", external_session_id: "ext" }, "dsh");
  assert.equal(sub.ok, false);
  assert.match(sub.error.message, /前置安装未完成/);
  const send = await relay.call("send", { agent: "codex", external_session_id: "ext", content: "hi" }, "dsh");
  assert.equal(send.ok, false);
  assert.match(send.error.message, /前置安装未完成/);
});


test("查阅快照顺延有效期，查询失败不伪造成功", async (t) => {
  const { relay, store } = setup(t);
  const created = await relay.call("subscribe", { agent: "claude", external_session_id: "ext" }, "dsh");
  const sub = created.value.subscription;
  store.subscriptions.update({ id: sub.id, expected_status: "active", patch: { expires_at: 1 } });
  const result = await relay.call("inspect", { agent: "claude", external_session_id: "ext" });
  assert.equal(result.ok, true);
  assert.equal(result.value.title, "测试");
  assert.ok(store.subscriptions.get(sub.id).expires_at > Date.now());
  assert.equal((await relay.call("inspect", { agent: "bad", external_session_id: "ext" })).ok, false);
});

test("无当前会话时新建接收会话，创建与修改失败阈值持久保存", async (t) => {
  const { relay, store } = setup(t);
  const result = await relay.call("subscribe", { agent: "claude", external_session_id: "ext", max_consecutive_failures: 5 });
  assert.equal(result.ok, true);
  const sub = result.value.subscription;
  assert.equal(sub.dsh_session_id, "new-dsh");
  assert.equal(sub.max_consecutive_failures, 5);
  assert.equal((await relay.call("update", { subscription_id: sub.id, max_consecutive_failures: 2 })).ok, true);
  assert.equal(store.subscriptions.get(sub.id).max_consecutive_failures, 2);
  assert.equal((await relay.call("update", { subscription_id: sub.id, max_consecutive_failures: 0 })).ok, false);
});


test("发送时发现外部会话关闭，立即结束订阅并拒绝发送", async (t) => {
  const options = {};
  const { relay, store, sendResults } = setup(t, options);
  const created = await relay.call("subscribe", { agent: "claude", external_session_id: "ext" }, "dsh");
  options.closed = true;
  const result = await relay.call("send", { agent: "claude", external_session_id: "ext", content: "继续" });
  assert.equal(result.value.message.status, "rejected");
  assert.equal(sendResults.length, 0);
  assert.equal(store.subscriptions.get(created.value.subscription.id).end_reason, "session_closed");
});

test("未读查询与精确已读水位接口不会清除其他会话或未来消息", async t => {
  const { relay, store } = setup(t);
  assert.deepEqual(await relay.call('unread', {}), { ok: true, value: [] });
  store.unread.record('receiver', 'notice');
  const [notice] = (await relay.call('unread', {})).value;
  for (const sequence of [-1, 0, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])
    assert.equal((await relay.call('mark_read', { dsh_session_id: 'receiver', sequence })).ok, false);
  assert.equal((await relay.call('mark_read', { dsh_session_id: 'other', sequence: notice.sequence })).ok, false);
  assert.equal((await relay.call('mark_read', { dsh_session_id: 'receiver', sequence: notice.sequence })).ok, true);
  assert.deepEqual((await relay.call('unread', {})).value, []);
});

test("notify_poll 按游标返回新增通知并校验输入", async (t) => {
  const { relay, store } = setup(t);
  assert.deepEqual((await relay.call("notify_poll", {})).value, []);
  assert.equal((await relay.call("notify_poll", { after: -1 })).ok, false);
  const created = await relay.call("subscribe", {
    agent: "claude",
    external_session_id: "ext",
    type: "push",
  });
  store.notifications.record({
    notification: {
      id: "n1",
      subscription_id: created.value.subscription.id,
      source: "push",
      result: "completed",
      summary: "完成",
    },
    now: 500,
  });
  const page = (await relay.call("notify_poll", { after: 0 })).value;
  assert.equal(page.length, 1);
  assert.equal(page[0].id, "n1");
  assert.equal(page[0].summary, "完成");
  assert.equal((await relay.call("notify_poll", { after: 500 })).value.length, 0);
});

test("发送后订阅使用发送前快照基线，空历史 cursor=null 不被发送后位置覆盖", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-baseline-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let snapshotCount = 0;
  const adapters = createAdapterRegistry([
    {
      agent: "claude",
      capabilities: () => ({ snapshot: true, listSessions: true, sendMessage: true }),
      listSessions: async () => [],
      snapshot: async () => {
        snapshotCount++;
        return {
          closed: false,
          // 发送前为空历史（cursor=null），发送后为非空位置。
          cursor: snapshotCount === 1 ? null : { uuid: `u${snapshotCount}`, timestamp: snapshotCount },
          title: "测试",
          cwd: null,
          last_activity_at: null,
        };
      },
      sendMessage: async () => ({ status: "sent", external_ref: "ref" }),
    },
  ]);
  const subscriptions = createSubscriptionService({
    store,
    adapters,
    scheduler: { create: async () => { throw Error("暂不可用"); }, catalog: async () => [] },
  });
  const relay = createRelayService({
    store,
    adapters,
    subscriptions,
    checks: { check: async () => ({ status: "not_due" }) },
    notifications: { drain: async () => {} },
    skillInstall: { preview: async () => ({}), install: async () => ({}) },
    listDshSessions: async () => [{ id: "dsh", title: "接收会话" }],
    hasDshSession: async (id) => id === "dsh",
    createDshSession: async () => "new-dsh",
  });
  const result = await relay.call(
    "send",
    { agent: "claude", external_session_id: "ext", content: "继续", subscribe_after_send: true },
    "dsh",
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.message.status, "sent");
  // 订阅基线为发送前空历史，而非发送后的当前位置。
  assert.equal(result.value.subscription.cursor, null);
  // 只读取一次快照（发送前），订阅创建不再重新读取历史。
  assert.equal(snapshotCount, 1);
});

test("发送成功但订阅创建失败时保留 sent 消息并返回 subscription_error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-suberr-"));
  const realStore = openRelayStore({ dataDir: dir });
  t.after(() => {
    realStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = {
    ...realStore,
    subscriptions: {
      ...realStore.subscriptions,
      create: () => {
        throw new Error("存储写入失败");
      },
    },
  };
  const adapters = createAdapterRegistry([
    {
      agent: "claude",
      capabilities: () => ({ snapshot: true, listSessions: true, sendMessage: true }),
      listSessions: async () => [],
      snapshot: async () => ({ closed: false, cursor: null, title: "测试", cwd: null, last_activity_at: null }),
      sendMessage: async () => ({ status: "sent", external_ref: "ref" }),
    },
  ]);
  const subscriptions = createSubscriptionService({
    store,
    adapters,
    scheduler: { create: async () => { throw Error("暂不可用"); }, catalog: async () => [] },
  });
  const relay = createRelayService({
    store,
    adapters,
    subscriptions,
    checks: { check: async () => ({ status: "not_due" }) },
    notifications: { drain: async () => {} },
    skillInstall: { preview: async () => ({}), install: async () => ({}) },
    listDshSessions: async () => [{ id: "dsh", title: "接收会话" }],
    hasDshSession: async (id) => id === "dsh",
    createDshSession: async () => "new-dsh",
  });
  const result = await relay.call(
    "send",
    { agent: "claude", external_session_id: "ext", content: "继续", subscribe_after_send: true },
    "dsh",
  );
  assert.equal(result.ok, true);
  // 消息确实已发送，不被订阅失败伪装成失败。
  assert.equal(result.value.message.status, "sent");
  assert.equal(result.value.subscription, null);
  assert.equal(result.value.subscription_error, "存储写入失败");
});

test("subscribe 用 hasDshSession 验证存在性，不读取标题", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hasdsh-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const adapters = createAdapterRegistry([
    {
      agent: "claude",
      capabilities: () => ({ snapshot: true, listSessions: true, sendMessage: true }),
      listSessions: async () => [],
      snapshot: async () => ({ closed: false, cursor: null, title: "测试", cwd: null, last_activity_at: null }),
      sendMessage: async () => ({ status: "sent", external_ref: "ref" }),
    },
  ]);
  const subscriptions = createSubscriptionService({
    store,
    adapters,
    scheduler: { create: async () => { throw Error("暂不可用"); }, catalog: async () => [] },
  });
  let listCalls = 0;
  let hasCalls = 0;
  const relay = createRelayService({
    store,
    adapters,
    subscriptions,
    checks: { check: async () => ({ status: "not_due" }) },
    notifications: { drain: async () => {} },
    skillInstall: { preview: async () => ({}), install: async () => ({}) },
    listDshSessions: async () => {
      listCalls++;
      return [{ id: "dsh", title: "接收会话" }];
    },
    hasDshSession: async (id) => {
      hasCalls++;
      return id === "dsh";
    },
    createDshSession: async () => "new-dsh",
  });
  // 指定存在的接收会话：仅用 hasDshSession 验证，不读取标题。
  const ok = await relay.call("subscribe", { agent: "claude", external_session_id: "ext", dsh_session_id: "dsh" });
  assert.equal(ok.ok, true);
  assert.equal(hasCalls, 1);
  assert.equal(listCalls, 0);
  // 不存在的接收会话被拒绝。
  const missing = await relay.call("subscribe", { agent: "claude", external_session_id: "ext", dsh_session_id: "nope" });
  assert.equal(missing.ok, false);
  assert.match(missing.error.message, /不存在/);
  assert.equal(hasCalls, 2);
});


test('Codex 创建入口与发送后订阅保留精确目标轮次，空历史有效', async t => {
  const { relay, adapters } = setup(t);
  const codex = adapters.get('codex');
  codex.capabilities = () => ({ snapshot: true, listSessions: true, sendMessage: true, runPrompt: false, createSession: true });
  codex.createSession = async ({cwd}) => ({ id: 'dedicated', cwd, send_allowed: true });
  codex.sendMessage = async () => ({ status: 'sent', external_ref: 'target-turn' });
  const created = await relay.call('create_session', { agent: 'codex', cwd: '/tmp' });
  assert.equal(created.ok, true);
  assert.equal(created.value.id, 'dedicated');
  const sent = await relay.call('send', { agent: 'codex', external_session_id: 'dedicated', content: '继续', subscribe_after_send: true }, 'dsh');
  assert.equal(sent.value.message.status, 'sent');
  assert.equal(sent.value.subscription.cursor.target_turn_id, 'target-turn');
});
test('发送服务：同目标并发拒绝，其他目标可发送，锁在失败后释放', async t => {
  const { relay, adapters } = setup(t);
  let release;
  const gate = new Promise(r => { release = r; });
  let entered;
  const ready = new Promise(r => { entered = r; });
  adapters.get('claude').sendMessage = async (id) => {
    if (id === 'held') { entered(); await gate; }
    return { status: 'sent', external_ref: id };
  };
  const first = relay.call('send', { agent: 'claude', external_session_id: 'held', content: 'a' });
  await ready;
  const pendingSecond = relay.call('send', { agent: 'claude', external_session_id: 'held', content: 'b' });
  const second = await Promise.race([pendingSecond, new Promise(r => setTimeout(() => r(null), 50))]);
  if (!second) { release(); await Promise.all([first, pendingSecond]); assert.fail('同目标并发必须立即拒绝'); }
  assert.equal(second.value.message.status, 'rejected');
  const other = await relay.call('send', { agent: 'claude', external_session_id: 'other', content: 'c' });
  assert.equal(other.value.message.status, 'sent');
  release(); assert.equal((await first).value.message.status, 'sent');
  assert.equal((await relay.call('send', { agent: 'claude', external_session_id: 'held', content: 'd' })).value.message.status, 'sent');
});

test("Claude 终端持有的会话：消息记为 queued 并触发推送检查，发送后订阅照常创建", async (t) => {
  let triggered = 0;
  const { relay, store, setSendResult } = setup(t, { onQueued: async () => { triggered++; } });
  setSendResult({ status: "queued" });
  const result = await relay.call("send", { agent: "claude", external_session_id: "held", content: "补充需求" });
  assert.equal(result.ok, true);
  assert.equal(result.value.message.status, "queued");
  assert.equal(result.value.message.sent_at, null);
  assert.equal(store.messages.get(result.value.message.id).status, "queued");
  assert.equal(triggered, 1);
  setSendResult({ status: "rejected", reason: "该会话未启用 Agent Relay channel" });
  const rejected = await relay.call("send", { agent: "claude", external_session_id: "held", content: "再补充" });
  assert.equal(rejected.value.message.status, "rejected");
  assert.match(rejected.value.message.error, /channel/);
  assert.equal(triggered, 1);
});

test("Claude 会话忙碌或队列已有消息时，send 立即返回 queued 不被 onQueued 阻塞", async (t) => {
  let release;
  let triggered = 0;
  const gate = new Promise((r) => (release = r));
  const { relay, adapters, store, setSendResult } = setup(t, {
    onQueued: async () => {
      triggered++;
      await gate;
    },
  });
  setSendResult({ status: "queued" });
  adapters.get("claude").snapshot = async () => ({
    closed: false,
    cursor: null,
    title: "忙碌会话",
    cwd: null,
    last_activity_at: null,
    runtime: "busy",
    held: true,
    runtime_error: null,
    check_error: null,
    finished_turn: null,
    last_reply: null,
  });
  const pendingBusy = relay.call("send", { agent: "claude", external_session_id: "busy-s", content: "忙时消息" });
  const busyRes = await Promise.race([pendingBusy, new Promise((r) => setTimeout(() => r(null), 100))]);
  assert.ok(busyRes, "目标会话 busy 时 send 不应等待 onQueued 完成");
  assert.equal(busyRes.value.message.status, "queued");
  assert.equal(triggered, 1);

  // 空闲但已有未 ack 的 channel inFlight 消息时也不阻塞发送返回。
  adapters.get("claude").snapshot = async () => ({
    closed: false,
    cursor: null,
    title: "有队头会话",
    cwd: null,
    last_activity_at: null,
    runtime: "idle",
    held: true,
    runtime_error: null,
    check_error: null,
    finished_turn: null,
    last_reply: null,
  });
  store.messages.create({ id: "head", agent: "claude", external_session_id: "queue-s", content: "前条", created_at: 1000, status: "queued" });
  store.messages.transition({ id: "head", expected_status: "queued", status: "sent", sent_at: 1001, external_ref: "channel:head" });
  const pendingQueued = relay.call("send", { agent: "claude", external_session_id: "queue-s", content: "后条" });
  const queuedRes = await Promise.race([pendingQueued, new Promise((r) => setTimeout(() => r(null), 100))]);
  assert.ok(queuedRes, "队头已有未 ack 消息时 send 不应等待 onQueued 完成");
  assert.equal(queuedRes.value.message.status, "queued");
  assert.equal(triggered, 2);
  release();
});


test("手动查阅成功观察标题，关闭或查询异常不触发同步", async t => {
  const observed = [];
  const f = setup(t, { observeTitle: (...args) => observed.push(args) });
  assert.equal((await f.relay.call("inspect", {agent:"claude", external_session_id:"ext"})).ok, true);
  assert.deepEqual(observed, [["claude", "ext", "测试"]]);
  f.adapters.get("claude").snapshot = async () => ({closed:false, title:"错误标题", check_error:"失败"});
  await f.relay.call("inspect", {agent:"claude", external_session_id:"ext"});
  f.adapters.get("claude").snapshot = async () => ({closed:true, title:"已关闭"});
  await f.relay.call("inspect", {agent:"claude", external_session_id:"ext"});
  assert.equal(observed.length, 1);
});

test('导航状态接口只核对指定的原接收会话，不创建或替换目标', async t => {
 const sessions = createDshSessions({
  listSessions: async () => ['live','old'].map(id=>({header:{id}})),
  readTitleSnapshots: async () => [],
 }, {archivedSessionIds:['old']});
 const {relay,store} = setup(t,{dshSessions:sessions});
 for (const [id,status] of [['live','available'],['old','archived'],['deleted','missing']]) {
  assert.deepEqual(await relay.call('dsh_session_status',{dsh_session_id:id}),{ok:true,value:{id,status}});
 }
 assert.equal((await relay.call('dsh_session_status',{})).ok,false);
 assert.equal(store.bridge.routes().length,0);
});

test("可见转发经 Relay 入口发送时强制刷新 Claude 快照，刚启动终端不因 1 秒旧缓存误拒", async (t) => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { createClaudeAdapter } = await import("../../lib/adapters/claude/index.js");
  const { createClaudeAgentList } = await import("../../lib/adapters/claude/agents.js");
  const { createClaudeChannelService } = await import("../../lib/services/claude-channel.js");
  const dir = mkdtempSync(join(tmpdir(), "relay-visible-fresh-"));
  const projectsDir = join(dir, "projects");
  const projDir = join(projectsDir, "p1");
  mkdirSync(projDir, { recursive: true });
  const SID = "11111111-2222-3333-4444-555555555555";
  writeFileSync(
    join(projDir, `${SID}.jsonl`),
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-04-01T00:00:01Z", cwd: dir, message: { role: "user", content: "hi" } }) + "\n" +
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-04-01T00:00:02Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } }) + "\n",
  );
  const store = openRelayStore({ dataDir: join(dir, "data") });
  let nowMs = 100_000;
  let liveAgents = [];
  const listAgents = createClaudeAgentList(
    async () => ({ code: 0, stdout: JSON.stringify(liveAgents), stderr: "", timedOut: false }),
    5_000,
    { cacheMs: 1_000, now: () => nowMs },
  );
  const channel = createClaudeChannelService({ store, listAgents, readProcessArgs: async () => null, now: () => nowMs });
  const claudeAdapter = createClaudeAdapter({ projectsDir, listAgents, channel });
  const adapters = createAdapterRegistry([claudeAdapter]);
  const subscriptions = createSubscriptionService({ store, adapters });
  const relay = createRelayService({
    store,
    adapters,
    subscriptions,
    notifications: { drain: async () => {} },
    checks: { runNow: async () => ({}) },
    dshSessions: { list: async () => [] },
    skillInstall: { status: async () => ({}), install: async () => ({}), uninstall: async () => ({}) },
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 预热缓存为终端离线（held=false）
  assert.deepEqual(await listAgents(), []);
  // 1 秒缓存有效期内终端启动并登记 channel
  liveAgents = [{ pid: 10, sessionId: SID, status: "idle" }];
  const poll = channel.poll({ pid: 10, session_id: SID, version: "0.3.2" }, 50);

  const res = await relay.call("send", {
    agent: "claude",
    external_session_id: SID,
    content: "刚上线立即转发",
    request_id: "visible-fresh-1",
    visible_only: true,
  });
  await poll;
  assert.equal(res.ok, true);
  assert.equal(res.value.message.status, "queued");
});

test("messaging-handlers 服务端来源与 trace 校验覆盖全部接受与拒绝分支", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-msg-trace-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mkAdapter = (agentName) => ({
    agent: agentName,
    capabilities: () => ({
      listSessions: false,
      snapshot: true,
      sendMessage: true,
      createSession: false,
      push: false,
      startVisibleSession: agentName === "codex" || agentName === "doubao",
    }),
    snapshot: async () => ({ closed: false, held: true, runtime: "idle" }),
    sendMessage: async () => ({ status: "sent", external_ref: "direct:1" }),
    ...(agentName === "codex" || agentName === "doubao"
      ? {
          startVisibleSession: async () => ({
            status: "started",
            session_id: agentName === "doubao" ? "38459609482613250" : "11111111-1111-4111-8111-111111111111",
            external_ref: "start:1",
          }),
        }
      : {}),
  });
  const adapters = createAdapterRegistry([mkAdapter("claude"), mkAdapter("codex"), mkAdapter("doubao")]);
  const relay = createRelayService({
    store,
    adapters,
    subscriptions: { touch() {}, closeSession: async () => {} },
    checks: { check: async () => ({ outcome: "unchanged" }) },
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
  });

  // 1. 内部 DSH 会话不能覆盖来源
  const overrideErr = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-override",
    content: "测试",
    source_agent: "codex",
    source_session_id: "c1",
  }, "dsh-cur");
  assert.equal(overrideErr.ok, false);
  assert.equal(overrideErr.error.code, "invalid_input");
  assert.match(overrideErr.error.message, /内部 DSH 接力不能覆盖来源会话/);

  // 2. 外部非法 source_agent 拒绝
  const badSrc = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-bad-src",
    content: "测试",
    source_agent: "doubao",
    source_session_id: "c1",
  });
  assert.equal(badSrc.ok, false);
  assert.match(badSrc.error.message, /source_agent 必须为/);

  // 3. 外部仅传 source_agent 缺 source_session_id 拒绝
  const missingSrcId = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-missing-src-id",
    content: "测试",
    source_agent: "codex",
  });
  assert.equal(missingSrcId.ok, false);
  assert.equal(missingSrcId.error.code, "invalid_input");

  // 4. 外部合法 source_agent + source_session_id 接受并落库
  const extOk = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-ext-ok",
    content: "外部接力正文",
    source_agent: "codex",
    source_session_id: "codex-src-1",
  });
  assert.equal(extOk.ok, true);
  assert.equal(extOk.value.message.source_agent, "codex");
  assert.equal(extOk.value.message.source_session_id, "codex-src-1");
  assert.equal(extOk.value.message.request_id, "r-ext-ok");

  // 5. trace 缺少 currentSession 或 request_id 拒绝
  const traceNoSession = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-trace-no-sess",
    trace_id: "t-1",
    content: "测试",
  });
  assert.equal(traceNoSession.ok, false);
  assert.match(traceNoSession.error.message, /当前 DSH 会话/);

  const traceNoReq = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    trace_id: "t-1",
    content: "测试",
  }, "dsh-cur");
  assert.equal(traceNoReq.ok, false);
  assert.match(traceNoReq.error.message, /稳定 request_id/);

  // 6. 豆包拒绝 trace
  const traceDoubao = await relay.call("send", {
    agent: "doubao",
    external_session_id: "38459609482613250",
    request_id: "r-trace-db",
    trace_id: "t-1",
    content: "测试",
  }, "dsh-cur");
  assert.equal(traceDoubao.ok, false);
  assert.match(traceDoubao.error.message, /不支持豆包单向投递/);

  // 7. 仅有 trace_title 缺 trace_id 拒绝
  const titleNoTrace = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-title-no-trace",
    trace_title: "并发评审",
    content: "测试",
  }, "dsh-cur");
  assert.equal(titleNoTrace.ok, false);
  assert.match(titleNoTrace.error.message, /任务分组需要提供 trace_id/);

  // 8. 仅有 parent_request_id 缺 trace_id 返回明确报错（P2-9 原不可达分支）
  const parentNoTrace = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-parent-no-trace",
    parent_request_id: "r-root",
    content: "测试",
  }, "dsh-cur");
  assert.equal(parentNoTrace.ok, false);
  assert.match(parentNoTrace.error.message, /parent_request_id 必须配合 trace_id 使用/);

  // 9. parent_request_id 自引用拒绝
  const selfParent = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-self",
    trace_id: "t-1",
    parent_request_id: "r-self",
    content: "测试",
  }, "dsh-cur");
  assert.equal(selfParent.ok, false);
  assert.match(selfParent.error.message, /父请求不能是本次请求/);

  // 10. 合法 DSH trace 请求成功并持久化全部字段
  const traceOk = await relay.call("send", {
    agent: "claude",
    external_session_id: "s1",
    request_id: "r-trace-ok",
    trace_id: "t-1",
    trace_title: "并行检查",
    parent_request_id: "r-root",
    content: "请检查前端",
  }, "dsh-cur");
  assert.equal(traceOk.ok, true);
  const savedTrace = store.messages.get(traceOk.value.message.id);
  assert.equal(savedTrace.request_id, "r-trace-ok");
  assert.equal(savedTrace.trace_id, "t-1");
  assert.equal(savedTrace.trace_title, "并行检查");
  assert.equal(savedTrace.parent_request_id, "r-root");
  assert.equal(savedTrace.source_agent, "dsh");
  assert.equal(savedTrace.source_session_id, "dsh-cur");

  // 11. start_visible_session 的内部/外部 source 传递与校验
  const startInternalOverride = await relay.call("start_visible_session", {
    agent: "codex",
    cwd: dir,
    request_id: "r-start-override",
    content: "新建",
    source_agent: "claude",
    source_session_id: "c1",
  }, "dsh-cur");
  assert.equal(startInternalOverride.ok, false);
  assert.match(startInternalOverride.error.message, /内部 DSH 接力不能覆盖来源会话/);

  const startInternal = await relay.call("start_visible_session", {
    agent: "codex",
    cwd: dir,
    request_id: "r-start-dsh",
    content: "DSH 发起新建",
  }, "dsh-cur");
  assert.equal(startInternal.ok, true);
  assert.equal(startInternal.value.message.source_agent, "dsh");
  assert.equal(startInternal.value.message.source_session_id, "dsh-cur");

  const startExternal = await relay.call("start_visible_session", {
    agent: "codex",
    cwd: dir,
    request_id: "r-start-ext",
    content: "外部发起新建",
    source_agent: "agy",
    source_session_id: "agy-conv-1",
  });
  assert.equal(startExternal.ok, true);
  assert.equal(startExternal.value.message.source_agent, "agy");
  assert.equal(startExternal.value.message.source_session_id, "agy-conv-1");

  const startBadSource = await relay.call("start_visible_session", {
    agent: "codex",
    cwd: dir,
    request_id: "r-start-bad",
    content: "非法来源",
    source_agent: "invalid-agent",
    source_session_id: "x",
  });
  assert.equal(startBadSource.ok, false);
  assert.match(startBadSource.error.message, /source_agent 必须为/);
});
