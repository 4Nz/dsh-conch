import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import {
  createDoubaoAdapter,
  createDoubaoModeStore,
} from "../../lib/adapters/doubao/index.js";
import { createRelayService } from "../../lib/services/relay.js";
import { createMessageRoutes } from "../../lib/services/message-http.js";
import { createPushServer } from "../../lib/services/push.js";
import { createSetupService } from "../../lib/services/setup/index.js";
import { createTeamRelayBootstrap } from "../../lib/services/team-relay/bootstrap.js";
import { startDoubaoSession } from "../../skills/doubao-notify/start.mjs";
import { sendMessage as sendDoubaoMessage } from "../../skills/doubao-notify/send.mjs";

const TOKEN = "B".repeat(43);

test("前置安装：豆包 CLI 模式区分未安装、未扫码登录、已登录，并支持安装技能到 ~/.agents/skills", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-setup-doubao-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const modeStore = createDoubaoModeStore(join(home, "doubao-mode.json"));
  let cliState = "not_installed";
  let launchedLogin = 0;

  const setup = createSetupService({
    homeDir: home,
    env: { HOME: home },
    run: async () => ({ code: 0, stdout: "1.0.0", stderr: "", timedOut: false }),
    codexRunner: async () => ({ code: 0, stdout: "codex-cli 0.1.0", stderr: "", timedOut: false }),
    agyRunner: async () => ({ code: 127, stdout: "", stderr: "", timedOut: false }),
    hermesRunner: async () => ({ code: 127, stdout: "", stderr: "", timedOut: false }),
    doubaoModeStore: modeStore,
    doubaoCliRunner: async (args) => {
      if (cliState === "not_installed") {
        return { code: 127, stdout: "", stderr: "command not found: doubao", timedOut: false };
      }
      if (args[0] === "--version") {
        return { code: 0, stdout: "doubao 2.42.1\n", stderr: "", timedOut: false };
      }
      if (args[0] === "auth" && args[1] === "status") {
        if (cliState === "signed_out") {
          return {
            code: 1,
            stdout: "尚未登录，请运行 doubao login\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (cliState === "expired") {
          return {
            code: 1,
            stdout: "登录已失效，请运行 doubao login 重新登录\n",
            stderr: "",
            timedOut: false,
          };
        }
        return {
          code: 0,
          stdout: "登录成功，账号已通过验证\n用户 ID：2390787058045556\n设备 ID：1668383531864904\n",
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    launchDoubaoCliLogin: async () => {
      launchedLogin++;
      return { launched: true, command: "doubao login", message: "已在终端启动 doubao login" };
    },
    channel: { registrations: () => [], probe: () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials: { reset: () => "x".repeat(43), verify: () => true },
    notificationCredentials: {
      ensure: () => ({
        created: false,
        file: join(home, "notification-client.json"),
        endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications",
      }),
      status: () => ({
        configured: true,
        file: join(home, "notification-client.json"),
        endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications",
      }),
    },
    pushServerStatus: () => ({ listening: true, host: "127.0.0.1", port: 37421, error: null }),
    doubaoStatus: () => ({ state: "saved", message: "已保存豆包登录凭证，尚未验证连接" }),
  });

  // 默认 web 模式：overview 展示 web，且拒绝 setup.check("doubao")。
  assert.equal(setup.doubaoMode().mode, "web");
  assert.equal(setup.doubaoCliInstallStatus().stage, "idle");
  assert.throws(() => setup.startDoubaoCliInstall(), /切换到本地 CLI/);
  const webOverview = await setup.overview({ refresh: true });
  assert.equal(webOverview.doubao?.mode, "web");
  assert.equal(webOverview.doubao?.configured, true);
  await assert.rejects(() => setup.check("doubao"), /云端网页模式/);

  // 切换为 cli 模式。
  const switched = setup.setDoubaoMode({ mode: "cli", cli_model: "豆包 2.2 Turbo" });
  assert.equal(switched.mode, "cli");
  assert.equal(switched.cli_model, "豆包 2.2 Turbo");

  // 1) CLI 未安装
  const notInstalled = await setup.check("doubao");
  assert.equal(notInstalled.doubao_cli?.installed, false);
  assert.equal(notInstalled.doubao_cli?.state, "not_installed");
  assert.equal(notInstalled.overall, "unavailable");
  assert.match(notInstalled.items.find((i) => i.key === "doubao_cli").message, /npm i -g @bytedance\/doubao-cli/);

  // 2) CLI 已安装但未扫码登录
  cliState = "signed_out";
  const signedOut = await setup.check("doubao");
  assert.equal(signedOut.doubao_cli?.installed, true);
  assert.equal(signedOut.doubao_cli?.version, "2.42.1");
  assert.equal(signedOut.doubao_cli?.state, "signed_out");
  assert.equal(signedOut.items.find((i) => i.key === "doubao_cli_auth").status, "missing");
  assert.ok(signedOut.next_steps.some((step) => step.includes("扫码登录") && step.includes("doubao login")));

  // 触发打开扫码登录
  const loginRes = await setup.launchDoubaoCliLogin();
  assert.equal(loginRes.launched, true);
  assert.equal(launchedLogin, 1);

  // 3) CLI 已过期
  cliState = "expired";
  const expiredOverview = await setup.overview({ refresh: true });
  assert.equal(expiredOverview.doubao?.mode, "cli");
  assert.equal(expiredOverview.doubao?.cli?.state, "expired");
  assert.equal(expiredOverview.needs_attention, true);

  // 4) CLI 已扫码登录 + 安装技能到 ~/.agents/skills/
  cliState = "connected";
  const installed = await setup.install("doubao", ["claude-notify"]);
  assert.equal(installed.doubao_cli?.state, "connected");
  assert.equal(installed.doubao_cli?.user_id, "2390787058045556");
  assert.equal(installed.overall, "changed");
  assert.equal(existsSync(join(home, ".agents", "skills", "dsh-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(home, ".agents", "skills", "create-agent-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(home, ".agents", "skills", "claude-notify", "SKILL.md")), true);

  // 其他 Agent 勾选 doubao-notify 时应自动读取 CLI 登录态。
  const codexCheck = await setup.check("codex", ["doubao-notify"]);
  assert.equal(codexCheck.doubao_auth?.state, "connected");
  assert.equal(codexCheck.items.find((i) => i.key === "doubao_auth")?.status, "ok");
});

test("doubao-notify 双模式分流：cli 模式支持 --cwd/--model/--effort/--progress，web 模式保持原契约", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-doubao-dual-http-"));
  const store = openRelayStore({ dataDir: dir });
  const modeFile = join(dir, "doubao-mode.json");
  const modeStore = createDoubaoModeStore(modeFile);
  const cliCalls = [];

  const doubaoAdapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    modeStore,
    transport: {
      async chat(input) {
        input.onAck?.({ conversation_id: "38459609482613250", section_id: "s1", question_id: "q1" });
        return { output: "网页模式答复", external_ref: "38459609482613250" };
      },
    },
    cliRunner: async (args, opts) => {
      cliCalls.push({ args, opts });
      if (args[0] === "--version") return { code: 0, stdout: "doubao 2.42.1\n", stderr: "", timedOut: false };
      if (args[0] === "auth" && args[1] === "status") {
        return { code: 0, stdout: "登录成功，账号已通过验证\n用户 ID：123\n", stderr: "", timedOut: false };
      }
      if (args[0] === "--export") {
        return {
          code: 0,
          stdout: JSON.stringify([{ query: "CLI首问", response: "CLI首答" }]),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "--list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: {
              type: "session_list",
              count: 1,
              sessions: [{ session_id: "38462270316469506", title: "CLI测试", updated_at: "2026-12-28T12:00:00+08:00", cwd: dir }],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "rename") return { code: 0, stdout: "", stderr: "", timedOut: false };
      return {
        code: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "38462270316469506",
          message_id: args.includes("--resume") ? "m-cli-2" : "m-cli-1",
          result: { type: "text", content: args.includes("--resume") ? "CLI追问答复" : "CLI首答" },
        }),
        stderr: "",
        timedOut: false,
      };
    },
  });

  const adapters = createAdapterRegistry([doubaoAdapter]);
  const relay = createRelayService({
    store,
    adapters,
    doubaoMode: () => modeStore.mode(),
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
  const env = { DSH_AGENT_RELAY_CONFIG: configFile };

  t.after(async () => {
    await doubaoAdapter.dispose?.();
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. web 模式：拒绝 --cwd / --model，接受普通创建。
  await assert.rejects(
    startDoubaoSession({ request_id: "w-bad-1", content: "hi", cwd: dir }, { env }),
    /--cwd/,
  );
  const webRes = await startDoubaoSession(
    { request_id: "w-ok-1", content: "网页提问", deep_think: true },
    { env },
  );
  assert.equal(webRes.ok, true);
  assert.equal(webRes.mode, "web");

  // 2. 切换为 cli 模式：必填 --cwd、支持 --model/--effort、拒绝 --deep-think。
  modeStore.write({ mode: "cli" });
  await assert.rejects(
    startDoubaoSession({ request_id: "c-no-cwd", content: "hi" }, { env }),
    /--cwd/,
  );
  await assert.rejects(
    startDoubaoSession({ request_id: "c-deep", content: "hi", cwd: dir, deep_think: true }, { env }),
    /--deep-think/,
  );

  const cliStart = await startDoubaoSession(
    {
      request_id: "c-ok-1",
      cwd: dir,
      title: "CLI测试",
      model: "DeepSeek V4 Pro",
      effort: "medium",
      content: "CLI首问",
    },
    { env },
  );
  assert.equal(cliStart.ok, true);
  assert.equal(cliStart.mode, "cli");
  assert.equal(cliStart.session_id, "38462270316469506");
  assert.equal(cliStart.cli_resume_command, "doubao --resume 38462270316469506");

  const cliStatus = await startDoubaoSession({ status: true, request_id: "c-ok-1" }, { env });
  assert.equal(cliStatus.status, "completed");
  assert.equal(cliStatus.reply, "CLI首答");

  const cliTurn2 = await sendDoubaoMessage(
    {
      external_session_id: "38462270316469506",
      request_id: "c-ok-2",
      cwd: dir,
      model: "豆包 2.2 Turbo",
      effort: "high",
      content: "继续分析",
    },
    { env },
  );
  assert.equal(cliTurn2.status, "sent");

  const cliProg2 = await sendDoubaoMessage(
    { progress: true, request_id: "c-ok-2", wait: 2 },
    { env, pollIntervalMs: 50 },
  );
  assert.equal(cliProg2.progress.status, "completed");
  assert.equal(cliProg2.progress.reply, "CLI追问答复");

  const resumeCall = cliCalls.find((c) => c.args.includes("--resume"));
  assert.ok(resumeCall);
  assert.ok(resumeCall.args.includes("豆包 2.2 Turbo"));
  assert.ok(resumeCall.args.includes("high"));
});

test("TeamRelay 按豆包激活模式自动路由至 Web Provider 或本地 CLI 执行器", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-team-doubao-cli-"));
  const store = openRelayStore({ dataDir: dir });
  const modeStore = createDoubaoModeStore(join(dir, "doubao-mode.json"));
  const cliInvocations = [];

  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const bootstrap = createTeamRelayBootstrap({
    dataDir: dir,
    store: store.teamRelay,
    adapters: {
      list: () => [
        { agent: "claude", capabilities: { listSessions: true, snapshot: true, sendMessage: true, runPrompt: true } },
        { agent: "codex", capabilities: { listSessions: true, snapshot: true, sendMessage: true, runPrompt: false } },
      ],
    },
    codex: {
      createSession: async () => ({ id: "c1", title: null, cwd: dir, last_activity_at: null, runtime: "idle", held: false }),
      sendMessage: async () => ({ status: "sent", external_ref: null }),
      snapshot: async () => ({ closed: false, title: null, cwd: dir, cursor: null, last_activity_at: null, runtime: "idle", held: false }),
    },
    claudeRunner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    doubaoModeStore: modeStore,
    doubaoCliRunner: async (args, opts) => {
      cliInvocations.push({ args, opts });
      if (args[0] === "--version") return { code: 0, stdout: "doubao 2.42.1\n", stderr: "", timedOut: false };
      if (args[0] === "auth" && args[1] === "status") {
        return { code: 0, stdout: "登录成功，账号已通过验证\n用户 ID：5566\n", stderr: "", timedOut: false };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "38462270316469506",
          result: { type: "text", content: "TeamRelay CLI 调研结果" },
        }),
        stderr: "",
        timedOut: false,
      };
    },
  });
  t.after(() => bootstrap.stop());

  // 切换为 cli 模式：inspectAgents 探测 CLI 状态，不初始化 Web 目录。
  modeStore.write({ mode: "cli", cli_model: "Qwen 4 Max" });
  const agents = await bootstrap.teamRelay.inspectAgents();
  const doubaoAgent = agents.find((a) => a.id === "doubao");
  assert.equal(doubaoAgent?.status, "connected");
  assert.match(doubaoAgent?.label ?? "", /CLI/);
  assert.equal(bootstrap.isDoubaoInitialized(), false, "CLI 模式下不应初始化 Web 豆包目录");
  assert.equal(existsSync(join(dir, "doubao")), false);

  // 保存把 search 交给 doubao 的分工并派发执行。
  const current = bootstrap.teamRelay.settings();
  const nextPreset = structuredClone(current.preset);
  nextPreset.routes.find((r) => r.id === "search").preferred = ["doubao"];
  bootstrap.teamRelay.saveSettings(nextPreset, current.revision);

  const dispatched = await bootstrap.dispatcher.start(
    "dsh-session-1",
    { key: "doubao-cli-search-1", route_id: "search", prompt: "检索最新资料", cwd: dir },
    async () => true,
  );
  await bootstrap.dispatcher.settled();
  const status = bootstrap.dispatcher.status("dsh-session-1", dispatched.run_id);
  assert.equal(status.status, "succeeded");
  assert.equal(status.tasks[0].result, "TeamRelay CLI 调研结果");
  const execCall = cliInvocations.find((c) => c.args.includes("-p"));
  assert.ok(execCall);
  assert.ok(execCall.args.includes("-C"));
  assert.ok(execCall.args.includes("--model"));
  assert.ok(execCall.args.includes("Qwen 4 Max"));
});
