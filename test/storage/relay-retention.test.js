import { createRelayProgressMonitor } from "../../lib/services/relay/progress-monitor.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { startHistoryCleanup } from "../../lib/services/cleanup.js";
import { listRelayRecords } from "../../lib/services/relay/relay-records.js";
import {
  CLI_JOB_STALE_MS,
  DESKTOP_JOB_STALE_MS,
  STALE_RECORD_GRACE_MS,
  MAX_JOB_CACHE_ENTRIES,
  clearBackgroundJobCache,
  getBackgroundJobCacheSize,
  readBackgroundJobs,
} from "../../lib/background-jobs.js";
import { relayMessageKey } from "../../lib/storage/relay-source.js";
import { message, subscription } from "./helpers.js";

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "conch-retention-"));
  const store = openRelayStore({dataDir});
  t.after(() => { store.close(); rmSync(dataDir, {recursive:true,force:true}); });
  const add = (id, trace, status="sent", at=100, extra={}) => {
    const source = {agent:"dsh", session_id:"a", request_id:id, trace_id:trace};
    store.messages.create({...message(id), content:"检查\n\n[接力来源]\n"+JSON.stringify(source),
      created_at:at, ...extra});
    if (status === "queued") store.messages.enqueue(id);
    else store.messages.transition({id, expected_status:"sending", status, sent_at:status==="sent" ? at : null});
  };
  const job = (request_id, trace_id, status) => {
    const dir=join(dataDir,"background-jobs","claude",request_id);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"request.json"),JSON.stringify({agent:"claude", request_id, source:{agent:"dsh",session_id:"a",trace_id}}));
    writeFileSync(join(dir,"state.json"),JSON.stringify({status,updated_at:100,session_id:message().external_session_id}));
    return dir;
  };
  return {store,dataDir,add,job};
}

test("接力清理保护未决、近期回传及文件分支，整组过期后再清理", t => {
  const {store, dataDir, add, job} = fixture(t);
  const now=30*86400000+100;
  add("parent","t"); add("sibling","t"); add("parent:result",null,"sent",101);
  add("queued","q","queued"); add("other","q");
  add("unknown","u","unknown");
  add("inactive","old"); add("active","live");
  add("root","target");
  store.targetedNotifications.insert({request_id:"root:result", agent:"claude", external_session_id:message().external_session_id,
    dsh_session_id:"a", result:"completed",summary:"新结果",external_ref:null},101);
  store.targetedNotifications.finish("root:result","delivered",null);
  const expired=job("old-job","old","completed");
  const retained=job("old-branch","q","completed");
  job("running-job","live","running");
  function sweep(time) {
    const errors=[];
    startHistoryCleanup({store,dataDir,now:()=>time,onError:e=>errors.push(e)})();
    assert.deepEqual(errors,[]);
  }
  sweep(now);
  assert.equal(existsSync(expired),false);
  assert.equal(existsSync(retained),true);
  assert.equal(store.messages.get("inactive"),null);
  for(const id of ["parent","sibling","parent:result","queued","other","unknown","active","root"])
    assert.ok(store.messages.get(id),id);
  sweep(now+1);
  for(const id of ["parent","sibling","parent:result","root"]) assert.equal(store.messages.get(id),null);
  assert.equal(store.targetedNotifications.get("root:result"),null);
  assert.equal(store.messages.get("other").status,"sent");
});

test("订阅清理解除历史接力关联，普通消息仍随订阅删除", t => {
  const {store,add}=fixture(t);
  store.subscriptions.create(subscription("s","push"));
  add("history","trace","sent",100,{subscription_id:"s"});
  store.messages.create({...message("plain"),subscription_id:"s"});
  const result=store.cleanupSubscriptions({now:100+7*86400000});
  assert.equal(result.messages,1);
  assert.equal(store.messages.get("history").subscription_id,null);
  assert.equal(store.messages.get("history").trace_id,"trace");
  assert.equal(store.messages.get("plain"),null);
});

