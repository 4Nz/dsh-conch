import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

// 假连接不创建 socket，但登记端点必须与 Adapter 规范化后的本机路径一致。
const ENDPOINT = resolve('/tmp/relay-test.sock');

const ID = '11111111-2222-3333-4444-555555555555';
const thread = { id: ID, name: '测试会话', cwd: '/tmp/relay-test', updatedAt: 200, status: { type: 'notLoaded' } };
const turn = (extra = {}) => ({ id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 200, items: [{ type: 'agentMessage', id: 'reply-1', text: '测试回复' }], ...extra });
async function setup({ turns = [turn()], metadata = thread, archived = false, failure, readFailure, pages } = {}) {
  const { createCodexAdapter } = await import('../../lib/adapters/codex/index.js');
  const calls = [];
  let closed = 0;
  const adapter = createCodexAdapter({ connect: async () => ({
    async request(method, params) {
      calls.push({ method, params });
      if (failure) throw failure;
      if (method === 'thread/read') { if (readFailure) throw readFailure; return { thread: metadata }; }
      if (method === 'thread/list') return pages ? pages(params) : { data: params.archived && archived ? [metadata] : [], nextCursor: null };
      if (method === 'thread/turns/list') return { data: turns, nextCursor: null };
      assert.fail(`不允许调用 ${method}`);
    },
    close() { closed++; },
  }) });
  return { adapter, calls, closed: () => closed };
}

test('Codex：只读能力，发送始终拒绝且不连接', async () => {
  const { adapter, calls } = await setup();
  assert.deepEqual(adapter.capabilities(), { listSessions: true, snapshot: true, sendMessage: false, runPrompt: false });
  assert.equal((await adapter.sendMessage(ID, '继续')).status, 'rejected');
  assert.equal((await adapter.runPrompt('安装 skill')).status, 'rejected');
  assert.deepEqual(calls, []);
});

test('Codex：notLoaded 为 unknown，快照含回复与毫秒时间', async () => {
  const { adapter, calls, closed } = await setup();
  const s = await adapter.snapshot(ID);
  assert.equal(s.runtime, 'unknown');
  assert.equal(s.held, true);
  assert.equal(s.closed, false);
  assert.equal(s.last_activity_at, 200000);
  assert.equal(s.last_reply, '测试回复');
  assert.deepEqual(s.finished_turn, { result: 'completed', external_ref: 'turn-1' });
  assert.equal(closed(), 1);
  assert.ok(calls.every(c => ['thread/read', 'thread/list', 'thread/turns/list'].includes(c.method)));
});

test('Codex：基线旧轮次不算完成，同轮结束刷新游标，新轮次失败可识别', async () => {
  const first = await setup({ turns: [turn({ status: 'inProgress', completedAt: null })] });
  const baseline = (await first.adapter.snapshot(ID)).cursor;
  const done = await setup();
  const same = await done.adapter.snapshot(ID, baseline);
  assert.equal(same.finished_turn.result, 'completed');
  assert.notEqual(same.cursor.uuid, baseline.uuid);
  const next = await setup({ turns: [turn({ id: 'turn-2', startedAt: 210, completedAt: 220, status: 'failed' })] });
  assert.equal((await next.adapter.snapshot(ID, baseline)).finished_turn.result, 'failed');
});

test('Codex：订阅时被独立读取标为 interrupted 的同轮后来完成，仍应识别',async()=>{
 const before=await setup({turns:[turn({status:'interrupted',completedAt:null})]});
 const baseline=(await before.adapter.snapshot(ID)).cursor;
 const done=await setup({turns:[turn({completedAt:250})]});
 assert.equal((await done.adapter.snapshot(ID,baseline)).finished_turn?.result,'completed');
});

test('Codex：新一轮已开始时仍识别基线轮次的完成，摘要对应完成轮次',async()=>{
 const baseline={uuid:'codex:turn-1:old',timestamp:150000,turn_status:'interrupted'};
 const {adapter}=await setup({metadata:{...thread,status:{type:'active'}},turns:[
  turn({id:'turn-2',status:'inProgress',startedAt:210,completedAt:null,items:[{type:'agentMessage',text:'新任务进行中'}]}),
  turn({items:[{type:'agentMessage',text:'上一轮完成汇报'}]}),
 ]});
 const result=await adapter.snapshot(ID,baseline);
 assert.equal(result.finished_turn?.external_ref,'turn-1');
 assert.equal(result.last_reply,'上一轮完成汇报');
 assert.match(result.cursor.uuid,/turn-2/);
});

test('Codex：只读 stdio 的已有桌面会话可订阅但不声明可发送或实时空闲',async()=>{
 const {createCodexAdapter}=await import('../../lib/adapters/codex/index.js');
 const adapter=createCodexAdapter({connect:async()=>({transport:'stdio',request:async(method,params)=>method==='thread/list'?{data:params.archived?[]:[thread],nextCursor:null}:method==='thread/read'?{thread}:{data:[turn()],nextCursor:null},close(){}})});
 const list=await adapter.listSessions();assert.equal(list[0].send_allowed,false);
 const snapshot=await adapter.snapshot(ID);assert.equal(snapshot.runtime,'unknown');assert.equal(snapshot.send_allowed,false);assert.match(snapshot.send_reason,/查询/);
});

test('Codex：最近轮次执行中、未知或中断不回退到旧完成结果', async () => {
  for (const status of ['inProgress', 'interrupted', 'futureStatus']) {
    const { adapter } = await setup({ turns: [turn({ status }), turn({ id: 'old' })] });
    assert.equal((await adapter.snapshot(ID)).finished_turn, null);
  }
  const { adapter } = await setup({ metadata: { ...thread, status: { type: 'active', activeFlags: [] } } });
  const s = await adapter.snapshot(ID);
  assert.equal(s.runtime, 'busy');
  assert.equal(s.finished_turn, null);
});

