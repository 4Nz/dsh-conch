import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createGrokAdapter,
  parseGrokJsonOutput,
} from "../../lib/adapters/grok/index.js";
import {
  decodeGrokCwdDir,
  encodeGrokCwdDir,
  GROK_SESSION_ID_PATTERN,
  resolveGrokActiveSessionsPath,
  resolveGrokAuthPath,
  resolveGrokCommand,
  resolveGrokHome,
  resolveGrokSearchDbPath,
  resolveGrokSessionDir,
  resolveGrokSessionsDir,
  resolveGrokSkillsDir,
} from "../../lib/adapters/grok/paths.js";

const SESSION_A = "01a2b857-7daa-7c32-a8e5-0de94310fd28";
const SESSION_B = "01a22b72-bfa3-7c13-9600-ea90e9de3f69";
const SESSION_ARCHIVED = "01a22bf6-a994-7a71-9ef5-5251408673f8";
const SESSION_NAMED = "my-custom-session_01";

function createSearchDb(dbPath, rows = []) {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE session_docs (
      session_id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      last_indexed_offset INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(
    "INSERT INTO session_docs (session_id, cwd, updated_at, title, content, content_hash) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const r of rows) {
    insert.run(
      r.sessionId,
      r.cwd,
      r.updatedAt,
      r.title ?? "",
      r.content ?? "",
      r.contentHash ?? "hash",
    );
  }
  db.close();
}

function writeSessionFiles(sessionsDir, cwd, sessionId, { summary, lines } = {}) {
  const dir = resolveGrokSessionDir(sessionsDir, cwd, sessionId);
  mkdirSync(dir, { recursive: true });
  if (summary !== undefined) {
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2));
  }
  if (lines !== undefined) {
    const content = lines
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
      .join("\n") + "\n";
    writeFileSync(join(dir, "chat_history.jsonl"), content);
  }
  return dir;
}

