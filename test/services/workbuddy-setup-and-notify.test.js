import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createWorkBuddyAccess } from "../../lib/providers/workbuddy/index.js";
import {
  createWorkBuddyAdapter,
  WORKBUDDY_LOCAL_SESSION_ID,
} from "../../lib/adapters/workbuddy/index.js";
import { createRelayService } from "../../lib/services/relay.js";
import { createSetupService } from "../../lib/services/setup.js";
import { createAgentAliasStore } from "../../lib/services/agent-aliases.js";
import {
  createChannelCredentialService,
  createNotificationCredentialService,
} from "../../lib/services/credentials.js";
import { createPushHandler, createPushServer } from "../../lib/services/push.js";
import { createMessageRoutes } from "../../lib/services/message-http.js";
import { createTeamAgentInspector } from "../../lib/services/team-relay/agents.js";
import { startMockWorkBuddyServer } from "../helpers/mock-workbuddy-server.js";
import { sendMessage } from "../../skills/workbuddy-notify/send.mjs";
import { startWorkBuddySession } from "../../skills/workbuddy-notify/start.mjs";

test("WorkBuddy 全链路集成：setup_workbuddy、agent-aliases、workbuddy-notify start/send/progress 与 TeamRelay 安全边界", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-e2e-"));
  const homeDir = join(dir, "home");
  const dshHome = join(dir, "dsh-home");
  const dataDir = join(dshHome, "agent-relay");
  const redirectUri = "https://example.com/workbuddy/callback";
  const mock = await startMockWorkBuddyServer({
    clientId: "wb_e2e_client",
    clientSecret: "wb_e2e_secret_token",
    redirectUri,
  });
  mock.state.defaultReply = {
    pollsBeforeComplete: 1,
    thinking: "核对本机状态",
    replyText: "WorkBuddy 本地助理已回复：一切正常",
    intermediateStreaming: false,
    permissionRequest: false,
    neverReply: false,
  };

  const store = openRelayStore({ dataDir });
  const workbuddyAccess = createWorkBuddyAccess({
    directory: join(dataDir, "workbuddy"),
  });
  const workbuddyAdapter = createWorkBuddyAdapter({
    access: workbuddyAccess,
    turnsFile: join(dataDir, "workbuddy", "turns.json"),
    pollBackoffsMs: [15, 25],
    pollTimeoutMs: 2000,
  });
  const adapters = createAdapterRegistry([workbuddyAdapter]);
  const agentAliases = createAgentAliasStore(join(dataDir, "agent-aliases.json"));
  agentAliases.ensure();

  // 验证 WorkBuddy 别名无冲突解析
  assert.equal(agentAliases.resolve("WorkBuddy"), "workbuddy");
  assert.equal(agentAliases.resolve("WB"), "workbuddy");
  assert.equal(agentAliases.resolve("工作伙伴"), "workbuddy");
  assert.equal(agentAliases.resolve("WorkBuddy助理"), "workbuddy");
  assert.equal(agentAliases.read().conflicts.length, 0);

  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const pushPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(() => resolve()));

  const notificationCredentials = createNotificationCredentialService({
    file: join(dataDir, "notification-client.json"),
    endpoint: `http://127.0.0.1:${pushPort}/api/agent-relay/notifications`,
  });
  notificationCredentials.ensure();
  const channelCredentials = createChannelCredentialService({ dataDir });

  const noopRunner = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false });
  const setup = createSetupService({
    run: noopRunner,
    codexRunner: noopRunner,
    agyRunner: noopRunner,
    hermesRunner: noopRunner,
    grokRunner: noopRunner,
    channel: { registrations: () => [], probe: async () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials,
    notificationCredentials,
    workbuddyAccess,
    supportedNotifyAgents: () => ["workbuddy"],
    agentAliases,
    homeDir,
    stateFile: join(dataDir, "setup-state.json"),
  });

  const relay = createRelayService({
    store,
    adapters,
    subscriptions: {
      subscribe: async () => ({ ok: false, code: "unavailable", message: "unused" }),
      inspect: async () => { throw new Error("unused"); },
      touch: () => {},
      closeSession: async () => {},
      update: async () => ({ ok: false, code: "unavailable", message: "unused" }),
      pause: async () => ({ ok: false, code: "unavailable", message: "unused" }),
      resume: async () => ({ ok: false, code: "unavailable", message: "unused" }),
      stop: async () => ({ ok: false, code: "unavailable", message: "unused" }),
      delete: async () => ({ ok: false, code: "unavailable", message: "unused" }),
    },
    checks: { check: async () => ({}) },
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
    setup,
    agentAliases,
    dataDir,
  });

  const pushHandler = createPushHandler({
    credentials: notificationCredentials,
    store,
    createSubscription: async () => { throw new Error("unused"); },
    createSession: async () => "dsh-1",
    drain: async () => {},
    requireReady: (a) => setup.requireReady(a),
    isSupportedAgent: (a) => adapters.has(a),
  });
  const pushServer = createPushServer({
    host: "127.0.0.1",
    port: pushPort,
    handler: pushHandler,
    routes: createMessageRoutes({ relay, credentials: notificationCredentials }),
  });

  await pushServer.start();

  t.after(async () => {
    await pushServer.stop().catch(() => {});
    await workbuddyAdapter.dispose?.();
    workbuddyAccess.dispose();
    store.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) 未配置前 requireReady 拒绝，setup_workbuddy 完整走完配置 -> 授权 -> 连通检测。
  await assert.rejects(() => setup.requireReady("workbuddy"), /WorkBuddy 接入未就绪/);

  const savedRes = await relay.call("setup_workbuddy", {
    action: "save_config",
    client_id: "wb_e2e_client",
    client_secret: "wb_e2e_secret_token",
    redirect_uri: redirectUri,
    api_base_url: mock.baseUrl,
  });
  assert.equal(savedRes.ok, true);
  assert.equal(savedRes.value.state, "unauthorized");

  const startAuthRes = await relay.call("setup_workbuddy", { action: "auth_start" });
  assert.equal(startAuthRes.ok, true);
  assert.equal(startAuthRes.value.state, "authorizing");

  const issued = mock.issueAuthCodeFromAuthorizeUrl(startAuthRes.value.authorize_url);
  const completeRes = await relay.call("setup_workbuddy", {
    action: "auth_complete",
    callback_input: `${redirectUri}?code=${issued.code}&state=${issued.state}`,
  });
  assert.equal(completeRes.ok, true);
  assert.equal(completeRes.value.state, "authorized");

  const checkRes = await relay.call("setup_workbuddy", { action: "check" });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.value.online, true);

  await setup.requireReady("workbuddy");

  const overviewRes = await relay.call("setup_overview", { refresh: true });
  assert.equal(overviewRes.ok, true);
  assert.equal(overviewRes.value.workbuddy.configured, true);
  assert.equal(overviewRes.value.detected_agents.workbuddy.installed, true);

  // 2) workbuddy-notify start.mjs 端到端发送、拒绝 --cwd、防重、--status --wait 获取回复。
  const skillEnv = {
    DSH_HOME: dshHome,
    CLAUDE_CODE_SESSION_ID: "11111111-1111-4111-8111-111111111111",
  };
  await assert.rejects(
    () =>
      startWorkBuddySession(
        { request_id: "wb-bad-cwd", cwd: "/tmp", content: "不应该传目录" },
        { env: skillEnv },
      ),
    /--cwd/,
  );

  const started = await startWorkBuddySession(
    { request_id: "wb-req-start-1", content: "请帮我汇总今天的本机日程" },
    { env: skillEnv },
  );
  assert.equal(started.ok, true);
  assert.equal(started.agent, "workbuddy");
  assert.equal(started.session_id, WORKBUDDY_LOCAL_SESSION_ID);
  assert.equal(started.duplicate, false);

  // 相同 request_id 幂等防重
  const dup = await startWorkBuddySession(
    { request_id: "wb-req-start-1", content: "请帮我汇总今天的本机日程" },
    { env: skillEnv },
  );
  assert.equal(dup.duplicate, true);
  assert.equal(mock.state.sendCount, 1);

  // --status --wait 轮询取回回复
  const statusOut = await startWorkBuddySession(
    { status: true, request_id: "wb-req-start-1", wait: 5 },
    { env: skillEnv, pollIntervalMs: 25 },
  );
  assert.equal(statusOut.status, "completed");
  assert.equal(statusOut.reply, "WorkBuddy 本地助理已回复：一切正常");

  // 3) workbuddy-notify send.mjs 端到端：--resolve、发送（不附 [接力来源] 尾注）、--progress --wait
  const resolved = await sendMessage(
    { resolve: true, session_name: "WorkBuddy 本地助理" },
    { env: skillEnv },
  );
  assert.equal(resolved.status, "unique");
  assert.equal(resolved.candidates[0].id, WORKBUDDY_LOCAL_SESSION_ID);

  const sent2 = await sendMessage(
    {
      external_session_id: WORKBUDDY_LOCAL_SESSION_ID,
      request_id: "wb-req-send-2",
      content: "再确认一下下午三点的会议",
    },
    { env: skillEnv },
  );
  assert.equal(sent2.status, "sent");
  // 验证发往 WorkBuddy OpenAPI 的正文不包含 [接力来源] 路由文本
  const lastUserMsg = [...mock.state.messages].reverse().find((m) => m.role === "user");
  assert.equal(lastUserMsg.content[0].text, "再确认一下下午三点的会议");

  const prog2 = await sendMessage(
    { progress: true, request_id: "wb-req-send-2", wait: 5 },
    { env: skillEnv, pollIntervalMs: 25 },
  );
  assert.equal(prog2.progress.status, "completed");
  assert.equal(prog2.progress.reply, "WorkBuddy 本地助理已回复：一切正常");

  // 4) TeamRelay 安全边界：workbuddy 仍保持 unsupported 且不可多任务并发选择
  const inspectTeam = createTeamAgentInspector({
    runClaude: noopRunner,
    connectCodex: async () => { throw new Error("offline"); },
  });
  const teamAgents = await inspectTeam();
  const wbTeam = teamAgents.find((item) => item.id === "workbuddy");
  assert.equal(wbTeam.selectable, false);
  assert.equal(wbTeam.status, "unsupported");
  assert.match(wbTeam.message, /单一共享会话/);
});
