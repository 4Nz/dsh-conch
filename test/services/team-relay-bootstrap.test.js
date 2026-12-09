import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createTeamRelayBootstrap } from "../../lib/services/team-relay/bootstrap.js";

test("TeamRelay 装配对豆包保持懒加载：未访问豆包时不初始化也不创建 doubao 目录", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-team-bootstrap-"));
  const store = openRelayStore({ dataDir: dir });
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
        { agent: "agy", capabilities: { listSessions: true, snapshot: true, sendMessage: true, runPrompt: false } },
      ],
    },
    codex: {
      createSession: async () => ({ id: "c1", title: null, cwd: dir, last_activity_at: null, runtime: "idle", held: false }),
      sendMessage: async () => ({ status: "sent", external_ref: null }),
      snapshot: async () => ({ closed: false, title: null, cwd: dir, cursor: null, last_activity_at: null, runtime: "idle", held: false }),
    },
    claudeRunner: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  });

  const doubaoDir = join(dir, "doubao");
  assert.equal(bootstrap.isDoubaoInitialized(), false);
  assert.equal(existsSync(doubaoDir), false);

  // 读取配置与可用目标不会触发豆包初始化。
  assert.deepEqual(bootstrap.teamRelay.availableTargetIds(), ["dsh", "doubao", "claude", "codex"]);
  assert.ok(bootstrap.teamRelay.preset().routes.length >= 4);
  assert.equal(bootstrap.isDoubaoInitialized(), false);
  assert.equal(existsSync(doubaoDir), false);

  // 首次访问豆包状态才按需初始化。
  const status = await bootstrap.teamRelay.doubao("status");
  assert.equal(status.state, "signed_out");
  assert.equal(bootstrap.isDoubaoInitialized(), true);
  assert.equal(existsSync(doubaoDir), true);

  bootstrap.stop();
});
