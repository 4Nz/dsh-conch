import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHermesAdapter } from "../../lib/adapters/hermes/index.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createRelayService } from "../../lib/services/relay.js";
import { openRelayStore } from "../../lib/storage/index.js";
import {
  HERMES_SESSION_ID_PATTERN,
  resolveHermesCommand,
  resolveHermesDbPath,
  resolveHermesHome,
  resolveHermesSkillsDir,
} from "../../lib/adapters/hermes/paths.js";

const SESSION_CLI = "20261029_105216_080a60";
const SESSION_CRON = "cron_95a9f5754495_20260513_220032";
const SESSION_ACP = "62524ccf-c858-4479-b97a-197502ac20ed";
const SESSION_SUBAGENT = "20261029_105500_sub123";
const SESSION_ARCHIVED = "20261029_105600_arc456";
const SESSION_ENCRYPTED = "20261029_105700_enc789";

function createHermesStateDb(dbPath, { sessions = [], messages = [], stateMeta = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      title TEXT,
      display_name TEXT,
      cwd TEXT,
      parent_session_id TEXT,
      started_at REAL NOT NULL,
      last_activity_at REAL,
      ended_at REAL,
      end_reason TEXT,
      message_count INTEGER DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      expiry_finalized INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT,
      tool_calls TEXT,
      finish_reason TEXT,
      timestamp REAL NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      _compressed_summary INTEGER NOT NULL DEFAULT 0
    );
  `);
  if (stateMeta.length > 0) {
    db.exec(`
      CREATE TABLE state_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const insertMeta = db.prepare(
      "INSERT INTO state_meta (key, value) VALUES (?, ?)",
    );
    for (const entry of stateMeta) {
      insertMeta.run(entry.key, entry.value);
    }
  }
  const insertSession = db.prepare(`
    INSERT INTO sessions (
      id, source, title, display_name, cwd, parent_session_id,
      started_at, last_activity_at, ended_at, end_reason, message_count, archived, hidden, expiry_finalized
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const s of sessions) {
    insertSession.run(
      s.id,
      s.source ?? "cli",
      s.title ?? null,
      s.displayName ?? null,
      s.cwd ?? null,
      s.parentSessionId ?? null,
      s.startedAt ?? 1796000000,
      s.lastActivityAt ?? null,
      s.endedAt ?? null,
      s.endReason ?? null,
      s.messageCount ?? 2,
      s.archived ? 1 : 0,
      s.hidden ? 1 : 0,
      s.expiryFinalized ? 1 : 0,
    );
  }
  const insertMsg = db.prepare(`
    INSERT INTO messages (
      session_id, role, content, tool_calls, finish_reason, timestamp, active, _compressed_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const m of messages) {
    insertMsg.run(
      m.sessionId,
      m.role,
      m.content ?? null,
      m.toolCalls ?? null,
      m.finishReason ?? null,
      m.timestamp ?? 1796000010,
      m.active === false ? 0 : 1,
      m.compressedSummary ? 1 : 0,
    );
  }
  db.close();
}

