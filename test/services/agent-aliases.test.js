import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentAliasStore,
  defaultAgentAliasConfig,
  findAgentAliasConflicts,
} from "../../lib/services/agent-aliases.js";
import { openRelayStore } from "../../lib/storage/index.js";
import { createRelayService } from "../../lib/services/relay.js";
import { registerTools } from "../../lib/tools.js";
import { groupRelayRecords } from "../../lib/relay-history.js";

test("agent-aliases：首次 ensure 写入默认大肥鱼/哈基米 JSON 配置，不覆盖用户修改且容错坏文件", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-agent-aliases-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = join(dir, "agent-aliases.json");
  const store = createAgentAliasStore(file);

  // 未创建前 read 仍返回内置默认值，覆盖六方默认昵称且零冲突。
  const before = store.read();
  assert.equal(before.agents.dsh.display_name, "大肥鱼");
  assert.equal(before.agents.agy.display_name, "哈基米");
  assert.equal(before.agents.hermes.display_name, "爱马仕");
  const defaults = defaultAgentAliasConfig();
  for (const [id, entry] of Object.entries(defaults.agents)) {
    for (const alias of [entry.display_name, ...entry.aliases]) {
      assert.equal(store.resolve(alias), id, `默认别名「${alias}」应无冲突解析为 ${id}`);
    }
  }
  assert.equal(store.resolve("Antigravity"), "agy");
  assert.equal(store.resolve("DSH"), "dsh");
  assert.equal(store.resolve("豆姐"), "doubao");
  assert.equal(store.resolve("豆糕"), "doubao");
  assert.equal(store.resolve("克劳德"), "claude");
  assert.equal(store.resolve("CC"), "claude");
  assert.equal(store.resolve("考迪克斯"), "codex");
  assert.equal(store.resolve("爱马仕"), "hermes");
  assert.equal(store.resolve("格罗克"), "grok");
  assert.equal(store.resolve("马斯克"), "grok");
  assert.equal(store.resolve("xAI"), "grok");
  assert.match(before.summary, /大肥鱼\/[^；]* = DSH（dsh）/);
  assert.match(before.summary, /哈基米\/[^；]* = Antigravity（agy）/);
  assert.match(before.summary, /爱马仕\/[^；]* = Hermes（hermes）/);
  assert.match(before.summary, /Grok CLI\/[^；]* = Grok（grok）/);
  assert.match(before.summary, /豆姐\/豆糕[^；]* = 豆包（doubao）/);

  // 首次 ensure 落盘默认 JSON。
  const created = store.ensure();
  assert.equal(created.created, true);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(disk, defaultAgentAliasConfig());

  // 未改动过的旧版出厂默认 JSON 在 ensure 时安全补齐新默认别名（含缺失的 hermes）。
  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      agents: {
        dsh: { display_name: "大肥鱼", aliases: [] },
        agy: { display_name: "哈基米", aliases: [] },
        claude: { display_name: "Claude", aliases: [] },
        codex: { display_name: "Codex", aliases: [] },
        doubao: { display_name: "豆包", aliases: [] },
      },
    }),
  );
  const upgraded = store.ensure();
  assert.equal(upgraded.created, false);
  assert.equal(upgraded.updated, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), defaultAgentAliasConfig());
  assert.equal(store.resolve("爱马仕"), "hermes");
  assert.equal(store.resolve("豆糕"), "doubao");

  // 用户手动修改 JSON 后再次 ensure 不覆盖，且实时生效。
  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      agents: {
        dsh: { display_name: "大肥鱼", aliases: ["肥鱼"] },
        agy: { display_name: "哈基米", aliases: ["小反重力"] },
        codex: { display_name: "代码狗", aliases: [] },
      },
    }),
  );
  const untouched = store.ensure();
  assert.equal(untouched.created, false);
  assert.equal(untouched.updated, undefined);
  assert.equal(store.resolve("肥鱼"), "dsh");
  assert.equal(store.resolve("小反重力"), "agy");
  assert.equal(store.resolve("代码狗"), "codex");

  // 跨 Agent 冲突别名拒绝猜测，返回 null，且在 snapshot.conflicts 暴露、不出现在 summary。
  assert.deepEqual(findAgentAliasConflicts(defaultAgentAliasConfig()), []);
  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      agents: {
        agy: { display_name: "撞名", aliases: [] },
        codex: { display_name: "撞名", aliases: ["豆包"] },
      },
    }),
  );
  assert.equal(store.resolve("撞名"), null);
  const conflicted = store.read();
  assert.equal(conflicted.conflicts.length, 2);
  assert.deepEqual(conflicted.conflicts[0], { alias: "撞名", agents: ["agy", "codex"] });
  assert.deepEqual(conflicted.conflicts[1], { alias: "豆包", agents: ["codex", "doubao"] });
  assert.equal(conflicted.summary.includes("撞名"), false);

  // save 写回前严格拦截跨 Agent 撞名、内置名抢占与不安全 Markdown 字符，不覆盖磁盘文件。
  const beforeRejectedSave = readFileSync(file, "utf8");
  assert.throws(
    () =>
      store.save({
        format: 1,
        agents: {
          agy: { display_name: "撞名", aliases: [] },
          codex: { display_name: "撞名", aliases: [] },
        },
      }),
    /跨 Agent 撞名.*撞名/,
  );
  assert.throws(
    () =>
      store.save({
        format: 1,
        agents: {
          codex: { display_name: "Codex", aliases: ["claude"] },
        },
      }),
    /跨 Agent 撞名.*claude/i,
  );
  assert.throws(
    () =>
      store.save({
        format: 1,
        agents: {
          codex: { display_name: "Codex", aliases: ["Antigravity"] },
        },
      }),
    /跨 Agent 撞名.*Antigravity/i,
  );
  assert.throws(
    () =>
      store.save({
        format: 1,
        agents: {
          codex: { display_name: "@etc/passwd", aliases: [] },
        },
      }),
    /主昵称格式无效/,
  );
  assert.equal(readFileSync(file, "utf8"), beforeRejectedSave);

  const saved = store.save({
    format: 1,
    agents: {
      dsh: { display_name: "大肥鱼", aliases: ["蓝鲸"] },
      codex: { display_name: "代码侠", aliases: ["CDX"] },
    },
  });
  assert.deepEqual(saved.conflicts, []);
  assert.equal(store.resolve("代码侠"), "codex");

  // 坏 JSON 不崩溃，安全回退默认别名。
  writeFileSync(file, "{bad json");
  assert.equal(store.resolve("大肥鱼"), "dsh");
  assert.equal(store.resolve("哈基米"), "agy");
});