test("同一次新建只展示一行，投递、执行与回传独立，文件变更生效", t => {
  const {store, dataDir, add, job}=fixture(t);
  const now = Date.now();
  const dir=job("new","t","running");
  writeFileSync(join(dir,"state.json"),JSON.stringify({status:"running",updated_at:now,session_id:message().external_session_id}));
  add("new","t","sent",now);
  const page=()=>listRelayRecords({store,dataDir,now}).items;
  assert.equal(page().length,1);
  assert.equal(page()[0].delivery_status,"sent");
  assert.equal(page()[0].execution_status,"running");
  writeFileSync(join(dir,"state.json"),JSON.stringify({status:"completed",updated_at:now+100,session_id:message().external_session_id,result:"任务执行摘要"}));
  store.targetedNotifications.insert({request_id:"new:result",agent:"claude",external_session_id:message().external_session_id,
    dsh_session_id:"a",result:"completed",summary:"发送摘要",external_ref:null},now+200);
  store.targetedNotifications.finish("new:result","delivered",null);
  const rows=page();
  assert.equal(rows.length,1);
  assert.deepEqual([rows[0].execution_status,rows[0].execution_summary,rows[0].reply_status,rows[0].reply_summary],
    ["completed","任务执行摘要","delivered","发送摘要"]);
});

test("无来源外部记录不猜为 DSH，损坏的任务目录仍保护同请求消息", t => {
  const { store, dataDir, job } = fixture(t);
  const id = relayMessageKey("missing");
  const dir = job(id.slice("external:".length), "t", "completed");
  writeFileSync(join(dir, "request.json"), "{");
  writeFileSync(join(dir, "state.json"), "{");
  store.messages.create({ ...message(id), content: "历史消息", created_at: 100 });
  store.messages.transition({ id, expected_status: "sending", status: "sent", sent_at: 100 });
  const page = listRelayRecords({ store, dataDir });
  assert.equal(page.items[0].source_agent, "unknown");
  assert.equal(store.cleanupHistory({ now: 100 + 31 * 86400000 }).messages_deleted, 0);
  assert.ok(store.messages.get(id));
});

test("清理保留异常状态、无更新时间和刚创建的后台任务", t => {
  const { store, dataDir, job } = fixture(t);
  const records = [
    { status: ["completed"], updated_at: 100 },
    { status: "completed", created_at: 100 },
    { status: "completed", created_at: 101, updated_at: 100 },
  ];
  const paths = records.map((state, index) => {
    const path = job("bad-" + index, null, "completed");
    writeFileSync(join(path, "state.json"), JSON.stringify(state));
    return path;
  });
  const errors = [];
  startHistoryCleanup({ store, dataDir, now: () => 100 + 30 * 86400000, onError: e => errors.push(e) })();
  assert.deepEqual(errors, []);
  for (const dir of paths) assert.ok(existsSync(dir));
});