test("Hermes 路径解析与会话 ID 校验：兼容 POSIX、Windows 与多格式 ID", () => {
  assert.equal(HERMES_SESSION_ID_PATTERN.test(SESSION_CLI), true);
  assert.equal(HERMES_SESSION_ID_PATTERN.test(SESSION_CRON), true);
  assert.equal(HERMES_SESSION_ID_PATTERN.test(SESSION_ACP), true);
  assert.equal(HERMES_SESSION_ID_PATTERN.test("../bad"), false);
  assert.equal(HERMES_SESSION_ID_PATTERN.test("a b"), false);

  assert.equal(
    resolveHermesSkillsDir({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
    "/Users/alice/.hermes/skills",
  );
  assert.equal(
    resolveHermesDbPath({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { HERMES_HOME: "~/custom-hermes" },
    }),
    "/Users/alice/custom-hermes/state.db",
  );
  assert.equal(
    resolveHermesHome({
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
      env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
      existsFile: (p) => p === "C:\\Users\\Alice\\.hermes\\state.db",
    }),
    "C:\\Users\\Alice\\.hermes",
  );
  assert.equal(
    resolveHermesHome({
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
      env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
      existsFile: (p) => p === "C:\\Users\\Alice\\AppData\\Local\\hermes\\state.db",
    }),
    "C:\\Users\\Alice\\AppData\\Local\\hermes",
  );

  const macCli = resolveHermesCommand({
    platform: "darwin",
    homeDir: "/Users/alice",
    env: { PATH: "/usr/bin" },
    existsFile: (p) => p === "/Users/alice/.local/bin/hermes",
  });
  assert.equal(macCli.found, true);
  assert.equal(macCli.command, "/Users/alice/.local/bin/hermes");

  const winCli = resolveHermesCommand({
    platform: "win32",
    homeDir: "C:\\Users\\Alice",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", Path: "C:\\Windows\\System32" },
    existsFile: (p) => p === "C:\\Users\\Alice\\AppData\\Local\\hermes\\bin\\hermes.exe",
  });
  assert.equal(winCli.found, true);
  assert.equal(winCli.command, "C:\\Users\\Alice\\AppData\\Local\\hermes\\bin\\hermes.exe");
});

test("HermesAdapter：只读会话发现、增量游标、轮次完成与原消息进度关联", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-adapter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dbPath = join(dir, "state.db");
  createHermesStateDb(dbPath, {
    sessions: [
      { id: SESSION_CLI, source: "cli", title: "日志巡检", cwd: "/tmp/proj", startedAt: 1796000000, lastActivityAt: 1796000200, messageCount: 4 },
      { id: SESSION_CRON, source: "cron", title: null, cwd: null, startedAt: 1796000100, lastActivityAt: 1796000150, messageCount: 2 },
      { id: SESSION_ACP, source: "acp", title: null, cwd: null, startedAt: 1796000300, messageCount: 0 },
      { id: SESSION_SUBAGENT, source: "subagent", title: "子代理", startedAt: 1796000400, messageCount: 2 },
      { id: SESSION_ARCHIVED, source: "cli", title: "旧归档", startedAt: 1796000500, archived: true, messageCount: 2 },
      { id: SESSION_ENCRYPTED, source: "cli", title: "加密会话", startedAt: 1796000050, messageCount: 2 },
    ],
    messages: [
      { sessionId: SESSION_CLI, role: "session_meta", content: "meta", timestamp: 1796000001 },
      { sessionId: SESSION_CLI, role: "user", content: "检查今日错误日志", timestamp: 1796000010 },
      { sessionId: SESSION_CLI, role: "assistant", content: "正在查询", toolCalls: '[{"id":"1"}]', finishReason: "tool_calls", timestamp: 1796000020 },
      { sessionId: SESSION_CLI, role: "tool", content: "ok", timestamp: 1796000030 },
      { sessionId: SESSION_CLI, role: "assistant", content: "今日无 5xx 错误。", finishReason: "stop", timestamp: 1796000040 },
      { sessionId: SESSION_CRON, role: "user", content: "每日汇总任务\n\n[接力来源]\n{}", timestamp: 1796000110 },
      { sessionId: SESSION_CRON, role: "assistant", content: "汇总完成", finishReason: "stop", timestamp: 1796000120 },
      { sessionId: SESSION_ENCRYPTED, role: "user", content: "enc:v1:abcdef", timestamp: 1796000060 },
      { sessionId: SESSION_ENCRYPTED, role: "assistant", content: "enc:v1:123456", finishReason: "stop", timestamp: 1796000070 },
    ],
  });

  const adapter = createHermesAdapter({
    dbPath,
    runner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  });

  const sessions = await adapter.listSessions({ limit: 10 });
  assert.deepEqual(
    sessions.map((s) => s.id),
    [SESSION_CLI, SESSION_CRON, SESSION_ENCRYPTED],
  );
  assert.equal(sessions[0].title, "日志巡检");
  assert.equal(sessions[0].cwd, "/tmp/proj");
  assert.equal(sessions[0].send_allowed, true);
  assert.equal(sessions[0].last_activity_at, 1796000200 * 1000);
  // 无标题会话自动回退剥离来源后缀的首条用户消息。
  assert.equal(sessions[1].title, "每日汇总任务");

  const snap1 = await adapter.snapshot(SESSION_CLI, null, { incremental: true });
  assert.equal(snap1.closed, false);
  assert.equal(snap1.send_allowed, true);
  assert.equal(snap1.status_context?.runtime_source, "hermes_history_reader");
  assert.equal(snap1.last_reply, "今日无 5xx 错误。");
  assert.equal(snap1.finished_turn?.result, "completed");
  assert.equal(snap1.events?.length, 3);

  // 追加一轮新对话后增量只返回新消息。
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO messages (session_id, role, content, finish_reason, timestamp) VALUES (?, ?, ?, ?, ?)",
  ).run(SESSION_CLI, "user", "顺便看下磁盘空间", null, 1796000300);
  db.prepare(
    "INSERT INTO messages (session_id, role, content, finish_reason, timestamp) VALUES (?, ?, ?, ?, ?)",
  ).run(SESSION_CLI, "assistant", "磁盘使用率 42%。", "stop", 1796000310);
  db.close();

  const inc = await adapter.incremental(SESSION_CLI, snap1.cursor);
  assert.equal(inc.closed, false);
  assert.equal(inc.events.length, 2);
  assert.equal(inc.events[1].text, "磁盘使用率 42%。");

  // messageProgress 精准关联原消息和最终回复。
  const progress = await adapter.messageProgress(SESSION_CLI, {
    message_id: "m1",
    content: "顺便看下磁盘空间",
    external_ref: `hermes-after:${snap1.cursor.uuid.split(":")[1]}`,
    created_at: 1796000290 * 1000,
  });
  assert.equal(progress.status, "completed");
  assert.equal(progress.reply, "磁盘使用率 42%。");

  // 归档会话与加密会话边界处理。
  const archivedSnap = await adapter.snapshot(SESSION_ARCHIVED);
  assert.equal(archivedSnap.closed, true);
  const encSnap = await adapter.snapshot(SESSION_ENCRYPTED);
  assert.match(encSnap.runtime_error ?? "", /加密/);
  assert.equal(encSnap.last_reply, null);
  const encProg = await adapter.messageProgress(SESSION_ENCRYPTED, {
    message_id: "m2",
    content: "hi",
    external_ref: null,
    created_at: 1796000050 * 1000,
  });
  assert.equal(encProg.status, "unknown");
  assert.match(encProg.note, /加密/);
});

