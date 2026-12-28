import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openRelayStore } from "../../lib/storage/index.js";
import {
  createClaudeChannelService,
  hasClaudeChannelFlag,
  isClaudeProcessCommand,
} from "../../lib/services/claude-channel.js";
import { createClaudeAdapter } from "../../lib/adapters/claude/index.js";
import { createCodexAdapter } from "../../lib/adapters/codex/index.js";
import { createAgyAdapter } from "../../lib/adapters/agy/index.js";
import { createHermesAdapter } from "../../lib/adapters/hermes/index.js";
import { createGrokAdapter } from "../../lib/adapters/grok/index.js";
import { createDoubaoAdapter } from "../../lib/adapters/doubao/index.js";
import { createAdapterRegistry } from "../../lib/adapters/registry.js";
import { createRelayService } from "../../lib/services/relay.js";

const S1 = "11111111-1111-4111-8111-111111111111";

test("hasClaudeChannelFlag 精确识别 channel 启动参数", () => {
  assert.equal(
    hasClaudeChannelFlag(
      "claude --dangerously-load-development-channels server:agent-relay --resume abc",
    ),
    true,
  );
  assert.equal(
    hasClaudeChannelFlag(
      "node claude.js --dangerously-load-development-channels=server:foo,server:agent-relay",
    ),
    true,
  );
  assert.equal(
    hasClaudeChannelFlag("claude --channels 'server:agent-relay'"),
    true,
  );
  assert.equal(hasClaudeChannelFlag("claude --resume abc"), false);
  assert.equal(
    hasClaudeChannelFlag(
      "claude --dangerously-load-development-channels server:other-plugin",
    ),
    false,
  );
  assert.equal(hasClaudeChannelFlag(""), false);
  assert.equal(isClaudeProcessCommand("claude --resume abc"), true);
  assert.equal(
    isClaudeProcessCommand("/opt/homebrew/bin/claude --dangerously-load-development-channels server:agent-relay"),
    true,
  );
  assert.equal(
    isClaudeProcessCommand('"C:\\Users\\me\\npm\\claude.exe" --resume abc'),
    true,
  );
  assert.equal(
    isClaudeProcessCommand("node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
    true,
  );
  assert.equal(isClaudeProcessCommand("[rcu_tasks_kthread]"), false);
  assert.equal(isClaudeProcessCommand("/usr/libexec/opendirectoryd"), false);
});

test("Claude 进程缺少 channel 参数时，探针零污染秒拒且不产生 sent 阻塞", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-probe-noflag-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 1_000_000 };
  let currentPid = 101;
  const argvByPid = new Map([
    [101, "claude --resume 11111111-1111-4111-8111-111111111111"],
    [
      202,
      "claude --dangerously-load-development-channels server:agent-relay --resume 11111111-1111-4111-8111-111111111111",
    ],
  ]);
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => [{ pid: currentPid, sessionId: S1, status: "idle" }],
    readProcessArgs: async (pid) => argvByPid.get(pid) ?? null,
    now: () => clock.now,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 即使 MCP 长轮询在线，缺少 channel 启动参数也会被探针明确识别并拒绝。
  const poll1 = channel.poll({ pid: 101, session_id: S1, version: "1.0.0" }, 500);
  const probe1 = await channel.probeReceive(S1);
  assert.equal(probe1.status, "unready");
  assert.equal(probe1.method, "claude_pid_argv_probe");
  assert.equal(probe1.process_key, `claude:pid:101:session:${S1}`);
  assert.equal(probe1.blocked?.reason, "no_channel_flag");
  assert.match(probe1.reason ?? "", /--dangerously-load-development-channels/);

  const accepted1 = await channel.accept(S1);
  assert.equal(accepted1.status, "rejected");
  assert.match(accepted1.reason, /--dangerously-load-development-channels/);

  // 退出旧进程并以新 PID 202 带 channel 参数重启后，旧探测态自动失效并重新探测通过。
  currentPid = 202;
  const poll2 = channel.poll({ pid: 202, session_id: S1, version: "1.0.0" }, 500);
  const probe2 = await channel.probeReceive(S1);
  assert.equal(probe2.status, "ready");
  assert.equal(probe2.method, "claude_pid_argv_probe");
  assert.equal(probe2.process_key, `claude:pid:202:session:${S1}`);
  assert.equal(probe2.blocked, null);
  assert.deepEqual(await channel.accept(S1), { status: "queued" });

  channel.dispose();
  await Promise.all([poll1, poll2]);
});

