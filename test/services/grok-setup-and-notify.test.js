import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createRelayService } from "../../lib/services/relay.js";
import { parseAgent } from "../../lib/services/relay/validators.js";
import { createSetupService, aliasesRuleText } from "../../lib/services/setup.js";
import {
  createAgentAliasStore,
  defaultAgentAliasConfig,
  findAgentAliasConflicts,
} from "../../lib/services/agent-aliases.js";
import { sendNotification } from "../../skills/dsh-notify/send.mjs";
import {
  isValidSessionId,
  resolveSource,
  sendMessage,
} from "../../skills/grok-notify/send.mjs";
import {
  buildViewGuidance,
  inspectJob,
  prepareJob,
  runJob,
} from "../../skills/grok-notify/start.mjs";

const skillsRoot = fileURLToPath(new URL("../../skills", import.meta.url));
const SESSION_GROK_1 = "01a2b857-7daa-7c32-a8e5-0de94310fd28";
const SESSION_GROK_2 = "01a22b72-bfa3-7c13-9600-ea90e9de3f69";

function makeFakeCreds(file) {
  let token = "G".repeat(43);
  return {
    status: () =>
      existsSync(file) ? { configured: true, file } : { configured: false, file },
    ensure: () => {
      writeFileSync(
        file,
        JSON.stringify({
          endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications",
          token,
        }),
      );
      return { created: true, file };
    },
    reset: () => ({ token }),
    verify: (t) => t === token,
  };
}

test("前置安装服务：校验 grok --version 与 auth.json，安装 Skill 到 ~/.grok/skills/，未登录给清晰提示", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-setup-"));
  t.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const homeDir = join(dir, "home");
  const grokHome = join(homeDir, ".grok");
  mkdirSync(grokHome, { recursive: true });
  const credFile = join(dir, "notification-client.json");
  const creds = makeFakeCreds(credFile);

  const makeSetup = (envExtra = {}) =>
    createSetupService({
      homeDir,
      env: { GROK_HOME: grokHome, ...envExtra },
      skillsDir: skillsRoot,
      run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
      codexRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
      grokRunner: async (args) => {
        assert.deepEqual(args, ["--version"]);
        return {
          code: 0,
          stdout: "grok 1.0.97 (945b2101f8a1)\n",
          stderr: "",
          timedOut: false,
        };
      },
      channel: { registrations: () => [], probe: async () => ({ status: "idle" }) },
      listAgents: async () => [],
      channelCredentials: creds,
      notificationCredentials: creds,
      pushServerStatus: () => ({
        listening: true,
        host: "127.0.0.1",
        port: 37421,
        error: null,
      }),
      supportedNotifyAgents: () => [
        "claude",
        "codex",
        "agy",
        "hermes",
        "grok",
        "doubao",
      ],
    });

  // 1. 缺少 auth.json 时，grok_auth 标为 missing 并给 grok login 提示，但不阻止安装 Skill。
  const setupNoAuth = makeSetup();
  const checkNoAuth = await setupNoAuth.check("grok", [
    "claude-notify",
    "grok-notify",
  ]);
  assert.equal(checkNoAuth.agent, "grok");
  assert.equal(checkNoAuth.version, "1.0.97");
  assert.equal(checkNoAuth.overall, "needs_action");
  assert.equal(
    checkNoAuth.items.find((i) => i.key === "grok_auth")?.status,
    "missing",
  );
  assert.ok(
    checkNoAuth.optional_skills?.some(
      (s) => s.name === "grok-notify" && s.available === true,
    ),
  );
  assert.ok(checkNoAuth.next_steps.some((s) => s.includes("grok login")));

  const installedNoAuth = await setupNoAuth.install("grok", [
    "claude-notify",
    "grok-notify",
  ]);
  assert.equal(installedNoAuth.overall, "needs_action");
  assert.equal(existsSync(join(grokHome, "skills", "dsh-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(grokHome, "skills", "dsh-notify", "send.mjs")), true);
  assert.equal(
    existsSync(join(grokHome, "skills", "create-agent-notify", "SKILL.md")),
    true,
  );
  assert.equal(
    existsSync(join(grokHome, "skills", "claude-notify", "send.mjs")),
    true,
  );
  assert.equal(
    existsSync(join(grokHome, "skills", "grok-notify", "start.mjs")),
    true,
  );
  await assert.rejects(() => setupNoAuth.requireReady("grok"), /grok login/);

  // 2. 写入真实多 issuer 结构的 auth.json 后，检查全部 ok 且 requireReady 放行。
  writeFileSync(
    join(grokHome, "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
        key: "session-token-placeholder",
        refresh_token: "refresh-placeholder",
        expires_at: "2026-12-01T00:00:00Z",
      },
    }),
  );
  const checkWithAuth = await setupNoAuth.check("grok", [
    "claude-notify",
    "grok-notify",
  ]);
  assert.equal(checkWithAuth.overall, "ok");
  assert.equal(
    checkWithAuth.items.find((i) => i.key === "grok_auth")?.status,
    "ok",
  );
  assert.deepEqual(checkWithAuth.next_steps, []);
  await assert.doesNotReject(() => setupNoAuth.requireReady("grok"));

  // 3. 过期且无 refresh_token 的 auth.json 提示重新登录；XAI_API_KEY 环境变量可直接放行。
  writeFileSync(
    join(grokHome, "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::expired": {
        key: "old-token",
        expires_at: "2020-01-01T00:00:00Z",
      },
    }),
  );
  const checkExpired = await setupNoAuth.check("grok");
  assert.equal(
    checkExpired.items.find((i) => i.key === "grok_auth")?.status,
    "outdated",
  );
  const setupApiKey = makeSetup({ XAI_API_KEY: "xai-test-key" });
  const checkApiKey = await setupApiKey.check("grok");
  assert.equal(
    checkApiKey.items.find((i) => i.key === "grok_auth")?.status,
    "ok",
  );
});