test("HermesAdapter：无头续接不要求打开会话，写入即返回 sent，且并发写自动串行", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-send-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dbPath = join(dir, "state.db");
  const cwd = join(dir, "workspace");
  mkdirSync(cwd, { recursive: true });
  createHermesStateDb(dbPath, {
    sessions: [
      { id: SESSION_CLI, source: "cli", title: "辅助会话", cwd, startedAt: 1796000000, messageCount: 2 },
    ],
    messages: [
      { sessionId: SESSION_CLI, role: "user", content: "初始问题", timestamp: 1796000010 },
      { sessionId: SESSION_CLI, role: "assistant", content: "初始回复", finishReason: "stop", timestamp: 1796000020 },
    ],
  });

  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const adapter = createHermesAdapter({
    dbPath,
    pollIntervalMs: 15,
    acceptTimeoutMs: 2000,
    runner: async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd, input: opts?.input });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 30));
        const db = new DatabaseSync(dbPath);
        db.prepare(
          "INSERT INTO messages (session_id, role, content, finish_reason, timestamp) VALUES (?, ?, ?, ?, ?)",
        ).run(SESSION_CLI, "user", opts?.input ?? "", null, Date.now() / 1000);
        db.prepare(
          "INSERT INTO messages (session_id, role, content, finish_reason, timestamp) VALUES (?, ?, ?, ?, ?)",
        ).run(SESSION_CLI, "assistant", `已收到：${opts?.input}`, "stop", Date.now() / 1000 + 1);
        db.close();
        await new Promise((r) => setTimeout(r, 40));
        return { code: 0, stdout: `已收到：${opts?.input}\n`, stderr: `\nsession_id: ${SESSION_CLI}\n`, timedOut: false };
      } finally {
        inFlight -= 1;
      }
    },
  });

  // 即使外部 HTTP 传入 visibleOnly: true，Hermes 也直接无头续接，不要求打开桌面/终端会话。
  // 无冻结 launch_request 记录时，不无条件附加 --accept-hooks / --pass-session-id。
  const sent = await adapter.sendMessage(SESSION_CLI, "请总结最近报错", { visibleOnly: true });
  assert.equal(sent.status, "sent");
  assert.match(sent.external_ref ?? "", /^hermes:\d+$/);
  assert.deepEqual(calls[0].args, [
    "chat",
    "-Q",
    "--query-file",
    "-",
    "--resume",
    SESSION_CLI,
  ]);
  assert.equal(calls[0].cwd, cwd);
  assert.equal(calls[0].input, "请总结最近报错");
  assert.equal(maxInFlight, 1);

  const progress = await adapter.messageProgress(SESSION_CLI, {
    message_id: "m-send",
    content: "请总结最近报错",
    external_ref: sent.external_ref,
    created_at: Date.now() - 5000,
  });
  assert.equal(progress.status, "completed");
  assert.equal(progress.reply, "已收到：请总结最近报错");
});

