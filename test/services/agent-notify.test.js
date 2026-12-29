import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openRelayStore } from '../../lib/storage/index.js';
import { createRelayService } from '../../lib/services/relay.js';
import { createMessageRoutes, MESSAGE_PATH, MESSAGE_STATUS_PATH } from '../../lib/services/message-http.js';

test('HTTP 接力落库后重启仍防重，中断转 unknown，只查询不创建关注', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-handoff-'));
  let store = openRelayStore({ dataDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let sends = 0;
  const makeRoutes = () => createMessageRoutes({ credentials: { verify: token => token === 'local' }, relay: createRelayService({
    store, adapters: { get: () => ({ capabilities: () => ({ sendMessage: true }),
      snapshot: async () => ({ closed: false, held: true }), sendMessage: async () => { sends++; return { status: 'queued' }; } }) },
    subscriptions: {}, checks: {}, notifications: {}, skillInstall: {}, listDshSessions: async () => [],
  }) });
  const input = {
    request_id: 'restart', agent: 'claude', external_session_id: 'target', content: '审查任务',
    source_agent: 'codex', source_session_id: '22222222-2222-4222-8222-222222222222',
  };
  const request = body => new Request('http://127.0.0.1', { method: 'POST', headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let routes = makeRoutes();
  const first = await (await routes[MESSAGE_PATH](request(input))).json();
  assert.equal(first.status, 'queued');
  assert.equal(store.messages.get(first.message_id).subscription_id, null);
  assert.equal(store.messages.get(first.message_id).source_agent, 'codex');
  assert.equal(store.messages.get(first.message_id).source_session_id, input.source_session_id);
  assert.equal(store.subscriptions.list().items.length, 0);
  store.close(); store = openRelayStore({ dataDir: dir }); routes = makeRoutes();
  const retry = await (await routes[MESSAGE_PATH](request(input))).json();
  assert.equal(retry.duplicate, true); assert.equal(retry.message_id, first.message_id); assert.equal(sends, 1);
  assert.equal((await routes[MESSAGE_PATH](request({ ...input, content: '不同正文' }))).status, 400);
  assert.equal((await routes[MESSAGE_PATH](request({ ...input, agent: 'codex' }))).status, 400);
  // 模拟进程在外部投递后、状态结算前退出。
  const stranded = { ...input, request_id: 'interrupted' };
  const { createHash } = await import('node:crypto');
  store.messages.create({ id: 'external:' + createHash('sha256').update('interrupted').digest('hex'), agent: 'claude', external_session_id: 'target', content: stranded.content, created_at: Date.now() });
  store.recoverInterrupted({ now: Date.now() });
  const recovered = await (await routes[MESSAGE_PATH](request(stranded))).json();
  assert.equal(recovered.status, 'unknown'); assert.equal(sends, 1);
  const query = await (await routes[MESSAGE_STATUS_PATH](request({ request_id: 'interrupted' }))).json();
  assert.equal(query.status, 'unknown'); assert.equal(query.content, undefined);
  assert.equal((await routes[MESSAGE_STATUS_PATH](request({ request_id: 'missing' }))).status, 404);
});

test('HTTP 接力遇到失效的目标 ID 时提示用户改选或新建会话', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-stale-target-'));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let targetClosed = false;
  const sentTo = [];
  const routes = createMessageRoutes({
    credentials: { verify: token => token === 'local' },
    relay: createRelayService({
      store,
      adapters: { get: () => ({
        capabilities: () => ({ sendMessage: true }),
        snapshot: async id => id === 'unavailable'
          ? { closed: false, check_error: '状态查询失败' }
          : { closed: id === 'old-target' && targetClosed, held: true },
        sendMessage: async id => { sentTo.push(id); return { status: 'queued' }; },
      }) },
      subscriptions: { closeSession: async () => {} },
      notifications: { drain: async () => {} },
      checks: {}, skillInstall: {}, listDshSessions: async () => [],
    }),
  });
  const request = (path, body) => routes[path](new Request('http://127.0.0.1', {
    method: 'POST',
    headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
  const input = { request_id: 'stale-target', agent: 'claude', external_session_id: 'old-target', content: '接力任务' };
  const before = await request(MESSAGE_PATH, { ...input, request_id: 'first-task' });
  assert.equal((await before.json()).status, 'queued');
  targetClosed = true;

  const response = await request(MESSAGE_PATH, input);
  assert.equal(response.status, 202);
  const rejected = await response.json();
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.error, /外部会话不存在或已归档.*询问用户.*已有会话.*新建会话/);
  const retry = await (await request(MESSAGE_PATH, input)).json();
  assert.equal(retry.duplicate, true);
  assert.equal(retry.error, rejected.error);
  const status = await (await request(MESSAGE_STATUS_PATH, { request_id: input.request_id })).json();
  assert.equal(status.error, rejected.error);

  const unavailable = await request(MESSAGE_PATH, { ...input, request_id: 'lookup-failed', external_session_id: 'unavailable' });
  assert.equal((await unavailable.json()).error, '状态查询失败');
  assert.deepEqual(sentTo, ['old-target']);

  const replacement = await request(MESSAGE_PATH, { ...input, request_id: 'confirmed-target', external_session_id: 'replacement' });
  assert.equal((await replacement.json()).status, 'queued');
  assert.deepEqual(sentTo, ['old-target', 'replacement']);
});

for (const agent of ['claude', 'codex', 'agy']) {
  test(`${agent}-notify 独立脚本读取共享配置，固定目标 Agent，支持文件正文与状态查询`, async t => {
    const root = mkdtempSync(join(tmpdir(), '接力 skill-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const received = [];
    let failure = null;
    const server = createServer(async (req, res) => {
      let content = ''; for await (const chunk of req) content += chunk;
      received.push({ path: req.url, token: req.headers.authorization, body: JSON.parse(content) });
      if (failure !== null) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(typeof failure === 'string' ? failure : JSON.stringify(failure));
        return;
      }
      if (req.url.endsWith('/progress')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ agent, external_session_id: '11111111-1111-1111-1111-111111111111', message_id: 'm', delivery_status: 'sent', observed_at: 1,
          progress: { status: 'completed', reply: '本次结果', turn_id: 'turn', truncated: false, note: '只读' }, secret: '不要返回此字段' }));
        return;
      }
      if (req.url.endsWith('/resolve')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ agent, status: 'unique', candidates: [{ id: '11111111-1111-1111-1111-111111111111', title: '接力测试', cwd: '/tmp/test', last_activity_at: 1, secret: '不要返回此字段' }] }));
        return;
      }
      res.writeHead(req.url.endsWith('/status') ? 200 : 202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true, status: 'queued', message_id: 'm', token: '不要返回此字段' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const config = join(root, 'client.json');
    const content = join(root, '任务 正文.txt');
    writeFileSync(content, '请审查\n保持换行与中文');
    const endpoint = `http://127.0.0.1:${server.address().port}/api/agent-relay/notifications`;
    writeFileSync(config, JSON.stringify({ endpoint, token: 'A'.repeat(43) }));
    const script = fileURLToPath(new URL(`../../skills/${agent}-notify/send.mjs`, import.meta.url));
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const run = args => promisify(execFile)(process.execPath, [script, ...args], { env: {
      ...process.env, DSH_AGENT_RELAY_CONFIG: config, CODEX_THREAD_ID: sourceId, CODEX_SESSION_ID: sourceId, CLAUDE_CODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '',
    } });
    const sent = await run(['--external-session-id', '11111111-1111-1111-1111-111111111111', '--request-id', 'stable', '--content-file', content]);
    assert.equal(JSON.parse(sent.stdout).status, 'queued');
    assert.equal(sent.stdout.includes('不要返回'), false);
    assert.equal(received[0].body.agent, agent);
    assert.ok(received[0].body.content.startsWith('请审查\n保持换行与中文\n'));
    assert.ok(received[0].body.content.includes(sourceId));
    assert.deepEqual(JSON.parse(sent.stdout).source, { agent: 'codex', session_id: sourceId });
    assert.equal(received[0].path, '/api/agent-relay/messages');
    writeFileSync(config, JSON.stringify({ endpoint, token: 'B'.repeat(43) }));
    await run(['--status', '--request-id', 'stable']);
    assert.equal(received[1].path, '/api/agent-relay/messages/status');
    assert.equal(received[1].token, 'Bearer ' + 'B'.repeat(43));
    assert.deepEqual(received[1].body, { request_id: 'stable' });
    const resolved = await run(['--resolve', '--session-name', '接力测试']);
    assert.equal(JSON.parse(resolved.stdout).candidates[0].id, '11111111-1111-1111-1111-111111111111');
    assert.equal(resolved.stdout.includes('不要返回'), false);
    assert.deepEqual(received[2].body, { agent, session_name: '接力测试' });
    const progress = await run(['--progress', '--request-id', 'stable']);
    assert.equal(JSON.parse(progress.stdout).progress.reply, '本次结果');
    assert.equal(progress.stdout.includes('不要返回'), false);
    assert.deepEqual(received[3].body, { request_id: 'stable' });
    await assert.rejects(run(['--resolve', '--session-name', '接力测试', '--content', '不应发送']), /查找/);
    await assert.rejects(run(['--status', '--request-id', 'stable', '--omit-source']), /查询/);
    const sendArgs = ['--external-session-id', '11111111-1111-1111-1111-111111111111', '--request-id', 'legacy'];
    const legacy = await run([...sendArgs, '--content', '旧正文', '--omit-source']);
    assert.equal(received[4].body.content, '旧正文');
    assert.equal(JSON.parse(legacy.stdout).source, null);
    const explicit = await run([...sendArgs, '--content', '来自Claude', '--source-agent', 'claude', '--source-session-id', '33333333-3333-4333-8333-333333333333']);
    assert.equal(JSON.parse(explicit.stdout).source.agent, 'claude');
    assert.ok(received[5].body.content.includes('33333333-3333-4333-8333-333333333333'));
    await assert.rejects(run([...sendArgs, '--content', '长'.repeat(1975)]), /来源信息超过/);
    assert.equal(received.length, 6, '超长内容不发 HTTP 请求');
    await assert.rejects(run([...sendArgs, '--content', '长'.repeat(2001), '--omit-source']), /2000/);
    await assert.rejects(run([...sendArgs, '--content', '😀'.repeat(1001), '--omit-source']), /2000/);
    await run([...sendArgs, '--content', '长'.repeat(2000), '--omit-source']);
    assert.equal(received.at(-1).body.content.length, 2000);
    const suffixLength = received[5].body.content.length - '来自Claude'.length;
    await run([...sendArgs, '--content', '长'.repeat(2000 - suffixLength), '--source-agent', 'claude', '--source-session-id', '33333333-3333-4333-8333-333333333333']);
    assert.equal(received.at(-1).body.content.length, 2000);
    failure = { error: '安装检查失败 ' + 'B'.repeat(43), secret: '不显示未知字段' };
    await assert.rejects(run([...sendArgs, '--content', '测试']), e => /HTTP 400/.test(e.stderr) && /安装检查失败/.test(e.stderr) && /已隐藏/.test(e.stderr) && !e.stderr.includes('B'.repeat(43)) && !e.stderr.includes('不显示未知字段'));
    failure = '<html>不要输出原始错误页</html>';
    await assert.rejects(run([...sendArgs, '--content', '测试']), e => /HTTP 400/.test(e.stderr) && !e.stderr.includes('<html>'));
    writeFileSync(config, JSON.stringify({ endpoint: 'https://example.com', token: 'B'.repeat(43) }));
    await assert.rejects(run(['--status', '--request-id', 'stable']), e => /本机/.test(e.stderr) && !e.stderr.includes('B'.repeat(43)));
    assert.equal(received.length, 10);
  });
}

for (const name of ['claude-notify', 'codex-notify', 'agy-notify']) {
  test(`${name} 来源只取明确会话信息，冲突拒绝，旧消息可保持原文`, async () => {
    const sender = await import(`../../skills/${name}/send.mjs`);
    assert.equal(typeof sender.resolveSource, 'function');
    const codex = '22222222-2222-4222-8222-222222222222', claude = '33333333-3333-4333-8333-333333333333', agy = '44444444-4444-4444-8444-444444444444';
    assert.deepEqual(sender.resolveSource({}, { CODEX_THREAD_ID: codex }), { agent: 'codex', session_id: codex });
    assert.deepEqual(sender.resolveSource({}, { CLAUDE_CODE_SESSION_ID: claude }), { agent: 'claude', session_id: claude });
    assert.deepEqual(sender.resolveSource({}, { ANTIGRAVITY_CONVERSATION_ID: agy }), { agent: 'agy', session_id: agy });
    assert.equal(sender.resolveSource({}, {}), null);
    assert.throws(() => sender.resolveSource({}, { CODEX_THREAD_ID: codex, CLAUDE_CODE_SESSION_ID: claude }), /来源/);
    assert.throws(() => sender.resolveSource({}, { CLAUDE_CODE_SESSION_ID: claude, ANTIGRAVITY_CONVERSATION_ID: agy }), /来源/);
    assert.throws(() => sender.resolveSource({}, { CODEX_THREAD_ID: codex, ANTIGRAVITY_CONVERSATION_ID: agy }), /来源/);
    assert.throws(() => sender.resolveSource({}, { CODEX_THREAD_ID: codex, CODEX_SESSION_ID: claude }), /来源/);
    assert.throws(() => sender.resolveSource({ source_agent: 'claude' }, {}), /来源/);
    assert.throws(() => sender.resolveSource({ source_agent: 'claude', source_session_id: '不是ID' }, {}), /来源/);
    assert.deepEqual(sender.resolveSource({ source_agent: 'agy', source_session_id: agy }, { CODEX_THREAD_ID: codex }), { agent: 'agy', session_id: agy });
    assert.deepEqual(sender.resolveSource({ source_agent: 'claude', source_session_id: claude }, { CODEX_THREAD_ID: codex }), { agent: 'claude', session_id: claude });
    // 同 Agent 环境变量与显式来源不一致时直接拦截，防止手抄错 UUID 导致回传串话；一致（忽略大小写）或环境自身冲突时放行。
    const otherClaude = '55555555-5555-4555-8555-555555555555';
    assert.throws(
      () => sender.resolveSource({ source_agent: 'claude', source_session_id: otherClaude }, { CLAUDE_CODE_SESSION_ID: claude }),
      /不一致.*串话/,
    );
    assert.throws(
      () => sender.resolveSource({ source_agent: 'codex', source_session_id: otherClaude }, { CODEX_THREAD_ID: codex }),
      /不一致.*串话/,
    );
    assert.throws(
      () => sender.resolveSource({ source_agent: 'agy', source_session_id: otherClaude }, { ANTIGRAVITY_CONVERSATION_ID: agy }),
      /不一致.*串话/,
    );
    assert.deepEqual(
      sender.resolveSource({ source_agent: 'claude', source_session_id: claude.toUpperCase() }, { CLAUDE_CODE_SESSION_ID: claude }),
      { agent: 'claude', session_id: claude },
    );
    assert.deepEqual(
      sender.resolveSource({ source_agent: 'codex', source_session_id: codex }, { CODEX_THREAD_ID: codex, CODEX_SESSION_ID: otherClaude }),
      { agent: 'codex', session_id: codex },
    );
    assert.equal(sender.resolveSource({ omit_source: true }, { CODEX_THREAD_ID: codex }), null);
    assert.throws(() => sender.resolveSource({ omit_source: true, source_agent: 'claude', source_session_id: claude }), /来源/);
    const traceEnv = name === 'claude'
      ? { CLAUDE_CODE_SESSION_ID: claude }
      : name === 'agy'
        ? { ANTIGRAVITY_CONVERSATION_ID: agy }
        : { CODEX_THREAD_ID: codex };
    const traced = sender.resolveSource({
      request_id: 'child-request', trace_id: 'trace-request', trace_title: '并行评审', parent_request_id: 'parent-request',
    }, traceEnv);
    assert.equal(traced.trace_id, 'trace-request');
    assert.equal(traced.trace_title, '并行评审');
    assert.equal(traced.parent_request_id, 'parent-request');
    assert.equal(sender.withSource('原文', null, '旧请求'), '原文');
  });
}

test('跨 Agent HTTP 入口只允许发送和查询单条状态，鉴权失败不投递', async () => {
  const { createMessageRoutes, MESSAGE_PATH, MESSAGE_STATUS_PATH } = await import('../../lib/services/message-http.js');
  const calls = [];
  const routes = createMessageRoutes({
    credentials: { verify: token => token === 'test-token' },
    relay: { call: async (endpoint, args) => {
      calls.push({ endpoint, args });
      return { ok: true, value: { message: { id: 'm', status: 'queued', content: '不要返回正文' }, duplicate: false } };
    } },
  });
  const input = { agent: 'claude', external_session_id: 'session', request_id: 'request', content: '请审查', subscribe_after_send: true };
  const request = (path, token = 'test-token', body = input) => new Request(`http://127.0.0.1${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  assert.equal((await routes[MESSAGE_PATH](request(MESSAGE_PATH, 'wrong'))).status, 401);
  assert.equal(calls.length, 0);
  const sent = await routes[MESSAGE_PATH](request(MESSAGE_PATH));
  assert.equal(sent.status, 202);
  const result = await sent.json();
  assert.equal(result.status, 'queued');
  assert.equal(result.content, undefined);
  assert.deepEqual(calls[0], { endpoint: 'send', args: { agent: 'claude', external_session_id: 'session', request_id: 'request', content: '请审查', visible_only: true } });
  assert.equal((await routes[MESSAGE_STATUS_PATH](request(MESSAGE_STATUS_PATH, 'test-token', { request_id: 'request' }))).status, 200);
  assert.equal(calls[1].endpoint, 'message_status');
});

test('会话名称入口需鉴权，只允许元数据查找，不透传创建或发送字段', async () => {
  const { SESSION_RESOLVE_PATH } = await import('../../lib/services/message-http.js');
  const calls = [];
  const routes = createMessageRoutes({credentials:{verify:t=>t==='valid'},relay:{call:async(endpoint,args)=>{
    calls.push({endpoint,args}); return {ok:true,value:{agent:'claude',status:'ambiguous',candidates:[]}};
  }}});
  const request = token => new Request('http://127.0.0.1', {method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({agent:'claude',session_name:'测试',content:'不得发送',cwd:'/tmp',create:true})});
  assert.equal((await routes[SESSION_RESOLVE_PATH](request('wrong'))).status,401);
  assert.equal(calls.length,0);
  assert.equal((await routes[SESSION_RESOLVE_PATH](request('valid'))).status,200);
  assert.deepEqual(calls,[{endpoint:'resolve_session',args:{agent:'claude',session_name:'测试'}}]);
});

test('进度入口只读查询已发送请求，不调用订阅检查或重新发送', async t => {
  const { MESSAGE_PROGRESS_PATH } = await import('../../lib/services/message-http.js');
  assert.equal(typeof MESSAGE_PROGRESS_PATH, 'string');
  const root = mkdtempSync(join(tmpdir(), 'relay-progress-http-'));
  const store = openRelayStore({ dataDir: root });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  let sends = 0;
  const relay = createRelayService({ store, adapters: { get: () => ({ capabilities: () => ({ sendMessage: true }),
    snapshot: async () => ({ closed: false, held: true }),
    sendMessage: async () => { sends++; return { status: 'sent', external_ref: 'queue' }; },
    messageProgress: async () => ({ status: 'completed', turn_id: 'turn', reply: '执行结果', truncated: false, note: '只读历史' }),
  }) }, subscriptions: {}, checks: {}, notifications: {}, skillInstall: {}, listDshSessions: async () => [] });
  const routes = createMessageRoutes({ relay, credentials: { verify: token => token === 'local' } });
  const request = (body, token = 'local') => new Request('http://127.0.0.1', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await routes[MESSAGE_PATH](request({ agent: 'codex', external_session_id: 'target', request_id: 'task', content: '任务' }));
  assert.equal((await routes[MESSAGE_PROGRESS_PATH](request({ request_id: 'task' }, 'wrong'))).status, 401);
  const result = await (await routes[MESSAGE_PROGRESS_PATH](request({ request_id: 'task' }))).json();
  assert.equal(result.progress.status, 'completed');
  assert.equal(result.progress.reply, '执行结果');
  assert.equal(result.delivery_status, 'sent');
  assert.equal(sends, 1);
  assert.equal(store.subscriptions.list().items.length, 0);
  assert.equal((await routes[MESSAGE_PROGRESS_PATH](request({ request_id: 'missing' }))).status, 404);
});

test('agy-notify 经 HTTP 向已有 CLI 会话续发，复用原 request_id 防重与只读状态/进度查询', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-agy-cli-http-'));
  const store = openRelayStore({ dataDir: root });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const adapterCalls = [];
  const relay = createRelayService({
    store,
    adapters: {
      get: (name) => ({
        agent: name,
        capabilities: () => ({ sendMessage: true }),
        snapshot: async () => ({ closed: false, held: false }),
        sendMessage: async (sid, text, opts) => {
          adapterCalls.push({ name, sid, text, opts });
          return { status: 'sent', external_ref: 'agy:5' };
        },
        messageProgress: async () => ({
          status: 'completed',
          turn_id: 'agy:5',
          reply: 'CLI 原会话已完成',
          truncated: false,
          note: '只读历史',
        }),
      }),
    },
    subscriptions: {},
    checks: {},
    notifications: {},
    skillInstall: {},
    listDshSessions: async () => [],
  });
  const routes = createMessageRoutes({ relay, credentials: { verify: token => token === 'A'.repeat(43) } });

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const handler = routes[req.url];
    const response = await handler(new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: raw,
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = join(root, 'client.json');
  writeFileSync(config, JSON.stringify({
    endpoint: `http://127.0.0.1:${server.address().port}/api/agent-relay/notifications`,
    token: 'A'.repeat(43),
  }));
  const agyScript = fileURLToPath(new URL('../../skills/agy-notify/send.mjs', import.meta.url));
  const runScript = (args) => promisify(execFile)(process.execPath, [agyScript, ...args], {
    env: { ...process.env, DSH_AGENT_RELAY_CONFIG: config, CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', HERMES_SESSION_ID: '' },
  });

  const sendArgs = ['--external-session-id', '11111111-1111-4111-8111-111111111111', '--request-id', 'r-agy-cli', '--content', '追加到原 CLI'];
  const first = JSON.parse((await runScript(sendArgs)).stdout);
  assert.equal(first.status, 'sent');
  assert.equal(first.duplicate, false);
  assert.equal(first.external_ref, 'agy:5');
  assert.equal(adapterCalls.length, 1);

  // 复用原 request_id 重试命中防重，不重复投递。
  const retry = JSON.parse((await runScript(sendArgs)).stdout);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.message_id, first.message_id);
  assert.equal(adapterCalls.length, 1);

  // 只读状态与进度查询复用原 request_id。
  const status = JSON.parse((await runScript(['--status', '--request-id', 'r-agy-cli'])).stdout);
  assert.equal(status.status, 'sent');
  assert.equal(status.external_ref, 'agy:5');
  const progress = JSON.parse((await runScript(['--progress', '--request-id', 'r-agy-cli'])).stdout);
  assert.equal(progress.progress.status, 'completed');
  assert.equal(progress.progress.reply, 'CLI 原会话已完成');
});

