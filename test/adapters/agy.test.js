import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAgyAdapter } from "../../lib/adapters/agy/index.js";
import {
  createCliPresenceChecker,
  parseLsofPnOutput,
} from "../../lib/adapters/agy/cli-presence.js";
import {
  detectAgyDesktopBinary,
  resolveAgyCommand,
  resolveAgySkillsDir,
  uriToFilePath,
} from "../../lib/adapters/agy/paths.js";
import { agyMessageProgress, parseAgyTranscript } from "../../lib/adapters/agy/transcript.js";
import { createAgyBridgeService } from "../../lib/services/agy-bridge.js";
import { createAgyBridgeRoutes } from "../../lib/services/agy-bridge-http.js";
import { startAgyBridgeClient } from "../../lib/agy-bridge/server.js";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION_CHILD = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SESSION_ARCHIVED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function createSummariesDb(dir, rows, archivedIds = []) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE conversations_fts (
      conversation_id TEXT,
      archived INTEGER
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, source, project_id, parent_conversation_id, nesting_depth, not_fully_idle, killed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      r.id,
      r.title ?? "",
      r.preview ?? "",
      r.stepCount ?? 2,
      r.time ?? "2026-11-26 06:00:00+00:00",
      JSON.stringify(r.workspaceUris ?? []),
      r.status ?? "CASCADE_RUN_STATUS_IDLE",
      r.source ?? "",
      r.projectId ?? "",
      r.parentId ?? "",
      r.nestingDepth ?? 0,
      r.notFullyIdle ? 1 : 0,
      r.killed ? 1 : 0,
    );
  }
  const insertFts = db.prepare("INSERT INTO conversations_fts(conversation_id, archived) VALUES (?, ?)");
  for (const r of rows) {
    insertFts.run(r.id, archivedIds.includes(r.id) ? 1 : 0);
  }
  db.close();
}

function writeTranscript(dataDir, sessionId, steps, fullSteps = null) {
  const logsDir = join(dataDir, "brain", sessionId, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, "transcript.jsonl"),
    steps.map((s) => JSON.stringify(s)).join("\n") + "\n",
  );
  if (fullSteps) {
    writeFileSync(
      join(logsDir, "transcript_full.jsonl"),
      fullSteps.map((s) => JSON.stringify(s)).join("\n") + "\n",
    );
  }
}

test("跨平台路径解析：兼容 Windows 与 macOS 的配置目录、CLI 与 file URI", () => {
  assert.equal(
    resolveAgySkillsDir({ platform: "win32", homeDir: "C:\\Users\\Alice", env: {} }),
    "C:\\Users\\Alice\\.gemini\\config\\skills",
  );
  assert.equal(
    resolveAgySkillsDir({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
    "/Users/alice/.gemini/config/skills",
  );

  const winCli = resolveAgyCommand({
    platform: "win32",
    homeDir: "C:\\Users\\Alice",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", Path: "C:\\Windows\\System32" },
    existsFile: (p) => p === "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe",
  });
  assert.equal(winCli.found, true);
  assert.equal(winCli.command, "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe");

  const macApp = detectAgyDesktopBinary({
    platform: "darwin",
    homeDir: "/Users/alice",
    env: {},
    existsFile: (p) => p === "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
  });
  assert.equal(macApp, "/Applications/Antigravity.app/Contents/Resources/bin/language_server");

  assert.equal(uriToFilePath("file:///C:/Users/Alice/project"), "C:\\Users\\Alice\\project");
  if (process.platform !== "win32") {
    assert.equal(uriToFilePath("file:///Users/alice/project"), "/Users/alice/project");
  }
});

test("Transcript 解析：恢复 transcript_full 截断字段，区分外部注入消息与内部任务唤醒", () => {
  const compact = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-26T06:00:00Z",
      content: "<USER_REQUEST>\n首条任务\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-26T06:00:05Z",
      content: "截断预览",
      truncated_fields: ["content"],
    },
    {
      step_index: 2,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-11-26T06:00:10Z",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T06:00:10Z sender=${SESSION_A}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: test\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-11-26T06:00:20Z",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T06:00:20Z sender=${SESSION_B} priority=MESSAGE_PRIORITY_HIGH content=外部追加任务\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-26T06:00:25Z",
      content: "追加任务完成",
    },
  ];
  const full = [
    compact[0],
    { ...compact[1], content: "完整首轮回复正文", truncated_fields: undefined },
  ];

  const parsed = parseAgyTranscript(
    compact.map((x) => JSON.stringify(x)).join("\n") + '\n{"incomplete_trailing',
    full.map((x) => JSON.stringify(x)).join("\n"),
  );
  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.entries[0].kind, "user");
  assert.equal(parsed.entries[0].text, "首条任务");
  assert.equal(parsed.entries[1].text, "完整首轮回复正文");
  assert.equal(parsed.entries[2].kind, "user");
  assert.equal(parsed.entries[2].injected, true);
  assert.equal(parsed.entries[2].text, "外部追加任务");
  assert.equal(parsed.last_reply, "追加任务完成");
});