test("HermesAdapter：表结构不兼容抛出 schema_incompatible，CLI 失败返回 failed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const badDb = join(dir, "bad.db");
  const db = new DatabaseSync(badDb);
  db.exec("CREATE TABLE sessions (only_col TEXT);");
  db.close();

  const badAdapter = createHermesAdapter({ dbPath: badDb });
  await assert.rejects(
    () => badAdapter.listSessions(),
    (err) => err?.code === "schema_incompatible",
  );

  const goodDb = join(dir, "good.db");
  createHermesStateDb(goodDb, {
    sessions: [{ id: SESSION_CLI, source: "cli", title: "测试", startedAt: 1796000000, messageCount: 1 }],
    messages: [{ sessionId: SESSION_CLI, role: "user", content: "hi", timestamp: 1796000010 }],
  });
  const failAdapter = createHermesAdapter({
    dbPath: goodDb,
    pollIntervalMs: 10,
    runner: async () => ({ code: 1, stdout: "", stderr: "Error: provider 401\n", timedOut: false }),
  });
  const res = await failAdapter.sendMessage(SESSION_CLI, "hello");
  assert.equal(res.status, "failed");
  assert.match(res.error, /provider 401/);
});

test("HermesAdapter：按冻结 launch_request 决定 resume 参数，策略冲突时自动剥离标志重试", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dbPath = join(dir, "state.db");
  const sidBoth = "local-11111111111111111111111111111111";
  const sidHooksOnly = "local-22222222222222222222222222222222";
  const sidChild = "local-33333333333333333333333333333333";
  const sidMismatch = "local-44444444444444444444444444444444";

  const wrapPolicy = (request) =>
    JSON.stringify({ policy: { request_json: JSON.stringify(request) } });

  createHermesStateDb(dbPath, {
    sessions: [
      { id: sidBoth, source: "oneshot", title: "双标志会话", startedAt: 1796000000, messageCount: 2 },
      { id: sidHooksOnly, source: "oneshot", title: "仅 accept_hooks", startedAt: 1796000010, messageCount: 2 },
      { id: sidChild, source: "oneshot", title: "压缩子会话", parentSessionId: sidHooksOnly, startedAt: 1796000020, messageCount: 2 },
      { id: sidMismatch, source: "oneshot", title: "策略冲突回退", startedAt: 1796000030, messageCount: 2 },
    ],
    messages: [
      { sessionId: sidBoth, role: "user", content: "init", timestamp: 1796000001 },
      { sessionId: sidHooksOnly, role: "user", content: "init", timestamp: 1796000011 },
      { sessionId: sidChild, role: "user", content: "init", timestamp: 1796000021 },
      { sessionId: sidMismatch, role: "user", content: "init", timestamp: 1796000031 },
    ],
    stateMeta: [
      { key: `gateway.local_policy.v1:${sidBoth}`, value: wrapPolicy({ accept_hooks: true, pass_session_id: true }) },
      { key: `gateway.local_policy.v1:${sidHooksOnly}`, value: wrapPolicy({ accept_hooks: true }) },
      { key: `gateway.local_policy.v1:${sidMismatch}`, value: wrapPolicy({ accept_hooks: true, pass_session_id: true }) },
    ],
  });

  const calls = [];
  const adapter = createHermesAdapter({
    dbPath,
    pollIntervalMs: 10,
    acceptTimeoutMs: 2000,
    runner: async (args, opts) => {
      calls.push(args);
      const targetSid = args[args.indexOf("--resume") + 1];
      if (targetSid === sidMismatch && args.includes("--pass-session-id")) {
        return {
          code: 2,
          stdout: "",
          stderr:
            "Error: Resume retains gateway session policy; creation overrides are unsupported on resume. --pass-session-id differs from this session's launch: resume without it, or start a new session to use it.\n",
          timedOut: false,
        };
      }
      const db = new DatabaseSync(dbPath);
      db.prepare(
        "INSERT INTO messages (session_id, role, content, finish_reason, timestamp) VALUES (?, ?, ?, ?, ?)",
      ).run(targetSid, "user", opts?.input ?? "", null, Date.now() / 1000);
      db.close();
      return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
    },
  });

  const r1 = await adapter.sendMessage(sidBoth, "msg-both");
  assert.equal(r1.status, "sent");
  assert.deepEqual(calls[0], [
    "chat", "-Q", "--query-file", "-", "--resume", sidBoth, "--accept-hooks", "--pass-session-id",
  ]);

  const r2 = await adapter.sendMessage(sidHooksOnly, "msg-hooks");
  assert.equal(r2.status, "sent");
  assert.deepEqual(calls[1], [
    "chat", "-Q", "--query-file", "-", "--resume", sidHooksOnly, "--accept-hooks",
  ]);

  const r3 = await adapter.sendMessage(sidChild, "msg-child");
  assert.equal(r3.status, "sent");
  assert.deepEqual(calls[2], [
    "chat", "-Q", "--query-file", "-", "--resume", sidChild, "--accept-hooks",
  ]);

  const r4 = await adapter.sendMessage(sidMismatch, "msg-retry");
  assert.equal(r4.status, "sent");
  assert.deepEqual(calls[3], [
    "chat", "-Q", "--query-file", "-", "--resume", sidMismatch, "--accept-hooks", "--pass-session-id",
  ]);
  assert.deepEqual(calls[4], [
    "chat", "-Q", "--query-file", "-", "--resume", sidMismatch, "--accept-hooks",
  ]);
});

