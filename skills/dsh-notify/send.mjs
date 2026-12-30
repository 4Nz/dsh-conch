// 每次调用读取本机私有配置，不输出凭证，不将凭证传入命令行参数。
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function notificationConfigPath(env = process.env, home = homedir()) {
  if (env.DSH_AGENT_RELAY_CONFIG) {
    if (!isAbsolute(env.DSH_AGENT_RELAY_CONFIG)) throw new Error('DSH_AGENT_RELAY_CONFIG 必须是绝对文件路径');
    return env.DSH_AGENT_RELAY_CONFIG;
  }
  let root = env.DSH_HOME?.trim().length ? env.DSH_HOME : join(home, '.dsh');
  if (root === '~') root = home;
  else if (root.startsWith('~/') || root.startsWith('~\\')) root = join(home, root.slice(2));
  return join(resolve(root), 'agent-relay', 'notification-client.json');
}

function normalizeEnvSessionId(agent, id) {
  if (agent === 'hermes' || agent === 'workbuddy') return id;
  if (agent === 'grok') return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : id;
  return id.toLowerCase();
}

function unambiguousEnvSessionId(agent, env = process.env) {
  if (agent === 'codex') {
    const thread = env.CODEX_THREAD_ID?.trim();
    const session = env.CODEX_SESSION_ID?.trim();
    if (thread && session && thread.toLowerCase() !== session.toLowerCase()) return null;
    const id = thread || session;
    return id ? normalizeEnvSessionId('codex', id) : null;
  }
  const raw = agent === 'claude'
    ? env.CLAUDE_CODE_SESSION_ID?.trim()
    : agent === 'agy'
      ? env.ANTIGRAVITY_CONVERSATION_ID?.trim()
      : agent === 'hermes'
        ? env.HERMES_SESSION_ID?.trim()
        : agent === 'grok'
          ? env.GROK_SESSION_ID?.trim()
          : null;
  return raw ? normalizeEnvSessionId(agent, raw) : null;
}

function parseWaitSeconds(value) {
  if (value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 120) {
    throw new Error('--wait 必须是 1～120 之间的整数秒');
  }
  return parsed;
}

function shouldStopWaitingDshProgress(output) {
  if (!output || typeof output !== 'object') return true;
  if (['completed', 'failed'].includes(output.progress?.status)) return true;
  if (['failed', 'exhausted', 'muted'].includes(output.delivery_status)) return true;
  if (output.suspected_unreceived === true) return true;
  if (['archived', 'missing'].includes(output.target_runtime)) return true;
  return false;
}

