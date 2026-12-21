import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openRelayStore } from '../../lib/storage/index.js';
import { createNotificationStatusRoutes, NOTIFICATION_PROGRESS_PATH } from '../../lib/services/notification-status.js';
import { createPushServer } from '../../lib/services/push.js';
import { createRelayService } from '../../lib/services/relay.js';
import { createMessageRoutes, MESSAGE_PROGRESS_PATH } from '../../lib/services/message-http.js';

test('DSH 通知进度接口：支持定向与默认桥梁只读查询、回复截断、失败、归档与 60s 疑似未收到诊断', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-progress-'));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let currentNow = 10_000;
  let sessionState = 'available';
  let liveRuntime = 'idle';
  let sessionEvents = [];
  let readCount = 0;

  const routes = createNotificationStatusRoutes({
    store,
    credentials: { verify: token => token === 'valid' },
    now: () => currentNow,
    inspector: {
      sessionStatus: async () => sessionState,
      agentRuntime: async () => liveRuntime,
      readSession: async () => { readCount++; return { events: sessionEvents }; },
    },
  });

  const query = (body, token = 'valid') => routes[NOTIFICATION_PROGRESS_PATH](new Request('http://127.0.0.1' + NOTIFICATION_PROGRESS_PATH, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  // 鉴权、参数与 404
  assert.equal((await query({ request_id: 'missing' }, 'bad')).status, 401);
  assert.equal((await query({ request_id: 'missing', extra: true })).status, 400);
  assert.equal((await query({ request_id: 'missing' })).status, 404);

  // 1) 定向通知：未满 60s 不触发疑似未收到；满 60s 且空闲未观测到触发 suspected_unreceived
  store.targetedNotifications.insert({
    request_id: 'req-target',
    agent: 'codex',
    external_session_id: 'ext-1',
    dsh_session_id: 'dsh-1',
    summary: '私密摘要',
    result: 'completed',
    external_ref: null,
  }, 10_000);
  store.targetedNotifications.claim('req-target');
  store.targetedNotifications.finish('req-target', 'delivered', null);
  const deliveryKey = store.targetedNotifications.get('req-target').delivery_key;

  currentNow = 40_000; // 30s
  let res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.progress.status, 'not_observed');
  assert.equal(res.target_runtime, 'idle');
  assert.equal(res.elapsed_seconds, 30);
  assert.equal(res.suspected_unreceived, false);
  assert.equal(JSON.stringify(res).includes('私密摘要'), false);

  currentNow = 80_000; // 70s
  res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.progress.status, 'not_observed');
  assert.equal(res.suspected_unreceived, true);
  assert.match(res.delivery_hint, /60 秒.*疑似未生效/);

  // 2) 进入会话且 busy -> running
  liveRuntime = 'busy';
  sessionEvents = [{ type: 'user/message', data: { id: deliveryKey } }];
  res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.progress.status, 'running');
  assert.equal(res.suspected_unreceived, false);

  // 3) 完成并截断超长回复（> 8000 字符）
  liveRuntime = 'idle';
  sessionEvents = [
    { type: 'user/message', data: { id: deliveryKey } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '答'.repeat(8500) }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.progress.status, 'completed');
  assert.equal(res.progress.truncated, true);
  assert.equal(res.progress.reply.length, 8000);
  assert.equal(res.delivery_hint, null);

  // 4) 本轮报错结束 -> failed
  sessionEvents = [
    { type: 'user/message', data: { id: deliveryKey } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '模型超时' } } } },
  ];
  res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.progress.status, 'failed');
  assert.match(res.progress.note, /模型超时/);

  // 5) 目标会话归档时直接返回 archived，不读会话日志
  const readsBeforeArchived = readCount;
  sessionState = 'archived';
  res = await (await query({ request_id: 'req-target' })).json();
  assert.equal(res.target_runtime, 'archived');
  assert.match(res.delivery_hint, /已归档/);
  assert.equal(readCount, readsBeforeArchived);

  // 6) 投递失败且会话中未观察到时保持 progress.status = failed
  sessionState = 'available';
  sessionEvents = [];
  store.targetedNotifications.insert({
    request_id: 'req-failed',
    agent: 'claude',
    external_session_id: 'ext-2',
    dsh_session_id: 'dsh-1',
    summary: '失败通知',
    result: 'completed',
    external_ref: null,
  }, 10_000);
  store.targetedNotifications.finish('req-failed', 'failed', null, '目标异常');
  res = await (await query({ request_id: 'req-failed' })).json();
  assert.equal(res.delivery_status, 'failed');
  assert.equal(res.progress.status, 'failed');
  assert.match(res.delivery_hint, /投递失败/);

  // 7) 默认桥梁通知：pending + busy、agent/inbox/spliced、processed 与 muted
  const route = store.bridge.ensure('claude', 'ext-bridge', 'dsh-bridge');
  store.bridge.append(route, { id: 'push:bridge-1', kind: 'push', body: '桥梁正文' }, 20_000);
  liveRuntime = 'busy';
  res = await (await query({ request_id: 'bridge-1' })).json();
  assert.equal(res.delivery_status, 'pending');
  assert.equal(res.target_runtime, 'busy');
  assert.match(res.delivery_hint, /排队等待空闲/);

  const batch = store.bridge.prepare(route, null, 21_000);
  store.bridge.state(batch.id, 'delivering', 22_000);
  store.bridge.state(batch.id, 'delivered', 23_000);
  liveRuntime = 'idle';
  sessionEvents = [{ type: 'agent/inbox/spliced', data: { inserted: [{ id: batch.id }] } }];
  res = await (await query({ request_id: 'bridge-1' })).json();
  assert.equal(res.progress.status, 'observed');
  assert.match(res.progress.note, /收件箱/);

  store.bridge.acknowledge(batch.id, 24_000);
  sessionEvents = [
    { type: 'user/message', data: { id: batch.id } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已处理完成' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  res = await (await query({ request_id: 'bridge-1' })).json();
  assert.equal(res.delivery_status, 'processed');
  assert.equal(res.progress.status, 'completed');
  assert.equal(res.progress.reply, '已处理完成');

  // muted 路线不读取会话日志
  store.bridge.append(route, { id: 'push:bridge-muted', kind: 'push', body: '被屏蔽' }, 25_000);
  store.bridge.mute(route.id, true);
  const readsBeforeMuted = readCount;
  res = await (await query({ request_id: 'bridge-muted' })).json();
  assert.equal(res.delivery_status, 'muted');
  assert.match(res.delivery_hint, /屏蔽/);
  assert.equal(readCount, readsBeforeMuted);

  // 验证全程只读，没有修改原通知尝试次数
  assert.equal(store.targetedNotifications.get('req-target').attempts, 1);
});