test("AgyAdapter：会话列表排除归档与子会话，支持增量游标、快照与原消息进度关联", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-adapter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appDir = join(root, ".gemini", "antigravity");
  const cliDir = join(root, ".gemini", "antigravity-cli");
  const configDir = join(root, ".gemini", "config");
  mkdirSync(join(configDir, "projects"), { recursive: true });
  writeFileSync(
    join(configDir, "projects", "proj-1.json"),
    JSON.stringify({
      id: "proj-1",
      projectResources: { resources: [{ gitFolder: { folderUri: "file:///Users/demo/repo-b" } }] },
    }),
  );

  createSummariesDb(
    appDir,
    [
      {
        id: SESSION_A,
        title: "桌面主会话",
        time: "2026-11-26 06:10:00+00:00",
        workspaceUris: ["file:///Users/demo/repo-a"],
      },
      {
        id: SESSION_CHILD,
        title: "内部子会话",
        time: "2026-11-26 06:11:00+00:00",
        parentId: SESSION_A,
        nestingDepth: 1,
      },
      {
        id: SESSION_ARCHIVED,
        title: "已归档会话",
        time: "2026-11-26 06:12:00+00:00",
      },
    ],
    [SESSION_ARCHIVED],
  );

  createSummariesDb(cliDir, [
    {
      id: SESSION_B,
      title: "CLI 会话",
      time: "2026-11-26 06:05:00+00:00",
      projectId: "proj-1",
    },
  ]);

  writeTranscript(appDir, SESSION_A, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T06:09:00Z", content: "<USER_REQUEST>第一轮</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T06:09:10Z", content: "第一轮回复" },
    { step_index: 2, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-26T06:10:00Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T06:10:00Z sender=${SESSION_B} priority=MESSAGE_PRIORITY_HIGH content=接力委托\n</SYSTEM_MESSAGE>` },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T06:10:05Z", content: "接力回复完成" },
  ]);

  const adapter = createAgyAdapter({ homeDir: root, env: {}, runner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }) });
  const sessions = await adapter.listSessions();
  assert.deepEqual(sessions.map((s) => s.id), [SESSION_A, SESSION_B]);
  assert.equal(sessions[0].send_allowed, false);
  assert.equal(sessions[1].send_allowed, true);
  if (process.platform !== "win32") {
    assert.equal(sessions[0].cwd, "/Users/demo/repo-a");
    assert.equal(sessions[1].cwd, "/Users/demo/repo-b");
  }

  const archivedSnap = await adapter.snapshot(SESSION_ARCHIVED);
  assert.equal(archivedSnap.closed, true);

  const page = await adapter.incremental(SESSION_A, { uuid: "agy:1", timestamp: Date.parse("2026-11-26T06:09:10Z") });
  assert.equal(page.closed, false);
  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].text, "接力委托");
  assert.equal(page.events[1].text, "接力回复完成");

  const snap = await adapter.snapshot(SESSION_A, { uuid: "agy:1", timestamp: Date.parse("2026-11-26T06:09:10Z") });
  assert.deepEqual(snap.finished_turn, { result: "completed", external_ref: "agy:3" });

  const progress = await adapter.messageProgress(SESSION_A, {
    message_id: "m1",
    content: "接力委托",
    external_ref: "agy-after:1",
    created_at: Date.parse("2026-11-26T06:10:00Z") + 400,
  });
  assert.equal(progress.status, "completed");
  assert.equal(progress.reply, "接力回复完成");

  // 已退出的 CLI 会话在外部接力（visibleOnly）模式下通过 agy --conversation 续发原会话并核对原会话 ID。
  const cliCalls = [];
  const adapterWithCli = createAgyAdapter({
    homeDir: root,
    env: {},
    runner: async (args, opts) => {
      cliCalls.push({ args, opts });
      return {
        code: 0,
        stdout: [
          JSON.stringify({ event: "init", conversation_id: SESSION_B }),
          JSON.stringify({
            event: "step_update",
            step_update: { conversation_id: SESSION_B, step_index: 2, state: "DONE", step_type: "user_input" },
          }),
          JSON.stringify({ event: "result", result: { conversation_id: SESSION_B, status: "SUCCESS", response: "OK" } }),
        ].join("\n"),
        stderr: "",
        timedOut: false,
      };
    },
  });
  const resumedCli = await adapterWithCli.sendMessage(SESSION_B, "外部接力", { visibleOnly: true });
  assert.deepEqual(resumedCli, { status: "sent", external_ref: "agy:2" });
  assert.equal(cliCalls.length, 1);
  assert.deepEqual(cliCalls[0].args, ["--conversation", SESSION_B, "--output-format", "stream-json", "-p", "外部接力"]);
});

test("Transcript 解析：忽略 CLI 续发注入的 sender=system 重启提示，确保 messageProgress 正常取到回复", () => {
  const steps = [
    {
      step_index: 2,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-11T06:21:38Z",
      content: "<USER_REQUEST>\n续发任务正文\n</USER_REQUEST>",
    },
    {
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-11T06:21:38Z",
      content:
        "The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T06:21:38Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-11T06:21:39Z",
      content: "续发任务已完成",
    },
  ];
  const parsed = parseAgyTranscript(steps.map((s) => JSON.stringify(s)).join("\n"));
  assert.equal(parsed.entries.length, 2);
  const progress = agyMessageProgress(parsed, {
    message_id: "m-cli",
    content: "续发任务正文",
    external_ref: "agy:2",
    created_at: Date.parse("2026-12-11T06:21:38Z"),
  });
  assert.equal(progress.status, "completed");
  assert.equal(progress.reply, "续发任务已完成");
});

test("CliPresenceChecker：解析 lsof 持有 PID，区分在线持有、已退出与检查失败的保守 unknown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-presence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const presenceDir = join(root, "presence");
  mkdirSync(presenceDir, { recursive: true });
  writeFileSync(join(presenceDir, `${SESSION_A}.lock`), "");
  writeFileSync(join(presenceDir, `${SESSION_B}.lock`), "");

  const parsed = parseLsofPnOutput(
    `p42046\nf108\nn/private/tmp/presence/${SESSION_A}.lock\np99999\nf10\nn/private/tmp/presence/${SESSION_A}.lock\n`,
    99999,
  );
  assert.deepEqual(parsed.get(`${SESSION_A}.lock`), [42046]);

  const checker = createCliPresenceChecker({
    platform: "darwin",
    runCommand: async (_cmd, args) => {
      if (args.some((a) => a.includes(SESSION_A))) {
        return {
          code: 0,
          stdout: `p42046\nf108\nn${join(presenceDir, `${SESSION_A}.lock`)}\n`,
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 1, stdout: "", stderr: "", timedOut: false };
    },
  });
  const many = await checker.inspectMany(root, [SESSION_A, SESSION_B, SESSION_CHILD]);
  assert.equal(many.get(SESSION_A)?.state, "held");
  assert.deepEqual(many.get(SESSION_A)?.holderPids, [42046]);
  assert.equal(many.get(SESSION_B)?.state, "exited");
  assert.equal(many.get(SESSION_CHILD)?.state, "exited");

  // lsof 执行出错时必须保守返回 unknown（严禁误判为已退出）。
  const failClosed = createCliPresenceChecker({
    platform: "darwin",
    runCommand: async () => ({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: "ENOENT",
    }),
  });
  const unknown = await failClosed.inspect(root, SESSION_A);
  assert.equal(unknown.state, "unknown");
});

test("AgyAdapter CLI 路由：区分在线持有与已退出，严禁并发 resume，支持显式 Rex 投递与原会话校验", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-cli-send-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appDir = join(root, ".gemini", "antigravity");
  const cliDir = join(root, ".gemini", "antigravity-cli");
  createSummariesDb(appDir, [{ id: SESSION_A, title: "桌面会话" }]);
  createSummariesDb(cliDir, [
    { id: SESSION_B, title: "在线持有 CLI（空闲）", status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: false },
    { id: SESSION_CHILD, title: "在线运行中 CLI", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: true },
  ]);
  writeTranscript(cliDir, SESSION_B, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T06:00:00Z", content: "<USER_REQUEST>首轮</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-11T06:00:02Z", content: "完成" },
  ]);

  let presenceState = new Map([
    [SESSION_B, { state: "held", holderPids: [42046], lockPath: join(cliDir, "presence", `${SESSION_B}.lock`) }],
    [SESSION_CHILD, { state: "held", holderPids: [42099], lockPath: join(cliDir, "presence", `${SESSION_CHILD}.lock`) }],
  ]);
  const presence = {
    async inspect(_dir, id) {
      return presenceState.get(id.toLowerCase()) ?? { state: "exited", holderPids: [], lockPath: "" };
    },
    async inspectMany(_dir, ids) {
      return new Map(ids.map((id) => [id.toLowerCase(), presenceState.get(id.toLowerCase()) ?? { state: "exited", holderPids: [], lockPath: "" }]));
    },
  };

  let runnerCalls = 0;
  let rexCalls = 0;
  let rexBehavior = "inject_and_write";
  const adapter = createAgyAdapter({
    homeDir: root,
    env: {},
    presence,
    pollIntervalMs: 10,
    rexAcceptTimeoutMs: 120,
    runner: async (args) => {
      runnerCalls++;
      if (args.includes("返回错ID")) {
        return {
          code: 0,
          stdout: JSON.stringify({ event: "init", conversation_id: SESSION_A }) + "\n",
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: [
          JSON.stringify({ event: "init", conversation_id: SESSION_B }),
          JSON.stringify({
            event: "step_update",
            step_update: { conversation_id: SESSION_B, step_index: 2, state: "DONE", step_type: "user_input" },
          }),
        ].join("\n"),
        stderr: "",
        timedOut: false,
      };
    },
    rex: {
      async deliver({ holderPids, text }) {
        rexCalls++;
        assert.deepEqual(holderPids, [42046]);
        if (rexBehavior === "reject") {
          return { status: "rejected", reason: "未在 Rex 终端中找到持有该会话的面板" };
        }
        if (rexBehavior === "inject_and_write") {
          writeTranscript(cliDir, SESSION_B, [
            { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T06:00:00Z", content: "<USER_REQUEST>首轮</USER_REQUEST>" },
            { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-11T06:00:02Z", content: "完成" },
            { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T06:01:00Z", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
          ]);
        }
        return { status: "injected", blockId: "block:test-1", sessionId: "session:test-1" };
      },
    },
  });

  // 1) 在线持有但 DB 显示 idle 的 CLI 会话：listSessions/snapshot 必须标记 held=true 且禁止默认并发 resume。
  const snapHeld = await adapter.snapshot(SESSION_B);
  assert.equal(snapHeld.held, true);
  assert.equal(snapHeld.send_allowed, false);
  assert.match(snapHeld.send_reason ?? "", /PID 42046/);

  const defaultHeld = await adapter.sendMessage(SESSION_B, "不应并发 resume", { visibleOnly: true });
  assert.equal(defaultHeld.status, "rejected");
  assert.match(defaultHeld.reason, /严禁并发/);
  assert.equal(runnerCalls, 0);
  assert.equal(rexCalls, 0);

  // 2) 桌面会话拒绝 --rex。
  const desktopRex = await adapter.sendMessage(SESSION_A, "桌面不走rex", { visibleOnly: true, cliDelivery: "rex" });
  assert.equal(desktopRex.status, "rejected");
  assert.match(desktopRex.reason, /仅用于已打开的 Antigravity CLI/);

  // 3) 正在运行的 CLI 会话即使显式 --rex 也必须先拒绝，不触碰 Rex。
  const busyRex = await adapter.sendMessage(SESSION_CHILD, "运行中", { visibleOnly: true, cliDelivery: "rex" });
  assert.equal(busyRex.status, "rejected");
  assert.match(busyRex.reason, /正在运行/);
  assert.equal(rexCalls, 0);

  // 4) 在线持有且空闲的 CLI 会话，显式 --rex 找不到面板时返回 rejected。
  rexBehavior = "reject";
  const rexNotFound = await adapter.sendMessage(SESSION_B, "找面板失败", { visibleOnly: true, cliDelivery: "rex" });
  assert.equal(rexNotFound.status, "rejected");
  assert.equal(rexCalls, 1);
  assert.equal(runnerCalls, 0);

  // 5) 显式 --rex 注入后若超时未见落盘，必须返回 unknown（绝不伪装 rejected）。
  rexBehavior = "inject_no_transcript";
  const rexTimeout = await adapter.sendMessage(SESSION_B, "注入超时", { visibleOnly: true, cliDelivery: "rex" });
  assert.equal(rexTimeout.status, "unknown");
  assert.match(rexTimeout.error, /结果未知/);

  // 6) 显式 --rex 注入并在 transcript.jsonl 确认落盘后返回 sent + 步号引用。
  rexBehavior = "inject_and_write";
  const rexSent = await adapter.sendMessage(SESSION_B, "Rex 实投消息\n第二行", { visibleOnly: true, cliDelivery: "rex" });
  assert.deepEqual(rexSent, { status: "sent", external_ref: "agy:2" });
  assert.equal(runnerCalls, 0);

  // 7) 锁状态 unknown 时 fail-closed 拒绝，绝不并发 resume。
  presenceState.set(SESSION_B, { state: "unknown", holderPids: [], lockPath: "", detail: "lsof 不可用" });
  const unknownLock = await adapter.sendMessage(SESSION_B, "锁不明", { visibleOnly: true });
  assert.equal(unknownLock.status, "rejected");
  assert.match(unknownLock.reason, /无法确认/);
  assert.equal(runnerCalls, 0);

  // 8) 退出后的 CLI 会话：--rex 拒绝；默认续发校验原会话 ID，错 ID 返回 failed。
  presenceState.set(SESSION_B, { state: "exited", holderPids: [], lockPath: "" });
  const exitedRex = await adapter.sendMessage(SESSION_B, "退出不走rex", { visibleOnly: true, cliDelivery: "rex" });
  assert.equal(exitedRex.status, "rejected");
  assert.match(exitedRex.reason, /已退出/);
  assert.equal(runnerCalls, 0);

  const mismatched = await adapter.sendMessage(SESSION_B, "返回错ID", { visibleOnly: true });
  assert.equal(mismatched.status, "failed");
  assert.match(mismatched.error, /不匹配的会话 ID/);
  assert.equal(runnerCalls, 1);
});

test("AgyAdapter：桌面库存在 CLI 镜像摘要行时，仍优先路由至权威 antigravity-cli 运行面", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-cli-mirror-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appDir = join(root, ".gemini", "antigravity");
  const cliDir = join(root, ".gemini", "antigravity-cli");
  createSummariesDb(appDir, [
    {
      id: SESSION_B,
      title: "镜像 CLI 会话",
      source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      status: "CASCADE_RUN_STATUS_IDLE",
    },
  ]);
  createSummariesDb(cliDir, [
    {
      id: SESSION_B,
      title: "镜像 CLI 会话",
      source: "",
      status: "CASCADE_RUN_STATUS_IDLE",
    },
  ]);
  writeTranscript(cliDir, SESSION_B, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T06:00:00Z", content: "<USER_REQUEST>首轮</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-11T06:00:02Z", content: "CLI 原回复" },
  ]);

  const adapter = createAgyAdapter({
    homeDir: root,
    env: {},
    runner: async () => ({
      code: 0,
      stdout: JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: SESSION_B, step_index: 2, state: "DONE", step_type: "user_input" },
      }),
      stderr: "",
      timedOut: false,
    }),
  });

  const sessions = await adapter.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].send_allowed, true);

  const snap = await adapter.snapshot(SESSION_B);
  assert.equal(snap.last_reply, "CLI 原回复");
  assert.equal(snap.send_allowed, true);

  const sent = await adapter.sendMessage(SESSION_B, "经 CLI 续发", { visibleOnly: true });
  assert.deepEqual(sent, { status: "sent", external_ref: "agy:2" });
});

test("AgyBridge 端到端：Sidecar 长轮询、桌面会话发送、归档拒绝与派发后超时转 unknown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-bridge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appDir = join(root, ".gemini", "antigravity");
  createSummariesDb(appDir, [{ id: SESSION_A, title: "在线桌面会话" }]);
  writeTranscript(appDir, SESSION_A, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T06:00:00Z", content: "<USER_REQUEST>你好</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T06:00:02Z", content: "已就绪" },
  ]);

  const tokenFile = join(root, "bridge-token");
  writeFileSync(tokenFile, "secret-bridge-token\n");

  const agyBridge = createAgyBridgeService({ requestTimeoutMs: 200 });
  const routes = createAgyBridgeRoutes({
    agyBridge,
    credentials: { verify: (tok) => tok === "secret-bridge-token" },
    pollWaitMs: 500,
  });

  // 模拟本机 DSH Relay HTTP + Antigravity LanguageServer HTTP。
  let lsArchived = false;
  const agentapiCalls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url?.startsWith("/product.v1.ConversationService/")) {
      assert.equal(req.headers["x-antigravity-csrf-token"], "csrf-123");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          conversation: {
            id: SESSION_A,
            annotations: { title: "在线桌面会话", archived: lsArchived },
            state: { runState: "RUN_STATE_IDLE", updateTime: "2026-11-26T06:05:00Z" },
          },
        }),
      );
      return;
    }
    const handler = routes[req.url];
    const response = await handler(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: raw,
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const sidecar = startAgyBridgeClient({
    env: {
      DSH_AGENT_RELAY_PORT: String(port),
      AGENT_RELAY_AGY_TOKEN_FILE: tokenFile,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-123",
      ANTIGRAVITY_AGENTAPI_EXE: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
    },
    runAgentApi: async (exe, args) => {
      agentapiCalls.push({ exe, args });
      return { code: 0, stdout: '{"response":{"sendMessage":{}}}', stderr: "", timedOut: false };
    },
    log: () => {},
  });

  t.after(async () => {
    sidecar.stop();
    agyBridge.dispose();
    await new Promise((r) => server.close(r));
  });

  for (let i = 0; i < 30 && !agyBridge.isOnline(); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(agyBridge.isOnline(), true);

  const adapter = createAgyAdapter({ homeDir: root, env: {}, bridge: agyBridge });
  const snap = await adapter.snapshot(SESSION_A);
  assert.equal(snap.runtime, "idle");
  assert.equal(snap.send_allowed, true);
  assert.equal(snap.status_context?.runtime_source, "agy_bridge");

  const sent = await adapter.sendMessage(SESSION_A, "来自外部 Agent 的消息", { visibleOnly: true });
  assert.deepEqual(sent, { status: "sent", external_ref: "agy-after:1" });
  assert.equal(agentapiCalls.length, 1);
  assert.deepEqual(agentapiCalls[0].args, ["agentapi", "send-message", SESSION_A, "来自外部 Agent 的消息"]);

  lsArchived = true;
  const rejected = await adapter.sendMessage(SESSION_A, "归档后发送", { visibleOnly: true });
  assert.equal(rejected.status, "rejected");

  // 验证派发后 Sidecar 未回执时标记为 unknown，防止盲目重发。
  const isolatedBridge = createAgyBridgeService({ requestTimeoutMs: 60 });
  void isolatedBridge.poll({ pid: 9999, app_data_dir: "antigravity", version: "1.0" }, 500);
  const timeoutOutcome = await isolatedBridge.sendMessage(SESSION_A, "超时消息");
  assert.equal(timeoutOutcome.status, "unknown");
  isolatedBridge.dispose();
});

test("AgyAdapter：本地索引表结构变更时抛出 schema_incompatible 错误", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-agy-schema-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, ".gemini", "antigravity");
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE renamed_summaries (id TEXT PRIMARY KEY);");
  db.close();
  const adapter = createAgyAdapter({ homeDir: root, env: {} });
  await assert.rejects(
    () => adapter.listSessions(),
    (error) => error?.code === "schema_incompatible" && /表结构已变更/.test(error?.message ?? ""),
  );
});