test("Claude 队头未 ack 超过阈值、连续未观察到与离线队列快速暴露，且换 PID 自动失效", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-probe-hol-"));
  const store = openRelayStore({ dataDir });
  const clock = { now: 2_000_000 };
  let liveAgents = [{ pid: 10, sessionId: S1, status: "idle" }];
  let inspectStatus = "observed";
  const channel = createClaudeChannelService({
    store,
    listAgents: async () => liveAgents,
    inspectMessage: async () => ({ status: inspectStatus, reply: null }),
    readProcessArgs: async () => null,
    now: () => clock.now,
    idleInspectGraceMs: 1_000,
    unreceivedTimeoutMs: 10_000,
    unreceivedStrikeLimit: 2,
    headBlockThresholdMs: 30_000,
    offlineQueueTimeoutMs: 60_000,
  });
  t.after(() => {
    channel.dispose();
    store.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. 队头消息推送后持续空闲且未 ack 超过 headBlockThresholdMs：探针暴露阻塞消息 ID 和时长并拒绝后续盲排。
  store.messages.create({
    id: "m-head",
    agent: "claude",
    external_session_id: S1,
    content: "队头消息",
    created_at: clock.now,
    status: "queued",
  });
  const pushed = await channel.poll({ pid: 10, session_id: S1, version: null }, 500);
  assert.deepEqual(pushed.map((m) => m.msg_id), ["m-head"]);
  const waiter = channel.poll({ pid: 10, session_id: S1, version: null }, 500);

  clock.now += 35_000;
  const blockedProbe = await channel.probeReceive(S1);
  assert.equal(blockedProbe.status, "unready");
  assert.equal(blockedProbe.blocked?.message_id, "m-head");
  assert.equal(blockedProbe.blocked?.reason, "waiting_ack");
  assert.equal(blockedProbe.blocked?.waiting_seconds, 35);
  // 不伪造 ack。
  assert.equal(store.messages.get("m-head").acked_at, null);

  // 2. 连续两次 unreceived_timeout 后该 PID 实例被标为 unready，后续排队消息快速失败不傻等 24 小时；换 PID 自动恢复。
  inspectStatus = "not_observed";
  await channel.probeReceive(S1); // 第 1 次 strike -> m-head 转 unknown
  assert.equal(store.messages.get("m-head").status, "unknown");
  store.messages.create({
    id: "m-second",
    agent: "claude",
    external_session_id: S1,
    content: "第二条",
    created_at: clock.now,
    status: "queued",
  });
  store.messages.create({
    id: "m-third",
    agent: "claude",
    external_session_id: S1,
    content: "第三条",
    created_at: clock.now + 1,
    status: "queued",
  });
  await channel.tick({ fresh: true });
  await waiter;
  assert.equal(store.messages.get("m-second").status, "sent");
  assert.equal(store.messages.get("m-third").status, "queued");

  clock.now += 12_000;
  const waiter2 = channel.poll({ pid: 10, session_id: S1, version: null }, 200);
  await channel.tick({ fresh: true });
  await waiter2;
  assert.equal(store.messages.get("m-second").status, "unknown");
  assert.equal(store.messages.get("m-third").status, "failed");
  assert.match(store.messages.get("m-third").error, /停止等待|未在会话记录中观察到/);

  const waiter3 = channel.poll({ pid: 10, session_id: S1, version: null }, 200);
  const unreadyAfterStrikes = await channel.probeReceive(S1);
  assert.equal(unreadyAfterStrikes.status, "unready");
  assert.equal(unreadyAfterStrikes.blocked?.reason, "unreceived_timeout");

  // 重启换新 PID 20 后，旧实例不健康态失效，新实例重新探测通过。
  liveAgents = [{ pid: 20, sessionId: S1, status: "idle" }];
  const waiterNew = channel.poll({ pid: 20, session_id: S1, version: null }, 200);
  const recovered = await channel.probeReceive(S1);
  assert.equal(recovered.status, "ready");
  assert.equal(recovered.process_key, `claude:pid:20:session:${S1}`);

  // 3. 目标进程离线超过 offlineQueueTimeoutMs 时，排队消息提前转 failed 而非等待 24 小时。
  channel.dispose();
  await Promise.all([waiter3, waiterNew]);

  const channel2 = createClaudeChannelService({
    store,
    listAgents: async () => [],
    now: () => clock.now,
    offlineQueueTimeoutMs: 60_000,
    queueTimeoutMs: 24 * 3600_000,
  });
  t.after(() => channel2.dispose());
  store.messages.create({
    id: "m-offline",
    agent: "claude",
    external_session_id: S1,
    content: "离线排队",
    created_at: clock.now,
    status: "queued",
  });
  clock.now += 65_000;
  await channel2.tick({ fresh: true });
  assert.equal(store.messages.get("m-offline").status, "failed");
  assert.match(store.messages.get("m-offline").error, /离线|退出/);
});

test("Codex、Agy、Hermes 与豆包声明接收探针能力并按各自边界返回结果", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-probe-adapters-"));

  // Codex: daemon 在线 -> ready；仅历史只读 stdio -> unready；专用会话 active -> unready。
  let codexTransport = "daemon";
  let codexStatus = "idle";
  const codexStore = openRelayStore({ dataDir: join(root, "codex-db") });
  t.after(() => {
    codexStore.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const codex = createCodexAdapter({
    bindings: codexStore.codexSessions,
    connect: async () => ({
      transport: codexTransport,
      async request(method) {
        if (method === "thread/read") {
          return { thread: { id: S1, status: { type: codexStatus } } };
        }
        return { data: [], nextCursor: null };
      },
      close() {},
    }),
  });
  assert.equal(codex.capabilities().receiveProbe, true);
  assert.equal((await codex.probeReceive(S1)).status, "ready");
  codexTransport = "stdio";
  const codexReadonly = await codex.probeReceive(S1);
  assert.equal(codexReadonly.status, "unready");
  assert.match(codexReadonly.reason ?? "", /daemon 不可达/);

  // Agy: 桌面 Sidecar 离线 -> unready；在线 -> ready。
  let bridgeOnline = false;
  const agy = createAgyAdapter({
    dataDirs: [join(root, "agy-empty")],
    bridge: {
      isOnline: () => bridgeOnline,
      getConversation: async () => ({
        found: true,
        archived: false,
        title: "桌面会话",
        summary: null,
        runState: "RUN_STATE_IDLE",
        projectId: null,
        updateTime: null,
      }),
      sendMessage: async () => ({ ok: true }),
    },
  });
  assert.equal(agy.capabilities().receiveProbe, true);
  assert.equal((await agy.probeReceive(S1)).status, "unready");
  bridgeOnline = true;
  assert.equal((await agy.probeReceive(S1)).status, "ready");

  // Hermes: CLI 可用且会话未归档 -> ready；不存在 -> unready。
  const hermesDb = join(root, "hermes.db");
  const db = new DatabaseSync(hermesDb);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      source TEXT,
      model TEXT,
      started_at REAL,
      ended_at REAL,
      archived INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      timestamp REAL
    );
    INSERT INTO sessions (id, title, source, started_at, archived, hidden)
    VALUES ('20261217_120000_abc123', '测试会话', 'cli', 1700000000, 0, 0);
  `);
  db.close();
  const hermes = createHermesAdapter({
    dbPath: hermesDb,
    runner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  });
  assert.equal(hermes.capabilities().receiveProbe, true);
  assert.equal((await hermes.probeReceive("20261217_120000_abc123")).status, "ready");
  assert.equal((await hermes.probeReceive("20261217_999999_missing")).status, "unready");

  // Grok: 空闲会话 -> ready；活跃 TUI 持有 -> unready；不存在 -> unready。
  const grokSessionsDir = join(root, "grok-sessions");
  const grokSessionDir = join(grokSessionsDir, encodeURIComponent("/tmp/proj"), S1);
  mkdirSync(grokSessionDir, { recursive: true });
  writeFileSync(
    join(grokSessionDir, "summary.json"),
    JSON.stringify({ info: { id: S1, cwd: "/tmp/proj" }, updated_at: "2026-12-28T02:00:00Z", num_messages: 1 }),
  );
  const grokActiveFile = join(root, "grok-active.json");
  let grokHeld = false;
  writeFileSync(grokActiveFile, JSON.stringify([{ session_id: S1, pid: 12345, cwd: "/tmp/proj" }]));
  const grok = createGrokAdapter({
    sessionsDir: grokSessionsDir,
    searchDbPath: join(grokSessionsDir, "session_search.sqlite"),
    activeSessionsPath: grokActiveFile,
    isPidAlive: () => grokHeld,
    runner: async () => ({ code: 0, stdout: "{}", stderr: "", timedOut: false }),
  });
  assert.equal(grok.capabilities().receiveProbe, true);
  assert.equal((await grok.probeReceive(S1)).status, "ready");
  grokHeld = true;
  const grokHeldProbe = await grok.probeReceive(S1);
  assert.equal(grokHeldProbe.status, "unready");
  assert.equal(grokHeldProbe.process_key, `grok:pid:12345:session:${S1}`);
  assert.equal((await grok.probeReceive("22222222-2222-4222-8222-222222222222")).status, "unready");

  // 豆包: 明确声明不支持云端接收探针，不假装成功。
  const doubao = createDoubaoAdapter({
    sessions: codexStore.doubaoSessions,
    transport: { chat: async () => ({ text: "", sessionId: "" }) },
  });
  assert.equal(doubao.capabilities().receiveProbe, false);
  assert.equal(doubao.probeReceive, undefined);
});

test("Relay send 在探针 unready 时快速拒绝不投递，inspect 附带 receive_probe 诊断", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-probe-e2e-"));
  const storage = openRelayStore({ dataDir: join(dir, "db") });
  const projectsDir = join(dir, "projects");
  mkdirSync(join(projectsDir, "proj"), { recursive: true });
  writeFileSync(
    join(projectsDir, "proj", `${S1}.jsonl`),
    `${JSON.stringify({ uuid: "u1", type: "user", timestamp: "2026-12-17T00:00:00Z", cwd: dir, message: { content: "hi" } })}\n`,
  );
  const channel = createClaudeChannelService({
    store: storage,
    listAgents: async () => [{ pid: 777, sessionId: S1, status: "idle" }],
    readProcessArgs: async () => "claude --resume 11111111-1111-4111-8111-111111111111",
  });
  const poll = channel.poll({ pid: 777, session_id: S1, version: "1.0.0" }, 500);
  const claude = createClaudeAdapter({
    projectsDir,
    listAgents: async () => [{ pid: 777, sessionId: S1, status: "idle" }],
    channel,
  });
  t.after(async () => {
    channel.dispose();
    await poll;
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const relay = createRelayService({
    store: storage,
    adapters: createAdapterRegistry([claude]),
    subscriptions: {
      inspect: async (agent, external) => claude.snapshot(external),
      touch: () => {},
      closeSession: async () => {},
    },
    checks: {},
    notifications: { drain: async () => {} },
    listDshSessions: async () => [],
  });

  const inspected = await relay.call("inspect", {
    agent: "claude",
    external_session_id: S1,
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.value.receive_probe?.status, "unready");
  assert.equal(inspected.value.receive_probe?.blocked?.reason, "no_channel_flag");

  const sent = await relay.call("send", {
    agent: "claude",
    external_session_id: S1,
    content: "测试快速拒绝",
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.value.message.status, "rejected");
  assert.equal(sent.value.receive_probe?.status, "unready");
  assert.match(sent.value.message.error, /--dangerously-load-development-channels/);
  assert.equal(storage.messages.queued("claude", S1).length, 0);
});
