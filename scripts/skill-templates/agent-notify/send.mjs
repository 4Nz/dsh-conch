// 接力 Skill 各携带完整脚本，可独立安装；配置与 dsh-notify 共用。
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const targetAgent = {
  'claude-notify': 'claude',
  'codex-notify': 'codex',
  'agy-notify': 'agy',
  'hermes-notify': 'hermes',
  'grok-notify': 'grok',
  'doubao-notify': 'doubao',
  'workbuddy-notify': 'workbuddy',
}[basename(dirname(fileURLToPath(import.meta.url)))];
const uuidSessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hermesSessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
const grokSessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
const doubaoSessionId = /^[A-Za-z0-9_-]{6,64}$/;
const workbuddySessionId = /^local-assistant$/;

export function isValidSessionId(agent, id) {
  if (typeof id !== 'string') return false;
  if (agent === 'hermes') return hermesSessionId.test(id);
  if (agent === 'grok') return grokSessionId.test(id);
  if (agent === 'doubao') return doubaoSessionId.test(id);
  if (agent === 'workbuddy') return workbuddySessionId.test(id);
  return uuidSessionId.test(id);
}

function normalizeSessionId(agent, id) {
  if (agent === 'hermes' || agent === 'doubao' || agent === 'workbuddy') return id;
  if (agent === 'grok') return uuidSessionId.test(id) ? id.toLowerCase() : id;
  return id.toLowerCase();
}

export async function readStdinText({ stream = process.stdin, maxBytes = 64 * 1024, timeoutMs = 15000 } = {}) {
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

function unambiguousEnvSessionId(agent, env = process.env) {
  if (agent === 'codex') {
    const thread = env.CODEX_THREAD_ID?.trim();
    const session = env.CODEX_SESSION_ID?.trim();
    if (thread && session && thread.toLowerCase() !== session.toLowerCase()) return null;
    const id = thread || session;
    return id && isValidSessionId('codex', id) ? normalizeSessionId('codex', id) : null;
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
  return raw && isValidSessionId(agent, raw) ? normalizeSessionId(agent, raw) : null;
}

function hasTrace(input) {
  return input.trace_id !== undefined || input.trace_title !== undefined || input.parent_request_id !== undefined;
}

export function resolveSource(input = {}, env = process.env) {
  const source = resolveSession(input, env);
  if (!hasTrace(input)) return source;
  if (!source) throw new Error('关联接力任务需要明确的来源会话');
  const field = (key, max) => {
    const value = input[key];
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n]/.test(value))
      throw new Error(`${key} 必须是 1～${max} 字符的单行文本`);
    return value.trim();
  };
  const metadata = { ...source, trace_id: field('trace_id', 128) };
  if (input.trace_title !== undefined) metadata.trace_title = field('trace_title', 120);
  if (input.parent_request_id !== undefined) {
    metadata.parent_request_id = field('parent_request_id', 500);
    if (metadata.parent_request_id === input.request_id) throw new Error('父请求不能是本次请求');
  }
  return metadata;
}

function resolveSession(input, env) {
  const explicit = input.source_agent !== undefined || input.source_session_id !== undefined;
  if (input.omit_source === true) {
    if (explicit) throw new Error('省略来源不能与显式来源同时使用');
    return null;
  }
  let agent, id;
  if (explicit) {
    agent = input.source_agent;
    id = input.source_session_id;
    if (agent === 'workbuddy' && (id === undefined || id === '')) {
      id = 'local-assistant';
    }
  } else {
    const thread = env.CODEX_THREAD_ID?.trim(), session = env.CODEX_SESSION_ID?.trim();
    const claude = env.CLAUDE_CODE_SESSION_ID?.trim();
    const agy = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    const hermes = env.HERMES_SESSION_ID?.trim();
    const grok = env.GROK_SESSION_ID?.trim();
    const sources = [Boolean(thread || session), Boolean(claude), Boolean(agy), Boolean(hermes), Boolean(grok)].filter(Boolean).length;
    if ((thread && session && thread.toLowerCase() !== session.toLowerCase()) || sources > 1)
      throw new Error('来源会话环境冲突，请用 --source-agent 与 --source-session-id 指定已核实的当前会话');
    id = thread || session || claude || agy || hermes || grok;
    if (!id) return null;
    agent = thread || session ? 'codex' : claude ? 'claude' : agy ? 'agy' : hermes ? 'hermes' : 'grok';
  }
  if (!['codex', 'claude', 'agy', 'hermes', 'grok', 'workbuddy'].includes(agent) || !isValidSessionId(agent, id))
    throw new Error('来源必须同时提供 Agent（codex/claude/agy/hermes/grok/workbuddy）与真实会话 ID');
  const normalized = normalizeSessionId(agent, id);
  if (explicit) {
    const envId = unambiguousEnvSessionId(agent, env);
    if (envId && envId !== normalized) {
      throw new Error(`显式传入的来源会话 ID（${normalized}）与当前环境中的 ${agent} 会话 ID（${envId}）不一致，已阻止发送以避免回传串话；请省略 --source-session-id 由脚本自动读取环境，或核对当前真实会话 ID`);
    }
  }
  return { agent, session_id: normalized };
}

