import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSetupService } from "../../lib/services/setup.js";
import { sendNotification } from "../../skills/dsh-notify/send.mjs";
import { resolveSource, isValidSessionId, sendMessage } from "../../skills/hermes-notify/send.mjs";
import { buildViewGuidance, inspectJob, prepareJob, runJob } from "../../skills/hermes-notify/start.mjs";

const skillsRoot = fileURLToPath(new URL("../../skills", import.meta.url));

function makeFakeCreds(file) {
  let token = "A".repeat(43);
  return {
    status: () => (existsSync(file) ? { configured: true, file } : { configured: false, file }),
    ensure: () => {
      writeFileSync(file, JSON.stringify({ endpoint: "http://127.0.0.1:37421/api/agent-relay/notifications", token }));
      return { created: true, file };
    },
    reset: () => ({ token }),
    verify: (t) => t === token,
  };
}

test("前置安装服务：支持 Hermes 无头接入检测与安装，不写入 channel 或 Sidecar 配置", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const homeDir = join(dir, "home");
  const hermesHome = join(homeDir, ".hermes");
  mkdirSync(hermesHome, { recursive: true });
  writeFileSync(join(hermesHome, "config.yaml"), "terminal:\n  backend: local\n");
  const credFile = join(dir, "notification-client.json");
  const creds = makeFakeCreds(credFile);

  const setup = createSetupService({
    homeDir,
    env: { HERMES_HOME: hermesHome },
    skillsDir: skillsRoot,
    run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    codexRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    hermesRunner: async (args) => {
      assert.deepEqual(args, ["--version"]);
      return { code: 0, stdout: "Hermes Agent v0.20.6 (2026.8.27)\n", stderr: "", timedOut: false };
    },
    channel: { registrations: () => [], probe: async () => ({ status: "idle" }) },
    listAgents: async () => [],
    channelCredentials: creds,
    notificationCredentials: creds,
    pushServerStatus: () => ({ listening: true, host: "127.0.0.1", port: 37421, error: null }),
    supportedNotifyAgents: () => ["claude", "codex", "agy", "hermes"],
  });

  const before = await setup.check("hermes", ["claude-notify", "hermes-notify"]);
  assert.equal(before.agent, "hermes");
  assert.equal(before.version, "0.20.6");
  assert.equal(before.overall, "needs_action");
  assert.ok(before.optional_skills?.some((s) => s.name === "hermes-notify" && s.available === true));
  assert.equal(before.items.some((i) => i.key === "agy_sidecar" || i.key === "mcp"), false);

  const installed = await setup.install("hermes", ["claude-notify", "hermes-notify"]);
  assert.equal(installed.overall, "changed");
  assert.equal(existsSync(join(hermesHome, "skills", "dsh-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(hermesHome, "skills", "dsh-notify", "send.mjs")), true);
  assert.equal(existsSync(join(hermesHome, "skills", "create-agent-notify", "SKILL.md")), true);
  assert.equal(existsSync(join(hermesHome, "skills", "claude-notify", "send.mjs")), true);
  assert.equal(existsSync(join(hermesHome, "skills", "hermes-notify", "start.mjs")), true);

  // 再次检查进入全 ok 状态，且 requireReady 放行。
  const after = await setup.check("hermes", ["claude-notify", "hermes-notify"]);
  assert.equal(after.overall, "ok");
  assert.deepEqual(after.next_steps, []);
  await assert.doesNotReject(() => setup.requireReady("hermes"));

  // 当 terminal.backend 为非 local 且启用 session_encryption 时，给出明确提示但不阻断安装。
  writeFileSync(
    join(hermesHome, "config.yaml"),
    "terminal:\n  backend: docker\nsession_encryption:\n  enabled: true\n",
  );
  const warned = await setup.check("hermes", ["claude-notify", "hermes-notify"]);
  assert.equal(warned.overall, "ok");
  assert.ok(warned.next_steps.some((s) => s.includes("docker")));
  assert.ok(warned.next_steps.some((s) => s.includes("session_encryption")));
});

test("hermes-notify：来源自动识别 HERMES_SESSION_ID、冲突拒绝、无头后台新建提取 session_id 与最终回复", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dshHome = join(dir, "dsh-home");
  const cwd = join(dir, "project");
  mkdirSync(cwd, { recursive: true });

  // 1. 来源身份识别与非 UUID 校验
  assert.equal(isValidSessionId("hermes", "20261029_105216_080a60"), true);
  assert.equal(isValidSessionId("hermes", "cron_95a9f5754495_20260513_220032"), true);
  assert.equal(isValidSessionId("claude", "20261029_105216_080a60"), false);

  const src = resolveSource({}, { HERMES_SESSION_ID: "20261029_105216_080a60" });
  assert.deepEqual(src, { agent: "hermes", session_id: "20261029_105216_080a60" });
  assert.throws(
    () =>
      resolveSource(
        {},
        {
          HERMES_SESSION_ID: "20261029_105216_080a60",
          CLAUDE_CODE_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      ),
    /冲突/,
  );

  // 2. 构建无头视图指引
  const view = buildViewGuidance({
    agent: "hermes",
    cwd,
    sessionId: "20261210_180000_abcdef",
    visibility: "cli",
    platform: "darwin",
  });
  assert.match(view.view_hint, /无头模式/);
  assert.match(view.cli_command ?? "", /hermes --resume 20261210_180000_abcdef/);

  // 3. 模拟无头 hermes CLI：校验 stdin、参数、清理父 HERMES_SESSION_ID，并输出回复与 stderr session_id
  const fakeHermes = join(dir, "fake-hermes.mjs");
  const envCaptureFile = join(dir, "captured.json");
  writeFileSync(
    fakeHermes,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  hermesSessionEnv: process.env.HERMES_SESSION_ID ?? null,
  hermesAgentEnv: process.env.HERMES_AGENT ?? null,
  input,
}));
process.stdout.write('⚠ tirith security scanner enabled but not available — command scanning will use pattern matching only\\r\\n辅助分析完成：共发现 0 个异常。\\n');
process.stderr.write('\\nsession_id: 20261210_180000_abcdef\\n');
`,
  );
  chmodSync(fakeHermes, 0o755);

  const prepared = await prepareJob(
    {
      request_id: "req-hermes-1",
      cwd,
      content: "帮我检查项目脚本",
      reply_agent: "hermes",
      reply_session_id: "20261029_105216_080a60",
    },
    {
      env: {
        DSH_HOME: dshHome,
        HERMES_SESSION_ID: "20261029_105216_080a60",
        HERMES_AGENT: "true",
      },
    },
  );
  assert.equal(prepared.duplicate, false);
  assert.equal(prepared.agent, "hermes");

  await runJob(prepared.directory, {
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_HERMES_BIN: fakeHermes,
      HERMES_SESSION_ID: "20261029_105216_080a60",
      HERMES_AGENT: "true",
    },
  });

  const inspected = await inspectJob("req-hermes-1", { env: { DSH_HOME: dshHome } });
  assert.equal(inspected.status, "completed");
  assert.equal(inspected.session_id, "20261210_180000_abcdef");
  assert.equal(inspected.result, "辅助分析完成：共发现 0 个异常。");
  assert.ok(inspected.result_file && existsSync(inspected.result_file));

  const captured = JSON.parse(readFileSync(envCaptureFile, "utf8"));
  assert.deepEqual(captured.argv, [
    "chat",
    "-Q",
    "--query-file",
    "-",
    "--in",
    prepared.cwd,
    "--accept-hooks",
    "--pass-session-id",
  ]);
  assert.equal(captured.hermesSessionEnv, null);
  assert.equal(captured.hermesAgentEnv, null);
  assert.match(captured.input, /帮我检查项目脚本/);
  assert.match(captured.input, /"agent":"hermes"/);

  // 同 request_id 幂等返回原记录，不重复创建。
  const dup = await prepareJob(
    {
      request_id: "req-hermes-1",
      cwd,
      content: "帮我检查项目脚本",
      reply_agent: "hermes",
      reply_session_id: "20261029_105216_080a60",
    },
    {
      env: {
        DSH_HOME: dshHome,
        HERMES_SESSION_ID: "20261029_105216_080a60",
      },
    },
  );
  assert.equal(dup.duplicate, true);
  assert.equal(dup.session_id, "20261210_180000_abcdef");
});

test("hermes-notify 与 dsh-notify：HTTP 端到端支持非 UUID 会话 ID 发送、名称查找、进度与主动通知", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-http-"));
  const requests = [];
  const token = "H".repeat(43);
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
            agent: "hermes",
            status: "unique",
            candidates: [
              { id: "20261029_105216_080a60", title: "日志巡检", cwd: "/tmp/proj", last_activity_at: 1796000000000 },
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
            message_id: "msg-hermes-1",
            status: "sent",
            external_ref: "hermes:42",
          }),
        );
        return;
      }
      if (req.url === "/api/agent-relay/messages/progress") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            agent: "hermes",
            external_session_id: "20261029_105216_080a60",
            message_id: "msg-hermes-1",
            delivery_status: "sent",
            observed_at: Date.now(),
            progress: {
              status: "completed",
              turn_id: "hermes:43",
              reply: "巡检完毕，全部正常。",
              truncated: false,
              note: "已在 Hermes 会话记录中关联到原消息对应回复",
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
            subscription_id: "sub-hermes-1",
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
    HERMES_SESSION_ID: "20261210_180000_src111",
  };

  const resolved = await sendMessage({ resolve: true, session_name: "日志巡检" }, { env });
  assert.equal(resolved.status, "unique");
  assert.equal(resolved.candidates[0].id, "20261029_105216_080a60");

  const sent = await sendMessage(
    {
      external_session_id: "20261029_105216_080a60",
      request_id: "req-h-http-1",
      content: "帮我检查日志",
    },
    { env },
  );
  assert.equal(sent.status, "sent");
  assert.deepEqual(sent.source, { agent: "hermes", session_id: "20261210_180000_src111" });

  const prog = await sendMessage({ progress: true, request_id: "req-h-http-1" }, { env });
  assert.equal(prog.progress.status, "completed");
  assert.equal(prog.progress.reply, "巡检完毕，全部正常。");

  // 同 Agent 环境变量与显式 external_session_id 不一致时直接拦截，防止路由串话。
  await assert.rejects(
    sendNotification(
      {
        agent: "hermes",
        external_session_id: "20261029_105216_080a60",
        request_id: "req-dsh-hermes-bad",
        summary: "串话拦截",
      },
      { env },
    ),
    /不一致.*串话/,
  );

  // 省略 external_session_id 时自动读取 HERMES_SESSION_ID。
  const notified = await sendNotification(
    {
      agent: "hermes",
      request_id: "req-dsh-hermes-1",
      summary: "Hermes 后台辅助巡检已完成",
    },
    { env },
  );
  assert.equal(notified.accepted, true);
  assert.equal(notified.dsh_session_id, "dsh-1");
  assert.equal(requests.at(-1).body.agent, "hermes");
  assert.equal(requests.at(-1).body.external_session_id, "20261210_180000_src111");
});