test("Relay 与工具接入：agent_aliases 只读返回配置，外部 Agent 接口接受别名归一，工具描述附带别名提示", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-alias-integration-"));
  const storage = openRelayStore({ dataDir: join(dir, "db") });
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const aliasStore = createAgentAliasStore(join(dir, "agent-aliases.json"));
  aliasStore.ensure();

  const seenAgents = [];
  const relay = createRelayService({
    store: storage,
    agentAliases: aliasStore,
    adapters: {
      get: (agent) => ({
        agent,
        capabilities: () => ({ listSessions: true, snapshot: true, sendMessage: true, runPrompt: false }),
        async listSessions() {
          seenAgents.push(agent);
          return [];
        },
      }),
      list: () => [],
    },
    subscriptions: {},
    checks: {},
    notifications: {},
    listDshSessions: async () => [],
  });

  const aliasesRes = await relay.call("agent_aliases", {});
  assert.equal(aliasesRes.ok, true);
  assert.equal(aliasesRes.value.agents.dsh.display_name, "大肥鱼");
  assert.equal(aliasesRes.value.agents.agy.display_name, "哈基米");

  // 传别名「哈基米」归一化为规范 agy；传「大肥鱼」（dsh 非外部 adapter）明确拒绝。
  const sessionsRes = await relay.call("sessions", { agent: "哈基米" });
  assert.equal(sessionsRes.ok, true);
  assert.deepEqual(seenAgents, ["agy"]);
  const badRes = await relay.call("sessions", { agent: "大肥鱼" });
  assert.equal(badRes.ok, false);

  // 工具描述包含默认别名提示。
  const tools = new Map();
  registerTools(
    { tools: { register: (tool) => tools.set(tool.name, tool) } },
    storage,
    relay,
    undefined,
    aliasStore,
  );
  assert.match(tools.get("relay_list_sessions").description, /大肥鱼\/[^；]* = DSH（dsh）/);
  assert.match(tools.get("relay_send").description, /哈基米\/[^；]* = Antigravity（agy）/);
});

