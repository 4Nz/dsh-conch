import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openRelayStore } from "../../lib/storage/index.js";
import { migrate } from "../../lib/storage/database.js";
import { migrations } from "../../lib/storage/schema.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createDoubaoAdapter } from "../../lib/adapters/doubao/index.js";
import { createRelayService } from "../../lib/services/relay.js";
import { createMessageRoutes } from "../../lib/services/message-http.js";
import { createPushServer } from "../../lib/services/push.js";
import { discoverNotifySkills } from "../../lib/services/notify-skill-registry.js";
import { createSetupService } from "../../lib/services/setup/index.js";
import { startDoubaoSession } from "../../skills/doubao-notify/start.mjs";
import { sendMessage as sendDoubaoMessage } from "../../skills/doubao-notify/send.mjs";

const TOKEN = "A".repeat(43);

test("v12 升级到 v13 保留历史表并支持豆包会话与轮次表", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON;");
    migrate(db, migrations.slice(0, 12));
    db.exec(
      "INSERT INTO relay_message(id,agent,external_session_id,content,status,created_at,sent_at) VALUES('m1','claude','s1','旧消息','sent',1,2)",
    );
    migrate(db);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, migrations.length);
    assert.equal(db.prepare("SELECT content FROM relay_message WHERE id='m1'").get().content, "旧消息");
    db.exec(
      "INSERT INTO relay_doubao_session(conversation_id,title,last_section_id,created_at,updated_at) VALUES('38459609482613250','测试会话','sec-1',10,10)",
    );
    db.exec(
      "INSERT INTO relay_doubao_turn(message_id,conversation_id,status,deep_think,created_at,updated_at) VALUES('t1','38459609482613250','completed',1,10,11)",
    );
    assert.equal(
      db.prepare("SELECT deep_think FROM relay_doubao_turn WHERE message_id='t1'").get().deep_think,
      1,
    );
  } finally {
    db.close();
  }
});