test('Codex：归档确认 closed；连接错误与畸形响应报错', async () => {
  const archived = await setup({ archived: true });
  assert.equal((await archived.adapter.snapshot(ID)).closed, true);
  const unavailable = await setup({ failure: new Error('offline') });
  await assert.rejects(unavailable.adapter.snapshot(ID), e => e.code === 'unavailable');
  assert.equal(unavailable.closed(), 1);
  const malformed = await setup({ metadata: { ...thread, updatedAt: '坏时间' } });
  await assert.rejects(malformed.adapter.snapshot(ID), e => e.code === 'parse_error');
  await assert.rejects(archived.adapter.snapshot('../secret'), e => e.code === 'invalid_input');
});

test('Codex：会话发现分页、去重及查询限额', async () => {
  const { adapter, calls } = await setup({ pages: p => p.cursor
    ? { data: [thread, { ...thread, id: 'second' }], nextCursor: null }
    : { data: [thread], nextCursor: 'next' } });
  const sessions = await adapter.listSessions({ limit: 2 });
  assert.deepEqual(sessions.map(s => s.id), [ID, 'second']);
  assert.equal(sessions[0].runtime, 'unknown');
  assert.equal(calls[0].params.modelProviders.length, 0);
  await assert.rejects(adapter.listSessions({ limit: -1 }), e => e.code === 'invalid_input');
});

test('Codex：空历史不报告完成；重复分页游标报错', async () => {
  const empty = await setup({ turns: [] });
  assert.equal((await empty.adapter.snapshot(ID)).finished_turn, null);
  const loop = await setup({ pages: () => ({ data: [], nextCursor: 'loop' }) });
  await assert.rejects(loop.adapter.listSessions(), e => e.code === 'parse_error');
});

test('Codex：thread not loaded 本身不代表删除，必须核对完整列表', async () => {
  const { CodexRpcError } = await import('../../lib/adapters/codex/rpc.js');
  const readFailure = new CodexRpcError(-32600, `thread not loaded: ${ID}`);
  const absent = await setup({ readFailure });
  assert.equal((await absent.adapter.snapshot(ID)).closed, true);
  const present = await setup({ readFailure, pages: p => ({ data: p.archived ? [] : [thread], nextCursor: null }) });
  await assert.rejects(present.adapter.snapshot(ID), e => e.code === 'unavailable');
  const denied = await setup({ readFailure: new CodexRpcError(-32600, 'permission denied') });
  await assert.rejects(denied.adapter.snapshot(ID), e => e.code === 'unavailable');
});

test('Codex：缺失轮次时间保守处理；回复节选；无效基线拒绝', async () => {
  const baseline = { uuid: 'codex:older:hash', timestamp: 200000 };
  const missing = await setup({ turns: [turn({ startedAt: null, items: [{ type: 'agentMessage', text: '文'.repeat(2000) }] })] });
  const s = await missing.adapter.snapshot(ID, baseline);
  assert.equal(s.finished_turn, null);
  assert.equal(s.last_reply.length, 1000);
  await assert.rejects(missing.adapter.snapshot(ID, { uuid: 12, timestamp: 0 }), e => e.code === 'invalid_input');
});

