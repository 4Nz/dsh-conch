import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { startHistoryCleanup } from "../../lib/services/cleanup.js";
import { listRelayRecords } from "../../lib/services/relay/relay-records.js";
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
  const dir=job("new","t","running");
  add("new","t");
  const page=()=>listRelayRecords({store,dataDir}).items;
  assert.equal(page().length,1);
  assert.equal(page()[0].delivery_status,"sent");
  assert.equal(page()[0].execution_status,"running");
  writeFileSync(join(dir,"state.json"),JSON.stringify({status:"completed",updated_at:200,session_id:message().external_session_id,result:"任务执行摘要"}));
  store.targetedNotifications.insert({request_id:"new:result",agent:"claude",external_session_id:message().external_session_id,
    dsh_session_id:"a",result:"completed",summary:"发送摘要",external_ref:null},300);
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
