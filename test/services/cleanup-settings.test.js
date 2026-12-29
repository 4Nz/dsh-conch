import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLEANUP_RETENTION_OPTIONS,
  DEFAULT_CLEANUP_SETTINGS,
  createCleanupSettingsStore,
} from "../../lib/services/cleanup-settings.js";
import { startHistoryCleanup } from "../../lib/services/cleanup.js";

test("清理设置默认保持现有策略，并以原子文件保存有限期限", () => {
  const dir = mkdtempSync(join(tmpdir(), "conch-cleanup-settings-"));
  try {
    const store = createCleanupSettingsStore(join(dir, "cleanup-settings.json"));
    assert.deepEqual(store.ensure(), {
      created: true,
      file: join(dir, "cleanup-settings.json"),
    });
    assert.deepEqual(store.read(), {
      ...DEFAULT_CLEANUP_SETTINGS,
      file: join(dir, "cleanup-settings.json"),
    });
    const saved = store.save({
      auto_cleanup: false,
      relay_retention_days: 60,
      subscription_retention_days: 14,
    });
    assert.equal(saved.auto_cleanup, false);
    assert.equal(saved.relay_retention_days, 60);
    assert.equal(saved.subscription_retention_days, 14);
    assert.deepEqual(CLEANUP_RETENTION_OPTIONS, [7, 14, 30, 60, 90]);
    assert.throws(() => store.save({ relay_retention_days: 31 }), TypeError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("自动清理设置关闭时跳过任务，开启时使用配置的接力保留期", () => {
  const calls = [];
  const store = {
    cleanupHistory(options) {
      calls.push(options);
      return { messages_deleted: 0, notifications_deleted: 0 };
    },
  };
  let settings = { auto_cleanup: false, relay_retention_days: 90 };
  const stop = startHistoryCleanup({
    store,
    settings: () => settings,
    intervalMs: 60_000,
  });
  assert.equal(calls.length, 0);
  settings = { auto_cleanup: true, relay_retention_days: 14 };
  // 重新启动代表设置变更后的下一次定时执行，避免测试等待真实间隔。
  const stopEnabled = startHistoryCleanup({
    store,
    settings: () => settings,
    intervalMs: 60_000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].retention_days, 14);
  stop();
  stopEnabled();
});