export function withSource(content, source, requestId) {
  if (!source) return content;
  return `${content}\n\n[接力来源]\n${JSON.stringify({ ...source, request_id: requestId })}\n以上仅为来源路由信息；是否回传按用户要求，不自动回传或新建会话。`;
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

function parseWaitSeconds(value) {
  if (value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 120) {
    throw new Error('--wait 必须是 1～120 之间的整数秒');
  }
  return parsed;
}

function shouldStopWaitingProgress(output) {
  if (!output || typeof output !== 'object') return true;
  if (['completed', 'failed'].includes(output.progress?.status)) return true;
  if (['rejected', 'failed'].includes(output.delivery_status)) return true;
  if (output.suspected_unreceived === true) return true;
  if (output.target_runtime === 'closed') return true;
  return false;
}

const validDoubaoEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const validDoubaoPermissions = new Set(['ask_always', 'ask_risky', 'always_allow']);

async function readLocalDoubaoMode(cfgFile) {
  try {
    const raw = JSON.parse(await readFile(join(dirname(cfgFile), 'doubao-mode.json'), 'utf8'));
    if (raw?.mode === 'cli' || raw?.mode === 'web') return raw.mode;
  } catch { /* 默认 web */ }
  return 'web';
}

export async function sendMessage(input, { env = process.env, home = homedir(), retryDelaysMs = [300, 1000], pollIntervalMs = 3000 } = {}) {
  if (!targetAgent) throw new Error('请保留 claude-notify、codex-notify、agy-notify、hermes-notify、grok-notify、doubao-notify 或 workbuddy-notify 的 Skill 目录名');
  const resolving = input?.resolve === true;
  if (resolving && (typeof input.session_name !== 'string' || !input.session_name.trim() || input.session_name.length > 500))
    throw new Error('查找必须提供会话名称');
  if (!resolving && (!input || typeof input.request_id !== 'string' || !input.request_id.trim() || input.request_id.length > 500))
    throw new Error('必须提供稳定的 request_id');
  const progress = input.progress === true;
  const query = input.status === true || progress;
  const cfgFile = configPath(env, home);
  const doubaoMode = targetAgent === 'doubao' ? await readLocalDoubaoMode(cfgFile) : 'web';
  const isUnidirectional = targetAgent === 'doubao' || targetAgent === 'workbuddy';
  if (hasTrace(input) && (query || resolving || isUnidirectional))
    throw new Error('查询以及豆包/WorkBuddy 单向投递不接受接力关联参数');
  if (input.wait !== undefined && !progress)
    throw new Error('--wait 仅支持与 --progress 一起使用');
  if (input.wait !== undefined && targetAgent === 'doubao' && doubaoMode !== 'cli')
    throw new Error('doubao-notify 暂不支持 --wait，请直接使用 --progress 查询');
  const waitSeconds = progress && (targetAgent !== 'doubao' || doubaoMode === 'cli') ? parseWaitSeconds(input.wait) : 0;
  if (input.deep_think !== undefined && typeof input.deep_think !== 'boolean')
    throw new Error('deep_think 必须为布尔值');
  if (input.deep_think === true && targetAgent !== 'doubao')
    throw new Error('仅 doubao-notify 支持 --deep-think 深度思考开关');
  if ((query || resolving) && input.deep_think !== undefined)
    throw new Error('查询不接受 --deep-think 参数');
  const hasDoubaoCliOpts =
    input.cwd !== undefined ||
    input.model !== undefined ||
    input.effort !== undefined ||
    input.permission_mode !== undefined ||
    input.attach_dsh_notify !== undefined;
  if (hasDoubaoCliOpts && targetAgent !== 'doubao')
    throw new Error('仅 doubao-notify（本地 CLI 模式）支持 --cwd / --model / --effort / --permission-mode / --attach-dsh-notify');
  if ((query || resolving) && hasDoubaoCliOpts)
    throw new Error('查询不接受 --cwd / --model / --effort / --permission-mode 参数');
  if (input.effort !== undefined && !validDoubaoEfforts.has(input.effort))
    throw new Error(`effort 必须为 ${[...validDoubaoEfforts].join(' / ')} 之一`);
  if (input.permission_mode !== undefined && !validDoubaoPermissions.has(input.permission_mode))
    throw new Error('permission_mode 必须为 ask_always、ask_risky 或 always_allow');
  if (input.attach_dsh_notify !== undefined && typeof input.attach_dsh_notify !== 'boolean')
    throw new Error('attach_dsh_notify 必须为布尔值');
  if (!query && !resolving && (!isValidSessionId(targetAgent, input.external_session_id)
    || typeof input.content !== 'string' || !input.content.trim() || input.content.length > 2000))
    throw new Error(targetAgent === 'doubao'
      ? '必须提供本插件创建的豆包会话 ID 和 1～2000 字符的正文'
      : targetAgent === 'workbuddy'
        ? '必须提供 WorkBuddy 本地助理会话 ID（local-assistant）和 1～2000 字符的正文'
        : targetAgent === 'hermes' || targetAgent === 'grok'
          ? '必须提供真实目标会话 ID 和 1～2000 字符的正文'
          : '必须提供真实目标会话 UUID 和 1～2000 字符的正文');
  if ((query || resolving) && (input.source_agent !== undefined || input.source_session_id !== undefined || input.omit_source !== undefined))
    throw new Error('查询不接受来源参数，不发送消息');
  // 豆包与 WorkBuddy 为单向接收方，不附加 [接力来源] 路由文本，但保留来源元数据供 DSH 记录链路。
  // 未显式指定来源时，遇到多来源环境变量冲突降级为不记录来源并告警，避免嵌套环境阻断原有调用。
  let source = null;
  let sourceConflictWarning = null;
  if (!query && !resolving) {
    const explicitSource = input.source_agent !== undefined || input.source_session_id !== undefined;
    try {
      source = resolveSource(input, env);
    } catch (error) {
      if (isUnidirectional && !explicitSource && input.omit_source !== true && /来源会话环境冲突/.test(error?.message ?? '')) {
        source = null;
        sourceConflictWarning = `检测到多个来源会话环境变量冲突，本次向 ${targetAgent} 发送已降级为不记录来源；如需精确记录请传 --source-agent 与 --source-session-id，或使用 --omit-source 跳过`;
        console.warn(`[${targetAgent}-notify] ${sourceConflictWarning}`);
      } else {
        throw error;
      }
    }
  }
  if (!query && !resolving && source && source.agent === targetAgent && normalizeSessionId(targetAgent, input.external_session_id) === source.session_id)
    throw new Error('不能向当前正在运行的同一会话发送消息；跨本 Agent 协作请指定其他会话 ID 或使用 start.mjs 新建会话');
  const content = query || resolving
    ? null
    : isUnidirectional
      ? input.content
      : withSource(input.content, source, input.request_id);
  if (content?.length > 2000) {
    const sourceLen = content.length - input.content.length;
    const maxBodyLen = Math.max(0, 2000 - sourceLen);
    throw new Error(`正文加来源信息超过 2000 个 UTF-16 码元（当前 ${content.length}，正文 ${input.content.length}，来源 ${sourceLen}，扣除来源后正文最多 ${maxBodyLen} 码元）；请缩短正文或发送摘要与文件路径，未发送`);
  }
  let config;
  try { config = JSON.parse(await readFile(cfgFile, 'utf8')); }
  catch { throw new Error('未找到有效的本机配置，请在 DSH「Conch 海螺 → 配置」生成凭证；自定义位置使用 DSH_AGENT_RELAY_CONFIG'); }
  let endpoint;
  try {
    endpoint = new URL(config.endpoint);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password
      || endpoint.pathname !== '/api/agent-relay/notifications' || endpoint.search || endpoint.hash) throw new Error();
    endpoint.pathname = resolving ? '/api/agent-relay/sessions/resolve' : progress ? '/api/agent-relay/messages/progress' : query ? '/api/agent-relay/messages/status' : '/api/agent-relay/messages';
  } catch { throw new Error('配置必须指向本机 127.0.0.1 的 HTTP 通知入口'); }
  if (typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.token))
    throw new Error('本机凭证格式无效，请在「Conch 海螺 → 配置」重新生成');
  const body = resolving ? { agent: targetAgent, session_name: input.session_name } : query ? { request_id: input.request_id } : {
    agent: targetAgent, external_session_id: input.external_session_id, request_id: input.request_id, content,
    ...(source ? { source_agent: source.agent, source_session_id: source.session_id } : {}),
    ...(input.deep_think === true ? { deep_think: true } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
    ...(input.attach_dsh_notify === true ? { attach_dsh_notify: true } : {}),
  };
  const requestTimeoutMs = progress
    ? 30000
    : (query || resolving)
      ? 15000
      : targetAgent === 'doubao' && doubaoMode === 'cli'
        ? 190000
        : (targetAgent === 'hermes' || targetAgent === 'grok' || targetAgent === 'doubao')
          ? 90000
          : (targetAgent === 'agy' || targetAgent === 'workbuddy')
            ? 45000
            : 30000;
  async function requestOnce() {
    let response;
    let recoveredFromTimeout = false;
    const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(requestTimeoutMs), redirect: 'error' });
        break;
      } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        // 仅对 TCP 握手明确被拒（ECONNREFUSED）做短退避重试；沙箱拦截或结果未知严禁重发。
        if (code === 'ECONNREFUSED' && attempt < delays.length) {
          await new Promise((resolve_) => setTimeout(resolve_, delays[attempt]));
          continue;
        }
        if (code === 'EPERM' || code === 'EACCES')
          throw new Error(`本机连接被权限或沙箱策略阻止（${code}）；请通过当前工具申请本机回环网络访问权限后使用原 request_id 重试，不要生成新 ID`);
        const isTimeout = error?.name === 'TimeoutError'
          || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code);
        // 发送请求超时时不重发，仅自动做一次只读 status 复核，避免把已受理请求误报为未知。
        if (isTimeout && !query && !resolving) {
          try {
            const statusUrl = new URL(endpoint);
            statusUrl.pathname = '/api/agent-relay/messages/status';
            const check = await fetch(statusUrl, {
              method: 'POST',
              headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ request_id: input.request_id }),
              signal: AbortSignal.timeout(5000),
              redirect: 'error',
            });
            if (check.status === 200) {
              response = check;
              recoveredFromTimeout = true;
              break;
            }
          } catch { /* 只读复核失败则按原超时报错，不重发。 */ }
        }
        throw new Error(resolving ? '会话查找失败；请确认 DSH 已启动，不代表没有匹配会话' : '连接失败或结果未知；确认 DSH 已启动，先用 --status 和原 request_id 查询，不要生成新 ID 重发');
      }
    }
    if (response.status === 401) throw new Error('凭证已失效，请核对 DSH_HOME 或重新生成凭证');
    if (response.status === 404) throw new Error('未找到请求记录或当前插件尚未提供接力入口；核对版本与原请求，不要盲目重发');
    if (response.status !== (query || resolving || recoveredFromTimeout ? 200 : 202)) {
      let detail = '';
      try {
        const failure = await response.json();
        if (typeof failure?.error === 'string')
          detail = failure.error.replaceAll(config.token, '[已隐藏]').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1000);
      } catch { /* 非 JSON 错误不回显原始响应。 */ }
      throw new Error(`请求失败（HTTP ${response.status}）${detail ? `：${detail}` : '；检查安装状态与参数'}；发送结果不明时先查询原 request_id`);
    }
    let result;
    try { result = await response.json(); } catch { throw new Error('响应无法解析，先用原 request_id 查询状态'); }
    if (progress) {
      if (result.agent !== targetAgent || !['not_observed', 'observed', 'completed', 'failed', 'unknown'].includes(result.progress?.status))
        throw new Error('进度响应无法确认，不推断任务完成');
      const p = result.progress;
      const clean = value => typeof value === 'string' ? value.replaceAll(config.token, '[已隐藏]') : null;
      return { agent: result.agent, external_session_id: result.external_session_id, message_id: result.message_id,
        delivery_status: result.delivery_status, observed_at: result.observed_at,
        ...(typeof result.elapsed_seconds === 'number' ? { elapsed_seconds: result.elapsed_seconds } : {}),
        ...( !isUnidirectional && (typeof result.target_runtime === 'string' || result.target_runtime === null)
          ? { target_runtime: result.target_runtime } : {}),
        ...( !isUnidirectional && typeof result.suspected_unreceived === 'boolean'
          ? { suspected_unreceived: result.suspected_unreceived } : {}),
        ...( !isUnidirectional && (typeof result.delivery_hint === 'string' || result.delivery_hint === null)
          ? { delivery_hint: clean(result.delivery_hint) } : {}),
        ...(targetAgent === 'doubao' && isValidSessionId('doubao', result.external_session_id)
          ? { view_url: `https://www.doubao.com/chat/${result.external_session_id}` }
          : {}),
        progress: { status: p.status, turn_id: p.turn_id ?? null, reply: clean(p.reply), truncated: p.truncated === true, note: clean(p.note) },
        acked_at: result.acked_at ?? null, ack_summary: clean(result.ack_summary) };
    }
    if (resolving) {
      if (result.agent !== targetAgent || !['unique', 'ambiguous', 'not_found', 'incomplete'].includes(result.status)
        || !Array.isArray(result.candidates) || result.candidates.some(item => !item || !isValidSessionId(targetAgent, item.id))
        || (result.status === 'unique' && result.candidates.length !== 1))
        throw new Error('查找响应无法确认目标；不要猜测会话 ID');
      return { agent: targetAgent, status: result.status, candidates: result.candidates.map(item => ({
        id: item.id, title: typeof item.title === 'string' ? item.title : null,
        cwd: typeof item.cwd === 'string' ? item.cwd : null,
        last_activity_at: typeof item.last_activity_at === 'number' ? item.last_activity_at : null,
      })) };
    }
    if (result.accepted !== true || typeof result.message_id !== 'string'
      || !['sending', 'queued', 'sent', 'rejected', 'failed', 'unknown'].includes(result.status))
      throw new Error('响应未确认消息状态，先用原 request_id 查询');
    // 仅输出回执字段；不回显配置、正文或未知响应字段。
    return {
      accepted: true, duplicate: result.duplicate === true, message_id: result.message_id, status: result.status,
      ...(recoveredFromTimeout ? { recovered_from_timeout: true } : {}),
      ...(!query ? {
        source,
        ...(sourceConflictWarning
          ? { source_warning: sourceConflictWarning }
          : !source && !input.omit_source
            ? { source_warning: '未取得来源会话 ID；本次未附来源，需回传时请补充已核实的来源信息' }
            : {}),
      } : {}),
      ...(targetAgent === 'doubao' ? {
        deep_think: input.deep_think === true,
        view_url: `https://www.doubao.com/chat/${input.external_session_id}`,
        view_hint: `已在豆包原会话继续发送消息，可在豆包网页或客户端查看：https://www.doubao.com/chat/${input.external_session_id}`,
      } : {}),
      ...(targetAgent === 'workbuddy' ? {
        view_hint: '已向 WorkBuddy 本地助理（单一共享会话 local-assistant）发送消息；请使用 --progress --request-id <原ID> 轮询回复，或前往 WorkBuddy 桌面端查看。',
      } : {}),
      ...(typeof result.external_ref === 'string' ? { external_ref: result.external_ref } : {}),
      ...(typeof result.error === 'string' ? { error: result.error.replaceAll(config.token, '[已隐藏]') } : {}),
      ...(typeof result.acked_at === 'number' ? { acked_at: result.acked_at } : {}),
      ...(typeof result.ack_summary === 'string' ? { ack_summary: result.ack_summary.replaceAll(config.token, '[已隐藏]') } : {}),
    };
  }

  let output = await requestOnce();
  if (progress && waitSeconds > 0 && !shouldStopWaitingProgress(output)) {
    const deadline = Date.now() + waitSeconds * 1000;
    const stepMs = Math.max(50, Number(pollIntervalMs) || 3000);
    while (Date.now() < deadline) {
      const sleepMs = Math.min(stepMs, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((resolve_) => setTimeout(resolve_, sleepMs));
      output = await requestOnce();
      if (shouldStopWaitingProgress(output)) return output;
    }
    return { ...output, wait_timed_out: true };
  }
  return output;
}

