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
  let remoteReady = false;
  const fakeFeishuChannel = {
    kind: "feishu",
    label: "飞书",
    async discover() {
      return {
        channel: "feishu",
        channel_label: "飞书",
        ready: remoteReady,
        state: remoteReady ? "ready" : "channel_not_configured",
        message: remoteReady
          ? "已自动接通飞书远程通道（助理：藿藿 · 单聊就绪）"
          : "WorkBuddy 尚未启用飞书远程通道",
        workbuddy_channel: {
          found: remoteReady,
          enabled: remoteReady,
          connection_mode: remoteReady ? "webhook" : null,
          app_id: remoteReady ? "cli_a944dd677eb89cca" : null,
        },
        cli_tool: {
          name: "lark-cli",
          installed: true,
          command: "/opt/homebrew/bin/lark-cli",
          logged_in: remoteReady,
          token_status: remoteReady ? "valid" : null,
          app_id: remoteReady ? "cli_a944dd677eb89cca" : null,
          user_name: remoteReady ? "Owner" : null,
          login_command: "lark-cli auth login",
        },
        target: {
          bot_name: remoteReady ? "藿藿" : null,
          bot_open_id: remoteReady ? "ou_bot_1" : null,
          chat_id: remoteReady ? "oc_dm_feishu_e2e" : null,
        },
        checked_at: Date.now(),
      };
    },
    async sendMessage() {
      return {
        message_id: "om_remote_e2e_1",
        chat_id: "oc_dm_feishu_e2e",
        created_at_ms: Date.now(),
      };
    },
    async listMessages() {
      return [
        {
          message_id: "om_remote_reply_1",
          role: "assistant",
          content: [{ type: "text", text: "飞书通道回传：OK" }],
          text: "飞书通道回传：OK",
          thinking: null,
          msg_type: "interactive",
          created_at: new Date().toISOString(),
          created_at_ms: Date.now(),
          attachments: [],
          metadata: { channel: "feishu", chat_id: "oc_dm_feishu_e2e" },
          is_permission_request: false,
          is_completed: true,
        },
      ];
    },
    async testConnection() {
      return {
        ok: remoteReady,
        mode: "remote-channel",
        channel: "feishu",
        duration_ms: 88,
        reply_preview: remoteReady ? "WB_OK_123456" : null,
        message: remoteReady
          ? "飞书远程通道连通正常（耗时 0.1 秒）"
          : "WorkBuddy 尚未启用飞书远程通道",
        checked_at: Date.now(),
      };
    },
  };
  const workbuddyAccess = createWorkBuddyAccess({
    directory: join(dataDir, "workbuddy"),
    feishuChannel: fakeFeishuChannel,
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

  // 1) 默认远程通道模式：未就绪时 requireReady 拒绝；开启后 discover + test_connection + workbuddy-notify 全链路通过。
  await assert.rejects(() => setup.requireReady("workbuddy"), /WorkBuddy 远程通道未就绪/);

  remoteReady = true;
  const discoverRes = await relay.call("setup_workbuddy", { action: "discover" });
  assert.equal(discoverRes.ok, true);
  assert.equal(discoverRes.value.mode, "remote-channel");
  assert.equal(discoverRes.value.state, "authorized");
  assert.equal(discoverRes.value.remote.target.chat_id, "oc_dm_feishu_e2e");

  const testConnRes = await relay.call("setup_workbuddy", { action: "test_connection" });
  assert.equal(testConnRes.ok, true);
  assert.equal(testConnRes.value.last_test.ok, true);
  assert.match(testConnRes.value.last_test.message, /连通正常/);

  await setup.requireReady("workbuddy");

  const skillEnv = {
    DSH_HOME: dshHome,
    CLAUDE_CODE_SESSION_ID: "11111111-1111-4111-8111-111111111111",
  };
  const remoteStart = await startWorkBuddySession(
    { request_id: "wb-remote-start-1", content: "远程通道只读验证" },
    { env: skillEnv },
  );
  assert.equal(remoteStart.ok, true);
  const remoteStatus = await startWorkBuddySession(
    { status: true, request_id: "wb-remote-start-1", wait: 5 },
    { env: skillEnv, pollIntervalMs: 25 },
  );
  assert.equal(remoteStatus.status, "completed");
  assert.equal(remoteStatus.reply, "飞书通道回传：OK");

  // 1b) 切换至 OpenAPI 手动配置模式：完整走完配置 -> 授权 -> 连通检测。
  const toOpenApi = await relay.call("setup_workbuddy", {
    action: "set_mode",
    mode: "openapi",
  });
  assert.equal(toOpenApi.ok, true);
  assert.equal(toOpenApi.value.mode, "openapi");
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
  assert.equal(overviewRes.value.workbuddy.mode, "openapi");
  assert.equal(overviewRes.value.workbuddy.configured, true);
  assert.equal(overviewRes.value.detected_agents.workbuddy.installed, true);

  // 2) workbuddy-notify start.mjs 端到端发送、拒绝 --cwd、防重、--status --wait 获取回复。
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

test("WorkBuddy 本地 Skill 目录解析、双向安装（Codex ⇄ WorkBuddy）、幂等检测与 dsh-notify/agent-notify 来源支持", async (t) => {
  const { existsSync, mkdirSync, readFileSync } = await import("node:fs");
  const { resolveWorkBuddyConfigDir, resolveWorkBuddySkillsDir } = await import(
    "../../lib/adapters/workbuddy/paths.js"
  );
  const { sendNotification } = await import("../../skills/dsh-notify/send.mjs");
  const { resolveSource } = await import("../../skills/codex-notify/send.mjs");

  const dir = mkdtempSync(join(tmpdir(), "wb-skills-"));
  const homeDir = join(dir, "home");
  const dshHome = join(dir, "dsh-home");
  const dataDir = join(dshHome, "agent-relay");
  mkdirSync(homeDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 目录解析：默认 ~/.workbuddy/skills，支持 WORKBUDDY_CONFIG_DIR 与 DSH_WORKBUDDY_SKILLS_DIR
  assert.equal(
    resolveWorkBuddyConfigDir({ env: {}, homeDir, platform: "darwin" }),
    join(homeDir, ".workbuddy"),
  );
  assert.equal(
    resolveWorkBuddySkillsDir({ env: {}, homeDir, platform: "darwin" }),
    join(homeDir, ".workbuddy", "skills"),
  );
  assert.equal(
    resolveWorkBuddySkillsDir({
      env: { WORKBUDDY_CONFIG_DIR: join(dir, "custom-wb") },
      homeDir,
      platform: "darwin",
    }),
    join(dir, "custom-wb", "skills"),
  );
  assert.equal(
    resolveWorkBuddySkillsDir({
      env: { DSH_WORKBUDDY_SKILLS_DIR: join(dir, "override-skills") },
      homeDir,
      platform: "darwin",
    }),
    join(dir, "override-skills"),
  );

  // 2) 通过 SetupService 检查并双向安装：Codex 安装 workbuddy-notify + WorkBuddy 安装 dsh-notify / create-agent-notify / codex-notify / grok-notify / doubao-notify
  const workbuddyAccess = createWorkBuddyAccess({
    directory: join(dataDir, "workbuddy"),
    feishuChannel: {
      kind: "feishu",
      label: "飞书",
      async discover() {
        return {
          channel: "feishu",
          channel_label: "飞书",
          ready: true,
          state: "ready",
          message: "已自动接通飞书远程通道",
          workbuddy_channel: { found: true, enabled: true, connection_mode: "webhook", app_id: "cli_1" },
          cli_tool: { name: "lark-cli", installed: true, command: "/usr/local/bin/lark-cli", logged_in: true, token_status: "valid", app_id: "cli_1", user_name: "Owner", login_command: "lark-cli auth login" },
          target: { bot_name: "助理", bot_open_id: "ou_1", chat_id: "oc_1" },
          checked_at: Date.now(),
        };
      },
      async sendMessage() { throw new Error("unused"); },
      async listMessages() { return []; },
      async testConnection() { throw new Error("unused"); },
    },
  });
  t.after(() => workbuddyAccess.dispose());

  const notificationCredentials = createNotificationCredentialService({
    file: join(dataDir, "notification-client.json"),
    endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications",
  });
  const channelCredentials = createChannelCredentialService({ dataDir });
  const okCodexRunner = async () => ({ code: 0, stdout: "codex-cli 0.99.0\n", stderr: "", timedOut: false });
  const noopRunner = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false });

  const setup = createSetupService({
    run: noopRunner,
    codexRunner: okCodexRunner,
    agyRunner: noopRunner,
    hermesRunner: noopRunner,
    grokRunner: noopRunner,
    channel: { registrations: () => [], probe: async () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials,
    notificationCredentials,
    workbuddyAccess,
    homeDir,
    env: {},
    platform: "darwin",
    stateFile: join(dataDir, "setup-state.json"),
  });

  const beforeCheck = await setup.check("workbuddy", ["codex-notify", "grok-notify"]);
  assert.equal(beforeCheck.agent, "workbuddy");
  assert.equal(beforeCheck.overall, "needs_action");
  assert.equal(beforeCheck.workbuddy_skills_dir, join(homeDir, ".workbuddy", "skills"));
  assert.equal(beforeCheck.items.find((i) => i.key === "skill")?.status, "missing");
  assert.equal(beforeCheck.items.find((i) => i.key === "create-agent-notify")?.status, "missing");
  assert.equal(beforeCheck.items.find((i) => i.key === "codex-notify")?.status, "missing");
  assert.equal(beforeCheck.items.find((i) => i.key === "grok-notify")?.status, "missing");

  // 双向安装：Codex 侧装 workbuddy-notify，WorkBuddy 侧装 codex-notify / grok-notify / doubao-notify + 必装 dsh-notify & create-agent-notify
  const codexInstalled = await setup.install("codex", ["workbuddy-notify"]);
  assert.equal(codexInstalled.overall, "changed");
  const wbInstalled = await setup.install("workbuddy", [
    "codex-notify",
    "grok-notify",
    "doubao-notify",
    "workbuddy-notify",
  ]);
  assert.equal(wbInstalled.overall, "changed");

  const wbSkillsDir = join(homeDir, ".workbuddy", "skills");
  assert.equal(existsSync(join(homeDir, ".codex", "skills", "workbuddy-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(wbSkillsDir, "dsh-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(wbSkillsDir, "dsh-notify", "send.mjs")), true);
  assert.equal(existsSync(join(wbSkillsDir, "create-agent-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(wbSkillsDir, "codex-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(wbSkillsDir, "codex-notify", "send.mjs")), true);
  assert.equal(existsSync(join(wbSkillsDir, "codex-notify", "start.mjs")), true);
  assert.equal(existsSync(join(wbSkillsDir, "grok-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(wbSkillsDir, "doubao-notify", "SKILL.md")), true);
  // 不会把 workbuddy-notify 误装进 WorkBuddy 自身目录
  assert.equal(existsSync(join(wbSkillsDir, "workbuddy-notify", "SKILL.md")), false);
  // 验证 manifest 与 SKILL.md 真实内容
  const codexManifest = JSON.parse(
    readFileSync(join(wbSkillsDir, "codex-notify", ".agent-relay-skill.json"), "utf8"),
  );
  assert.equal(codexManifest.format, 2);
  assert.ok(codexManifest.files["SKILL.md"]);

  // 幂等检测：再次 check 与 install 均为 ok / skipped
  const afterCheck = await setup.check("workbuddy", ["codex-notify", "grok-notify", "doubao-notify"]);
  assert.equal(afterCheck.overall, "ok");
  assert.ok(afterCheck.items.every((i) => i.status === "ok"));
  const idempotentInstall = await setup.install("workbuddy", ["codex-notify", "grok-notify", "doubao-notify"]);
  assert.equal(idempotentInstall.overall, "ok");
  assert.ok(idempotentInstall.items.every((i) => i.action === "skipped"));

  // overview 正确汇总双向状态
  const overview = await setup.overview({ refresh: true });
  assert.equal(overview.workbuddy?.skills_dir, wbSkillsDir);
  assert.equal(overview.workbuddy?.core_skills_installed, true);
  assert.deepEqual(overview.workbuddy?.installed_on, ["codex"]);
  assert.ok(overview.workbuddy?.installed_skills?.includes("codex-notify"));
  assert.ok(overview.workbuddy?.installed_skills?.includes("grok-notify"));
  assert.ok(overview.workbuddy?.installed_skills?.includes("doubao-notify"));

  // 3) 验证 WorkBuddy 作为来源调用 codex-notify resolveSource 与 dsh-notify sendNotification
  const wbSource = resolveSource(
    { source_agent: "workbuddy", source_session_id: WORKBUDDY_LOCAL_SESSION_ID },
    {},
  );
  assert.deepEqual(wbSource, { agent: "workbuddy", session_id: "local-assistant" });

  // 用本地临时 push server 验证 dsh-notify 接受 agent=workbuddy（省略 external_session_id 时默认 local-assistant）
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const pushPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(() => resolve()));
  const pushCreds = createNotificationCredentialService({
    file: join(dataDir, "wb-dsh-notify.json"),
    endpoint: `http://127.0.0.1:${pushPort}/api/agent-relay/notifications`,
  });
  pushCreds.ensure();
  let receivedPayload = null;
  const miniServer = createPushServer({
    host: "127.0.0.1",
    port: pushPort,
    handler: async (req) => {
      receivedPayload = await req.json();
      return Response.json(
        { accepted: true, dsh_session_id: "dsh-wb-1", delivery_status: "pending" },
        { status: 202 },
      );
    },
  });
  await miniServer.start();
  t.after(() => miniServer.stop().catch(() => {}));

  const notifyRes = await sendNotification(
    { agent: "workbuddy", request_id: "wb-to-dsh-1", summary: "WorkBuddy 本地任务已完成" },
    { env: { DSH_AGENT_RELAY_CONFIG: join(dataDir, "wb-dsh-notify.json") } },
  );
  assert.equal(notifyRes.accepted, true);
  assert.equal(receivedPayload.agent, "workbuddy");
  assert.equal(receivedPayload.external_session_id, "local-assistant");
});