test("doubao-notify 端到端：start 新建、send 多轮续聊、--deep-think 开关、--resolve 与 --progress", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-doubao-notify-"));
  const store = openRelayStore({ dataDir: dir });
  const receivedCalls = [];
  const doubaoAdapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    transport: {
      async chat(input) {
        receivedCalls.push(input);
        const turn = receivedCalls.length;
        const convId = input.conversation_id || "38459609482613250";
        input.onAck?.({
          conversation_id: convId,
          section_id: "38459609482613506",
          question_id: `q-${turn}`,
        });
        input.onMeta?.({
          conversation_id: convId,
          section_id: "38459609482613506",
          question_id: `q-${turn}`,
          reply_message_id: `r-${turn}`,
          message_index: turn * 2,
        });
        return {
          output: turn === 1 ? "已记住海螺42" : input.thinking ? "深度推理结果：94" : "海螺42",
          external_ref: convId,
        };
      },
    },
  });
  const adapters = createAdapterRegistry([doubaoAdapter]);
  const relay = createRelayService({
    store,
    adapters,
    subscriptions: {
      createPoll: async () => { throw new Error("unused"); },
      createPush: async () => { throw new Error("unused"); },
      inspect: async () => { throw new Error("unused"); },
      pause: async () => { throw new Error("unused"); },
      resume: async () => { throw new Error("unused"); },
      stop: async () => { throw new Error("unused"); },
      closeSession: async () => {},
      touch: () => {},
      update: async () => { throw new Error("unused"); },
    },
    checks: { check: async () => ({ outcome: "unchanged" }) },
    notifications: { drain: async () => {} },
    createDshSession: async () => "dsh-1",
    listDshSessions: async () => [],
  });

  const server = createPushServer({
    port: 0,
    handler: async () => new Response("unused", { status: 404 }),
    routes: createMessageRoutes({
      relay,
      credentials: { verify: (token) => token === TOKEN },
    }),
  });
  const { port } = await server.start();
  const configFile = join(dir, "notification-client.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      endpoint: `http://127.0.0.1:${port}/api/agent-relay/notifications`,
      token: TOKEN,
    }),
  );
  const env = {
    DSH_AGENT_RELAY_CONFIG: configFile,
    // 豆包正文不附加 [接力来源] 文本，但应保留 Codex 来源元数据入库。
    CODEX_THREAD_ID: "11111111-1111-4111-8111-111111111111",
  };

  t.after(async () => {
    await doubaoAdapter.dispose?.();
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. 新建豆包会话（不需要 cwd，默认关闭深度思考）。
  const startRes = await startDoubaoSession(
    {
      request_id: "req-doubao-1",
      title: "海螺暗号测试",
      content: "记住暗号海螺42",
    },
    { env },
  );
  assert.equal(startRes.ok, true);
  assert.equal(startRes.session_id, "38459609482613250");
  assert.equal(startRes.deep_think, false);
  assert.equal(startRes.view_url, "https://www.doubao.com/chat/38459609482613250");
  assert.equal(receivedCalls[0].thinking, false);
  assert.equal(receivedCalls[0].prompt, "记住暗号海螺42");
  const firstMessage = store.messages.list().items.find((item) => item.request_id === "req-doubao-1");
  assert.equal(firstMessage.source_agent, "codex");
  assert.equal(firstMessage.source_session_id, env.CODEX_THREAD_ID);
  assert.equal(firstMessage.content.includes("[接力来源]"), false);

  // 重复 request_id 幂等返回原会话，不重复调用豆包。
  const dupStart = await startDoubaoSession(
    {
      request_id: "req-doubao-1",
      title: "海螺暗号测试",
      content: "记住暗号海螺42",
    },
    { env },
  );
  assert.equal(dupStart.duplicate, true);
  assert.equal(dupStart.session_id, "38459609482613250");
  assert.equal(receivedCalls.length, 1);

  // 查询首轮状态与回复。
  await new Promise((r) => setTimeout(r, 15));
  const status1 = await startDoubaoSession(
    { status: true, request_id: "req-doubao-1" },
    { env },
  );
  assert.equal(status1.status, "completed");
  assert.equal(status1.reply, "已记住海螺42");

  // 2. 按标题 --resolve 查找本插件创建的豆包会话。
  const resolved = await sendDoubaoMessage(
    { resolve: true, session_name: "海螺暗号测试" },
    { env },
  );
  assert.equal(resolved.status, "unique");
  assert.equal(resolved.candidates[0].id, "38459609482613250");

  // 3. 在同一豆包会话内持续续聊（默认关闭深度思考，不附加 [接力来源]）。
  const turn2 = await sendDoubaoMessage(
    {
      external_session_id: "38459609482613250",
      request_id: "req-doubao-2",
      content: "刚才的暗号是什么？",
    },
    { env },
  );
  assert.equal(turn2.status, "sent");
  assert.equal(turn2.deep_think, false);
  assert.equal(turn2.view_url, "https://www.doubao.com/chat/38459609482613250");
  assert.equal(receivedCalls[1].prompt, "刚才的暗号是什么？");
  assert.equal(receivedCalls[1].conversation_id, "38459609482613250");
  assert.equal(receivedCalls[1].thinking, false);
  const secondMessage = store.messages.list().items.find((item) => item.request_id === "req-doubao-2");
  assert.equal(secondMessage.source_agent, "codex");
  assert.equal(secondMessage.source_session_id, env.CODEX_THREAD_ID);
  assert.equal(secondMessage.external_session_id, "38459609482613250");
  assert.equal(secondMessage.content.includes("[接力来源]"), false);

  await new Promise((r) => setTimeout(r, 15));
  const prog2 = await sendDoubaoMessage(
    { progress: true, request_id: "req-doubao-2" },
    { env },
  );
  assert.equal(prog2.progress.status, "completed");
  assert.equal(prog2.progress.reply, "海螺42");

  // 4. 在同一豆包会话内开启深度思考开关继续提问。
  const turn3 = await sendDoubaoMessage(
    {
      external_session_id: "38459609482613250",
      request_id: "req-doubao-3",
      content: "42*2+10 等于多少？",
      deep_think: true,
    },
    { env },
  );
  assert.equal(turn3.status, "sent");
  assert.equal(turn3.deep_think, true);
  assert.equal(receivedCalls[2].thinking, true);

  await new Promise((r) => setTimeout(r, 15));
  const prog3 = await sendDoubaoMessage(
    { progress: true, request_id: "req-doubao-3" },
    { env },
  );
  assert.equal(prog3.progress.status, "completed");
  assert.equal(prog3.progress.reply, "深度推理结果：94");

  // 5. 参数边界拒绝：不允许 --cwd、--reply-agent 或非本插件创建的豆包会话。
  await assert.rejects(
    startDoubaoSession({ request_id: "r-bad-cwd", content: "hi", cwd: "/tmp" }, { env }),
    /--cwd/,
  );
  await assert.rejects(
    startDoubaoSession({ request_id: "r-bad-reply", content: "hi", reply_agent: "codex" }, { env }),
    /单向/,
  );
  const badConv = await sendDoubaoMessage(
    { external_session_id: "88888888888888888", request_id: "r-unknown-conv", content: "hi" },
    { env },
  );
  assert.equal(badConv.status, "rejected");

  // 6. 多来源环境变量冲突时（未显式传 --source-*），豆包 start/send 降级为不记录来源并输出告警，不中断调用。
  const conflictEnv = {
    DSH_AGENT_RELAY_CONFIG: configFile,
    CODEX_THREAD_ID: "11111111-1111-4111-8111-111111111111",
    CLAUDE_CODE_SESSION_ID: "22222222-2222-4222-8222-222222222222",
  };
  const warnLines = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnLines.push(args.map(String).join(" "));
  try {
    const startConflict = await startDoubaoSession(
      { request_id: "req-doubao-conflict-start", title: "冲突降级新建", content: "冲突测试" },
      { env: conflictEnv },
    );
    assert.equal(startConflict.ok, true);
    assert.equal(startConflict.source, null);
    assert.match(startConflict.source_warning, /环境变量冲突/);

    const sendConflict = await sendDoubaoMessage(
      { external_session_id: "38459609482613250", request_id: "req-doubao-conflict-send", content: "冲突续聊" },
      { env: conflictEnv },
    );
    assert.equal(sendConflict.status, "sent");
    assert.equal(sendConflict.source, null);
    assert.match(sendConflict.source_warning, /环境变量冲突/);
    assert.equal(warnLines.length, 2);

    // 显式 --omit-source 静默跳过且不产生警告
    const sendOmit = await sendDoubaoMessage(
      { external_session_id: "38459609482613250", request_id: "req-doubao-omit-send", content: "省略来源", omit_source: true },
      { env: conflictEnv },
    );
    assert.equal(sendOmit.status, "sent");
    assert.equal(sendOmit.source, null);
    assert.equal(sendOmit.source_warning, undefined);
    assert.equal(warnLines.length, 2);

    // 显式传入非法 --source-agent 仍严格拒绝
    await assert.rejects(
      startDoubaoSession(
        { request_id: "req-doubao-bad-explicit", content: "非法显式来源", source_agent: "claude", source_session_id: "not-a-uuid" },
        { env: conflictEnv },
      ),
      /来源/,
    );
  } finally {
    console.warn = origWarn;
  }
});