test('dsh-notify/send.mjs --progress 支持单次查询、--wait 提前结束、超时与参数拦截', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-wait-'));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const token = 'D'.repeat(43);
  store.targetedNotifications.insert({
    request_id: 'wait-req',
    agent: 'codex',
    external_session_id: 'ext-w',
    dsh_session_id: 'dsh-w',
    summary: '测试等待',
    result: 'completed',
    external_ref: null,
  }, Date.now() - 10_000);
  store.targetedNotifications.claim('wait-req');
  store.targetedNotifications.finish('wait-req', 'delivered', null);
  const deliveryKey = store.targetedNotifications.get('wait-req').delivery_key;

  let pollCount = 0;
  let scenario = 'complete_on_third';
  const routes = createNotificationStatusRoutes({
    store,
    credentials: { verify: tk => tk === token },
    inspector: {
      sessionStatus: async () => 'available',
      agentRuntime: async () => (scenario === 'suspected' ? 'idle' : 'busy'),
      readSession: async () => {
        pollCount++;
        if (scenario === 'complete_on_third' && pollCount >= 3) {
          return {
            events: [
              { type: 'user/message', data: { id: deliveryKey } },
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `已完成 ${token}` }] } } },
              { type: 'turn/end', data: { reason: { kind: 'completed' } } },
            ],
          };
        }
        if (scenario === 'always_running') {
          return { events: [{ type: 'user/message', data: { id: deliveryKey } }] };
        }
        return { events: [] };
      },
    },
  });

  const server = createPushServer({
    port: 0,
    handler: async () => new Response('不应发送', { status: 500 }),
    routes,
  });
  const { port } = await server.start();
  t.after(() => server.stop());

  const config = join(dir, 'notification-client.json');
  writeFileSync(config, JSON.stringify({
    token,
    endpoint: `http://127.0.0.1:${port}/api/agent-relay/notifications`,
  }));

  const { sendNotification } = await import('../../skills/dsh-notify/send.mjs');
  const env = { DSH_AGENT_RELAY_CONFIG: config };

  // 1) --wait 在第 3 次轮询拿到 completed 后提前返回，并隐藏 token
  const completed = await sendNotification({ progress: true, request_id: 'wait-req', wait: 5 }, { env, pollIntervalMs: 50 });
  assert.equal(completed.progress.status, 'completed');
  assert.equal(completed.wait_timed_out, undefined);
  assert.equal(pollCount, 3);
  assert.ok(!JSON.stringify(completed).includes(token));
  assert.match(completed.progress.reply, /\[凭证已隐藏\]/);

  // 2) --wait 持续 running 时超时返回 wait_timed_out: true
  scenario = 'always_running';
  pollCount = 0;
  const timedOut = await sendNotification({ progress: true, request_id: 'wait-req', wait: 1 }, { env, pollIntervalMs: 120 });
  assert.equal(timedOut.progress.status, 'running');
  assert.equal(timedOut.wait_timed_out, true);
  assert.ok(pollCount >= 2);

  // 3) 参数校验拦截
  await assert.rejects(sendNotification({ status: true, progress: true, request_id: 'wait-req' }, { env }), /不能同时/);
  await assert.rejects(sendNotification({ status: true, request_id: 'wait-req', wait: 5 }, { env }), /--wait/);
  await assert.rejects(sendNotification({ progress: true, request_id: 'wait-req', wait: 0 }, { env }), /1～120/);
  await assert.rejects(sendNotification({ progress: true, request_id: 'wait-req', wait: 121 }, { env }), /1～120/);
  await assert.rejects(sendNotification({ progress: true, request_id: 'wait-req', wait: 'abc' }, { env }), /1～120/);

  // 4) CLI 端到端验证
  const script = fileURLToPath(new URL('../../skills/dsh-notify/send.mjs', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [script, ...args], { env: { ...process.env, DSH_AGENT_RELAY_CONFIG: config } });
  const cliOut = JSON.parse((await run(['--progress', '--request-id', 'wait-req'])).stdout);
  assert.equal(cliOut.progress.status, 'running');
  await assert.rejects(run(['--progress', '--request-id', 'wait-req', '--summary', '禁止']), /进度查询/);
});

