import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openRelayStore } from "../../lib/storage/index.js";
import { createRelayProgressMonitor } from "../../lib/services/relay/progress-monitor.js";
import { listRelayRecords } from "../../lib/services/relay/relay-records.js";
import { createRelayService } from "../../lib/services/relay.js";

const base = 1_800_000_000_000;
function fixture(t, progress = async () => ({ status: "observed", reply: "正在处理", turn_id: "turn", note: "", truncated: false })) {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-progress-"));
  const store = openRelayStore({ dataDir });
  let time = base;
  const calls = [], errors = [];
  const adapters = { has: () => true, get: () => ({ messageProgress: async (session, message) => {
    calls.push({ session, message }); return progress(session, message);
  } }), list: () => [] };
  const monitors = [];
  const monitor = () => {
    const value = createRelayProgressMonitor({ dataDir, store, adapters, now: () => time, onError: e => errors.push(e) });
    monitors.push(value); return value;
  };
  t.after(async () => { for (const m of monitors) await m.stop(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  function add(id, status = "sent", created_at = base) {
    store.messages.create({ id, agent: "codex", external_session_id: "s-" + id, content: "测试任务", created_at, status: "sending" });
    store.messages.transition({ id, expected_status: "sending", status: status === "acked" ? "sent" : status, sent_at: ["sent", "acked"].includes(status) ? created_at : null, external_ref: "channel:" + id });
    if (status === "acked") store.messages.ack({ id, acked_at: created_at });
  }
  const states = () => JSON.parse(readFileSync(join(dataDir, "relay-progress.json"), "utf8")).entries;
  return { dataDir, store, adapters, calls, errors, add, monitor, states, setTime: value => { time = value; } };
}

test("进度统一调度退避持久化，无变化不修改实际更新时间，终态不再查询", async t => {
  let completed = false;
  const f = fixture(t, async () => ({ status: completed ? "completed" : "observed", reply: "相同结果", turn_id: "t", note: "", truncated: false }));
  f.add("a");
  let monitor = f.monitor();
  await monitor.tick();
  assert.equal(f.states().a.next_check_at, base + 15_000);
  const changed = listRelayRecords({ store: f.store, dataDir: f.dataDir }).items[0].updated_at;
  for (const [at, delay] of [[15_000, 30_000], [45_000, 60_000], [105_000, 120_000]]) {
    f.setTime(base + at); await monitor.tick();
    assert.equal(f.states().a.next_check_at, base + at + delay);
    assert.equal(listRelayRecords({ store: f.store, dataDir: f.dataDir }).items[0].updated_at, changed);
  }
  await monitor.stop(); monitor = f.monitor();
  await monitor.tick();
  assert.equal(f.calls.length, 4, "重启仍遵守下次查询时间");
  completed = true; f.setTime(base + 225_000); await monitor.tick();
  assert.equal(f.states().a.status, "completed");
  assert.equal(f.states().a.next_check_at, null);
  f.setTime(base + 500_000); await monitor.tick(); await monitor.check("a");
  assert.equal(f.calls.length, 5);
  assert.equal(listRelayRecords({ store: f.store, dataDir: f.dataDir }).items[0].execution_status, "completed");
  assert.deepEqual(f.errors, []);
});

test("超过批量上限的任务按到期顺序公平查询，列表读取不查询外部 Agent", async t => {
  const f = fixture(t);
  for (let i = 0; i < 7; i++) f.add("m" + i, "sent", base - i);
  const monitor = f.monitor();
  const relay = createRelayService({ store: f.store, dataDir: f.dataDir, adapters: f.adapters,
    subscriptions: {}, checks: {}, notifications: {}, listDshSessions: async () => [], progressMonitor: monitor });
  await Promise.all([relay.call("relay_records", {}), relay.call("relay_records", {})]);
  assert.equal(f.calls.length, 0);
  await monitor.tick(); assert.equal(f.calls.length, 5);
  f.setTime(base + 15_000); await monitor.tick();
  assert.equal(new Set(f.calls.map(c => c.session)).size, 7, "未检查任务优先于刚到期的重查任务");
  assert.equal((await relay.call("relay_check_progress", { id: "missing" })).ok, false);
});

test("历史任务不自动扫描，手动核对合并并发且未知不自动恢复", async t => {
  let release;
  const f = fixture(t, () => new Promise(resolve => { release = () => resolve({ status: "unknown", reply: null, turn_id: null, note: "未知", truncated: false }); }));
  f.add("old", "sent", base - 25 * 60 * 60_000);
  const monitor = f.monitor(); await monitor.tick();
  assert.equal(f.calls.length, 0);
  assert.match(f.states().old.stopped, /历史任务/);
  const first = monitor.check("old"), second = monitor.check("old");
  assert.equal(first, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  release(); await first;
  assert.equal(f.states().old.next_check_at, null);
  await monitor.tick(); assert.equal(f.calls.length, 1);
});

test("连续失败和未知有限核对后转人工，不覆盖原始投递状态", async t => {
  const f = fixture(t, async session => {
    if (session === "s-error") throw Error("不可用");
    return { status: "not_observed", reply: null, turn_id: null, note: "未确认", truncated: false };
  });
  f.add("error"); f.add("unknown");
  const monitor = f.monitor();
  for (const at of [0, 15_000, 45_000, 105_000, 225_000, 500_000]) { f.setTime(base + at); await monitor.tick(); }
  assert.equal(f.calls.filter(c => c.session === "s-error").length, 3);
  assert.equal(f.calls.filter(c => c.session === "s-unknown").length, 5);
  assert.match(f.states().error.stopped, /3 次查询失败/);
  assert.match(f.states().unknown.stopped, /5 次/);
  const items = listRelayRecords({ store: f.store, dataDir: f.dataDir }).items;
  assert.ok(items.every(x => x.execution_status === "unknown"));
  assert.ok(items.every(x => x.updated_at === base));
  assert.equal(f.store.messages.get("error").status, "sent");
});

test("已确认送达仍检查执行，明确失败拒绝和桌面终态不检查", async t => {
  const f = fixture(t);
  f.add("acked", "acked"); f.add("failed", "failed"); f.add("rejected", "rejected");
  for (const status of ["completed", "failed", "needs_attention", "cancelled"]) {
    const dir = join(f.dataDir, "background-jobs", "codex", status);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ mode: "desktop", status, session_id: status, created_at: base, updated_at: base }));
  }
  await f.monitor().tick();
  assert.deepEqual(f.calls.map(c => c.session), ["s-acked"]);
});

test("30 分钟无新进展转人工，新进展将退避恢复到 15 秒", async t => {
  let reply = "进度一";
  const f = fixture(t, async () => ({ status: "observed", reply, turn_id: "t", note: "", truncated: false }));
  f.add("a"); const monitor = f.monitor(); await monitor.tick();
  f.setTime(base + 15_000); await monitor.tick();
  reply = "进度二"; f.setTime(base + 45_000); await monitor.tick();
  assert.equal(f.states().a.next_check_at, base + 60_000);
  f.setTime(base + 45_000 + 30 * 60_000); await monitor.tick();
  assert.match(f.states().a.stopped, /30 分钟/);
  assert.equal(f.states().a.next_check_at, null);
});


test("卸载等待正在查询的任务结束，停止后不发起新查询", async t => {
  let release;
  const f = fixture(t, () => new Promise(resolve => { release = () => resolve({ status: "observed", reply: null, turn_id: "t", note: "", truncated: false }); }));
  f.add("a"); f.add("b");
  const monitor = f.monitor(); const tick = monitor.tick();
  await new Promise(resolve => setImmediate(resolve));
  let drained = false;
  const stop = monitor.stop().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  release(); await tick; await stop;
  assert.equal(f.calls.length, 1);
  await monitor.tick();
  await assert.rejects(monitor.check("a"), /已停止/);
  assert.equal(f.calls.length, 1);
});
