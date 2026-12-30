// WorkBuddy 开放平台「本地助理 API」启动器：经本机 DSH Agent Relay 向单一共享本地助理会话发送任务，或只读查询回复进度。
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveSource } from './send.mjs';

const WORKBUDDY_SESSION_ID = 'local-assistant';

export async function readStdinText({ stream = process.stdin, maxBytes = 128 * 1024, timeoutMs = 15000 } = {}) {
  if (stream.isTTY) throw new Error('使用 --stdin 时必须通过管道或 heredoc 传入正文，不能交互式等待终端输入');
  return await new Promise((resolve_, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { stream.destroy(); } catch { /* 忽略关闭异常 */ }
      finish(reject, new Error('读取标准输入超时'));
    }, timeoutMs);
    timer.unref?.();
    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > maxBytes) {
        try { stream.destroy(); } catch { /* 忽略关闭异常 */ }
        finish(reject, new Error(`标准输入超过 ${maxBytes} 字节上限`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      const text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
      finish(resolve_, text);
    };
    const onError = () => finish(reject, new Error('读取标准输入失败'));
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.resume?.();
  });
}

function configPath(env, home) {
  if (env.DSH_AGENT_RELAY_CONFIG) {
    if (!isAbsolute(env.DSH_AGENT_RELAY_CONFIG)) throw new Error('DSH_AGENT_RELAY_CONFIG 必须是绝对文件路径');
    return env.DSH_AGENT_RELAY_CONFIG;
  }
  let root = env.DSH_HOME?.trim().length ? env.DSH_HOME : join(home, '.dsh');
  if (root === '~') root = home;
  else if (root.startsWith('~/') || root.startsWith('~\\')) root = join(home, root.slice(2));
  return join(resolve(root), 'agent-relay', 'notification-client.json');
}

async function readRelayConfig(env, home) {
  const file = configPath(env, home);
  let config;
  try { config = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new Error('未找到有效的本机配置，请在 DSH「Conch 海螺 → 配置」生成凭证；自定义位置使用 DSH_AGENT_RELAY_CONFIG'); }
  let endpoint;
  try {
    endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password
      || endpoint.pathname !== '/api/agent-relay/notifications' || endpoint.search || endpoint.hash) throw new Error();
  } catch { throw new Error('配置必须指向本机 127.0.0.1 的 HTTP 通知入口'); }
  if (typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.token))
    throw new Error('本机凭证格式无效，请在「Conch 海螺 → 配置」重新生成');
  return { file, endpoint, token: config.token };
}

function sanitize(value, token) {
  if (typeof value !== 'string') return null;
  return value.replaceAll(token, '[已隐藏]').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 1000) || null;
}

function parseWaitSeconds(value) {
  if (value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 120) {
    throw new Error('--wait 必须是 1～120 之间的整数秒');
  }
  return parsed;
}

function buildGuidance() {
  return {
    mode: 'openapi_local_assistant',
    visibility: 'desktop_assistant',
    view_hint: 'WorkBuddy 本地助理为 PC 单一共享会话（local-assistant），可在 WorkBuddy 桌面端「助理」面板查看实时执行，或使用 --status --request-id <原ID> 轮询回复。',
  };
}

