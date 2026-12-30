import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, subscription } from "./helpers.js";
import { createSubscriptions } from "../../lib/storage/subscriptions.js";

test("订阅 Agent 多选在分页前执行，支持交叉条件、空选和稳定游标", t => {
  const { db } = fixture(t);
  const store = createSubscriptions(db);
  for (const [id, agent, at, type] of [
    ["a", "claude", 100, "poll"], ["b", "codex", 100, "poll"],
    ["c", "agy", 200, "poll"], ["d", "codex", 300, "push"],
  ]) store.create({ ...subscription(id, type), agent, created_at: at, updated_at: at });
  const options = { agents: ["claude", "codex"], type: "poll", status: "active", limit: 1 };
  const first = store.list(options);
  assert.deepEqual(first.items.map(x => x.id), ["b"]);
  const second = store.list({ ...options, cursor: first.next_cursor });
  assert.deepEqual(second.items.map(x => x.id), ["a"]);
  assert.equal(second.next_cursor, null);
  assert.equal(store.list({ agents: [] }).items.length, 4);
  assert.equal(store.list({ agents: ["hermes"] }).items.length, 0);
  assert.deepEqual(store.list({ agent: "claude" }).items.map(x => x.id), ["a"]);
  assert.throws(() => store.list({ agents: [123] }), TypeError);
});