test("HermesAdapter：expiry_finalized 与 session_read_only 返回清晰拒绝并引导新建会话", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-readonly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dbPath = join(dir, "state.db");
  const sidExpired = "20260917_115042_c5227f72";
  const sidReadOnly = "20260917_120000_ro123456";

  createHermesStateDb(dbPath, {
    sessions: [
      { id: sidExpired, source: "feishu", title: "过期飞书会话", startedAt: 1796000000, endedAt: 1798186422, endReason: "cli_close", expiryFinalized: true, messageCount: 2 },
      { id: sidReadOnly, source: "feishu", title: "历史只读会话", startedAt: 1796000050, expiryFinalized: false, messageCount: 2 },
    ],
    messages: [
      { sessionId: sidExpired, role: "user", content: "old", timestamp: 1796000001 },
      { sessionId: sidReadOnly, role: "user", content: "old2", timestamp: 1796000051 },
    ],
  });

  let invoked = 0;
  const adapter = createHermesAdapter({
    dbPath,
    pollIntervalMs: 10,
    runner: async () => {
      invoked += 1;
      return { code: 1, stdout: "", stderr: "Error: session_read_only\n", timedOut: false };
    },
  });

  const listed = await adapter.listSessions({ limit: 10 });
  const expiredEntry = listed.find((s) => s.id === sidExpired);
  assert.equal(expiredEntry?.send_allowed, false);
  assert.match(expiredEntry?.send_reason ?? "", /relay_create_session/);

  // 只读快照仍可读，同时标记 send_allowed: false。
  const snap = await adapter.snapshot(sidExpired);
  assert.equal(snap.closed, false);
  assert.equal(snap.send_allowed, false);

  const probe = await adapter.probeReceive(sidExpired);
  assert.equal(probe.status, "unready");
  assert.match(probe.hint ?? "", /relay_create_session/);

  // expiry_finalized=1 直接拒绝，不拉起 CLI。
  const expiredSend = await adapter.sendMessage(sidExpired, "继续");
  assert.equal(expiredSend.status, "rejected");
  assert.match(expiredSend.reason, /过期.*只读/);
  assert.match(expiredSend.reason, /relay_create_session/);
  assert.equal(invoked, 0);

  // CLI 返回 session_read_only 时转换为清晰的 rejected 提示。
  const roSend = await adapter.sendMessage(sidReadOnly, "继续");
  assert.equal(roSend.status, "rejected");
  assert.match(roSend.reason, /session_read_only/);
  assert.match(roSend.reason, /relay_create_session/);
  assert.equal(invoked, 1);

  // 叠加场景：先策略冲突自动去标志重试，再命中 session_read_only 时同样清晰拒绝。
  const comboCalls = [];
  const dbCombo = join(dir, "combo.db");
  createHermesStateDb(dbCombo, {
    sessions: [
      { id: sidReadOnly, source: "feishu", title: "叠加场景", startedAt: 1796000050, expiryFinalized: false, messageCount: 2 },
    ],
    messages: [
      { sessionId: sidReadOnly, role: "user", content: "old", timestamp: 1796000051 },
    ],
    stateMeta: [
      {
        key: `gateway.local_policy.v1:${sidReadOnly}`,
        value: JSON.stringify({
          policy: { request_json: JSON.stringify({ accept_hooks: true, pass_session_id: true }) },
        }),
      },
    ],
  });
  const comboAdapter = createHermesAdapter({
    dbPath: dbCombo,
    pollIntervalMs: 10,
    runner: async (args) => {
      comboCalls.push(args);
      if (args.includes("--pass-session-id")) {
        return {
          code: 2,
          stdout: "",
          stderr: "Error: Resume retains gateway session policy; creation overrides are unsupported on resume. --pass-session-id differs from this session's launch: resume without it, or start a new session to use it.\n",
          timedOut: false,
        };
      }
      return { code: 1, stdout: "", stderr: "Error: session_read_only\n", timedOut: false };
    },
  });
  const comboRes = await comboAdapter.sendMessage(sidReadOnly, "继续");
  assert.equal(comboRes.status, "rejected");
  assert.match(comboRes.reason, /session_read_only/);
  assert.equal(comboCalls.length, 2);
  assert.equal(comboCalls[1].includes("--pass-session-id"), false);
});