test("Grok 路径解析与会话 ID 校验：支持 GROK_HOME、URL 编码目录、POSIX 与 Windows CLI", () => {
  assert.equal(GROK_SESSION_ID_PATTERN.test(SESSION_A), true);
  assert.equal(GROK_SESSION_ID_PATTERN.test(SESSION_NAMED), true);
  assert.equal(GROK_SESSION_ID_PATTERN.test("../bad"), false);
  assert.equal(GROK_SESSION_ID_PATTERN.test("a b"), false);

  assert.equal(
    resolveGrokHome({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
    "/Users/alice/.grok",
  );
  assert.equal(
    resolveGrokHome({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { GROK_HOME: "~/custom-grok" },
    }),
    "/Users/alice/custom-grok",
  );
  assert.equal(
    resolveGrokAuthPath({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
    "/Users/alice/.grok/auth.json",
  );
  assert.equal(
    resolveGrokActiveSessionsPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    }),
    "/Users/alice/.grok/active_sessions.json",
  );
  assert.equal(
    resolveGrokSearchDbPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    }),
    "/Users/alice/.grok/sessions/session_search.sqlite",
  );
  assert.equal(
    resolveGrokSkillsDir({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
    "/Users/alice/.grok/skills",
  );

  const encoded = encodeGrokCwdDir("/Users/alice/code/my-app");
  assert.equal(encoded, "%2FUsers%2Falice%2Fcode%2Fmy-app");
  assert.equal(decodeGrokCwdDir(encoded), "/Users/alice/code/my-app");

  const macCli = resolveGrokCommand({
    platform: "darwin",
    homeDir: "/Users/alice",
    env: { PATH: "/usr/bin" },
    existsFile: (p) => p === "/Users/alice/.grok/bin/grok",
  });
  assert.equal(macCli.found, true);
  assert.equal(macCli.command, "/Users/alice/.grok/bin/grok");

  const winCli = resolveGrokCommand({
    platform: "win32",
    homeDir: "C:\\Users\\Alice",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", Path: "C:\\Windows\\System32" },
    existsFile: (p) => p === "C:\\Users\\Alice\\.grok\\bin\\grok.exe",
  });
  assert.equal(winCli.found, true);
  assert.equal(winCli.command, "C:\\Users\\Alice\\.grok\\bin\\grok.exe");

  const jsCli = resolveGrokCommand({
    cliPath: "/tmp/mock-grok.mjs",
    nodePath: "/usr/local/bin/node",
    existsFile: (p) => p === "/tmp/mock-grok.mjs",
  });
  assert.equal(jsCli.found, true);
  assert.equal(jsCli.command, "/usr/local/bin/node");
  assert.deepEqual(jsCli.args, ["/tmp/mock-grok.mjs"]);
});

test("GrokAdapter：解析真实格式的 sqlite/summary/chat_history，忽略系统与残缺行，支持增量与进度关联", async (t) => {
  const grokHome = mkdtempSync(join(tmpdir(), "relay-grok-store-"));
  t.after(() =>
    rmSync(grokHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const sessionsDir = resolveGrokSessionsDir({ env: { GROK_HOME: grokHome } });
  const searchDbPath = resolveGrokSearchDbPath({ env: { GROK_HOME: grokHome } });
  const activeSessionsPath = resolveGrokActiveSessionsPath({
    env: { GROK_HOME: grokHome },
  });

  const cwdA = "/tmp/proj-a";
  const cwdB = "/tmp/proj-b";
  createSearchDb(searchDbPath, [
    {
      sessionId: SESSION_A,
      cwd: cwdA,
      updatedAt: 1798423917,
      title: "",
    },
    {
      sessionId: SESSION_B,
      cwd: cwdB,
      updatedAt: 1798423000,
      title: "SQLite 旧标题",
    },
    {
      sessionId: SESSION_ARCHIVED,
      cwd: cwdB,
      updatedAt: 1798422000,
      title: "已归档会话",
    },
  ]);

  const dirA = writeSessionFiles(sessionsDir, cwdA, SESSION_A, {
    summary: {
      info: { id: SESSION_A, cwd: cwdA },
      session_summary: "",
      created_at: "2026-12-27T16:31:16.195735Z",
      updated_at: "2026-12-28T02:11:57.111033Z",
      num_messages: 6,
      num_chat_messages: 8,
      current_model_id: "grok-4.7",
    },
    lines: [
      { type: "system", content: "You are Grok." },
      {
        type: "user",
        content: [{ type: "text", text: "<user_info>\nOS Version: macos\n</user_info>" }],
      },
      {
        type: "user",
        synthetic_reason: "system_reminder",
        content: [{ type: "text", text: "<system_reminder>internal</system_reminder>" }],
      },
      {
        type: "user",
        prompt_index: 0,
        content: [
          {
            type: "text",
            text: "<user_query>\n请检查仓库日志\n\n[接力来源]\n{\"agent\":\"claude\"}\n</user_query>",
          },
        ],
      },
      { type: "reasoning", id: "r1", summary: "Analyzing logs", status: "completed" },
      {
        type: "assistant",
        content: "正在查看错误日志",
        tool_calls: [{ id: "tc1", name: "run_terminal_cmd" }],
        model_id: "grok-4.7",
      },
      { type: "tool_result", tool_call_id: "tc1", content: "0 errors" },
      { type: "assistant", content: "日志检查完毕，未发现异常。", model_id: "grok-4.7" },
      "{broken partial json line",
    ],
  });

  writeSessionFiles(sessionsDir, cwdB, SESSION_B, {
    summary: {
      info: { id: SESSION_B, cwd: cwdB },
      generated_title: "磁盘生成的最新标题",
      created_at: "2026-12-27T10:00:00Z",
      updated_at: "2026-12-28T01:00:00Z",
      num_messages: 2,
      current_model_id: "grok-4.7",
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "你好" }] },
      { type: "assistant", content: "你好，有什么可以帮你？" },
    ],
  });

  writeSessionFiles(sessionsDir, cwdB, SESSION_ARCHIVED, {
    summary: {
      info: { id: SESSION_ARCHIVED, cwd: cwdB },
      generated_title: "已归档会话",
      archived: true,
      updated_at: "2026-12-27T09:00:00Z",
      num_messages: 2,
    },
    lines: [],
  });

  // 未被 sqlite 索引但磁盘上存在的会话也能被发现。
  writeSessionFiles(sessionsDir, cwdA, SESSION_NAMED, {
    summary: {
      info: { id: SESSION_NAMED, cwd: cwdA },
      custom_title: "自定义标题",
      updated_at: "2026-12-28T00:30:00Z",
      num_messages: 1,
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "测试命名会话" }] },
    ],
  });

  const adapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    runner: async () => ({ code: 0, stdout: "{}", stderr: "", timedOut: false }),
  });

  const sessions = await adapter.listSessions({ limit: 10 });
  assert.deepEqual(
    sessions.map((s) => s.id),
    [SESSION_A, SESSION_B, SESSION_NAMED],
  );
  // 空 title 自动从首条真实用户消息（剥离来源后缀）回退，跳过 system/<user_info>/synthetic_reason。
  assert.equal(sessions[0].title, "请检查仓库日志");
  assert.equal(sessions[0].cwd, cwdA);
  assert.equal(sessions[0].held, false);
  assert.equal(sessions[0].send_allowed, true);
  assert.equal(sessions[1].title, "磁盘生成的最新标题");
  assert.equal(sessions[2].title, "自定义标题");

  const snap1 = await adapter.snapshot(SESSION_A, null, { incremental: true });
  assert.equal(snap1.closed, false);
  assert.equal(snap1.status_context?.runtime_source, "grok_history_reader");
  assert.equal(snap1.last_reply, "日志检查完毕，未发现异常。");
  assert.equal(snap1.finished_turn?.result, "completed");
  assert.equal(snap1.events?.length, 3); // user + tool-call assistant + final assistant

  // 追加第二轮对话（带 <image_files>/<user_query>/<system-reminder> 包裹，验证剥离与 observed -> completed）。
  appendFileSync(
    join(dirA, "chat_history.jsonl"),
    `${JSON.stringify({ type: "user", prompt_index: 1, content: [{ type: "text", text: "<image_files>\nimg.png\n</image_files>\n<user_query>\n继续排查内存占用\n</user_query>\n<system-reminder>meta</system-reminder>" }] })}\n` +
      `${JSON.stringify({ type: "reasoning", id: "r2", summary: "Checking memory" })}\n`,
  );

  const progObserved = await adapter.messageProgress(SESSION_A, {
    message_id: "m1",
    content: "继续排查内存占用",
    external_ref: `grok-after:${snap1.cursor.uuid.split(":")[1]}`,
    created_at: Date.now() - 1000,
  });
  assert.equal(progObserved.status, "observed");
  assert.match(progObserved.note, /推理或执行工具调用/);

  appendFileSync(
    join(dirA, "chat_history.jsonl"),
    `${JSON.stringify({ type: "assistant", content: "内存占用稳定在 35%。", model_id: "grok-4.7" })}\n`,
  );

  const inc = await adapter.incremental(SESSION_A, snap1.cursor);
  assert.equal(inc.closed, false);
  assert.equal(inc.events.length, 2);
  assert.equal(inc.events[1].text, "内存占用稳定在 35%。");

  const progDone = await adapter.messageProgress(SESSION_A, {
    message_id: "m1",
    content: "继续排查内存占用",
    external_ref: `grok-after:${snap1.cursor.uuid.split(":")[1]}`,
    created_at: Date.now() - 1000,
  });
  assert.equal(progDone.status, "completed");
  assert.equal(progDone.reply, "内存占用稳定在 35%。");

  // 归档会话返回 closed=true。
  const archivedSnap = await adapter.snapshot(SESSION_ARCHIVED);
  assert.equal(archivedSnap.closed, true);
});

