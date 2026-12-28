import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import {
  createDoubaoAdapter,
  createDoubaoModeStore,
  parseDoubaoAuthStatus,
  parseDoubaoExport,
  parseDoubaoJsonResult,
  parseDoubaoSessionList,
  parseDoubaoVersion,
  resolveDoubaoCliCommand,
  resolveDoubaoSkillsDir,
} from "../../lib/adapters/doubao/index.js";
import { diffDoubaoExportIncremental } from "../../lib/adapters/doubao/cli-runner.js";

function createStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "relay-doubao-cli-adapter-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dir, store };
}

test("DoubaoModeStore：默认 web 且不提前建文件，切换模式持久化且不删除网页 Cookie", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-doubao-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modeFile = join(dir, "doubao-mode.json");
  const cookieFile = join(dir, "doubao", "credentials.json");
  const store = createDoubaoModeStore(modeFile, { now: () => 1700000000000 });

  assert.equal(existsSync(modeFile), false);
  assert.deepEqual(store.read(), {
    mode: "web",
    cli_model: null,
    cli_permission_mode: "ask_always",
    updated_at: null,
  });
  assert.equal(existsSync(modeFile), false, "未配置时只读不得创建文件");

  // 写入模拟网页 Cookie，验证切换模式绝不触碰。
  const cookieStoreDir = join(dir, "doubao");
  createDoubaoModeStore(join(cookieStoreDir, "dummy.json")).write({ mode: "web" });
  writeFileSync(cookieFile, JSON.stringify({ cookie: "sessionid=abc", generation: "g1" }));

  const updated = store.write({
    mode: "cli",
    cli_model: "DeepSeek V4 Pro",
    cli_permission_mode: "ask_risky",
  });
  assert.equal(updated.mode, "cli");
  assert.equal(updated.cli_model, "DeepSeek V4 Pro");
  assert.equal(updated.cli_permission_mode, "ask_risky");
  assert.equal(updated.updated_at, 1700000000000);
  assert.equal(existsSync(modeFile), true);
  assert.equal(JSON.parse(readFileSync(cookieFile, "utf8")).cookie, "sessionid=abc");

  // Auto 归一化为 null，再切回 web 时保留 cli 默认项。
  const back = store.write({ mode: "web", cli_model: "Auto" });
  assert.equal(back.mode, "web");
  assert.equal(back.cli_model, null);
  assert.equal(back.cli_permission_mode, "ask_risky");
  assert.equal(existsSync(cookieFile), true);

  // 非法参数抛错。
  assert.throws(() => store.write({ mode: "invalid" }), TypeError);
  assert.throws(
    () => store.write({ cli_permission_mode: "dangerously_bypass" }),
    TypeError,
  );
});

test("豆包 CLI 路径解析与默认技能目录", () => {
  assert.equal(
    resolveDoubaoSkillsDir({ homeDir: "/Users/demo", env: {}, platform: "darwin" }),
    "/Users/demo/.agents/skills",
  );
  assert.equal(
    resolveDoubaoSkillsDir({
      homeDir: "/Users/demo",
      env: { DSH_DOUBAO_SKILLS_DIR: "~/custom-skills" },
      platform: "darwin",
    }),
    "/Users/demo/custom-skills",
  );

  const byEnv = resolveDoubaoCliCommand({
    env: { DSH_DOUBAO_BIN: "/custom/bin/doubao" },
    platform: "darwin",
    existsFile: (p) => p === "/custom/bin/doubao",
    cliArgs: ["--version"],
  });
  assert.deepEqual(byEnv, {
    command: "/custom/bin/doubao",
    args: ["--version"],
    found: true,
  });

  const byFallback = resolveDoubaoCliCommand({
    env: { PATH: "/usr/bin" },
    platform: "darwin",
    homeDir: "/Users/demo",
    existsFile: (p) => p === "/opt/homebrew/bin/doubao",
    cliArgs: ["auth", "status"],
  });
  assert.deepEqual(byFallback, {
    command: "/opt/homebrew/bin/doubao",
    args: ["auth", "status"],
    found: true,
  });

  const missing = resolveDoubaoCliCommand({
    env: { PATH: "/usr/bin" },
    platform: "darwin",
    homeDir: "/Users/demo",
    existsFile: () => false,
  });
  assert.equal(missing.found, false);
});