// 新增回归：未登记会话不得写；专用会话必须保留目标和发送的不确定性。
async function writable(t, overrides = {}) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openRelayStore } = await import('../../lib/storage/index.js');
  const { createCodexAdapter } = await import('../../lib/adapters/codex/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'codex-send-test-'));
  const store = openRelayStore({ dataDir: dir });
  const calls = [];
  let closes = 0;
  const adapter = createCodexAdapter({ socketPath: ENDPOINT, bindings: store.codexSessions,
    connect: async () => ({ close() { closes++; }, async request(method, params) {
      calls.push({ method, params });
      if (overrides.request) { const v = await overrides.request(method, params); if (v !== undefined) return v; }
      if (method === 'thread/start') return { thread: { ...thread, cwd: dir, status: { type: 'idle' } } };
      if (method === 'thread/list') return { data: [], nextCursor: null };
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { ...thread, status: { type: 'idle' } } };
      if (method === 'thread/turns/list') return { data: [turn()], nextCursor: null };
      if (method === 'turn/start') return { turn: { id: 'accepted-turn', status: 'inProgress' } };
      if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queued-1', input: params.input, clientUserMessageId: params.clientUserMessageId } };
      assert.fail(method);
    } }),
  });
  t.after(async () => { await adapter.dispose?.(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { adapter, store, calls, dir, closes: () => closes };
}
test('Codex 可见接力拒绝后台绑定，桌面会话走官方队列', async t => {
  const { adapter, store, calls } = await writable(t);
  store.codexSessions.register({ session_id: ID, endpoint: ENDPOINT, created_at: Date.now() });
  assert.equal((await adapter.sendMessage(ID, '继续', { visibleOnly: true })).status, 'rejected');
  assert.equal(calls.length, 0);
  const other = '22222222-2222-3333-4444-555555555555';
  assert.equal((await adapter.sendMessage(other, '继续', { visibleOnly: true })).status, 'sent');
  assert.equal(calls.some(c => c.method === 'turn/start'), false);
  assert.equal(calls.some(c => c.method === 'thread/queue/add'), true);
});

test('Codex 写入：新建专用会话登记后发送，接收即 sent 且不关闭写连接', async t => {
  const { adapter, store, calls, dir, closes } = await writable(t);
  assert.equal(adapter.capabilities().createSession, true);
  const created = await adapter.createSession({ cwd: dir });
  assert.equal(store.codexSessions.has(ID, ENDPOINT), true);
  assert.equal(created.send_allowed, true);
  const sent = await adapter.sendMessage(ID, '继续');
  assert.deepEqual(sent, { status: 'sent', external_ref: 'accepted-turn' });
  const started = calls.find(c => c.method === 'turn/start');
  assert.deepEqual(started.params, { threadId: ID, input: [{ type: 'text', text: '继续' }] });
  assert.equal(closes(), 0);
});
test('Codex 写入：未登记与端点不符走 queue/add 排队，忙碌和恢复后状态不明仍拒绝', async t => {
  const { adapter, store, calls } = await writable(t, { request: async method => method === 'thread/read' ? { thread } : method === 'thread/resume' ? { thread: { ...thread, status: { type: 'active' } } } : undefined });
  // 未登记 → 桌面会话，经 thread/queue/add 排队投递。
  const first = await adapter.sendMessage(ID, '继续');
  assert.equal(first.status, 'sent');
  assert.equal(first.external_ref, 'queued-1');
  assert.equal(calls.some(c => c.method === 'thread/queue/add'), true);
  assert.equal(calls.some(c => c.method === 'turn/start'), false);
  // 端点不符 → 仍未登记，走 queue/add。
  calls.length = 0;
  store.codexSessions.register({ session_id: ID, endpoint: '/tmp/other.sock', created_at: 1 });
  assert.equal((await adapter.sendMessage(ID, '继续')).status, 'sent');
  assert.equal(calls.some(c => c.method === 'thread/queue/add'), true);
  // 端点匹配（专用会话）→ 恢复后 active，拒绝且不走 turn/start。
  calls.length = 0;
  store.codexSessions.register({ session_id: ID, endpoint: ENDPOINT, created_at: 2 });
  assert.equal((await adapter.sendMessage(ID, '继续')).status, 'rejected');
  assert.equal(calls.some(c => c.method === 'turn/start'), false);
});
test('Codex 写入：turn/start 响应丢失为 unknown，明确协议拒绝为 failed', async t => {
  const { CodexTransportError, CodexRpcError } = await import('../../lib/adapters/codex/rpc.js');
  for (const [error, status] of [[new CodexTransportError('响应丢失', true), 'unknown'], [new CodexRpcError(-32600, '拒绝'), 'failed'], [new CodexRpcError(-32603, '内部错误'), 'unknown']]) {
    const { adapter, store } = await writable(t, { request: async method => { if (method === 'turn/start') throw error; } });
    store.codexSessions.register({ session_id: ID, endpoint: ENDPOINT, created_at: 1 });
    assert.equal((await adapter.sendMessage(ID, '继续')).status, status);
  }
});
test('Codex：精确目标轮次可跨分页找到，同秒开始及后续轮次不影响完成与回复', async () => {
  const target = turn({ id: 'target', startedAt: 200, completedAt: 201, items: [{ type: 'agentMessage', text: '目标回复' }] });
  const { createCodexAdapter } = await import('../../lib/adapters/codex/index.js');
  const adapter = createCodexAdapter({ connect: async () => ({ close() {}, async request(method, params) {
    if (method === 'thread/list') return { data: [], nextCursor: null };
    if (method === 'thread/read') return { thread };
    if (method === 'thread/turns/list') return params.cursor ? { data: [target], nextCursor: null } : { data: [turn({ id: 'later' })], nextCursor: 'older' };
    assert.fail(method);
  } }) });
  const s = await adapter.snapshot(ID, { uuid: 'codex:before:hash', timestamp: 200000, target_turn_id: 'target' });
  assert.deepEqual(s.finished_turn, { result: 'completed', external_ref: 'target' });
  assert.equal(s.last_reply, '目标回复');
});


test('Codex 新建空会话：仅明确 not materialized 历史错误视为空，首条消息仍可发送', async t => {
  const {CodexRpcError} = await import('../../lib/adapters/codex/rpc.js');
  const {adapter,dir} = await writable(t,{request:async method=>{
    if(method==='thread/turns/list')throw new CodexRpcError(-32600, `thread ${ID} is not materialized yet; thread/turns/list is unavailable before first user message`);
  }});
  await adapter.createSession({cwd:dir});
  const base=await adapter.snapshot(ID);
  assert.equal(base.closed,false);assert.equal(base.cursor,null);
  assert.equal((await adapter.sendMessage(ID,'第一条消息')).status,'sent');
});


test('Codex 会话级能力：后台 systemError 不允许发送', async t => {
  const {adapter,store}=await writable(t,{request:async method=>method==='thread/read'?{thread:{...thread,status:{type:'systemError'}}}:undefined});
  store.codexSessions.register({session_id:ID,endpoint:ENDPOINT,created_at:1});
  const s=await adapter.snapshot(ID);assert.equal(s.send_allowed,false);
});

test("Codex 增量跨多轮分页保留每条回复及顺序，不只读取最后一条",async()=>{
 const {createCodexAdapter}=await import("../../lib/adapters/codex/index.js");
 const pages=[{data:[turn({id:"third",startedAt:300,completedAt:310,items:[{id:"c",type:"agentMessage",text:"三"}]})],nextCursor:"p2"},{data:[turn({id:"second",startedAt:200,completedAt:210,items:[{id:"a",type:"agentMessage",text:"二甲"},{id:"b",type:"agentMessage",text:"二乙"}]}),turn()],nextCursor:null}];
 const adapter=createCodexAdapter({connect:async()=>({close(){},request:async(method,params)=>method==="thread/list"?{data:[],nextCursor:null}:method==="thread/read"?{thread}:pages[params.cursor?1:0]})});
 const page=await adapter.incremental(ID,{uuid:"codex:turn-1:old",timestamp:200000,turn_status:"completed"});
 assert.deepEqual(page.events.filter(e=>e.kind==="assistant").map(e=>e.text),["测试回复","二甲","二乙","三"]);
 assert.match(page.cursor.uuid,/third/);
});

test("Codex 新订阅后已完成基线无变化不重放，同轮新增回复会返回",async()=>{
 const {adapter}=await setup();const baseline=(await adapter.snapshot(ID)).cursor;
 assert.deepEqual((await adapter.incremental(ID,baseline)).events,[]);
 const running=await setup({turns:[turn({status:"inProgress",completedAt:null})]});const initial=(await running.adapter.snapshot(ID)).cursor;
 const done=await adapter.incremental(ID,initial);assert.ok(done.events.some(e=>e.kind==="assistant"));assert.ok(done.events.some(e=>e.kind==="turn"));
});


test('Codex 历史 interrupted 仍新增输出：说明观测边界，不作为运行错误', async () => {
  const before = await setup({ turns: [turn({ status: 'interrupted', completedAt: null })] });
  const base = await before.adapter.snapshot(ID);
  const after = await setup({
    metadata: { ...thread, updatedAt: 250 },
    turns: [turn({ status: 'interrupted', completedAt: null, items: [
      { type: 'agentMessage', id: 'reply-1', text: '测试回复' },
      { type: 'agentMessage', id: 'reply-2', text: '权限问题已解决，正在检查修改' },
    ] })],
  });
  const s = await after.adapter.snapshot(ID, base.cursor);
  assert.equal(s.runtime, 'unknown');
  assert.equal(s.runtime_error, null);
  assert.match(s.runtime_note, /无法确认/);
  assert.equal(s.status_context.runtime_source, 'codex_daemon');
  assert.equal(s.status_context.turn_status_source, 'persisted_history');
  assert.equal(s.status_context.turn_status_scope, 'historical');
  assert.equal(s.cursor.turn_status, 'interrupted');
  assert.equal(s.finished_turn, null);
  assert.equal(s.last_activity_at, 250000);
  assert.equal(s.last_reply, '权限问题已解决，正在检查修改');
  const event = JSON.parse(s.events.find(e => e.kind === 'turn').text);
  assert.equal(event.status, 'interrupted');
  assert.deepEqual(event.status_context, s.status_context);
  // 无基线查阅含已有内容，不能把非空 events 当成新增输出。
  assert.ok((await after.adapter.snapshot(ID)).events.length > 0);
  assert.deepEqual((await after.adapter.incremental(ID, s.cursor)).events, []);
});

test('Codex 查询来源与实时状态分开，专用后台保留 busy/idle 能力', async t => {
  const { createCodexAdapter } = await import('../../lib/adapters/codex/index.js');
  const reader = createCodexAdapter({ connect: async () => ({
    transport: 'stdio', close() {},
    request: async method => method === 'thread/list' ? { data: [], nextCursor: null }
      : method === 'thread/read' ? { thread: { ...thread, status: { type: 'active' } } }
      : { data: [turn()], nextCursor: null },
  }) });
  const historical = await reader.snapshot(ID);
  assert.equal(historical.runtime, 'unknown');
  assert.equal(historical.runtime_error, null);
  assert.equal(historical.status_context.runtime_source, 'codex_history_reader');
  for (const [status, runtime, allowed] of [['idle', 'idle', true], ['active', 'busy', false]]) {
    const { adapter, store } = await writable(t, { request: async method => method === 'thread/read'
      ? { thread: { ...thread, status: { type: status } } } : undefined });
    store.codexSessions.register({ session_id: ID, endpoint: ENDPOINT, created_at: 1 });
    const s = await adapter.snapshot(ID);
    assert.equal(s.runtime, runtime);
    assert.equal(s.send_allowed, allowed);
    assert.equal(s.runtime_note, null);
    assert.equal(s.runtime_error, null);
    assert.equal(s.status_context.runtime_source, 'codex_daemon');
  }
});


test("Codex 仅改名也通过增量检测返回最新标题", async () => {
 const metadata={...thread};const {adapter}=await setup({metadata});
 const baseline=(await adapter.snapshot(ID)).cursor;
 metadata.name="新名称";
 const page=await adapter.incremental(ID,baseline);
 assert.equal(page.title,"新名称");assert.deepEqual(page.events,[]);
});

test('Codex 已有未加载会话入队后自动通过短生命周期 thread/resume 唤醒消费，排空即释放锁；被桌面持有时立刻退出不冲突', async t => {
  const { createCodexAdapter } = await import('../../lib/adapters/codex/index.js');
  const { CodexRpcError } = await import('../../lib/adapters/codex/rpc.js');
  const { openRelayStore } = await import('../../lib/storage/index.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-codex-wake-'));
  const store = openRelayStore({ dataDir });
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 场景 1：会话未加载（notLoaded），入队后自动唤醒消费，多条连续入队复用同一唤醒器，排空后自动释放。
  const daemonQueue = [];
  const wakers = [];
  let threadStatus = 'idle';
  const adapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 40,
    wakeSettleMs: 25,
    wakeCheckIntervalMs: 5000,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method, params) {
        if (method === 'thread/queue/add') {
          const qid = `q-${daemonQueue.length + 1}`;
          daemonQueue.push({ id: qid, text: params.input[0].text });
          return { queuedSubmission: { id: qid } };
        }
        throw new Error(`unexpected daemon method: ${method}`);
      },
    }),
    connectVisibleWaker: async (hooks) => {
      let resolveClosed;
      const closed = new Promise((r) => (resolveClosed = r));
      const record = { id: wakers.length + 1, resumed: 0, closedCount: 0, hooks };
      wakers.push(record);
      return {
        transport: 'stdio',
        closed,
        async request(method, params) {
          if (method === 'thread/resume') {
            record.resumed++;
            assert.deepEqual(params, { threadId: ID, excludeTurns: true });
            // 模拟 resume 后 Codex 自动拉起队列消费第一条
            setTimeout(() => {
              daemonQueue.shift();
              threadStatus = 'active';
              hooks?.onNotification?.('thread/queue/changed', { threadId: ID });
              hooks?.onNotification?.('turn/started', { threadId: ID, turn: { id: 't-1' } });
            }, 10);
            return { thread: { id: ID, status: { type: 'idle' } } };
          }
          if (method === 'thread/read') {
            assert.deepEqual(params, { threadId: ID, includeTurns: false });
            return { thread: { id: ID, status: { type: threadStatus } } };
          }
          if (method === 'thread/queue/list') return { data: [...daemonQueue], nextCursor: null };
          throw new Error(`unexpected waker method: ${method}`);
        },
        close() {
          record.closedCount++;
          hooks?.onClose?.();
          setTimeout(() => resolveClosed(), 10);
        },
      };
    },
  });
  t.after(() => adapter.dispose());

  assert.equal((await adapter.sendMessage(ID, '第一条')).status, 'sent');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(wakers.length, 1);
  assert.equal(wakers[0].resumed, 1);
  // 第一轮执行中再发第二条：复用同一个唤醒器，不重复拉起进程
  assert.equal((await adapter.sendMessage(ID, '第二条')).status, 'sent');
  assert.equal(wakers.length, 1);
  // 第一轮结束时队列仍有第二条，唤醒器不能提前退出
  threadStatus = 'idle';
  wakers[0].hooks.onNotification('turn/completed', { threadId: ID, turn: { id: 't-1', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(wakers[0].closedCount, 0, '队列尚有第二条消息时不应提前关闭唤醒器');
  // 第二条开始并结束，队列清空后唤醒器自动释放写锁
  daemonQueue.shift();
  threadStatus = 'active';
  wakers[0].hooks.onNotification('turn/started', { threadId: ID, turn: { id: 't-2' } });
  threadStatus = 'idle';
  wakers[0].hooks.onNotification('turn/completed', { threadId: ID, turn: { id: 't-2', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(wakers[0].closedCount, 1, '队列排空且回到 idle 后应立即退出释放写锁');

  // 场景 2：会话已被 Codex Desktop 持有（already has an active writer）时，唤醒器立刻退出且 sendMessage 仍正常返回 sent。
  let heldWakerClosed = 0;
  const heldAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method) {
        if (method === 'thread/queue/add') return { queuedSubmission: { id: 'q-held' } };
        throw new Error(`unexpected: ${method}`);
      },
    }),
    connectVisibleWaker: async (hooks) => ({
      transport: 'stdio',
      closed: Promise.resolve(),
      async request(method) {
        if (method === 'thread/resume') {
          throw new CodexRpcError(-32600, `thread ${ID} already has an active writer`);
        }
        throw new Error(`unexpected: ${method}`);
      },
      close() {
        heldWakerClosed++;
        hooks?.onClose?.();
      },
    }),
  });
  t.after(() => heldAdapter.dispose());
  assert.deepEqual(await heldAdapter.sendMessage(ID, '发给桌面已打开会话'), { status: 'sent', external_ref: 'q-held' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(heldWakerClosed, 1, '命中 active writer 冲突时应立即安静退出让桌面原实例消费');

  // 场景 3：旧唤醒器正在关闭（等待进程退出释放写锁）期间收到新消息，须等 closed 后再拉起新唤醒器；
  // 且漏掉 turn/completed 时定期核查（force=true）在 active 时不杀进程、转 idle 后释放。
  const rewakeLog = [];
  let wakerSeq = 0;
  let releaseOldExit;
  const oldExitGate = new Promise((r) => (releaseOldExit = r));
  let rewakeStatus = 'active';
  const rewakeAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 25,
    wakeSettleMs: 15,
    wakeCheckIntervalMs: 35,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: `q-r-${wakerSeq + 1}` } };
      },
    }),
    connectVisibleWaker: async (hooks) => {
      const idx = ++wakerSeq;
      rewakeLog.push(`open:${idx}`);
      const closed = idx === 1 ? oldExitGate : Promise.resolve();
      return {
        transport: 'stdio',
        closed,
        async request(method) {
          if (method === 'thread/resume') {
            if (idx === 2) {
              // 模拟第二轮 turn/started 后丢失 turn/completed，靠定期核查发现状态变化
              hooks?.onNotification?.('turn/started', { threadId: ID, turn: { id: 't-missed' } });
            }
            return { thread: { id: ID, status: { type: 'idle' } } };
          }
          if (method === 'thread/read') return { thread: { id: ID, status: { type: idx === 1 ? 'idle' : rewakeStatus } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          throw new Error(`unexpected: ${method}`);
        },
        close() {
          rewakeLog.push(`close:${idx}`);
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => rewakeAdapter.dispose());
  assert.equal((await rewakeAdapter.sendMessage(ID, '首条')).status, 'sent');
  await new Promise((r) => setTimeout(r, 55));
  assert.ok(rewakeLog.includes('close:1'), '第一代唤醒器应已进入关闭中');
  // 此时旧进程尚未彻底退出（oldExitGate 未放行），立刻再发新消息
  assert.equal((await rewakeAdapter.sendMessage(ID, '关闭间隙新消息')).status, 'sent');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(rewakeLog.includes('open:2'), false, '旧唤醒器进程彻底退出释放锁前不应提前启动新唤醒器');
  releaseOldExit();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(rewakeLog.includes('open:2'), true, '旧唤醒器退出后应自动补拉起新唤醒器');
  assert.equal(rewakeLog.includes('close:2'), false, '定期核查读到 active 时不得误杀正在执行的唤醒器');
  rewakeStatus = 'idle';
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rewakeLog.includes('close:2'), true, '丢失完成事件时定期核查读到 idle 且队列空应自动释放');

  // 场景 4：单次 thread/read 超时（connectionAlive=true）不得误杀正在消费队列的活跃唤醒器。
  let transientReadCount = 0;
  let transientClosed = 0;
  let transientStatus = 'active';
  const { CodexTransportError } = await import('../../lib/adapters/codex/rpc.js');
  const transientAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 20,
    wakeSettleMs: 15,
    wakeCheckIntervalMs: 30,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: 'q-transient' } };
      },
    }),
    connectVisibleWaker: async (hooks) => ({
      transport: 'stdio',
      closed: Promise.resolve(),
      async request(method) {
        if (method === 'thread/resume') {
          return { thread: { id: ID, status: { type: 'active' } } };
        }
        if (method === 'thread/read') {
          transientReadCount++;
          if (transientReadCount === 1) {
            throw new CodexTransportError('Codex 请求超时', true, true);
          }
          return { thread: { id: ID, status: { type: transientStatus } } };
        }
        if (method === 'thread/queue/list') return { data: [], nextCursor: null };
        throw new Error(`unexpected: ${method}`);
      },
      close() {
        transientClosed++;
        hooks?.onClose?.();
      },
    }),
  });
  t.after(() => transientAdapter.dispose());
  assert.equal((await transientAdapter.sendMessage(ID, '慢任务消息')).status, 'sent');
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(transientReadCount >= 2, '单次超时后应继续定期核查');
  assert.equal(transientClosed, 0, '单次 thread/read 超时且子进程存活时不得误杀活跃唤醒器');
  transientStatus = 'idle';
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(transientClosed, 1, '后续读到 idle 且队列空后应正常释放唤醒器');

  // 场景 5：openVisibleWaker 初始化尚未返回时调用 dispose()，resolve 后必须立即关闭子进程不泄漏。
  let releasePendingWaker;
  const pendingWakerGate = new Promise((r) => (releasePendingWaker = r));
  let leakedClosed = 0;
  let leakedResumed = 0;
  const disposeRaceAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: 'q-dispose-race' } };
      },
    }),
    connectVisibleWaker: async (hooks) => {
      await pendingWakerGate;
      return {
        transport: 'stdio',
        closed: Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') leakedResumed++;
          return {};
        },
        close() {
          leakedClosed++;
          hooks?.onClose?.();
        },
      };
    },
  });
  assert.equal((await disposeRaceAdapter.sendMessage(ID, '退出前消息')).status, 'sent');
  await disposeRaceAdapter.dispose();
  releasePendingWaker();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(leakedClosed, 1, 'dispose 期间完成初始化的 waker 必须立即关闭，不能泄漏子进程');
  assert.equal(leakedResumed, 0, '已 dispose 的 waker 不得再发起 thread/resume');

  // 场景 6：delivery="auto" 启动器仍在退出释放写锁期间收到后续 sendMessage，须待其 closed 后自动补拉起唤醒器。
  const workDir = mkdtempSync(join(tmpdir(), 'relay-codex-auto-handoff-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  let releaseStarterExit;
  const starterExitGate = new Promise((r) => (releaseStarterExit = r));
  let starterHooks;
  let handoffWakerOpens = 0;
  let handoffWakerResumes = 0;
  const handoffAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 25,
    wakeSettleMs: 15,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method) {
        if (method === 'thread/queue/add') return { queuedSubmission: { id: 'q-after-auto' } };
        throw new Error(`unexpected: ${method}`);
      },
    }),
    connectVisibleStarter: async (hooks) => {
      starterHooks = hooks;
      return {
        transport: 'stdio',
        closed: starterExitGate,
        async request(method) {
          if (method === 'thread/start') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'turn/start') return { turn: { id: 'turn-auto-1' } };
          if (method === 'thread/name/set') return { ok: true };
          return {};
        },
        close() {
          hooks?.onClose?.();
        },
      };
    },
    connectVisibleWaker: async (hooks) => {
      handoffWakerOpens++;
      return {
        transport: 'stdio',
        closed: Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') {
            handoffWakerResumes++;
            return { thread: { id: ID, status: { type: 'idle' } } };
          }
          if (method === 'thread/read') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          return {};
        },
        close() {
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => handoffAdapter.dispose());
  const autoStarted = await handoffAdapter.startVisibleSession({ cwd: workDir, content: '首轮任务', delivery: 'auto' });
  assert.equal(autoStarted.status, 'started');
  // 触发首轮完成，starter 进入优雅退出但尚未释放底层进程锁（starterExitGate 未放行）
  starterHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 'turn-auto-1', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 15));
  // 此时追发第二条消息
  assert.equal((await handoffAdapter.sendMessage(ID, '首轮退出间隙追发')).status, 'sent');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(handoffWakerOpens, 0, 'auto starter 彻底退出释放锁前不应抢先拉起 waker');
  // starter 彻底退出后，应自动补拉起 waker 消费追发消息
  releaseStarterExit();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(handoffWakerOpens, 1, 'auto starter 退出后应自动补拉起 waker');
  assert.equal(handoffWakerResumes, 1, '补拉起的 waker 应执行 thread/resume 消费队列');

  // 场景 7：thread/resume 单次请求超时（connectionAlive=true）且已发出 turn/started 时，不得误杀正在执行的唤醒器。
  let resumeTimeoutClosed = 0;
  let resumeTimeoutHooks;
  let resumeTimeoutStatus = 'active';
  const resumeTimeoutAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 20,
    wakeSettleMs: 15,
    wakeCheckIntervalMs: 30,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: 'q-resume-timeout' } };
      },
    }),
    connectVisibleWaker: async (hooks) => {
      resumeTimeoutHooks = hooks;
      return {
        transport: 'stdio',
        closed: Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') {
            hooks?.onNotification?.('turn/started', { threadId: ID, turn: { id: 't-resume-timeout' } });
            throw new CodexTransportError('Codex 请求超时', true, true);
          }
          if (method === 'thread/read') return { thread: { id: ID, status: { type: resumeTimeoutStatus } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          throw new Error(`unexpected: ${method}`);
        },
        close() {
          resumeTimeoutClosed++;
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => resumeTimeoutAdapter.dispose());
  assert.equal((await resumeTimeoutAdapter.sendMessage(ID, 'resume 超时任务')).status, 'sent');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(resumeTimeoutClosed, 0, 'thread/resume 单次超时但子进程存活且已开始轮次时，不得关闭唤醒器');
  resumeTimeoutStatus = 'idle';
  resumeTimeoutHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 't-resume-timeout', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(resumeTimeoutClosed, 1, '轮次完成且队列空后应正常关闭唤醒器');

  // 场景 8：队列非空且处于重试退避间隙时，唤醒器在 wakeNonEmptyWaitMs 窗口内不提前退出，待重试轮次完成后再释放。
  let retryClosed = 0;
  let retryHooks;
  let retryQueue = [{ id: 'q-retry-1' }];
  let retryStatus = 'idle';
  const retryAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 15,
    wakeSettleMs: 10,
    wakeNonEmptyWaitMs: 160,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: 'q-retry-1' } };
      },
    }),
    connectVisibleWaker: async (hooks) => {
      retryHooks = hooks;
      return {
        transport: 'stdio',
        closed: Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'thread/read') return { thread: { id: ID, status: { type: retryStatus } } };
          if (method === 'thread/queue/list') return { data: [...retryQueue], nextCursor: null };
          throw new Error(`unexpected: ${method}`);
        },
        close() {
          retryClosed++;
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => retryAdapter.dispose());
  assert.equal((await retryAdapter.sendMessage(ID, '需要重试的消息')).status, 'sent');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(retryClosed, 0, '非空队列在等待窗口内不得提前关闭唤醒器');
  // 模拟 Codex 退避后重试出队并开始执行
  retryQueue = [];
  retryStatus = 'active';
  retryHooks.onNotification('turn/started', { threadId: ID, turn: { id: 't-retry-1' } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(retryClosed, 0);
  retryStatus = 'idle';
  retryHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 't-retry-1', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(retryClosed, 1, '重试轮次完成且队列清空后应关闭唤醒器');

  // 场景 9：auto 启动器首轮执行中追发消息，Codex 在首轮完成时立即出队启动第二轮，启动器不得中断第二轮。
  let activeFollowUpStarterClosed = 0;
  let activeFollowUpWakerOpens = 0;
  let activeFollowUpHooks;
  let activeFollowUpStatus = 'active';
  const activeFollowUpQueue = [];
  const activeFollowUpAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 25,
    wakeSettleMs: 20,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method) {
        if (method === 'thread/queue/add') {
          activeFollowUpQueue.push({ id: 'q-followup-2' });
          return { queuedSubmission: { id: 'q-followup-2' } };
        }
        throw new Error(`unexpected: ${method}`);
      },
    }),
    connectVisibleStarter: async (hooks) => {
      activeFollowUpHooks = hooks;
      let resolveClosed;
      const closed = new Promise((r) => (resolveClosed = r));
      return {
        transport: 'stdio',
        closed,
        async request(method) {
          if (method === 'thread/start') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'turn/start') return { turn: { id: 'turn-auto-1' } };
          if (method === 'thread/name/set') return { ok: true };
          if (method === 'thread/read') return { thread: { id: ID, status: { type: activeFollowUpStatus } } };
          if (method === 'thread/queue/list') return { data: [...activeFollowUpQueue], nextCursor: null };
          throw new Error(`unexpected: ${method}`);
        },
        close() {
          activeFollowUpStarterClosed++;
          hooks?.onClose?.();
          resolveClosed();
        },
      };
    },
    connectVisibleWaker: async () => {
      activeFollowUpWakerOpens++;
      throw new Error('不应在旧启动器直接消费追发轮次时拉起额外唤醒器');
    },
  });
  t.after(() => activeFollowUpAdapter.dispose());
  const startedFollowUp = await activeFollowUpAdapter.startVisibleSession({ cwd: workDir, content: '首轮任务', delivery: 'auto' });
  assert.equal(startedFollowUp.status, 'started');
  // 首轮仍在进行中追发第二条消息
  assert.equal((await activeFollowUpAdapter.sendMessage(ID, '首轮中追发的第二条')).status, 'sent');
  // 模拟首轮完成，同时 Codex 立即将第二条移出队列并启动 turn-auto-2
  activeFollowUpQueue.length = 0;
  activeFollowUpStatus = 'active';
  activeFollowUpHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 'turn-auto-1', status: 'completed' } });
  activeFollowUpHooks.onNotification('turn/started', { threadId: ID, turn: { id: 'turn-auto-2' } });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(activeFollowUpStarterClosed, 0, '追发第二轮已开始时，首轮完成事件绝不得关闭旧启动器');
  assert.equal(activeFollowUpWakerOpens, 0);
  // 第二轮完成且队列已空，旧启动器正常释放写锁
  activeFollowUpStatus = 'idle';
  activeFollowUpHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 'turn-auto-2', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(activeFollowUpStarterClosed, 1, '追发轮次完成且队列清空后应自动关闭旧启动器释放写锁');
  assert.equal(activeFollowUpWakerOpens, 0);

  // 场景 10：空闲态收到 thread/queue/changed（例如队列被清空且后续无新轮次）时，
  // 必须重新安排排空核查并在确认队列为空后释放 auto 启动器写锁，不得永久挂起。
  let queueChangedStarterClosed = 0;
  let queueChangedHooks;
  const queueChangedAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 25,
    wakeSettleMs: 20,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request() {
        return { queuedSubmission: { id: 'q-cancelled' } };
      },
    }),
    connectVisibleStarter: async (hooks) => {
      queueChangedHooks = hooks;
      let resolveClosed;
      const closed = new Promise((r) => (resolveClosed = r));
      return {
        transport: 'stdio',
        closed,
        async request(method) {
          if (method === 'thread/start') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'turn/start') return { turn: { id: 'turn-qc-1' } };
          if (method === 'thread/name/set') return { ok: true };
          if (method === 'thread/read') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          throw new Error(`unexpected: ${method}`);
        },
        close() {
          queueChangedStarterClosed++;
          hooks?.onClose?.();
          resolveClosed();
        },
      };
    },
    connectVisibleWaker: async () => {
      throw new Error('不应拉起额外 waker');
    },
  });
  t.after(() => queueChangedAdapter.dispose());
  assert.equal((await queueChangedAdapter.startVisibleSession({ cwd: workDir, content: '首轮', delivery: 'auto' })).status, 'started');
  assert.equal((await queueChangedAdapter.sendMessage(ID, '会被取消的追发')).status, 'sent');
  // 首轮完成进入空闲 settle 等待，期间收到 thread/queue/changed（队列已空且无新轮次启动）
  queueChangedHooks.onNotification('turn/completed', { threadId: ID, turn: { id: 'turn-qc-1', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 5));
  queueChangedHooks.onNotification('thread/queue/changed', { threadId: ID });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(queueChangedStarterClosed, 1, '空闲态收到 thread/queue/changed 后应重新安排排空核查并释放写锁');

  // 场景 11：auto 启动器异常断开（onClose 先触发，底层进程 closed 延迟完成）期间追发消息，
  // 必须立即标记 closing 并在进程彻底退出后补拉起 waker，防止消息滞留队列。
  let crashStarterHooks;
  let releaseCrashExit;
  const crashExitGate = new Promise((r) => (releaseCrashExit = r));
  let crashWakerOpens = 0;
  let crashWakerResumes = 0;
  const crashAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 20,
    wakeSettleMs: 15,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method) {
        if (method === 'thread/queue/add') return { queuedSubmission: { id: 'q-after-crash' } };
        throw new Error(`unexpected: ${method}`);
      },
    }),
    connectVisibleStarter: async (hooks) => {
      crashStarterHooks = hooks;
      return {
        transport: 'stdio',
        closed: crashExitGate,
        async request(method) {
          if (method === 'thread/start') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'turn/start') return { turn: { id: 'turn-crash-1' } };
          if (method === 'thread/name/set') return { ok: true };
          return {};
        },
        close() {},
      };
    },
    connectVisibleWaker: async (hooks) => {
      crashWakerOpens++;
      return {
        transport: 'stdio',
        closed: Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') {
            crashWakerResumes++;
            return { thread: { id: ID, status: { type: 'idle' } } };
          }
          if (method === 'thread/read') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          return {};
        },
        close() {
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => crashAdapter.dispose());
  assert.equal((await crashAdapter.startVisibleSession({ cwd: workDir, content: '异常断开首轮', delivery: 'auto' })).status, 'started');
  // 模拟启动器管道异常断开触发 onClose，但底层进程尚未退出（crashExitGate 未 resolve）
  crashStarterHooks.onClose();
  assert.equal((await crashAdapter.sendMessage(ID, '异常断开后退出前追发')).status, 'sent');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(crashWakerOpens, 0, '进程彻底退出释放锁前不应提前拉起 waker');
  releaseCrashExit();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(crashWakerOpens, 1, '异常断开的启动器退出后必须补拉起 waker 消费追发消息');
  assert.equal(crashWakerResumes, 1);

  // 场景 12：普通 waker 已恢复会话、追发消息已入队并返回 sent，随后 waker 异常断开（onClose），
  // 旧进程退出后必须补拉起新 waker 消费滞留队列（且若新 waker 也异常退出不会无限重试）。
  let wakerCrashSeq = 0;
  let wakerCrashHooks;
  let releaseWaker1Exit;
  const waker1ExitGate = new Promise((r) => (releaseWaker1Exit = r));
  let waker2Resumed = 0;
  const wakerCrashAdapter = createCodexAdapter({
    bindings: store.codexSessions,
    wakeStartGraceMs: 20,
    wakeSettleMs: 15,
    connect: async () => ({
      transport: 'daemon',
      close() {},
      async request(method) {
        if (method === 'thread/queue/add') return { queuedSubmission: { id: `q-wc-${wakerCrashSeq + 1}` } };
        throw new Error(`unexpected: ${method}`);
      },
    }),
    connectVisibleWaker: async (hooks) => {
      const idx = ++wakerCrashSeq;
      if (idx === 1) wakerCrashHooks = hooks;
      return {
        transport: 'stdio',
        closed: idx === 1 ? waker1ExitGate : Promise.resolve(),
        async request(method) {
          if (method === 'thread/resume') {
            if (idx === 1) return { thread: { id: ID, status: { type: 'active' } } };
            waker2Resumed++;
            return { thread: { id: ID, status: { type: 'idle' } } };
          }
          if (method === 'thread/read') return { thread: { id: ID, status: { type: 'idle' } } };
          if (method === 'thread/queue/list') return { data: [], nextCursor: null };
          return {};
        },
        close() {
          hooks?.onClose?.();
        },
      };
    },
  });
  t.after(() => wakerCrashAdapter.dispose());
  assert.equal((await wakerCrashAdapter.sendMessage(ID, '第一条由 waker1 消费')).status, 'sent');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wakerCrashSeq, 1);
  // waker1 正在执行时追发第二条消息
  assert.equal((await wakerCrashAdapter.sendMessage(ID, 'waker1 异常断开前的追发')).status, 'sent');
  // 模拟 waker1 异常断开触发 onClose（非 releaseWaker）
  wakerCrashHooks.onClose();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(wakerCrashSeq, 1, '旧 waker 进程彻底退出前不应提前拉起新 waker');
  releaseWaker1Exit();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(wakerCrashSeq, 2, 'waker 异常断开且退出后必须补拉起新 waker 消费追发消息');
  assert.equal(waker2Resumed, 1);
});