export async function sendNotification(input, { env = process.env, home, retryDelaysMs = [300, 1000], pollIntervalMs = 3000 } = {}) {
  const path = notificationConfigPath(env, home);
  let config;
  try { config = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('未找到有效的本机通知配置，请在 DSH 中重新生成凭证；自定义 DSH_HOME 时设置 DSH_AGENT_RELAY_CONFIG 指向配置文件'); }
  let endpoint;
  try {
    endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password || endpoint.pathname !== '/api/agent-relay/notifications' || endpoint.search || endpoint.hash)
      throw new Error();
  } catch { throw new Error('通知地址必须是本机 127.0.0.1 的 HTTP 通知入口'); }
  if (typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.token)) throw new Error('本机通知凭证格式无效，请在 DSH 中重新生成凭证');
  const progress = input?.progress === true;
  const query = input?.status === true || progress;
  if (input?.status === true && progress) throw new Error('--status 与 --progress 不能同时使用');
  if (input?.wait !== undefined && !progress) throw new Error('--wait 仅支持与 --progress 一起使用');
  const waitSeconds = progress ? parseWaitSeconds(input.wait) : 0;
  if (query) {
    const allowedQueryKeys = progress ? ['progress', 'request_id', 'wait'] : ['status', 'request_id'];
    if (Object.keys(input).some(key => !allowedQueryKeys.includes(key)) ||
      typeof input.request_id !== 'string' || !input.request_id.trim() || input.request_id.length > 1000)
      throw new Error(progress
        ? '进度查询仅接受 --progress、原 --request-id 与可选 --wait，不接受发送参数'
        : '状态查询仅接受 --status 与原 --request-id，不接受发送参数');
  }
  const results = ['completed','failed','idle_timeout','expired','session_closed','unreachable'];
  const envSessionId = !query && ['claude','codex','agy','hermes','grok'].includes(input?.agent)
    ? unambiguousEnvSessionId(input.agent, env)
    : null;
  const resolvedExternalSessionId = !query
    ? (typeof input?.external_session_id === 'string' && input.external_session_id.trim()
      ? input.external_session_id.trim()
      : envSessionId ?? (input?.agent === 'workbuddy' ? 'local-assistant' : null))
    : undefined;
  if (!query && (!input || !['claude','codex','agy','hermes','grok','workbuddy'].includes(input.agent) || !resolvedExternalSessionId || !input.request_id || typeof input.summary !== 'string' || input.summary.length > 4000 || !results.includes(input.result ?? 'completed'))) throw new Error('通知参数无效，必须提供 Agent（claude/codex/agy/hermes/grok/workbuddy）、真实会话 ID、稳定 request_id 和不超过 4000 字符的摘要');
  if (!query && envSessionId && normalizeEnvSessionId(input.agent, resolvedExternalSessionId) !== envSessionId) {
    throw new Error(`传入的 external_session_id（${resolvedExternalSessionId}）与当前环境中的 ${input.agent} 会话 ID（${envSessionId}）不一致，已阻止发送以避免路由串话；请省略 --external-session-id 由脚本自动读取环境，或核对当前真实会话 ID`);
  }
  const targeted = input.dsh_session_id !== undefined || input.dsh_session_name !== undefined;
  if ([input.dsh_session_id, input.dsh_session_name].some(value => value !== undefined && (typeof value !== 'string' || !value.trim())))
    throw new Error('目标会话 ID 或名称不能为空');
  // 旧插件会忽略未知字段；专用路径确保旧版本拒绝，不能误投默认会话。
  if (progress) endpoint.pathname = '/api/agent-relay/notifications/progress';
  else if (query) endpoint.pathname = '/api/agent-relay/notifications/status';
  else if (targeted) endpoint.pathname = '/api/agent-relay/notifications/targeted';
  // 白名单构造正文，防止意外把配置凭证放进摘要以外的字段。
  const body = query ? {request_id: input.request_id} : { agent: input.agent, external_session_id: resolvedExternalSessionId, request_id: input.request_id, result: input.result ?? 'completed', summary: input.summary,
    ...(input.dsh_session_id !== undefined ? {dsh_session_id: input.dsh_session_id} : {}),
    ...(input.dsh_session_name !== undefined ? {dsh_session_name: input.dsh_session_name} : {}),
    ...(input.subscription_id ? {subscription_id:input.subscription_id} : {}), ...(input.external_ref ? {external_ref:input.external_ref} : {}) };

  async function requestOnce() {
    let response;
    const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(progress ? 30000 : 15000), redirect: 'error' });
        break;
      } catch (error) {
        // fetch 会把系统错误放在 cause 中。只输出白名单诊断，不能打印原始错误或请求头。
        const code = error?.cause?.code ?? error?.code;
        // 仅对 TCP 握手明确被拒（ECONNREFUSED，服务端未收到字节）做短退避重试，覆盖 DSH 重启/热重载窗口；
        // EPERM/EACCES（沙箱拦截）与 ETIMEDOUT/ECONNRESET（结果未知）严禁自动重发。
        if (code === 'ECONNREFUSED' && attempt < delays.length) {
          await new Promise((resolve_) => setTimeout(resolve_, delays[attempt]));
          continue;
        }
        if (code === 'EPERM' || code === 'EACCES')
          throw new Error(`本机通知连接被权限或沙箱策略阻止（${code}）；不能据此判断 DSH 未启动。请通过执行工具申请本机回环网络访问权限，获准后使用原 request_id 和原摘要重试；不要在同一受限环境中反复重试`);
        if (code === 'ECONNREFUSED')
          throw new Error('本机通知连接被拒绝（ECONNREFUSED）；请核对 DSH 通知服务是否监听配置中的地址和端口，恢复后使用原 request_id 重试');
        if (error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code))
          throw new Error('通知请求超时，结果未知；先核对接收记录，重试必须复用原 request_id 和原摘要');
        throw new Error('通知连接中断或结果未知；请核对网络权限及 DSH 通知服务，重试必须复用原 request_id 和原摘要');
      }
    }
    if (response.status === 401) throw new Error('通知凭证已失效，请核对 DSH_HOME 或重新生成凭证后使用原 request_id 重试');
    if (query && response.status === 404) throw new Error(progress ? '未找到原通知记录，或当前插件不支持 DSH 进度查询；不能据此判断已完成或直接重发' : '未找到原通知记录，或当前插件不支持状态查询；不能据此判断已完成或直接重发');
    if (response.status !== (query ? 200 : 202)) {
      if (targeted && response.status === 404) throw new Error('当前 DSH 插件不支持定向发送，请先升级插件；未回退到默认会话');
      let detail;
      try { detail = (await response.json()).error; } catch { /* 非结构化错误不回显。 */ }
      const codes = ['invalid_target', 'target_missing', 'target_mismatch', 'target_ambiguous', 'target_query_failed', 'target_archived', 'request_conflict', 'target_unavailable'];
      if (detail && codes.includes(detail.code) && typeof detail.message === 'string') {
        const candidates = Array.isArray(detail.candidates) ? detail.candidates
          .filter(item => typeof item?.id === 'string' && typeof item?.title === 'string')
          .map(item => `名称：${JSON.stringify(item.title)}，ID：${JSON.stringify(item.id)}`).join('\n') : '';
        // 仅展示已知业务错误及名称/ID；不回显原始响应或请求头。
        throw new Error([detail.message, candidates].filter(Boolean).join('\n').replaceAll(config.token, '[凭证已隐藏]'));
      }
      throw new Error(`通知未被接收（HTTP ${response.status}），请检查 DSH 前置安装与通知设置`);
    }
    let result;
    try { result = await response.json(); } catch { throw new Error('通知响应无法解析，重试必须复用原 request_id'); }
    if (progress) {
      const pStates = ['not_observed', 'running', 'observed', 'completed', 'failed', 'unknown'];
      if (result.request_id !== input.request_id || !pStates.includes(result.progress?.status))
        throw new Error('进度响应无法确认，不推断 DSH 已完成');
      const clean = value => typeof value === 'string' ? value.replaceAll(config.token, '[凭证已隐藏]') : null;
      return {
        request_id: result.request_id,
        targeted: result.targeted === true,
        dsh_session_id: typeof result.dsh_session_id === 'string' ? result.dsh_session_id : null,
        delivery_status: typeof result.delivery_status === 'string' ? result.delivery_status : 'unknown',
        target_runtime: typeof result.target_runtime === 'string' ? result.target_runtime : 'unknown',
        elapsed_seconds: typeof result.elapsed_seconds === 'number' ? result.elapsed_seconds : 0,
        observed_at: typeof result.observed_at === 'number' ? result.observed_at : Date.now(),
        suspected_unreceived: result.suspected_unreceived === true,
        delivery_hint: clean(result.delivery_hint),
        progress: {
          status: result.progress.status,
          reply: clean(result.progress.reply),
          truncated: result.progress.truncated === true,
          note: clean(result.progress.note),
        },
      };
    }
    if (query) {
      const states = ['pending', 'delivering', 'delivered', 'unknown', 'failed', 'processed', 'muted', 'exhausted', 'needs_attention', 'unknown_attention'];
      if (result.request_id !== input.request_id || !states.includes(result.delivery_status))
        throw new Error('状态响应无法确认，不推断已送达或已完成');
      const output = {request_id: result.request_id, delivery_status: result.delivery_status};
      for (const key of ['targeted', 'agent', 'external_session_id', 'dsh_session_id', 'batch_id', 'attempts', 'retry_at', 'processed_at', 'created_at']) {
        const value = result[key];
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value))
          output[key] = typeof value === 'string' ? value.replaceAll(config.token, '[凭证已隐藏]') : value;
      }
      return output;
    }
    if (result.accepted !== true) throw new Error('通知未确认接收，重试必须复用原 request_id');
    return { accepted: true, duplicate: result.duplicate === true, subscription_id: result.subscription_id, dsh_session_id: result.dsh_session_id,
      ...(result.targeted === true ? {targeted: true, delivery_status: result.delivery_status} : {}) };
  }

  let output = await requestOnce();
  if (progress && waitSeconds > 0 && !shouldStopWaitingDshProgress(output)) {
    const deadline = Date.now() + waitSeconds * 1000;
    const stepMs = Math.max(50, Number(pollIntervalMs) || 3000);
    while (Date.now() < deadline) {
      const sleepMs = Math.min(stepMs, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((resolve_) => setTimeout(resolve_, sleepMs));
      output = await requestOnce();
      if (shouldStopWaitingDshProgress(output)) return output;
    }
    return { ...output, wait_timed_out: true };
  }
  return output;
}

