// 豆包双模式会话启动器：按当前激活模式（web 云端网页 / cli 本地 CLI）经本机 DSH Agent Relay 创建新豆包会话并提交首条消息，或查询原请求回复。
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveSource } from './send.mjs';

const doubaoSessionId = /^[A-Za-z0-9_-]{6,64}$/;
const validEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const validPermissions = new Set(['ask_always', 'ask_risky', 'always_allow']);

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

async function readLocalDoubaoMode(cfgFile) {
  try {
    const raw = JSON.parse(await readFile(join(dirname(cfgFile), 'doubao-mode.json'), 'utf8'));
    if (raw?.mode === 'cli' || raw?.mode === 'web') return raw.mode;
  } catch { /* 未配置时回退查询服务端或默认 web */ }
  return null;
}

async function queryServerDoubaoMode(cfg, fetchImpl) {
  try {
    const url = new URL(cfg.endpoint.href);
    url.pathname = '/api/agent-relay/doubao/mode';
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (response.status === 200) {
      const data = await response.json();
      if (data?.mode === 'cli' || data?.mode === 'web') return data.mode;
    }
  } catch { /* 旧版服务端无此接口时默认按 web 处理 */ }
  return 'web';
}

function sanitize(value, token) {
  if (typeof value !== 'string') return null;
  return value.replaceAll(token, '[已隐藏]').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 1000) || null;
}

function buildGuidance(sessionId, title, mode = 'web') {
  const id = typeof sessionId === 'string' && doubaoSessionId.test(sessionId) ? sessionId : null;
  const url = id ? `https://www.doubao.com/chat/${id}` : null;
  const label = title ? `「${title}」` : '';
  if (mode === 'cli') {
    const cliResume = id ? `doubao --resume ${id}` : null;
    return {
      mode: 'cli',
      visibility: 'cli',
      view_url: url,
      ...(cliResume ? { cli_resume_command: cliResume } : {}),
      view_hint: id
        ? `已在豆包本地 CLI 模式创建会话${label}（ID：${id}），可在终端执行 ${cliResume} 接管，或在网页查看：${url}；后续追问请复用该会话 ID 调用 send.mjs。`
        : '豆包 CLI 会话尚未取得有效 ID，请稍后使用 --status 与原 request_id 查询。',
    };
  }
  return {
    mode: 'web',
    visibility: 'web',
    view_url: url,
    view_hint: url
      ? `已在豆包创建会话${label}（ID：${id}），可在豆包网页或客户端打开查看：${url}；后续追问请复用该会话 ID 调用 send.mjs 持续多轮对话。`
      : '豆包会话尚未取得有效 ID，请稍后使用 --status 与原 request_id 查询。',
  };
}