test("GrokAdapter：active_sessions.json 结合 PID 存活探测拦截活跃 TUI 持有会话，死 PID 不误拦", async (t) => {
  const grokHome = mkdtempSync(join(tmpdir(), "relay-grok-tui-"));
  t.after(() =>
    rmSync(grokHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const sessionsDir = resolveGrokSessionsDir({ env: { GROK_HOME: grokHome } });
  const searchDbPath = resolveGrokSearchDbPath({ env: { GROK_HOME: grokHome } });
  const activeSessionsPath = resolveGrokActiveSessionsPath({
    env: { GROK_HOME: grokHome },
  });

  writeSessionFiles(sessionsDir, "/tmp/proj", SESSION_A, {
    summary: {
      info: { id: SESSION_A, cwd: "/tmp/proj" },
      generated_title: "活跃 TUI 会话",
      updated_at: "2026-12-28T02:00:00Z",
      num_messages: 2,
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "打开中" }] },
    ],
  });
  writeSessionFiles(sessionsDir, "/tmp/proj", SESSION_B, {
    summary: {
      info: { id: SESSION_B, cwd: "/tmp/proj" },
      generated_title: "已退出 TUI 会话",
      updated_at: "2026-12-28T01:00:00Z",
      num_messages: 2,
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "已退出" }] },
    ],
  });
  writeFileSync(
    activeSessionsPath,
    JSON.stringify([
      {
        session_id: SESSION_A,
        pid: 49328,
        cwd: "/tmp/proj",
        opened_at: "2026-12-27T16:31:16.777175Z",
      },
      {
        session_id: SESSION_B,
        pid: 99999,
        cwd: "/tmp/proj",
        opened_at: "2026-12-27T15:00:00.000000Z",
      },
    ]),
  );

  let runnerCalled = 0;
  const adapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    isPidAlive: (pid) => pid === 49328,
    runner: async () => {
      runnerCalled++;
      return {
        code: 0,
        stdout: JSON.stringify({ text: "ok", stopReason: "EndTurn", sessionId: SESSION_B }),
        stderr: "",
        timedOut: false,
      };
    },
  });

  const sessions = await adapter.listSessions();
  const sA = sessions.find((s) => s.id === SESSION_A);
  const sB = sessions.find((s) => s.id === SESSION_B);
  assert.equal(sA.held, true);
  assert.equal(sA.send_allowed, false);
  assert.match(sA.send_reason ?? "", /49328.*TUI/);
  assert.equal(sB.held, false);
  assert.equal(sB.send_allowed, true);

  const snapA = await adapter.snapshot(SESSION_A);
  assert.equal(snapA.held, true);
  assert.equal(snapA.send_allowed, false);
  assert.match(snapA.runtime_note ?? "", /TUI/);

  const probeA = await adapter.probeReceive(SESSION_A);
  assert.equal(probeA.status, "unready");
  assert.equal(probeA.method, "grok_cli_probe");
  assert.equal(probeA.process_key, `grok:pid:49328:session:${SESSION_A}`);
  assert.equal(probeA.blocked?.reason, "busy");

  const rejected = await adapter.sendMessage(SESSION_A, "不要并发写");
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.reason, /TUI.*49328|49328.*TUI/);
  assert.equal(runnerCalled, 0, "活跃 TUI 持有会话严禁派生无头 grok -p");

  const probeB = await adapter.probeReceive(SESSION_B);
  assert.equal(probeB.status, "ready");
  const sentB = await adapter.sendMessage(SESSION_B, "死 PID 可正常续接");
  assert.equal(sentB.status, "sent");
  assert.equal(runnerCalled, 1);
});