async function readStdin(maxBytes = 64 * 1024, timeoutMs = 15000) {
  if (process.stdin.isTTY) throw new Error('使用 --summary-stdin 时必须通过管道或 heredoc 传入摘要，当前标准输入是交互终端');
  const raw = await new Promise((resolve_, reject) => {
    const chunks = [];
    let total = 0, settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      fn(value);
    };
    const timer = setTimeout(() => { process.stdin.pause(); done(reject, new Error('读取标准输入超时，请确认已关闭输入流或改用 --summary-file')); }, timeoutMs);
    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) { process.stdin.pause(); done(reject, new Error('标准输入摘要超过大小上限')); return; }
      chunks.push(buf);
    };
    const onEnd = () => done(resolve_, Buffer.concat(chunks).toString('utf8'));
    const onError = () => done(reject, new Error('读取标准输入失败'));
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
  return raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
}

// 兼容 Node 24.0：不依赖较新版本的 import.meta.main。
if (process.argv[1] && (import.meta.url === pathToFileURL(resolve(process.argv[1])).href || import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    const input = {};
    const allowed = new Set(['agent','external-session-id','request-id','summary','summary-file','result','subscription-id','external-ref','dsh-session-id','dsh-session-name','wait']);
    const args = process.argv.slice(2), seen = new Set();
    let summaryStdin = false;
    for (let i = 0; i < args.length; i++) {
      const key = args[i].replace(/^--/, '');
      if (seen.has(key)) throw new Error('参数重复');
      seen.add(key);
      if (args[i] === '--status') { input.status = true; continue; }
      if (args[i] === '--progress') { input.progress = true; continue; }
      if (args[i] === '--summary-stdin') { summaryStdin = true; continue; }
      if (!args[i].startsWith('--') || !allowed.has(key) || args[i + 1] === undefined) throw new Error('用法：node send.mjs --agent codex --external-session-id <真实 ID> --request-id <稳定 ID> (--summary <摘要> | --summary-stdin | --summary-file <文件>)；查询进度：node send.mjs --progress --request-id <原 ID> [--wait <1-120>]');
      input[key.replaceAll('-', '_')] = args[++i];
    }
    const summarySources = [input.summary !== undefined, input.summary_file !== undefined, summaryStdin].filter(Boolean).length;
    if (summarySources > 1) throw new Error('--summary、--summary-file 与 --summary-stdin 不能同时使用');
    if (input.status && input.progress) throw new Error('--status 与 --progress 不能同时使用');
    if ((input.status || input.progress) && summarySources > 0) throw new Error(input.progress ? '进度查询仅接受 --progress、原 --request-id 与可选 --wait，不接受发送参数' : '状态查询仅接受 --status 与原 --request-id，不接受发送参数');
    if (input.summary_file !== undefined) {
      try { input.summary = (await readFile(input.summary_file, 'utf8')).replace(/\r\n/g, '\n'); }
      catch { throw new Error('无法读取摘要文件'); }
      delete input.summary_file;
    } else if (summaryStdin) {
      input.summary = await readStdin();
    }
    console.log(JSON.stringify(await sendNotification(input)));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