test('跨 Agent message_progress：本地 Agent 附带滞留诊断，完成态不查 snapshot，豆包忽略诊断', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-progress-diag-'));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let snapshotCalls = 0;
  let mockSnapshot = { closed: false, runtime: 'idle' };
  let mockProgress = { status: 'not_observed', turn_id: null, reply: null, truncated: false, note: '暂未观测到' };

  const relay = createRelayService({
    store,
    adapters: {
      get: () => ({
        capabilities: () => ({ sendMessage: true }),
        snapshot: async () => { snapshotCalls++; return mockSnapshot; },
        messageProgress: async () => mockProgress,
      }),
    },
    subscriptions: {},
    checks: {},
    notifications: {},
    skillInstall: {},
    listDshSessions: async () => [],
  });
  const routes = createMessageRoutes({ credentials: { verify: tk => tk === 'local' }, relay });
  const queryProgress = async request_id => (await routes[MESSAGE_PROGRESS_PATH](new Request('http://127.0.0.1' + MESSAGE_PROGRESS_PATH, {
    method: 'POST',
    headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id }),
  }))).json();

  const { createHash } = await import('node:crypto');
  const putMsg = (requestId, { agent, status, ageSeconds, error = null }) => {
    const id = 'external:' + createHash('sha256').update(requestId).digest('hex');
    const createdAt = Date.now() - ageSeconds * 1000;
    store.messages.create({ id, agent, external_session_id: '11111111-1111-1111-1111-111111111111', content: '任务正文', created_at: createdAt });
    store.messages.transition({ id, expected_status: 'sending', status, sent_at: status === 'sent' ? createdAt : null, error });
  };

  // 1) claude: sent + not_observed + idle + >= 60s -> suspected_unreceived: true
  putMsg('req-stalled', { agent: 'claude', status: 'sent', ageSeconds: 90 });
  let res = await queryProgress('req-stalled');
  assert.equal(res.target_runtime, 'idle');
  assert.equal(res.suspected_unreceived, true);
  assert.ok(res.elapsed_seconds >= 89);
  assert.match(res.delivery_hint, /疑似未收到/);

  // 2) busy 时不触发 suspected_unreceived，明确提示不要重发
  mockSnapshot = { closed: false, runtime: 'busy' };
  res = await queryProgress('req-stalled');
  assert.equal(res.target_runtime, 'busy');
  assert.equal(res.suspected_unreceived, false);
  assert.match(res.delivery_hint, /不要重发/);

  // 3) closed 时明确提示已关闭或归档
  mockSnapshot = { closed: true, runtime: 'closed' };
  res = await queryProgress('req-stalled');
  assert.equal(res.target_runtime, 'closed');
  assert.equal(res.suspected_unreceived, false);
  assert.match(res.delivery_hint, /已关闭或归档/);

  // 4) unknown 投递状态 + not_observed -> 明确提示先核对、不要盲目重发
  mockSnapshot = { closed: false, runtime: 'idle' };
  putMsg('req-unknown', { agent: 'codex', status: 'unknown', ageSeconds: 120 });
  res = await queryProgress('req-unknown');
  assert.equal(res.suspected_unreceived, false);
  assert.match(res.delivery_hint, /投递结果尚未确认/);

  // 5) completed 终态直接返回，不再额外调用 snapshot
  const callsBeforeCompleted = snapshotCalls;
  mockProgress = { status: 'completed', turn_id: 't1', reply: '完成', truncated: false, note: '已完成' };
  res = await queryProgress('req-stalled');
  assert.equal(res.progress.status, 'completed');
  assert.equal(res.suspected_unreceived, false);
  assert.equal(snapshotCalls, callsBeforeCompleted);

  // 6) doubao：忽略滞留诊断，不调用 snapshot，也不返回诊断字段
  const callsBeforeDoubao = snapshotCalls;
  mockProgress = { status: 'not_observed', turn_id: null, reply: null, truncated: false, note: '豆包' };
  putMsg('req-doubao', { agent: 'doubao', status: 'sent', ageSeconds: 120 });
  res = await queryProgress('req-doubao');
  assert.equal(snapshotCalls, callsBeforeDoubao);
  assert.equal('target_runtime' in res, false);
  assert.equal('suspected_unreceived' in res, false);
  assert.equal('delivery_hint' in res, false);
});