test("GrokAdapter：无头续接与 createSession 经 stdin 传正文、不默认开 --always-approve、单会话串行写队列", async (t) => {
  const grokHome = mkdtempSync(join(tmpdir(), "relay-grok-send-"));
  const cwd = join(grokHome, "workspace");
  mkdirSync(cwd, { recursive: true });
  t.after(() =>
    rmSync(grokHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const sessionsDir = resolveGrokSessionsDir({ env: { GROK_HOME: grokHome } });
  const searchDbPath = resolveGrokSearchDbPath({ env: { GROK_HOME: grokHome } });
  const activeSessionsPath = resolveGrokActiveSessionsPath({
    env: { GROK_HOME: grokHome },
  });

  const dirA = writeSessionFiles(sessionsDir, cwd, SESSION_A, {
    summary: {
      info: { id: SESSION_A, cwd },
      generated_title: "开发会话",
      updated_at: "2026-12-28T02:00:00Z",
      num_messages: 2,
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "初始问题" }] },
      { type: "assistant", content: "初始回复" },
    ],
  });

  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const adapter = createGrokAdapter({
    env: {
      ...process.env,
      GROK_HOME: grokHome,
      CLAUDE_CODE_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      GROK_SESSION_ID: SESSION_A,
    },
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    pollIntervalMs: 15,
    acceptTimeoutMs: 2000,
    newSessionId: () => SESSION_B,
    runner: async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd, input: opts?.input, env: opts?.env });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 40));
        const isCreate = args.includes("-s");
        const sid = isCreate ? args[args.indexOf("-s") + 1] : args[args.indexOf("-r") + 1];
        const targetDir = isCreate
          ? writeSessionFiles(sessionsDir, opts.cwd, sid, {
              summary: {
                info: { id: sid, cwd: opts.cwd },
                generated_title: "新建会话",
                updated_at: new Date().toISOString(),
                num_messages: 2,
              },
              lines: [],
            })
          : dirA;
        appendFileSync(
          join(targetDir, "chat_history.jsonl"),
          `${JSON.stringify({ type: "user", prompt_index: calls.length, content: [{ type: "text", text: opts?.input ?? "" }] })}\n` +
            `${JSON.stringify({ type: "assistant", content: `已处理：${opts?.input}` })}\n`,
        );
        await new Promise((r) => setTimeout(r, 30));
        return {
          code: 0,
          stdout: JSON.stringify({
            text: `已处理：${opts?.input}`,
            stopReason: "EndTurn",
            sessionId: sid,
            requestId: `req-${calls.length}`,
          }),
          stderr: "",
          timedOut: false,
        };
      } finally {
        inFlight -= 1;
      }
    },
  });

  // 并发两条写入同一会话，必须严格串行（maxInFlight === 1），且正文经 stdin、不带 --always-approve。
  const [res1, res2] = await Promise.all([
    adapter.sendMessage(SESSION_A, "第一条含特殊字符 $HOME `cmd` 'quote'"),
    adapter.sendMessage(SESSION_A, "第二条串行续接"),
  ]);
  assert.equal(res1.status, "sent");
  assert.equal(res2.status, "sent");
  assert.equal(maxInFlight, 1);
  assert.deepEqual(calls[0].args, [
    "-r",
    SESSION_A,
    "--cwd",
    cwd,
    "--output-format",
    "json",
    "-p",
  ]);
  assert.equal(calls[0].args.includes("--always-approve"), false);
  assert.equal(calls[0].env?.GROK_HOME, grokHome);
  assert.equal(calls[0].env?.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(calls[0].env?.GROK_SESSION_ID, undefined);
  assert.equal(calls[0].input, "第一条含特殊字符 $HOME `cmd` 'quote'");
  assert.equal(calls[1].input, "第二条串行续接");

  // createSession 校验目录，不预先篡改磁盘，首条消息走 -s <uuid> 并落盘。
  await assert.rejects(
    () => adapter.createSession({ cwd: "relative/path" }),
    (err) => err?.code === "invalid_input",
  );
  const created = await adapter.createSession({ cwd });
  assert.equal(created.id, SESSION_B);
  assert.equal(existsSync(resolveGrokSessionDir(sessionsDir, created.cwd, SESSION_B)), false);
  assert.equal((await adapter.probeReceive(SESSION_B)).status, "ready");

  const firstMsg = await adapter.sendMessage(SESSION_B, "新建首轮任务");
  assert.equal(firstMsg.status, "sent");
  assert.deepEqual(calls[2].args, [
    "-s",
    SESSION_B,
    "--cwd",
    created.cwd,
    "--output-format",
    "json",
    "-p",
  ]);
  assert.equal(calls[2].args.includes("--always-approve"), false);
  const createdProg = await adapter.messageProgress(SESSION_B, {
    message_id: "m-new",
    content: "新建首轮任务",
    external_ref: firstMsg.external_ref,
    created_at: Date.now() - 2000,
  });
  assert.equal(createdProg.status, "completed");
  assert.equal(createdProg.reply, "已处理：新建首轮任务");
});