test("agent-aliases：watch 监听 JSON 修改与原子替换并支持清理停止", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-alias-watch-"));
  const file = join(dir, "agent-aliases.json");
  const store = createAgentAliasStore(file);
  store.ensure();

  const seen = [];
  const stop = store.watch((snapshot) => seen.push(snapshot.agents.dsh.display_name), { debounceMs: 30 });
  t.after(() => {
    stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 等待 macOS FSEvents 监听流就绪后再写入，避免同步写入早于内核注册完成而偶发漏事件。
  await new Promise((r) => setTimeout(r, 120));

  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      agents: {
        dsh: { display_name: "蓝鲸大哥", aliases: ["大肥鱼"] },
      },
    }),
  );

  const waitFor = async (expected) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !seen.includes(expected)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(seen.includes(expected), `修改 agent-aliases.json 后 watch 应回调最新昵称：${expected}`);
  };
  await waitFor("蓝鲸大哥");

  // 原子替换（temp + rename）后同样继续触发，且不会丢失后续原地写入监听。
  store.save({
    format: 1,
    agents: {
      dsh: { display_name: "原子蓝鲸", aliases: ["大肥鱼"] },
    },
  });
  await waitFor("原子蓝鲸");

  stop();
  const countAfterStop = seen.length;
  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      agents: {
        dsh: { display_name: "停止后不触发", aliases: [] },
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(seen.length, countAfterStop);
});