test("Grok 别名与规则同步：全部默认别名无冲突解析为 grok", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-alias-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const defaults = defaultAgentAliasConfig();
  assert.deepEqual(findAgentAliasConflicts(defaults), []);
  const store = createAgentAliasStore(join(dir, "agent-aliases.json"));
  for (const alias of [
    "Grok",
    "grok",
    "Grok CLI",
    "Grok Build",
    "xAI",
    "格罗克",
    "老马",
    "马斯克",
  ]) {
    assert.equal(store.resolve(alias), "grok", `别名「${alias}」应解析为 grok`);
  }
  // 确认与 Hermes 的小马/马哥不冲突。
  assert.equal(store.resolve("小马"), "hermes");
  assert.equal(store.resolve("马哥"), "hermes");
  assert.match(aliasesRuleText(defaults), /Grok.*grok-notify.*格罗克/);
});

test("grok-notify：来源识别、无头新建（stdin + JSON 输出 + 权限/未登录分类）与幂等去重", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-notify-"));
  t.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const dshHome = join(dir, "dsh-home");
  const cwd = join(dir, "project");
  mkdirSync(cwd, { recursive: true });

  assert.equal(isValidSessionId("grok", SESSION_GROK_1), true);
  assert.equal(isValidSessionId("grok", "custom_grok_01"), true);
  assert.equal(isValidSessionId("grok", "../bad"), false);

  const src = resolveSource({}, { GROK_SESSION_ID: SESSION_GROK_1 });
  assert.deepEqual(src, { agent: "grok", session_id: SESSION_GROK_1 });
  assert.throws(
    () =>
      resolveSource(
        {},
        {
          GROK_SESSION_ID: SESSION_GROK_1,
          CLAUDE_CODE_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      ),
    /冲突/,
  );

  const view = buildViewGuidance({
    agent: "grok",
    cwd,
    sessionId: SESSION_GROK_2,
    visibility: "cli",
    platform: "darwin",
  });
  assert.match(view.view_hint, /无头模式/);
  assert.match(view.cli_command ?? "", new RegExp(`grok -r ${SESSION_GROK_2}`));

  const fakeGrok = join(dir, "fake-grok.mjs");
  const captureFile = join(dir, "captured.json");
  writeFileSync(
    fakeGrok,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
const mode = process.env.FAKE_GROK_MODE || 'ok';
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  grokSessionEnv: process.env.GROK_SESSION_ID ?? null,
  claudeSessionEnv: process.env.CLAUDE_CODE_SESSION_ID ?? null,
  input,
}));
if (mode === 'permission') {
  process.stdout.write(JSON.stringify({
    text: '',
    stopReason: 'PermissionDenied',
    sessionId: ${JSON.stringify(SESSION_GROK_2)},
    error: 'Tool execution denied by permission policy',
  }) + '\\n');
  process.exit(0);
}
if (mode === 'unauth') {
  process.stderr.write('Error: Not logged in. Run grok login.\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  text: 'Grok 后台分析完成：全部测试通过。',
  stopReason: 'EndTurn',
  sessionId: ${JSON.stringify(SESSION_GROK_2)},
  requestId: 'req-grok-xyz',
}) + '\\n');
`,
  );
  chmodSync(fakeGrok, 0o755);

  const prepared = await prepareJob(
    {
      request_id: "req-grok-1",
      cwd,
      content: "帮我检查构建脚本",
      reply_agent: "grok",
      reply_session_id: SESSION_GROK_1,
    },
    {
      env: {
        DSH_HOME: dshHome,
        GROK_SESSION_ID: SESSION_GROK_1,
      },
    },
  );
  assert.equal(prepared.duplicate, false);
  assert.equal(prepared.agent, "grok");
  assert.ok(prepared.session_id);

  await runJob(prepared.directory, {
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_GROK_BIN: fakeGrok,
      GROK_SESSION_ID: SESSION_GROK_1,
      CLAUDE_CODE_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  });

  const inspected = await inspectJob("req-grok-1", { env: { DSH_HOME: dshHome } });
  assert.equal(inspected.status, "completed");
  assert.equal(inspected.session_id, SESSION_GROK_2);
  assert.equal(inspected.result, "Grok 后台分析完成：全部测试通过。");
  assert.ok(inspected.result_file && existsSync(inspected.result_file));

  const captured = JSON.parse(readFileSync(captureFile, "utf8"));
  assert.deepEqual(captured.argv, [
    "-s",
    prepared.session_id,
    "--cwd",
    prepared.cwd,
    "--output-format",
    "json",
    "-p",
  ]);
  assert.equal(captured.argv.includes("--always-approve"), false);
  assert.equal(captured.grokSessionEnv, null);
  assert.equal(captured.claudeSessionEnv, null);
  assert.match(captured.input, /帮我检查构建脚本/);
  assert.match(captured.input, /"agent":"grok"/);

  // 同 request_id 幂等返回原记录，不重复创建。
  const dup = await prepareJob(
    {
      request_id: "req-grok-1",
      cwd,
      content: "帮我检查构建脚本",
      reply_agent: "grok",
      reply_session_id: SESSION_GROK_1,
    },
    { env: { DSH_HOME: dshHome, GROK_SESSION_ID: SESSION_GROK_1 } },
  );
  assert.equal(dup.duplicate, true);
  assert.equal(dup.session_id, SESSION_GROK_2);

  // 权限被拒 -> needs_attention。
  const permJob = await prepareJob(
    { request_id: "req-grok-perm", cwd, content: "需要审批的操作" },
    { env: { DSH_HOME: dshHome } },
  );
  await runJob(permJob.directory, {
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_GROK_BIN: fakeGrok,
      FAKE_GROK_MODE: "permission",
    },
  });
  const permState = await inspectJob("req-grok-perm", {
    env: { DSH_HOME: dshHome },
  });
  assert.equal(permState.status, "needs_attention");
  assert.match(permState.error ?? "", /权限.*拒绝|--always-approve/);

  // 未登录 -> failed 且提示 grok login。
  const unauthJob = await prepareJob(
    { request_id: "req-grok-unauth", cwd, content: "未登录测试" },
    { env: { DSH_HOME: dshHome } },
  );
  await runJob(unauthJob.directory, {
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_GROK_BIN: fakeGrok,
      FAKE_GROK_MODE: "unauth",
    },
  });
  const unauthState = await inspectJob("req-grok-unauth", {
    env: { DSH_HOME: dshHome },
  });
  assert.equal(unauthState.status, "failed");
  assert.match(unauthState.error ?? "", /grok login/);
});

test("grok-notify 与 dsh-notify：HTTP 端到端支持查找、发送、进度查询与主动通知", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-http-"));
  const requests = [];
  const token = "X".repeat(43);
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ path: req.url, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/agent-relay/sessions/resolve") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            agent: "grok",
            status: "unique",
            candidates: [
              {
                id: SESSION_GROK_1,
                title: "线上排查",
                cwd: "/tmp/proj",
                last_activity_at: 1798423917000,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/agent-relay/messages") {
        res.statusCode = 202;
        res.end(
          JSON.stringify({
            accepted: true,
            duplicate: false,
            message_id: "msg-grok-1",
            status: "sent",
            external_ref: "grok:12",
          }),
        );
        return;
      }
      if (req.url === "/api/agent-relay/messages/progress") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            agent: "grok",
            external_session_id: SESSION_GROK_1,
            message_id: "msg-grok-1",
            delivery_status: "sent",
            observed_at: Date.now(),
            progress: {
              status: "completed",
              turn_id: "grok:15",
              reply: "排查完毕，根因已定位。",
              truncated: false,
              note: "已在 Grok 会话记录中关联到原消息对应回复",
            },
          }),
        );
        return;
      }
      if (req.url === "/api/agent-relay/notifications") {
        res.statusCode = 202;
        res.end(
          JSON.stringify({
            accepted: true,
            duplicate: false,
            subscription_id: "sub-grok-1",
            dsh_session_id: "dsh-1",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((resolve_) => server.listen(0, "127.0.0.1", resolve_));
  t.after(async () => {
    await new Promise((resolve_) => server.close(resolve_));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const port = server.address().port;
  const configFile = join(dir, "notification-client.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      endpoint: `http://127.0.0.1:${port}/api/agent-relay/notifications`,
      token,
    }),
  );

  const env = {
    DSH_AGENT_RELAY_CONFIG: configFile,
    GROK_SESSION_ID: SESSION_GROK_2,
  };

  const resolved = await sendMessage(
    { resolve: true, session_name: "线上排查" },
    { env },
  );
  assert.equal(resolved.status, "unique");
  assert.equal(resolved.candidates[0].id, SESSION_GROK_1);

  const sent = await sendMessage(
    {
      external_session_id: SESSION_GROK_1,
      request_id: "req-g-http-1",
      content: "请查一下接口超时原因",
    },
    { env },
  );
  assert.equal(sent.status, "sent");
  assert.deepEqual(sent.source, { agent: "grok", session_id: SESSION_GROK_2 });

  const prog = await sendMessage(
    { progress: true, request_id: "req-g-http-1" },
    { env },
  );
  assert.equal(prog.progress.status, "completed");
  assert.equal(prog.progress.reply, "排查完毕，根因已定位。");

  // 禁止向当前正在运行的同一会话自发。
  await assert.rejects(
    sendMessage(
      {
        external_session_id: SESSION_GROK_2,
        request_id: "req-g-self",
        content: "自发拦截",
      },
      { env },
    ),
    /不能向当前正在运行的同一会话发送消息/,
  );

  // dsh-notify 省略 external_session_id 时自动读取 GROK_SESSION_ID。
  const notified = await sendNotification(
    {
      agent: "grok",
      request_id: "req-dsh-grok-1",
      summary: "Grok 排查已完成",
    },
    { env },
  );
  assert.equal(notified.accepted, true);
  assert.equal(requests.at(-1).body.agent, "grok");
  assert.equal(requests.at(-1).body.external_session_id, SESSION_GROK_2);
});