test("陈旧 Desktop/CLI running 任务展示为 unknown，并通过 Adapter 进度自动落盘终态", async t => {
  const { store, dataDir, add } = fixture(t);
  const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);

  // 1. 超过阈值的 Desktop running 与 CLI running 展示为 unknown，而非永久执行中
  const staleDesktop = join(dataDir, "background-jobs", "codex", "stale-desktop");
  const staleCli = join(dataDir, "background-jobs", "claude", "stale-cli");
  const liveDesktop = join(dataDir, "background-jobs", "codex", "live-desktop");
  for (const d of [staleDesktop, staleCli, liveDesktop]) mkdirSync(d, { recursive: true });
  writeFileSync(join(staleDesktop, "request.json"), JSON.stringify({
    agent: "codex", request_id: "req-stale-desktop", source: { agent: "dsh", session_id: "a" }, created_at: baseNow - DESKTOP_JOB_STALE_MS - 10_000,
  }));
  writeFileSync(join(staleDesktop, "state.json"), JSON.stringify({
    mode: "desktop", visibility: "desktop", status: "running", session_id: "sid-stale",
    updated_at: baseNow - DESKTOP_JOB_STALE_MS - 1_000,
  }));
  writeFileSync(join(staleCli, "request.json"), JSON.stringify({
    agent: "claude", request_id: "req-stale-cli", source: { agent: "dsh", session_id: "a" }, created_at: baseNow - CLI_JOB_STALE_MS - 10_000,
  }));
  writeFileSync(join(staleCli, "state.json"), JSON.stringify({
    mode: "cli", visibility: "cli", status: "running", session_id: "sid-cli",
    updated_at: baseNow - CLI_JOB_STALE_MS - 1_000,
  }));
  writeFileSync(join(liveDesktop, "request.json"), JSON.stringify({
    agent: "codex", request_id: "req-live-desktop", source: { agent: "dsh", session_id: "a" }, created_at: baseNow - 60_000,
  }));
  writeFileSync(join(liveDesktop, "state.json"), JSON.stringify({
    mode: "desktop", visibility: "desktop", status: "running", session_id: "sid-live",
    updated_at: baseNow - 60_000,
  }));
  add("req-live-desktop", null, "sent", baseNow - 60_000, { agent: "codex", external_session_id: "sid-live" });

  const before = listRelayRecords({ store, dataDir, now: baseNow }).items;
  const byReq = Object.fromEntries(before.map(item => [item.request_id, item]));
  assert.equal(byReq["req-stale-desktop"].execution_status, "unknown");
  assert.match(byReq["req-stale-desktop"].error, /桌面任务长时间未更新/);
  assert.equal(byReq["req-stale-cli"].execution_status, "unknown");
  assert.match(byReq["req-stale-cli"].error, /心跳已过期/);
  assert.equal(byReq["req-live-desktop"].execution_status, "running");

  // 2. 通过 Adapter messageProgress 自动刷新终态并回写 state.json（不依赖外部调用 --status）
  const probed = [];
  const monitor = createRelayProgressMonitor({
    dataDir,
    store,
    now: () => baseNow,
    adapters: {
      has: agent => agent === "codex",
      get: () => ({
        messageProgress: async (sessionId) => {
          probed.push(sessionId);
          if (sessionId === "sid-live") {
            return { status: "completed", turn_id: "t1", reply: "桌面任务自动刷新结果", truncated: false, note: null };
          }
          return { status: "unknown", turn_id: null, reply: null, truncated: false, note: "未观测" };
        },
      }),
    },
  });
  await monitor.tick();
  await monitor.stop();
  assert.ok(probed.includes("sid-live"));
  const persisted = JSON.parse(readFileSync(join(liveDesktop, "state.json"), "utf8"));
  assert.equal(persisted.status, "completed");
  assert.equal(typeof persisted.finished_at, "number");
  assert.equal(persisted.result, "桌面任务自动刷新结果");

  const after = listRelayRecords({ store, dataDir, now: baseNow }).items;
  const refreshed = after.find(item => item.request_id === "req-live-desktop");
  assert.equal(refreshed.execution_status, "completed");
  assert.equal(refreshed.execution_summary, "桌面任务自动刷新结果");
});