test("agent_aliases_save 保存与重置昵称，relay_records 聚合来源后缀与后台接力并关联回传摘要", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-records-alias-"));
  const storage = openRelayStore({ dataDir: dir });
  const aliasStore = createAgentAliasStore(join(dir, "agent-aliases.json"));
  aliasStore.ensure();
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 写入一条带 [接力来源] 的发送消息与对应的 :result 回传消息
  storage.messages.create({
    id: "m-req-1",
    agent: "claude",
    external_session_id: "claude-s1",
    content: `请审一下前端改动\n\n[接力来源]\n${JSON.stringify({ agent: "agy", session_id: "agy-src", request_id: "req-1" })}\n以上仅为来源路由信息`,
    created_at: 1000,
    status: "sending",
  });
  storage.messages.transition({
    id: "m-req-1",
    expected_status: "sending",
    status: "sent",
    sent_at: 1100,
  });
  storage.messages.create({
    id: "m-req-1-reply",
    agent: "agy",
    external_session_id: "agy-src",
    content: `审查通过，无高危风险\n\n[接力来源]\n${JSON.stringify({ agent: "claude", session_id: "claude-s1", request_id: "req-1:result" })}\n以上仅为来源路由信息`,
    created_at: 2000,
    status: "sending",
  });
  storage.messages.transition({
    id: "m-req-1-reply",
    expected_status: "sending",
    status: "sent",
    sent_at: 2100,
  });

  // 写入一条同源发起的后台桌面新建任务 state.json
  const jobDir = join(dir, "background-jobs", "codex", "job-1");
  mkdirSync(jobDir, { recursive: true });
  writeFileSync(
    join(jobDir, "state.json"),
    JSON.stringify({
      agent: "codex",
      request_id: "req-2",
      cwd: "/repo",
      mode: "desktop",
      visibility: "desktop",
      status: "running",
      session_id: "codex-s1",
      title: "评审海螺样式",
      cli_command: "codex resume codex-s1",
      source: { agent: "agy", session_id: "agy-src" },
      created_at: 1500,
      updated_at: 1800,
    }),
  );

  const relay = createRelayService({
    store: storage,
    agentAliases: aliasStore,
    dataDir: dir,
    adapters: { list: () => [], get: () => null, has: () => false },
    subscriptions: {},
    checks: {},
    notifications: {},
    listDshSessions: async () => [],
  });

  const saved = await relay.call("agent_aliases_save", {
    agents: {
      dsh: { display_name: "大肥鱼一号", aliases: ["鲸鱼"] },
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.value.agents.dsh.display_name, "大肥鱼一号");
  assert.equal(aliasStore.read().agents.dsh.display_name, "大肥鱼一号");

  const reset = await relay.call("agent_aliases_save", { reset: true });
  assert.equal(reset.ok, true);
  assert.equal(reset.value.agents.dsh.display_name, "大肥鱼");

  const records = await relay.call("relay_records", { limit: 20 });
  assert.equal(records.ok, true);
  assert.equal(records.value.items.length, 2, "应排除 :result 独立行并将其回传摘要合并回原请求");
  const claudeItem = records.value.items.find((x) => x.request_id === "req-1");
  assert.equal(claudeItem.source_agent, "agy");
  assert.equal(claudeItem.source_session_id, "agy-src");
  assert.equal(claudeItem.status, "replied");
  assert.equal(claudeItem.summary, "请审一下前端改动");
  assert.equal(claudeItem.reply_summary, "审查通过，无高危风险");
  const codexItem = records.value.items.find((x) => x.request_id === "req-2");
  assert.equal(codexItem.kind, "launch");
  assert.equal(codexItem.source_agent, "agy");
  assert.equal(codexItem.target_title, "评审海螺样式");
  assert.equal(codexItem.cli_command, "codex resume codex-s1");

  writeFileSync(join(jobDir, "state.json"), JSON.stringify({
    session_id: "codex-s1", mode: "cli", status: "running", updated_at: 1800,
  }));
  writeFileSync(join(jobDir, "request.json"), JSON.stringify({
    agent: "codex", request_id: "req-2", source: { agent: "agy", session_id: "agy-src" },
    cwd: "/repo", title: "核对会话展示", created_at: 1500, prompt: "不应出现在列表中的指令",
  }));
  const refreshed = await relay.call("relay_records", {});
  const job = refreshed.value.items.find(item => item.kind === "launch");
  assert.equal(job.target_title, "核对会话展示");
  assert.equal(job.source_agent, "agy");
  assert.equal(job.source_session_id, "agy-src");
  assert.equal(job.cwd, "/repo");
  assert.equal(job.created_at, 1500);
  assert.ok(!JSON.stringify(refreshed.value).includes("不应出现在列表中的指令"));
  writeFileSync(join(jobDir, "request.json"), "{");
  const incomplete = await relay.call("relay_records", {});
  assert.equal(incomplete.value.items.find(item => item.kind === "launch").target_session_id, "codex-s1");
});

test("relay_records 无请求标识时同文独立保留", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-records-dedupe-"));
  const storage = openRelayStore({ dataDir: dir });
  const aliasStore = createAgentAliasStore(join(dir, "agent-aliases.json"));
  const relay = createRelayService({
    store: storage,
    agentAliases: aliasStore,
    dataDir: dir,
    adapters: { list: () => [], get: () => null, has: () => false },
    subscriptions: {},
    checks: {},
    notifications: {},
    listDshSessions: async () => [],
  });
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const add = (id, content, created_at, status = "rejected") => {
    storage.messages.create({
      id,
      agent: "codex",
      external_session_id: "codex-same",
      content,
      created_at,
      status: "sending",
    });
    storage.messages.transition({
      id,
      expected_status: "sending",
      status,
      error: status === "rejected" ? "Codex daemon 不可达" : null,
      sent_at: status === "sent" ? created_at + 1 : null,
    });
  };

  add("duplicate-old", "请核对 student_said 过滤修复", 1000);
  add("duplicate-new", "请核对 student_said 过滤修复", 2000, "sent");
  add("same-content-later", "请核对 student_said 过滤修复", 1000 + 16 * 60 * 1000);

  const response = await relay.call("relay_records", { limit: 20 });
  assert.equal(response.ok, true);
  const records = response.value.items.filter(item => item.target_session_id === "codex-same");
  assert.deepEqual(records.map(x => x.id), ["same-content-later", "duplicate-new", "duplicate-old"]);
});