test("GrokAdapter：错误处理覆盖权限被拒、未登录、超时与索引表不兼容", async (t) => {
  const grokHome = mkdtempSync(join(tmpdir(), "relay-grok-err-"));
  t.after(() =>
    rmSync(grokHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  const sessionsDir = resolveGrokSessionsDir({ env: { GROK_HOME: grokHome } });
  const searchDbPath = resolveGrokSearchDbPath({ env: { GROK_HOME: grokHome } });
  const activeSessionsPath = resolveGrokActiveSessionsPath({
    env: { GROK_HOME: grokHome },
  });

  // 1. 索引表不兼容抛出 schema_incompatible。
  mkdirSync(sessionsDir, { recursive: true });
  const badDb = new DatabaseSync(searchDbPath);
  badDb.exec("CREATE TABLE session_docs (wrong_col TEXT);");
  badDb.close();
  const badAdapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
  });
  await assert.rejects(
    () => badAdapter.listSessions(),
    (err) => err?.code === "schema_incompatible",
  );
  rmSync(searchDbPath, { force: true });

  writeSessionFiles(sessionsDir, "/tmp/proj", SESSION_A, {
    summary: {
      info: { id: SESSION_A, cwd: "/tmp/proj" },
      generated_title: "错误测试",
      updated_at: "2026-12-28T02:00:00Z",
      num_messages: 1,
    },
    lines: [
      { type: "user", prompt_index: 0, content: [{ type: "text", text: "hi" }] },
    ],
  });

  // 2. 权限被拒返回清晰中文提示。
  const permAdapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    pollIntervalMs: 10,
    runner: async () => ({
      code: 0,
      stdout: JSON.stringify({
        text: "",
        stopReason: "PermissionDenied",
        sessionId: SESSION_A,
        error: "Tool execution denied by permission mode",
      }),
      stderr: "",
      timedOut: false,
    }),
  });
  const permRes = await permAdapter.sendMessage(SESSION_A, "删除文件");
  assert.equal(permRes.status, "failed");
  assert.match(permRes.error, /权限.*拒绝|--always-approve/);

  // 3. 未登录 / 401 返回 grok login 提示。
  const authAdapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    pollIntervalMs: 10,
    runner: async () => ({
      code: 1,
      stdout: "",
      stderr: "Error: Not logged in. Please run `grok login`.\n",
      timedOut: false,
    }),
  });
  const authRes = await authAdapter.sendMessage(SESSION_A, "hello");
  assert.equal(authRes.status, "failed");
  assert.match(authRes.error, /grok login/);

  // 4. 超时返回 unknown。
  const timeoutAdapter = createGrokAdapter({
    sessionsDir,
    searchDbPath,
    activeSessionsPath,
    pollIntervalMs: 10,
    runner: async () => ({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    }),
  });
  const timeoutRes = await timeoutAdapter.sendMessage(SESSION_A, "slow");
  assert.equal(timeoutRes.status, "unknown");
  assert.match(timeoutRes.error, /超时/);

  // 5. parseGrokJsonOutput 容忍前置非 JSON 警告行。
  const parsed = parseGrokJsonOutput(
    "Warning: something\n{\"text\":\"答案\",\"stopReason\":\"EndTurn\",\"sessionId\":\"abc12345\"}\n",
  );
  assert.equal(parsed?.text, "答案");
  assert.equal(parsed?.sessionId, "abc12345");
});