test('*-notify/send.mjs --progress --wait 支持提前退出与超时，且 doubao 拒绝 --wait', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-notify-wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let mode = 'complete_on_second';
  let hits = 0;
  const token = 'E'.repeat(43);
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    hits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mode === 'complete_on_second' && hits >= 2) {
      res.end(JSON.stringify({
        agent: 'claude',
        external_session_id: '11111111-1111-1111-1111-111111111111',
        message_id: 'm1',
        delivery_status: 'sent',
        observed_at: Date.now(),
        elapsed_seconds: 5,
        target_runtime: null,
        suspected_unreceived: false,
        delivery_hint: null,
        progress: { status: 'completed', turn_id: 't2', reply: '搞定', truncated: false, note: '完成' },
      }));
      return;
    }
    if (mode === 'suspected') {
      res.end(JSON.stringify({
        agent: 'claude',
        external_session_id: '11111111-1111-1111-1111-111111111111',
        message_id: 'm1',
        delivery_status: 'sent',
        observed_at: Date.now(),
        elapsed_seconds: 75,
        target_runtime: 'idle',
        suspected_unreceived: true,
        delivery_hint: '疑似未收到',
        progress: { status: 'not_observed', turn_id: null, reply: null, truncated: false, note: '未观察到' },
      }));
      return;
    }
    res.end(JSON.stringify({
      agent: 'claude',
      external_session_id: '11111111-1111-1111-1111-111111111111',
      message_id: 'm1',
      delivery_status: 'sent',
      observed_at: Date.now(),
      elapsed_seconds: 10,
      target_runtime: 'busy',
      suspected_unreceived: false,
      delivery_hint: '正在处理中',
      progress: { status: 'observed', turn_id: null, reply: null, truncated: false, note: '处理中' },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = join(dir, 'client.json');
  writeFileSync(config, JSON.stringify({
    endpoint: `http://127.0.0.1:${server.address().port}/api/agent-relay/notifications`,
    token,
  }));
  const env = { DSH_AGENT_RELAY_CONFIG: config };

  const claudeSend = await import('../../skills/claude-notify/send.mjs');
  const doubaoSend = await import('../../skills/doubao-notify/send.mjs');

  // 1) 第 2 次轮询即 completed，提前返回
  const done = await claudeSend.sendMessage({ progress: true, request_id: 'req-1', wait: 5 }, { env, pollIntervalMs: 50 });
  assert.equal(done.progress.status, 'completed');
  assert.equal(done.wait_timed_out, undefined);
  assert.equal(hits, 2);

  // 2) 命中 suspected_unreceived: true 立即停止等待，不空等
  mode = 'suspected';
  hits = 0;
  const stalled = await claudeSend.sendMessage({ progress: true, request_id: 'req-1', wait: 10 }, { env, pollIntervalMs: 50 });
  assert.equal(stalled.suspected_unreceived, true);
  assert.equal(stalled.delivery_hint, '疑似未收到');
  assert.equal(stalled.wait_timed_out, undefined);
  assert.equal(hits, 1);

  // 3) 持续 observed 超过等待窗口，返回 wait_timed_out: true
  mode = 'always_observed';
  hits = 0;
  const timedOut = await claudeSend.sendMessage({ progress: true, request_id: 'req-1', wait: 1 }, { env, pollIntervalMs: 120 });
  assert.equal(timedOut.progress.status, 'observed');
  assert.equal(timedOut.wait_timed_out, true);
  assert.ok(hits >= 2);

  // 4) doubao-notify 明确拒绝 --wait；其他参数校验拦截
  await assert.rejects(doubaoSend.sendMessage({ progress: true, request_id: 'req-1', wait: 5 }, { env }), /doubao-notify 暂不支持 --wait/);
  await assert.rejects(claudeSend.sendMessage({ status: true, request_id: 'req-1', wait: 5 }, { env }), /--wait/);
  await assert.rejects(claudeSend.sendMessage({ progress: true, request_id: 'req-1', wait: 121 }, { env }), /1～120/);
});