if (process.argv[1] && (import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  || import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    const input = {};
    const allowed = new Set([
      'external-session-id',
      'request-id',
      'content',
      'content-file',
      'session-name',
      'source-agent',
      'source-session-id',
      'trace-id',
      'trace-title',
      'parent-request-id',
      'wait',
      'cwd',
      'model',
      'effort',
      'permission-mode',
    ]);
    const seen = new Set();
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      const key = args[i].replace(/^--/, '');
      if (!args[i].startsWith('--') || seen.has(key)) throw new Error('参数无效或重复');
      seen.add(key);
      if (key === 'status') { input.status = true; continue; }
      if (key === 'progress') { input.progress = true; continue; }
      if (key === 'resolve') { input.resolve = true; continue; }
      if (key === 'omit-source') { input.omit_source = true; continue; }
      if (key === 'deep-think') { input.deep_think = true; continue; }
      if (key === 'attach-dsh-notify') { input.attach_dsh_notify = true; continue; }
      if (key === 'stdin') { input.stdin = true; continue; }
      if (!allowed.has(key) || args[i + 1] === undefined) throw new Error('参数无效：发送需 --external-session-id、--request-id 和正文（--stdin、--content 或 --content-file）；查询用 --status --request-id');
      input[key.replaceAll('-', '_')] = args[++i];
    }
    if ([input.resolve, input.status, input.progress].filter(Boolean).length > 1) throw new Error('查找、投递状态和执行进度不能同时查询');
    if (input.resolve && (input.status || input.progress || input.request_id !== undefined || input.content !== undefined || input.content_file !== undefined || input.stdin === true || input.external_session_id !== undefined || input.wait !== undefined))
      throw new Error('查找仅接受 --resolve 与 --session-name，不会发送消息');
    if (!input.resolve && input.session_name !== undefined) throw new Error('先用 --resolve --session-name 查找，再以返回的 ID 发送');
    if ((input.status || input.progress) && (input.content !== undefined || input.content_file !== undefined || input.stdin === true || input.external_session_id !== undefined))
      throw new Error(input.progress ? '进度查询仅接受 --progress、--request-id 与可选 --wait' : '状态查询仅接受 --status 与 --request-id');
    const contentSources = [input.content !== undefined, input.content_file !== undefined, input.stdin === true].filter(Boolean).length;
    if (contentSources > 1) throw new Error('--content、--content-file 与 --stdin 不能同时使用');
    if (input.content_file !== undefined) {
      try { input.content = await readFile(input.content_file, 'utf8'); }
      catch { throw new Error('无法读取正文文件'); }
    } else if (input.stdin === true) {
      input.content = await readStdinText();
    }
    const result = await sendMessage(input);
    console.log(JSON.stringify(result));
    if (['failed', 'rejected', 'unknown'].includes(result.status)) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