test("豆包 CLI 版本、登录态、JSON 结果、列表与导出解析", () => {
  assert.equal(parseDoubaoVersion("doubao 2.42.1\n"), "2.42.1");
  assert.equal(parseDoubaoVersion("unknown"), null);

  const connected = parseDoubaoAuthStatus({
    code: 0,
    stdout: "登录成功，账号已通过验证\n用户 ID：2390787058045556\n设备 ID：1668383531864904\n",
    stderr: "",
    timedOut: false,
  });
  assert.equal(connected.state, "connected");
  assert.equal(connected.user_id, "2390787058045556");
  assert.equal(connected.device_id, "1668383531864904");

  const signedOut = parseDoubaoAuthStatus({
    code: 1,
    stdout: "当前未登录，请运行 doubao login 完成登录\n",
    stderr: "",
    timedOut: false,
  });
  assert.equal(signedOut.state, "signed_out");
  assert.match(signedOut.message, /扫码登录/);
  assert.match(signedOut.message, /doubao login/);

  const expired = parseDoubaoAuthStatus({
    code: 1,
    stdout: "",
    stderr: "登录已失效，请运行 doubao login 重新登录",
    timedOut: false,
  });
  assert.equal(expired.state, "expired");

  // 正常 JSON 返回
  const okTurn = parseDoubaoJsonResult({
    code: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "38462270316469506",
      message_id: "65159285196663810",
      result: { type: "text", content: "OK" },
      tool_calls: [],
    }),
    stderr: "[cli-chat] info",
    timedOut: false,
  });
  assert.equal(okTurn.ok, true);
  assert.equal(okTurn.session_id, "38462270316469506");
  assert.equal(okTurn.reply, "OK");

  // session_busy / interaction_required / auth_required / not_found
  const busy = parseDoubaoJsonResult({
    code: 1,
    stdout: JSON.stringify({
      is_error: true,
      error: { code: "session_busy", message: "The session is busy." },
      errors: ["The session is busy."],
    }),
    stderr: "",
    timedOut: false,
  });
  assert.equal(busy.error_kind, "session_busy");
  assert.match(busy.error_message, /正忙/);

  const denied = parseDoubaoJsonResult({
    code: 1,
    stdout: JSON.stringify({
      is_error: true,
      error: { code: "interaction_required" },
      permission_denials: [{ tool: "Bash" }],
      errors: ["interaction_required"],
    }),
    stderr: "",
    timedOut: false,
  });
  assert.equal(denied.error_kind, "interaction_required");
  assert.match(denied.error_message, /Bash/);

  const authErr = parseDoubaoJsonResult({
    code: 1,
    stdout: JSON.stringify({
      is_error: true,
      error: { code: "login_required" },
      errors: ["Your session has expired. Run doubao login to sign in again."],
    }),
    stderr: "",
    timedOut: false,
  });
  assert.equal(authErr.error_kind, "auth_required");
  assert.match(authErr.error_message, /doubao login/);

  const notFound = parseDoubaoJsonResult({
    code: 1,
    stdout: JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["数据不存在（错误码 712017001）"],
      error: { code: "internal_error" },
    }),
    stderr: "",
    timedOut: false,
  });
  assert.equal(notFound.error_kind, "not_found");

  // 列表解析
  const list = parseDoubaoSessionList({
    code: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: {
        type: "session_list",
        count: 1,
        sessions: [
          {
            session_id: "38462441592851970",
            title: "项目排查",
            updated_at: "2026-12-28T11:30:19+08:00",
            cwd: "/tmp/proj",
          },
        ],
      },
    }),
    stderr: "",
    timedOut: false,
  });
  assert.equal(list.ok, true);
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].cwd, "/tmp/proj");

  // 导出与合成游标增量计算
  const exp = parseDoubaoExport({
    code: 0,
    stdout: JSON.stringify([{ query: "第一问", response: "第一答" }]),
    stderr: "",
    timedOut: false,
  });
  assert.equal(exp.ok, true);
  const d1 = diffDoubaoExportIncremental(exp.entries, null, 1000);
  assert.match(d1.cursor.uuid, /^doubao-cli:1:/);
  assert.equal(d1.last_reply, "第一答");
  assert.equal(d1.events.length, 2);

  // 无变化静默
  const dSame = diffDoubaoExportIncremental(exp.entries, d1.cursor, 2000);
  assert.equal(dSame.events.length, 0);
  assert.equal(dSame.finished_turn, null);

  // 新增第二轮
  const d2 = diffDoubaoExportIncremental(
    [...exp.entries, { query: "第二问", response: "第二答" }],
    d1.cursor,
    3000,
  );
  assert.match(d2.cursor.uuid, /^doubao-cli:2:/);
  assert.equal(d2.events.length, 2);
  assert.equal(d2.events[1].kind, "assistant");
  assert.equal(d2.events[1].text, "第二答");
  assert.equal(d2.finished_turn?.result, "completed");
});

