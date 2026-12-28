import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