test("超期陈旧 Desktop running、unknown/queued 消息、未决回传与损坏目录可按宽限期回收整组 trace", t => {
  const { store, dataDir, add, job } = fixture(t);
  const oldAt = Date.UTC(2025, 0, 1, 0, 0, 0);
  const now = oldAt + 30 * 86_400_000 + STALE_RECORD_GRACE_MS + 1_000;

  // 1. Desktop running 任务 + 同 trace 已 sent 消息
  const desktopDir = join(dataDir, "background-jobs", "codex", "desktop-stale-trace");
  mkdirSync(desktopDir, { recursive: true });
  writeFileSync(join(desktopDir, "request.json"), JSON.stringify({
    agent: "codex", request_id: "d-req", source: { agent: "dsh", session_id: "a", trace_id: "trace-desktop" }, created_at: oldAt,
  }));
  writeFileSync(join(desktopDir, "state.json"), JSON.stringify({
    mode: "desktop", visibility: "desktop", status: "running", session_id: message().external_session_id, updated_at: oldAt,
  }));
  add("d-msg", "trace-desktop", "sent", oldAt);

  // 2. 陈旧 queued/unknown 消息 + 同 trace 兄弟消息
  add("stale-q", "trace-q", "queued", oldAt);
  add("stale-q-sibling", "trace-q", "sent", oldAt);
  add("stale-u", "trace-u", "unknown", oldAt);

  // 3. 陈旧未决回传
  add("stale-notice-root", "trace-n", "sent", oldAt);
  store.targetedNotifications.insert({
    request_id: "stale-notice-root:result",
    agent: "claude",
    external_session_id: message().external_session_id,
    dsh_session_id: "a",
    result: "completed",
    summary: "旧未决回传",
    external_ref: null,
  }, oldAt);

  // 4. 损坏目录（设置目录与文件 mtime 为超期时间）
  const corruptId = relayMessageKey("corrupt-old");
  const corruptDir = job(corruptId.slice("external:".length), "t-corrupt", "completed");
  writeFileSync(join(corruptDir, "request.json"), "{");
  writeFileSync(join(corruptDir, "state.json"), "{");
  const oldDate = new Date(oldAt);
  utimesSync(join(corruptDir, "request.json"), oldDate, oldDate);
  utimesSync(join(corruptDir, "state.json"), oldDate, oldDate);
  utimesSync(corruptDir, oldDate, oldDate);
  store.messages.create({ ...message(corruptId), content: "旧损坏关联消息", created_at: oldAt });
  store.messages.transition({ id: corruptId, expected_status: "sending", status: "sent", sent_at: oldAt });

  const staleAudits = [];
  const errors = [];
  startHistoryCleanup({
    store,
    dataDir,
    now: () => now,
    onStaleExpired: summary => staleAudits.push(summary),
    onError: e => errors.push(e),
  })();
  assert.deepEqual(errors, []);
  assert.equal(existsSync(desktopDir), false, "超期陈旧 Desktop running 目录应回收");
  assert.equal(existsSync(corruptDir), false, "超期陈旧损坏目录应回收");
  for (const id of ["d-msg", "stale-q", "stale-q-sibling", "stale-u", "stale-notice-root", corruptId]) {
    assert.equal(store.messages.get(id), null, `${id} 应随超期陈旧 trace 一并回收`);
  }
  assert.equal(store.targetedNotifications.get("stale-notice-root:result"), null);
  assert.equal(staleAudits.length, 1);
  assert.ok(staleAudits[0].jobs >= 2);
  assert.ok(staleAudits[0].messages >= 2);
  assert.equal(staleAudits[0].notices, 1);
});

test("background-jobs 缓存受上限约束且清理已删除目录", t => {
  const dir = mkdtempSync(join(tmpdir(), "conch-cache-bound-"));
  t.after(() => {
    clearBackgroundJobCache();
    rmSync(dir, { recursive: true, force: true });
  });
  clearBackgroundJobCache();
  const total = MAX_JOB_CACHE_ENTRIES + 20;
  for (let i = 0; i < total; i++) {
    const jobDir = join(dir, "background-jobs", "claude", `job-${i}`);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "state.json"), JSON.stringify({ status: "running", updated_at: 1000 + i }));
  }
  const jobs = readBackgroundJobs(dir);
  assert.equal(jobs.length, total);
  assert.ok(getBackgroundJobCacheSize() <= MAX_JOB_CACHE_ENTRIES, "模块缓存不得无限增长");
});