test("DoubaoAdapter 双模式互斥路由：web 与 cli 运行期切换、单会话串行写队列、probeReceive 与增量订阅", async (t) => {
  const { dir, store } = createStore(t);
  const modeStore = createDoubaoModeStore(join(dir, "doubao-mode.json"));
  const webCalls = [];
  const cliCalls = [];
  let exported = [{ query: "问题1", response: "回答1" }];
  let releaseSecond = null;
  let activeOverlap = 0;
  let maxOverlap = 0;

  const adapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    modeStore,
    transport: {
      async chat(input) {
        webCalls.push(input);
        const convId = input.conversation_id || "38459609482613250";
        input.onAck?.({ conversation_id: convId, section_id: "s1", question_id: "q1" });
        return { output: "网页回复", external_ref: convId };
      },
    },
    cliRunner: async (args, opts) => {
      cliCalls.push({ args, opts });
      if (args[0] === "--version") {
        return { code: 0, stdout: "doubao 2.42.1\n", stderr: "", timedOut: false };
      }
      if (args[0] === "auth" && args[1] === "status") {
        return {
          code: 0,
          stdout: "登录成功，账号已通过验证\n用户 ID：1001\n设备 ID：2002\n",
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
              sessions: [
                {
                  session_id: "38462270316469506",
                  title: "CLI 会话",
                  updated_at: "2026-12-28T12:00:00+08:00",
                  cwd: dir,
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "--export") {
        if (args[1] === "99999999999999999") {
          return {
            code: 1,
            stdout: JSON.stringify({
              is_error: true,
              errors: ["数据不存在（错误码 712017001）"],
              error: { code: "internal_error" },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 0, stdout: JSON.stringify(exported), stderr: "", timedOut: false };
      }
      if (args[0] === "rename") {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (args.includes("--resume")) {
        activeOverlap++;
        maxOverlap = Math.max(maxOverlap, activeOverlap);
        try {
          if (opts?.input?.includes("慢消息")) {
            await new Promise((resolve) => {
              releaseSecond = resolve;
            });
          }
          const reply = `CLI续接:${opts?.input ?? ""}`;
          exported = [...exported, { query: opts?.input ?? "", response: reply }];
          return {
            code: 0,
            stdout: JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "38462270316469506",
              message_id: "msg-cli-2",
              result: { type: "text", content: reply },
            }),
            stderr: "",
            timedOut: false,
          };
        } finally {
          activeOverlap--;
        }
      }
      // 新建会话
      return {
        code: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "38462270316469506",
          message_id: "msg-cli-1",
          result: { type: "text", content: "CLI新建回复" },
        }),
        stderr: "",
        timedOut: false,
      };
    },
  });
  t.after(() => adapter.dispose?.());

  // 1. 默认 web 模式：probeReceive 与 incremental 均为 undefined，走 Web transport。
  assert.equal(adapter.capabilities().receiveProbe, false);
  assert.equal(adapter.probeReceive, undefined);
  assert.equal(adapter.incremental, undefined);
  const webStart = await adapter.startVisibleSession({ content: "网页提问", messageId: "m-web-1" });
  assert.equal(webStart.status, "started");
  assert.equal(webCalls.length, 1);
  assert.equal(cliCalls.length, 0);

  // 2. 切换为 cli 模式：立即激活 CLI 路由、probeReceive 和 incremental。
  modeStore.write({ mode: "cli", cli_model: "DeepSeek V4 Pro", cli_permission_mode: "ask_always" });
  assert.equal(adapter.capabilities().receiveProbe, true);
  assert.equal(typeof adapter.probeReceive, "function");
  assert.equal(typeof adapter.incremental, "function");

  const probeReady = await adapter.probeReceive("38462270316469506", { fresh: true });
  assert.equal(probeReady.status, "ready");

  const listed = await adapter.listSessions({ limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "38462270316469506");
  assert.equal(listed[0].cwd, dir);

  const started = await adapter.startVisibleSession({
    cwd: dir,
    content: "请分析仓库",
    title: "仓库分析",
    effort: "high",
    attachDshNotify: true,
    messageId: "m-cli-1",
  });
  assert.equal(started.status, "started");
  assert.equal(started.session_id, "38462270316469506");
  const createCall = cliCalls.find((c) => c.args.includes("-C") && !c.args.includes("--resume"));
  assert.ok(createCall);
  assert.ok(createCall.args.includes("--model"));
  assert.ok(createCall.args.includes("DeepSeek V4 Pro"));
  assert.ok(createCall.args.includes("--effort"));
  assert.ok(createCall.args.includes("high"));
  assert.ok(createCall.args.includes("--permission-mode"));
  assert.ok(createCall.args.includes("ask_always"));
  assert.ok(createCall.args.includes("--skill-dir"));
  assert.equal(createCall.args.includes("--dangerously-bypass-approvals-and-sandbox"), false);
  assert.match(createCall.opts.input, /\[DSH 回传上下文\]/);

  const prog1 = await adapter.messageProgress("38462270316469506", {
    message_id: "m-cli-1",
    content: "请分析仓库",
    external_ref: "msg-cli-1",
    created_at: Date.now(),
  });
  assert.equal(prog1.status, "completed");
  assert.equal(prog1.reply, "CLI新建回复");

  // 3. 单会话串行写队列 + 运行中探针报 serial_busy。
  const snapBefore = await adapter.snapshot("38462270316469506");
  assert.equal(snapBefore.closed, false);
  assert.equal(snapBefore.status_context?.runtime_source, "doubao_cli_export");

  const pSlow = adapter.sendMessage("38462270316469506", "慢消息", {
    messageId: "m-cli-slow",
    attachDshNotify: true,
  });
  await new Promise((r) => setTimeout(r, 15));
  const probeBusy = await adapter.probeReceive("38462270316469506");
  assert.equal(probeBusy.status, "unready");
  assert.equal(probeBusy.blocked?.reason, "serial_busy");

  const pNext = adapter.sendMessage("38462270316469506", "排队消息", {
    messageId: "m-cli-next",
  });
  releaseSecond();
  const [rSlow, rNext] = await Promise.all([pSlow, pNext]);
  assert.equal(rSlow.status, "sent");
  assert.equal(rNext.status, "sent");
  assert.equal(maxOverlap, 1, "同一豆包会话必须严格串行执行，严禁并发 resume");

  const resumeCall = cliCalls.find(
    (c) => c.args.includes("--resume") && c.opts?.input?.includes("慢消息"),
  );
  assert.match(resumeCall.opts.input, /--external-session-id 38462270316469506/);

  // 4. 增量订阅与已删除会话检测。
  const inc = await adapter.incremental("38462270316469506", snapBefore.cursor);
  assert.equal(inc.closed, false);
  assert.ok(inc.events.some((ev) => ev.kind === "assistant" && ev.text.includes("排队消息")));

  const missingSnap = await adapter.snapshot("99999999999999999");
  assert.equal(missingSnap.closed, true);
});