test('双向 notify 支持同 Agent 跨会话发送，但拒绝向当前同一会话自发', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-same-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const received = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push({ path: req.url, body: JSON.parse(raw) });
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: true, message_id: 'm-cross', status: 'queued' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = join(root, 'client.json');
  writeFileSync(config, JSON.stringify({
    endpoint: `http://127.0.0.1:${server.address().port}/api/agent-relay/notifications`,
    token: 'B'.repeat(43),
  }));

  const cases = [
    { agent: 'claude', envKey: 'CLAUDE_CODE_SESSION_ID', selfId: '11111111-1111-4111-8111-111111111111', selfUpper: '11111111-1111-4111-8111-111111111111'.toUpperCase(), otherId: '22222222-2222-4222-8222-222222222222' },
    { agent: 'codex', envKey: 'CODEX_THREAD_ID', selfId: '33333333-3333-4333-8333-333333333333', selfUpper: '33333333-3333-4333-8333-333333333333'.toUpperCase(), otherId: '44444444-4444-4444-8444-444444444444' },
    { agent: 'agy', envKey: 'ANTIGRAVITY_CONVERSATION_ID', selfId: '55555555-5555-4555-8555-555555555555', selfUpper: '55555555-5555-4555-8555-555555555555'.toUpperCase(), otherId: '66666666-6666-4666-8666-666666666666' },
    { agent: 'hermes', envKey: 'HERMES_SESSION_ID', selfId: '20261216_160000_self01', selfUpper: '20261216_160000_self01', otherId: '20261216_160001_other2' },
  ];

  const baseEnv = {
    ...process.env,
    DSH_AGENT_RELAY_CONFIG: config,
    CODEX_THREAD_ID: '',
    CODEX_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    HERMES_SESSION_ID: '',
  };

  for (const item of cases) {
    const script = fileURLToPath(new URL(`../../skills/${item.agent}-notify/send.mjs`, import.meta.url));
    const env = { ...baseEnv, [item.envKey]: item.selfId };

    // 发往同 Agent 的另一个会话应成功并携带来源会话。
    const okOut = JSON.parse((await promisify(execFile)(process.execPath, [
      script,
      '--external-session-id', item.otherId,
      '--request-id', `req-cross-${item.agent}`,
      '--content', `跨会话协作 ${item.agent}`,
    ], { env })).stdout);
    assert.equal(okOut.status, 'queued');
    assert.deepEqual(okOut.source, { agent: item.agent, session_id: item.selfId });

    // 发往当前同一会话 ID 应本地拦截，不发出 HTTP 请求。
    const beforeCount = received.length;
    await assert.rejects(
      promisify(execFile)(process.execPath, [
        script,
        '--external-session-id', item.selfUpper,
        '--request-id', `req-self-${item.agent}`,
        '--content', '发给自己',
      ], { env }),
      err => /不能向当前正在运行的同一会话发送消息/.test(err.stderr),
    );
    assert.equal(received.length, beforeCount);
  }
});