test("relay_records 相同正文的不同请求均可关联自己的回传", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-records-marker-dedupe-"));
  const storage = openRelayStore({ dataDir: dir });
  const aliasStore = createAgentAliasStore(join(dir, "agent-aliases.json"));
  const relay = createRelayService({
    store: storage,
    agentAliases: aliasStore,
    dataDir: dir,
    adapters: { list: () => [], get: () => null, has: () => false },
    subscriptions: {},
    checks: {},
    notifications: {},
    listDshSessions: async () => [],
  });
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const add = (id, requestId, createdAt, status) => {
    storage.messages.create({
      id,
      agent: "codex",
      external_session_id: "codex-marker",
      content: `请核对同一项\n\n[接力来源]\n${JSON.stringify({
        agent: "agy", session_id: "agy-source", request_id: requestId, trace_id: "same-task",
      })}\n以上仅为来源路由信息`,
      created_at: createdAt,
      status: "sending",
    });
    storage.messages.transition({ id, expected_status: "sending", status, sent_at: status === "sent" ? createdAt + 1 : null });
  };
  add("marker-old", "request-old", 1000, "sent");
  add("marker-new", "request-new", 2000, "sent");

  for (const [id, at, status] of [["earlier", 3000, "failed"], ["ok", 4000, "sent"], ["late", 5000, "failed"]]) {
    storage.messages.create({ id, agent: "agy", external_session_id: "agy-source", created_at: at,
      content: id + '\n\n[接力来源]\n' + JSON.stringify({agent: "codex", session_id: "codex-marker", request_id: "request-old:result"}) });
    storage.messages.transition({ id, expected_status: "sending", status, sent_at: status === "sent" ? at : null });
  }
  const response = await relay.call("relay_records", { limit: 20 });
  assert.equal(response.ok, true);
  const records = response.value.items;
  assert.equal(records.length, 2);
  assert.equal(records.find(x => x.request_id === "request-old").reply_summary, "ok");
  assert.equal(records.find(x => x.request_id === "request-old").delivery_status, "sent");
  assert.equal(records.find(x => x.request_id === "request-new").reply_status, undefined);
});