export async function startDoubaoSession(input, { env = process.env, home = homedir(), fetchImpl = fetch } = {}) {
  if (!input || typeof input.request_id !== 'string' || !input.request_id.trim() || input.request_id.length > 500)
    throw new Error('必须提供稳定的 request_id');
  if (input.reply_agent !== undefined || input.reply_session_id !== undefined)
    throw new Error('豆包不支持 --reply-agent / --reply-session-id（单向回查请用 --status 或 send.mjs --progress；CLI 模式可选 --attach-dsh-notify）');
  if (input.deep_think !== undefined && typeof input.deep_think !== 'boolean')
    throw new Error('deep_think 必须为布尔值');
  if (input.attach_dsh_notify !== undefined && typeof input.attach_dsh_notify !== 'boolean')
    throw new Error('attach_dsh_notify 必须为布尔值');
  if (input.effort !== undefined && !validEfforts.has(input.effort))
    throw new Error(`effort 必须为 ${[...validEfforts].join(' / ')} 之一`);
  if (input.permission_mode !== undefined && !validPermissions.has(input.permission_mode))
    throw new Error('permission_mode 必须为 ask_always、ask_risky 或 always_allow');
  const hasSourceArgs = input.source_agent !== undefined || input.source_session_id !== undefined;

  const cfg = await readRelayConfig(env, home);

  if (input.status === true) {
    if (
      input.content !== undefined ||
      input.title !== undefined ||
      input.deep_think !== undefined ||
      input.cwd !== undefined ||
      input.model !== undefined ||
      input.effort !== undefined ||
      input.permission_mode !== undefined ||
      input.attach_dsh_notify !== undefined ||
      hasSourceArgs || input.omit_source !== undefined
    )
      throw new Error('状态查询仅接受 --status 与 --request-id');
    const localMode = (await readLocalDoubaoMode(cfg.file)) ?? 'web';
    const url = new URL(cfg.endpoint.href);
    url.pathname = '/api/agent-relay/messages/progress';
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
    if (response.status === 404) throw new Error('未找到原请求记录；请核对 request_id，不要盲目新建会话');
    if (response.status !== 200) {
      let detail = '';
      try { detail = sanitize((await response.json())?.error, cfg.token) ?? ''; } catch { /* 忽略非 JSON */ }
      throw new Error(`查询失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
    }
    let result;
    try { result = await response.json(); } catch { throw new Error('查询响应无法解析'); }
    if (result?.agent !== 'doubao' || !['not_observed', 'observed', 'completed', 'failed', 'unknown'].includes(result?.progress?.status))
      throw new Error('进度响应无法确认，不推断任务完成');
    const p = result.progress;
    const statusMap = {
      observed: 'running',
      not_observed: result.delivery_status === 'failed' || result.delivery_status === 'rejected' ? 'failed' : 'running',
      completed: 'completed',
      failed: 'failed',
      unknown: 'unknown',
    };
    const guidance = buildGuidance(result.external_session_id, null, localMode);
    return {
      ok: true,
      agent: 'doubao',
      request_id: input.request_id,
      session_id: typeof result.external_session_id === 'string' ? result.external_session_id : null,
      delivery_status: result.delivery_status,
      status: statusMap[p.status],
      progress_status: p.status,
      turn_id: p.turn_id ?? null,
      reply: typeof p.reply === 'string' ? p.reply.replaceAll(cfg.token, '[已隐藏]') : null,
      truncated: p.truncated === true,
      note: sanitize(p.note, cfg.token),
      ...guidance,
    };
  }

  let source = null;
  let sourceConflictWarning = null;
  try {
    source = resolveSource(input, env);
  } catch (error) {
    if (!hasSourceArgs && input.omit_source !== true && /来源会话环境冲突/.test(error?.message ?? '')) {
      source = null;
      sourceConflictWarning = '检测到多个来源会话环境变量冲突，本次向豆包新建会话已降级为不记录来源；如需精确记录请传 --source-agent 与 --source-session-id，或使用 --omit-source 跳过';
      console.warn(`[doubao-notify] ${sourceConflictWarning}`);
    } else {
      throw error;
    }
  }

  const hasCliOnlyFlags =
    input.cwd !== undefined ||
    input.model !== undefined ||
    input.effort !== undefined ||
    input.permission_mode !== undefined ||
    input.attach_dsh_notify === true;
  let activeMode = await readLocalDoubaoMode(cfg.file);
  if (activeMode === null && hasCliOnlyFlags) {
    activeMode = await queryServerDoubaoMode(cfg, fetchImpl);
  }
  const effectiveMode = activeMode ?? 'web';

  if (effectiveMode === 'web' && hasCliOnlyFlags) {
    throw new Error('豆包当前为云端网页模式，不需要也不接受 --cwd / --model / --effort 参数；如需本地 CLI 模式请在「Conch 海螺 → 配置 → 豆包」切换模式');
  }
  if (effectiveMode === 'cli') {
    if (typeof input.cwd !== 'string' || !input.cwd.trim()) {
      throw new Error('豆包当前为本地 CLI 模式，新建会话必须提供真实工作目录 --cwd');
    }
    if (input.deep_think === true) {
      throw new Error('豆包当前为本地 CLI 模式，不支持 --deep-think，请改用 --model / --effort');
    }
  }

  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 16000)
    throw new Error('必须提供 1～16000 字符的初始正文');
  if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 120))
    throw new Error('title 必须为 1～120 字符的非空字符串');

  const url = new URL(cfg.endpoint.href);
  url.pathname = '/api/agent-relay/sessions/start';
  const requestTimeoutMs = effectiveMode === 'cli' ? 190000 : 30000;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'doubao',
        request_id: input.request_id,
        content: input.content,
        ...(source ? { source_agent: source.agent, source_session_id: source.session_id } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.deep_think === true ? { deep_think: true } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
        ...(input.attach_dsh_notify === true ? { attach_dsh_notify: true } : {}),
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (code === 'EPERM' || code === 'EACCES')
      throw new Error(`本机连接被权限或沙箱策略阻止（${code}）；请通过当前工具申请本机回环网络访问权限后使用原 request_id 重试，不要生成新 ID`);
    throw new Error('连接失败或结果未知；请确认 DSH 已启动，先用 --status 和原 request_id 查询，不要生成新 ID 重发');
  }
  if (response.status === 401) throw new Error('凭证已失效，请核对 DSH_HOME 或重新生成凭证');
  if (response.status === 404) throw new Error('当前运行中的 DSH Agent Relay 尚未支持豆包新建入口，请升级并重启 DSH');
  if (response.status !== 202) {
    let detail = '';
    try { detail = sanitize((await response.json())?.error, cfg.token) ?? ''; } catch { /* 忽略非 JSON */ }
    throw new Error(`创建豆包会话失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}；结果不明时先用 --status 查询原 request_id`);
  }
  let result;
  try { result = await response.json(); } catch { throw new Error('创建响应无法解析，请用原 request_id 查询状态'); }
  if (result?.accepted !== true || typeof result.message_id !== 'string'
    || !['sending', 'queued', 'sent', 'rejected', 'failed', 'unknown'].includes(result.status))
    throw new Error('响应未确认创建状态，请用原 request_id 查询');

  const resolvedMode = result.doubao_mode === 'cli' || effectiveMode === 'cli' ? 'cli' : 'web';
  const sid = typeof result.session_id === 'string' && doubaoSessionId.test(result.session_id) ? result.session_id : null;
  const title = typeof result.title === 'string' && result.title.trim() ? result.title.trim() : (input.title ?? null);
  const guidance = buildGuidance(sid, title, resolvedMode);
  return {
    ok: result.status === 'sent',
    accepted: true,
    duplicate: result.duplicate === true,
    agent: 'doubao',
    source,
    ...(sourceConflictWarning
      ? { source_warning: sourceConflictWarning }
      : !source && !input.omit_source
        ? { source_warning: '未取得来源会话 ID；本次未附来源，需回传时请补充已核实的来源信息' }
        : {}),
    message_id: result.message_id,
    status: result.status === 'sent' ? (resolvedMode === 'cli' ? 'completed' : 'running') : result.status,
    delivery_status: result.status,
    session_id: sid,
    title,
    deep_think: input.deep_think === true,
    ...(typeof result.external_ref === 'string' ? { external_ref: result.external_ref } : {}),
    ...(typeof result.error === 'string' ? { error: sanitize(result.error, cfg.token) } : {}),
    ...guidance,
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
      'model',
      'effort',
      'permission-mode',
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
      if (key === 'deep-think') { input.deep_think = true; continue; }
      if (key === 'attach-dsh-notify') { input.attach_dsh_notify = true; continue; }
      if (key === 'omit-source') { input.omit_source = true; continue; }
      if (key === 'stdin') { input.stdin = true; continue; }
      if (!allowed.has(key) || args[i + 1] === undefined) {
        throw new Error('参数无效：新建需 --request-id 和正文（--stdin、--content 或 --content-file），网页模式可选 --title / --deep-think，CLI 模式需 --cwd 并可选 --model / --effort / --permission-mode；查询用 --status --request-id');
      }
      input[key.replaceAll('-', '_')] = args[++i];
    }
    const contentSources = [input.content !== undefined, input.content_file !== undefined, input.stdin === true].filter(Boolean).length;
    if (contentSources > 1) throw new Error('--content、--content-file 与 --stdin 不能同时使用');
    if (input.status === true && contentSources > 0) throw new Error('状态查询仅接受 --status 与 --request-id');
    if (input.content_file !== undefined) {
      try { input.content = await readFile(input.content_file, 'utf8'); }
      catch { throw new Error('无法读取正文文件'); }
    } else if (input.stdin === true) {
      input.content = await readStdinText();
    }
    const result = await startDoubaoSession(input);
    console.log(JSON.stringify(result));
    if (['failed', 'rejected', 'unknown'].includes(result.status)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
