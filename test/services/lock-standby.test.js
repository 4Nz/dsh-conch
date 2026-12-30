import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../../lib/index.js";
import {
  acquireRuntimeLock,
  RUNTIME_LOCK_CONFLICT_CODE,
  RUNTIME_LOCK_CONFLICT_MESSAGE,
} from "../../lib/services/lock.js";

function createFakeContext() {
  const routes = new Map();
  const disposers = [];
  const tools = [];
  const provided = new Map();
  const warnings = [];
  const ctx = {
    logger: {
      info() {},
      warn(...args) {
        warnings.push(args.map(String).join(" "));
      },
      error() {},
    },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      async create() {
        return { id: "ws-relay" };
      },
    },
    schedule: {
      list() {
        return [];
      },
      create() {
        return { id: "sched-1" };
      },
      delete() {},
    },
    sessionController: {
      async create() {
        return { sessionId: "sess-1" };
      },
      async rename() {},
      async sendMessage() {},
    },
    sessions: {
      list() {
        return [];
      },
    },
    sessionQuery: {
      async listSessions() {
        return [];
      },
      async readTitleSnapshots() {
        return [];
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      },
    },
    provide(name, value) {
      provided.set(name, value);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
      return () => {};
    },
  };
  async function rpc(endpoint, payload = {}) {
    const route = routes.get(`/api/agent-relay/${endpoint}`);
    assert.ok(route, `expected route for ${endpoint}`);
    const response = await route.fetch(
      new Request(`http://127.0.0.1/api/agent-relay/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: `rpc-${endpoint}`,
          method: `agent-relay/${endpoint}`,
          payload,
        }),
      }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    return body.result;
  }
  async function disposeAll() {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose();
    }
  }
  return { ctx, rpc, disposeAll, tools, provided, warnings, routes };
}

test("运行锁被另一实例占用时进入待机模式并提示关闭后重试，释放后可热恢复", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-standby-home-"));
  const dataDir = join(home, "agent-relay");
  const prevHome = process.env.DSH_HOME;
  const prevPort = process.env.DSH_AGENT_RELAY_PORT;
  const prevDisableSync = process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC;
  process.env.DSH_HOME = home;
  process.env.DSH_AGENT_RELAY_PORT = "0";
  process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC = "1";

  let releaseExternal = acquireRuntimeLock(dataDir);
  const harness = createFakeContext();
  t.after(async () => {
    await harness.disposeAll();
    releaseExternal?.();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevPort === undefined) delete process.env.DSH_AGENT_RELAY_PORT;
    else process.env.DSH_AGENT_RELAY_PORT = prevPort;
    if (prevDisableSync === undefined)
      delete process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC;
    else process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC = prevDisableSync;
    rmSync(home, { recursive: true, force: true });
  });

  // 1. 占用锁时 apply 不抛错，避免桌面插件市场判定安装失败并回滚。
  assert.doesNotThrow(() => apply(harness.ctx));
  assert.ok(
    harness.warnings.some((line) =>
      line.includes(RUNTIME_LOCK_CONFLICT_MESSAGE),
    ),
  );
  // 待机模式不得写入业务库或别名文件。
  assert.equal(existsSync(join(dataDir, "agent-relay.sqlite")), false);
  assert.equal(existsSync(join(dataDir, "agent-aliases.json")), false);
  assert.equal(harness.tools.length, 0);

  // 2. 所有业务 RPC 返回清晰锁冲突提示。
  for (const endpoint of ["list", "agents", "setup_overview", "team_settings"]) {
    const res = await harness.rpc(endpoint, {});
    assert.equal(res.ok, false);
    assert.equal(res.error.code, RUNTIME_LOCK_CONFLICT_CODE);
    assert.equal(res.error.message, RUNTIME_LOCK_CONFLICT_MESSAGE);
  }

  // 3. 未关闭另一实例时点击重试仍提示冲突。
  const stillLocked = await harness.rpc("runtime_retry", {});
  assert.equal(stillLocked.ok, false);
  assert.equal(stillLocked.error.code, RUNTIME_LOCK_CONFLICT_CODE);
  assert.equal(stillLocked.error.message, RUNTIME_LOCK_CONFLICT_MESSAGE);

  // 4. 关闭另一实例（释放锁）后，点击重试即可热激活完整运行时。
  releaseExternal();
  releaseExternal = null;

  const recovered = await harness.rpc("runtime_retry", {});
  assert.deepEqual(recovered, { ok: true, value: { active: true } });
  assert.ok(harness.tools.length > 0);
  assert.ok(harness.provided.has("teamRelayRuntime"));

  const listed = await harness.rpc("list", { limit: 10 });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.items, []);

  // 5. 激活后再次调用 runtime_retry 幂等返回成功。
  const idempotent = await harness.rpc("runtime_retry", {});
  assert.deepEqual(idempotent, { ok: true, value: { active: true } });

  // 6. 插件卸载后释放运行锁，后续新实例可正常获取。
  await harness.disposeAll();
  const reacquired = acquireRuntimeLock(dataDir);
  reacquired();
});

test("cleanup-settings.json 路径异常时不阻断插件启动，记录 warn 并按失败关闭读取", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-cleanup-init-fail-"));
  const dataDir = join(home, "agent-relay");
  mkdirSync(join(dataDir, "cleanup-settings.json"), { recursive: true });
  const prevHome = process.env.DSH_HOME;
  const prevPort = process.env.DSH_AGENT_RELAY_PORT;
  const prevDisableSync = process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC;
  process.env.DSH_HOME = home;
  process.env.DSH_AGENT_RELAY_PORT = "0";
  process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC = "1";
  const harness = createFakeContext();
  t.after(async () => {
    await harness.disposeAll();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevPort === undefined) delete process.env.DSH_AGENT_RELAY_PORT;
    else process.env.DSH_AGENT_RELAY_PORT = prevPort;
    if (prevDisableSync === undefined) delete process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC;
    else process.env.DSH_AGENT_RELAY_DISABLE_AUTO_SETUP_SYNC = prevDisableSync;
    rmSync(home, { recursive: true, force: true });
  });

  apply(harness.ctx);
  assert.equal((await harness.rpc("agents")).ok, true, "插件应正常进入主运行时");
  const settings = await harness.rpc("cleanup_settings");
  assert.equal(settings.ok, true);
  assert.equal(settings.value.auto_cleanup, false, "读取异常的清理设置应失败关闭");
  assert.ok(harness.warnings.some((line) => line.includes("cleanup-settings")));
});