test("前置安装自动发现 doubao-notify 选装 Skill 且就绪可安装", () => {
  const skillsRoot = fileURLToPath(new URL("../../skills", import.meta.url));
  const discovered = discoverNotifySkills(skillsRoot, ["claude", "codex", "agy", "doubao"]);
  const doubao = discovered.find((item) => item.name === "doubao-notify");
  assert.ok(doubao, "应发现 doubao-notify 登记项");
  assert.equal(doubao.target_agent, "doubao");
  assert.equal(doubao.available, true);
  assert.equal(doubao.reason, null);
  assert.deepEqual(
    [...doubao.files].sort(),
    ["SKILL.md", "agent-notify.json", "send.mjs", "start.mjs"],
  );
});

test("前置安装仅在勾选 doubao-notify 时按需校验豆包登录态，未勾选保持懒加载", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-setup-doubao-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let statusCalls = 0;
  let currentDoubao = { state: "signed_out", message: "尚未登录豆包" };
  const setup = createSetupService({
    homeDir: home,
    env: { HOME: home },
    run: async () => ({ code: 0, stdout: "1.0.0", stderr: "", timedOut: false }),
    codexRunner: async () => ({ code: 0, stdout: "codex-cli 0.1.0", stderr: "", timedOut: false }),
    channel: { registrations: () => [], probe: () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials: { reset: () => "x".repeat(43), verify: () => true },
    notificationCredentials: {
      ensure: () => ({ created: false, file: join(home, "notification-client.json"), endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications" }),
      status: () => ({ configured: true, file: join(home, "notification-client.json"), endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications" }),
    },
    pushServerStatus: () => ({ listening: true, host: "127.0.0.1", port: 37421, error: null }),
    doubaoStatus: () => {
      statusCalls += 1;
      return currentDoubao;
    },
  });

  // 未勾选 doubao-notify 时完全不触达豆包登录态。
  const plain = await setup.check("codex", []);
  assert.equal(statusCalls, 0);
  assert.equal(plain.doubao_auth, undefined);
  assert.equal(plain.items.some((item) => item.key === "doubao_auth"), false);

  // 勾选 doubao-notify 且未登录豆包时：给出 missing 检查项和登录提示，不阻断 Skill 安装。
  const signedOut = await setup.check("codex", ["doubao-notify"]);
  assert.equal(statusCalls, 1);
  assert.equal(signedOut.doubao_auth?.state, "signed_out");
  assert.equal(signedOut.items.find((item) => item.key === "doubao_auth")?.status, "missing");
  assert.equal(signedOut.overall, "needs_action");
  assert.ok(signedOut.next_steps.some((step) => step.includes("登录豆包")));

  // 未登录豆包时依然允许先安装 doubao-notify Skill 文件。
  const installed = await setup.install("codex", ["doubao-notify"]);
  assert.equal(installed.items.find((item) => item.key === "doubao-notify")?.status, "ok");
  assert.equal(installed.items.find((item) => item.key === "doubao_auth")?.status, "missing");

  // 完成豆包登录后：doubao_auth 变为 ok，且不再提示登录。
  currentDoubao = { state: "saved", message: "已保存豆包登录凭证，尚未验证连接" };
  const ready = await setup.check("codex", ["doubao-notify"]);
  assert.equal(ready.doubao_auth?.state, "saved");
  assert.equal(ready.items.find((item) => item.key === "doubao_auth")?.status, "ok");
  assert.equal(ready.overall, "ok");
  assert.equal(ready.next_steps.some((step) => step.includes("登录豆包")), false);
});