test("Relay 服务端 setup_check / setup_install / setup_overview 完整放行 grok 且重复安装幂等", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-grok-rpc-setup-"));
  t.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const homeDir = join(dir, "home");
  const grokHome = join(homeDir, ".grok");
  mkdirSync(grokHome, { recursive: true });
  const credFile = join(dir, "notification-client.json");
  const creds = makeFakeCreds(credFile);

  const fakeAdapter = (agent) => ({
    agent,
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: true,
      createSession: agent === "grok",
    }),
    listSessions: async () => [],
    snapshot: async () => ({ status: "idle", cursor: null }),
    sendMessage: async () => ({ status: "sent" }),
  });
  const adapters = createAdapterRegistry([
    fakeAdapter("claude"),
    fakeAdapter("codex"),
    fakeAdapter("agy"),
    fakeAdapter("hermes"),
    fakeAdapter("grok"),
    fakeAdapter("doubao"),
  ]);

  // 确认默认与带 registry 的 parseAgent 错误文案均包含 grok，不会出现漏掉 grok 的白名单提示。
  assert.throws(() => parseAgent("unknown-agent", undefined, adapters), /grok/);
  assert.throws(() => parseAgent("unknown-agent"), /grok/);
  assert.equal(parseAgent("grok", undefined, adapters), "grok");
  assert.equal(parseAgent("格罗克", undefined, adapters), "grok");

  const setup = createSetupService({
    homeDir,
    env: { GROK_HOME: grokHome },
    skillsDir: skillsRoot,
    run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    codexRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    agyRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    hermesRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    grokRunner: async () => ({
      code: 0,
      stdout: "grok 1.0.97\n",
      stderr: "",
      timedOut: false,
    }),
    channel: { registrations: () => [], probe: async () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials: creds,
    notificationCredentials: creds,
    pushServerStatus: () => ({
      listening: true,
      host: "127.0.0.1",
      port: 37421,
      error: null,
    }),
    supportedNotifyAgents: () =>
      adapters.list().filter((item) => item.capabilities.sendMessage).map((item) => item.agent),
  });

  const relay = createRelayService({
    adapters,
    setup,
    store: {},
    subscriptions: {},
    checks: {},
    notifications: {},
    createDshSession: async () => ({ id: "dsh-1", title: "D" }),
    listDshSessions: async () => [],
    hasDshSession: async () => true,
  });

  // 1. 未登录时 setup_check / setup_install 放行 grok 并安装 Skill，返回登录提示。
  const checked = await relay.call("setup_check", {
    agent: "grok",
    optional_skills: ["grok-notify"],
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.value.agent, "grok");
  assert.equal(checked.value.overall, "needs_action");
  assert.equal(checked.value.items.find((i) => i.key === "grok_auth")?.status, "missing");

  const firstInstall = await relay.call("setup_install", {
    agent: "grok",
    optional_skills: ["grok-notify"],
  });
  assert.equal(firstInstall.ok, true);
  assert.equal(firstInstall.value.overall, "needs_action");
  assert.equal(firstInstall.value.items.find((i) => i.key === "skill")?.action, "installed");
  assert.equal(firstInstall.value.items.find((i) => i.key === "create-agent-notify")?.action, "installed");
  assert.equal(firstInstall.value.items.find((i) => i.key === "grok-notify")?.action, "installed");
  assert.equal(firstInstall.value.items.find((i) => i.key === "grok_auth")?.action, "none");

  // 2. 未登录状态下重复安装保持幂等，已安装 Skill 均 skipped 且不产生备份。
  const repeatNoAuth = await relay.call("setup_install", {
    agent: "grok",
    optional_skills: ["grok-notify"],
  });
  assert.equal(repeatNoAuth.ok, true);
  assert.equal(repeatNoAuth.value.overall, "needs_action");
  for (const key of ["notification", "skill", "create-agent-notify", "grok-notify"]) {
    const item = repeatNoAuth.value.items.find((i) => i.key === key);
    assert.equal(item?.status, "ok");
    assert.equal(item?.action, "skipped");
    assert.equal(item?.backup, undefined);
  }
  const skillDirFiles = readdirSync(join(grokHome, "skills", "grok-notify"));
  assert.equal(skillDirFiles.some((f) => f.endsWith(".bak")), false);

  // 3. overview 中包含 grok 且 detected 为 true。
  const overview = await relay.call("setup_overview", { refresh: true });
  assert.equal(overview.ok, true);
  const grokRow = overview.value.agents.find((a) => a.agent === "grok");
  assert.ok(grokRow);
  assert.equal(grokRow.configured, true);
  assert.equal(grokRow.detected, true);
  assert.equal(overview.value.detected_agents?.grok?.installed, true);

  // 4. 补齐登录凭证后重复执行 setup_install 返回 ok 且零改动。
  writeFileSync(
    join(grokHome, "auth.json"),
    JSON.stringify({ "https://auth.x.ai::u1": { key: "tok", refresh_token: "rt" } }),
  );
  const repeatLoggedIn = await relay.call("setup_install", {
    agent: "grok",
    optional_skills: ["grok-notify"],
  });
  assert.equal(repeatLoggedIn.ok, true);
  assert.equal(repeatLoggedIn.value.overall, "ok");
  assert.ok(repeatLoggedIn.value.items.every((i) => i.status === "ok" && i.action === "skipped"));
});