export async function startWorkBuddySession(
  input,
  { env = process.env, home = homedir(), fetchImpl = fetch, pollIntervalMs = 2000 } = {},
) {
  if (!input || typeof input.request_id !== 'string' || !input.request_id.trim() || input.request_id.length > 500)
    throw new Error('必须提供稳定的 request_id');
  if (input.reply_agent !== undefined || input.reply_session_id !== undefined)
    throw new Error('WorkBuddy 本地助理不支持 --reply-agent / --reply-session-id，请使用 --status 或 send.mjs --progress 轮询回复');
  if (input.cwd !== undefined)
    throw new Error('WorkBuddy 本地助理为 PC 单一共享会话，不需要也不接受 --cwd 目录参数');
  if (input.wait !== undefined && input.status !== true)
    throw new Error('--wait 仅支持与 --status 一起使用');
  const hasSourceArgs = input.source_agent !== undefined || input.source_session_id !== undefined;

  const cfg = await readRelayConfig(env, home);

  if (input.status === true) {
    if (input.content !== undefined || input.title !== undefined || hasSourceArgs || input.omit_source !== undefined)
      throw new Error('状态查询仅接受 --status、--request-id 与可选 --wait');
    const waitSeconds = parseWaitSeconds(input.wait);
    const url = new URL(cfg.endpoint.href);
    url.pathname = '/api/agent-relay/messages/progress';

    async function queryOnce() {
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: input.request_id }),
          signal: AbortSignal.timeout(30000),
          redirect: 'error',
        });
      } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        if (code === 'EPERM' || code === 'EACCES')
          throw new Error(`本机连接被权限或沙箱策略阻止（${code}）；请通过当前工具申请本机回环网络访问权限后重试`);
        throw new Error('查询失败：无法连接本机 DSH Agent Relay，请确认 DSH 已启动');
      }
      if (response.status === 401) throw new Error('凭证已失效，请核对 DSH_HOME 或重新生成凭证');
      if (response.status === 404) throw new Error('未找到原请求记录；请核对 request_id，不要盲目重发');
      if (response.status !== 200) {
        let detail = '';
        try { detail = sanitize((await response.json())?.error, cfg.token) ?? ''; } catch { /* 忽略非 JSON */ }
        throw new Error(`查询失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
      }
      let result;
      try { result = await response.json(); } catch { throw new Error('查询响应无法解析'); }
      if (result?.agent !== 'workbuddy' || !['not_observed', 'observed', 'completed', 'failed', 'unknown'].includes(result?.progress?.status))
        throw new Error('进度响应无法确认，不推断任务完成');
      const p = result.progress;
      const statusMap = {
        observed: 'running',
        not_observed: result.delivery_status === 'failed' || result.delivery_status === 'rejected' ? 'failed' : 'running',
        completed: 'completed',
        failed: 'failed',
        unknown: 'unknown',
      };
      return {
        ok: true,
        agent: 'workbuddy',
        request_id: input.request_id,
        session_id: typeof result.external_session_id === 'string' ? result.external_session_id : WORKBUDDY_SESSION_ID,
        delivery_status: result.delivery_status,
        status: statusMap[p.status],
        progress_status: p.status,
        turn_id: p.turn_id ?? null,
        reply: typeof p.reply === 'string' ? p.reply.replaceAll(cfg.token, '[已隐藏]') : null,
        truncated: p.truncated === true,
        note: sanitize(p.note, cfg.token),
        ...buildGuidance(),
      };
    }

    let output = await queryOnce();
    if (waitSeconds > 0 && output.status === 'running') {
      const deadline = Date.now() + waitSeconds * 1000;
      const stepMs = Math.max(50, Number(pollIntervalMs) || 2000);
      while (Date.now() < deadline) {
        const sleepMs = Math.min(stepMs, Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) await new Promise((resolve_) => setTimeout(resolve_, sleepMs));
        output = await queryOnce();
        if (output.status !== 'running') return output;
      }
      return { ...output, wait_timed_out: true };
    }
    return output;
  }

  let source = null;
  let sourceConflictWarning = null;
  try {
    source = resolveSource(input, env);
  } catch (error) {
    if (!hasSourceArgs && input.omit_source !== true && /来源会话环境冲突/.test(error?.message ?? '')) {
      source = null;
      sourceConflictWarning = '检测到多个来源会话环境变量冲突，本次向 WorkBuddy 发送已降级为不记录来源；如需精确记录请传 --source-agent 与 --source-session-id，或使用 --omit-source 跳过';
      console.warn(`[workbuddy-notify] ${sourceConflictWarning}`);
    } else {
      throw error;
    }
  }

  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 16000)
    throw new Error('必须提供 1～16000 字符的任务正文');
  if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 120))
    throw new Error('title 必须为 1～120 字符的非空字符串');

  const url = new URL(cfg.endpoint.href);
  url.pathname = '/api/agent-relay/sessions/start';
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'workbuddy',
        request_id: input.request_id,
        content: input.content,
        ...(source ? { source_agent: source.agent, source_session_id: source.session_id } : {}),
        ...(input.title ? { title: input.title } : {}),
      }),
      signal: AbortSignal.timeout(45000),
      redirect: 'error',
    });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (code === 'EPERM' || code === 'EACCES')
      throw new Error(`本机连接被权限或沙箱策略阻止（${code}）；请通过当前工具申请本机回环网络访问权限后使用原 request_id 重试，不要生成新 ID`);
    throw new Error('连接失败或结果未知；请确认 DSH 已启动，先用 --status 和原 request_id 查询，不要生成新 ID 重发');
  }
  if (response.status === 401) throw new Error('凭证已失效，请核对 DSH_HOME 或重新生成凭证');
  if (response.status === 404) throw new Error('当前运行中的 DSH Agent Relay 尚未支持 WorkBuddy 接入入口，请升级并重启 DSH');
  if (response.status !== 202) {
    let detail = '';
    try { detail = sanitize((await response.json())?.error, cfg.token) ?? ''; } catch { /* 忽略非 JSON */ }
    throw new Error(`发送至 WorkBuddy 失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}；结果不明时先用 --status 查询原 request_id`);
  }
  let result;
  try { result = await response.json(); } catch { throw new Error('响应无法解析，请用原 request_id 查询状态'); }
  if (result?.accepted !== true || typeof result.message_id !== 'string'
    || !['sending', 'queued', 'sent', 'rejected', 'failed', 'unknown'].includes(result.status))
    throw new Error('响应未确认投递状态，请用原 request_id 查询');

  return {
    ok: result.status === 'sent',
    accepted: true,
    duplicate: result.duplicate === true,
    agent: 'workbuddy',
    source,
    ...(sourceConflictWarning
      ? { source_warning: sourceConflictWarning }
      : !source && !input.omit_source
        ? { source_warning: '未取得来源会话 ID；本次未附来源，需回传时请补充已核实的来源信息' }
        : {}),
    message_id: result.message_id,
    status: result.status === 'sent' ? 'running' : result.status,
    delivery_status: result.status,
    session_id: typeof result.session_id === 'string' ? result.session_id : null,
    title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : 'WorkBuddy 本地助理',
    ...(typeof result.external_ref === 'string' ? { external_ref: result.external_ref } : {}),
    ...(typeof result.error === 'string' ? { error: sanitize(result.error, cfg.token) } : {}),
    ...buildGuidance(),
  };
}

if (process.argv[1] && (import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  || import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    const input = {};
    const allowed = new Set([
      'request-id',
      'content',
      'content-file',
      'title',
      'cwd',
      'wait',
      'source-agent',
      'source-session-id',
      'reply-agent',
      'reply-session-id',
    ]);
    const seen = new Set();
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      const key = args[i].replace(/^--/, '');
      if (!args[i].startsWith('--') || seen.has(key)) throw new Error('参数无效或重复');
      seen.add(key);
      if (key === 'status') { input.status = true; continue; }
      if (key === 'omit-source') { input.omit_source = true; continue; }
      if (key === 'stdin') { input.stdin = true; continue; }
      if (!allowed.has(key) || args[i + 1] === undefined) {
        throw new Error('参数无效：发送需 --request-id 和正文（--stdin、--content 或 --content-file）；查询用 --status --request-id [--wait <秒>]');
      }
      input[key.replaceAll('-', '_')] = args[++i];
    }
    const contentSources = [input.content !== undefined, input.content_file !== undefined, input.stdin === true].filter(Boolean).length;
    if (contentSources > 1) throw new Error('--content、--content-file 与 --stdin 不能同时使用');
    if (input.status === true && contentSources > 0) throw new Error('状态查询仅接受 --status、--request-id 与可选 --wait');
    if (input.content_file !== undefined) {
      try { input.content = await readFile(input.content_file, 'utf8'); }
      catch { throw new Error('无法读取正文文件'); }
    } else if (input.stdin === true) {
      input.content = await readStdinText();
    }
    const result = await startWorkBuddySession(input);
    console.log(JSON.stringify(result));
    if (['failed', 'rejected', 'unknown'].includes(result.status)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