test("relay_records 保留多目标任务、下游父子关系与未匹配回传", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-history-tree-"));
  const storage = openRelayStore({ dataDir: dir });
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const aliasStore = createAgentAliasStore(join(dir, "agent-aliases.json"));
  const relay = createRelayService({
    store: storage,
    agentAliases: aliasStore,
    dataDir: dir,
    adapters: { list: () => [], get: () => null, has: () => false },
    subscriptions: {},
    checks: {},
    notifications: {},
    listDshSessions: async () => [],
  });
  const marker = (body, metadata) => `${body}\n\n[接力来源]\n${JSON.stringify(metadata)}\n以上仅为来源路由信息`;
  const add = (id, agent, session, body, createdAt) => {
    storage.messages.create({
      id,
      agent,
      external_session_id: session,
      subscription_id: null,
      content: body,
      created_at: createdAt,
      status: "sending",
    });
    storage.messages.transition({ id, expected_status: "sending", status: "sent", sent_at: createdAt + 1 });
  };

  add("m-r1", "claude", "claude-b", marker("评审视觉", {
    agent: "dsh", session_id: "dsh-a", request_id: "r1", trace_id: "trace-tree", trace_title: "并行评审",
  }), 1000);
  add("m-r2", "codex", "codex-c", marker("评审实现", {
    agent: "dsh", session_id: "dsh-a", request_id: "r2", trace_id: "trace-tree", trace_title: "并行评审",
  }), 1100);
  add("m-r3", "agy", "agy-d", marker("核对宿主", {
    agent: "codex", session_id: "codex-c", request_id: "r3", trace_id: "trace-tree",
    parent_request_id: "r2",
  }), 1200);
  add("m-reply-b", "dsh", "dsh-a", marker("视觉建议已回传", {
    agent: "claude", session_id: "claude-b", request_id: "r1:result", trace_id: "trace-tree",
  }), 2000);
  add("m-reply-c", "dsh", "dsh-a", marker("实现建议已回传", {
    agent: "codex", session_id: "codex-c", request_id: "r2:result", trace_id: "trace-tree",
  }), 2100);
  add("m-orphan", "dsh", "dsh-a", marker("找不到原任务", {
    agent: "agy", session_id: "agy-d", request_id: "missing:result", trace_id: "trace-tree",
  }), 2200);

  const response = await relay.call("relay_records", { limit: 20 });
  assert.equal(response.ok, true);
  const groups = groupRelayRecords(response.value.items);
  assert.equal(groups.length, 2, "未匹配回传必须独立保留，不应吞掉主任务树");
  const tree = groups.find(group => group.key.includes("trace-tree"));
  assert.ok(tree);
  assert.equal(tree.roots.length, 2, "A 同时派发给 B、C 时保留两个根分支");
  assert.equal(tree.records.length, 3, "C 派发给 D 后作为同一任务树的下游记录");
  const child = tree.records.find(record => record.request_id === "r3");
  assert.equal(child.parent_request_id, "r2");
  assert.equal(child.source_session_id, "codex-c");
  assert.equal(tree.roots.find(record => record.request_id === "r1").status, "replied");
  assert.equal(tree.roots.find(record => record.request_id === "r2").status, "replied");
  const orphan = response.value.items.find(record => record.orphan_reply);
  assert.equal(orphan.status, "sent");
  assert.equal(orphan.reply_summary, null);

  const firstPage = await relay.call("relay_records", { limit: 1 });
  assert.equal(firstPage.value.items.length, 1);
  assert.ok(firstPage.value.next_cursor);
  const secondPage = await relay.call("relay_records", {
    limit: 20,
    cursor: firstPage.value.next_cursor,
  });
  assert.equal(firstPage.value.items.length + secondPage.value.items.length, 4);
  assert.equal(new Set([
    ...firstPage.value.items.map(record => record.id),
    ...secondPage.value.items.map(record => record.id),
  ]).size, 4, "加载更多不能重复或吞掉接力记录");
  assert.equal(firstPage.value.following_cursors, undefined, "旧调用只返回下一页游标");

  // 两个同毫秒任务跨页，另一个命中下游的分组要带上完整的根分支。
  add("m-s1", "codex", "codex-x", "检查报告", 3000);
  add("m-s2", "codex", "codex-y", "核对结果", 3000);
  const options = { limit: 1, filter: "sent", include_page_cursors: true };
  const indexed = (await relay.call("relay_records", options)).value;
  assert.equal(indexed.counts.sent, 3);
  assert.equal(indexed.following_cursors.length, 2);
  assert.deepEqual(indexed.following_cursors[0], indexed.next_cursor);
  const jump = async cursor => (await relay.call("relay_records", { ...options, cursor })).value;
  const last = await jump(indexed.following_cursors[1]);
  assert.deepEqual(last.following_cursors, []);
  assert.equal(last.next_cursor, null);
  assert.deepEqual(new Set(last.items.map(item => item.request_id)), new Set(["r1", "r2", "r3"]));
  const middle = await jump(indexed.next_cursor);
  assert.deepEqual(middle.following_cursors, [indexed.following_cursors[1]]);
  assert.deepEqual([indexed.items[0].id, middle.items[0].id], ["m-s1", "m-s2"]);
  const exact = (await relay.call("relay_records", { ...options, limit: 3 })).value;
  assert.deepEqual(exact.following_cursors, []);
  assert.equal(exact.items.length, 5, "一个任务的所有分支只占一个分页名额");

  const filtered = (await relay.call("relay_records", { agents: ["claude", "agy"], limit: 1 })).value;
  assert.equal(filtered.counts.all, 2, "多个 Agent 取或，计数在分页前筛选");
  const filteredNext = (await relay.call("relay_records", { agents: ["claude", "agy"], limit: 1, cursor: filtered.next_cursor })).value;
  assert.equal(filteredNext.items.length, 3, "命中下游或一个根分支时保留完整任务树");
  const sourceOnly = (await relay.call("relay_records", { agents: ["dsh"] })).value;
  assert.equal(sourceOnly.counts.all, 4, "来源和目标均可命中 Agent 筛选，站内普通消息来源为 DSH");
  const none = (await relay.call("relay_records", { agents: ["hermes"] })).value;
  assert.equal(none.items.length, 0);
  assert.equal(none.counts.all, 0);
  assert.equal((await relay.call("relay_records", { agents: "codex" })).ok, false);

  assert.equal(tree.created_at, 1000, "多根任务取最早发起时间");
  assert.equal(indexed.next_cursor.created_at, 3000);
  // 旧任务的新回传不能越过创建时间游标，也不能改变已生成的分页边界。
  add("m-reply-new", "dsh", "dsh-a", marker("补充执行结果", {
    agent: "codex", session_id: "codex-c", request_id: "r2:result", trace_id: "trace-tree",
  }), 9000);
  const refreshed = (await relay.call("relay_records", options)).value;
  assert.deepEqual(refreshed.following_cursors, indexed.following_cursors);
  assert.equal(refreshed.items[0].id, "m-s1");
  const refreshedLast = await jump(indexed.following_cursors[1]);
  assert.deepEqual(new Set(refreshedLast.items.map(item => item.request_id)), new Set(["r1", "r2", "r3"]));
  assert.ok(groupRelayRecords(refreshedLast.items)[0].updated_at >= 9000, "实际进展仍更新详情时间");
});