test("HermesAdapter：createSession 新建无头会话解析 session_id 并支持 Relay create_session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hermes-create-"));
  let store;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const dbPath = join(dir, "state.db");
  const cwd = join(dir, "project");
  mkdirSync(cwd, { recursive: true });
  const resolvedCwd = await realpath(cwd);
  createHermesStateDb(dbPath);

  const calls = [];
  const createdId = "local-1702fd95ef1330f01b6ea8b30dc0e23184b25311731a987a90a7df774decf4de";
  const adapter = createHermesAdapter({
    dbPath,
    createTimeoutMs: 5000,
    runner: async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd, input: opts?.input });
      const db = new DatabaseSync(dbPath);
      db.prepare(
        "INSERT OR REPLACE INTO sessions (id, source, title, cwd, started_at, last_activity_at, message_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(createdId, "oneshot", "新专用会话", resolvedCwd, 1798500000, 1798500001, 2);
      db.close();
      return {
        code: 0,
        stdout: "就绪\n",
        stderr: `Session: local-initial000000\n\nsession_id: ${createdId}\n`,
        timedOut: false,
      };
    },
  });

  assert.equal(adapter.capabilities().createSession, true);

  await assert.rejects(
    () => adapter.createSession({ cwd: "relative/path" }),
    (err) => err?.code === "invalid_input",
  );
  await assert.rejects(
    () => adapter.createSession({ cwd: join(dir, "missing-dir") }),
    (err) => err?.code === "invalid_input",
  );

  const session = await adapter.createSession({ cwd });
  assert.equal(session.id, createdId);
  assert.equal(session.cwd, resolvedCwd);
  assert.equal(session.title, "新专用会话");
  assert.equal(session.send_allowed, true);
  assert.deepEqual(calls[0].args, [
    "chat",
    "-Q",
    "--query-file",
    "-",
    "--in",
    resolvedCwd,
    "--accept-hooks",
    "--pass-session-id",
  ]);
  assert.equal(calls[0].cwd, resolvedCwd);
  assert.ok((calls[0].input ?? "").length > 0);

  // 通过 RelayService create_session 端点调用，验证端到端接通。
  store = openRelayStore({ dataDir: join(dir, "relay-db") });
  const relay = createRelayService({
    store,
    adapters: createAdapterRegistry([adapter]),
    subscriptions: { inspect: async () => { throw new Error("unused"); } },
    checks: { check: async () => { throw new Error("unused"); } },
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
  });
  const viaRelay = await relay.call("create_session", { agent: "hermes", cwd });
  assert.equal(viaRelay.ok, true);
  assert.equal(viaRelay.value.id, createdId);

  // 仅打印 Session: 行时也能回退解析；无 session_id 时报 parse_error；失败/超时报 unavailable。
  const fallbackAdapter = createHermesAdapter({
    dbPath,
    runner: async () => ({ code: 0, stdout: "ok\n", stderr: "Session: local-fallback123456\n", timedOut: false }),
  });
  assert.equal((await fallbackAdapter.createSession({ cwd })).id, "local-fallback123456");

  const missingIdAdapter = createHermesAdapter({
    dbPath,
    runner: async () => ({ code: 0, stdout: "ok\n", stderr: "", timedOut: false }),
  });
  await assert.rejects(
    () => missingIdAdapter.createSession({ cwd }),
    (err) => err?.code === "parse_error",
  );

  const failCreateAdapter = createHermesAdapter({
    dbPath,
    runner: async () => ({ code: 1, stdout: "", stderr: "Error: gateway down\n", timedOut: false }),
  });
  await assert.rejects(
    () => failCreateAdapter.createSession({ cwd }),
    (err) => err?.code === "unavailable" && /gateway down/.test(err.message),
  );
});
