// T9 独立 ngrok 辅助脚本：仅管理本脚本拉起的实例，严禁转发 37421，自动避开默认 4040 端口冲突。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const FORBIDDEN_LOCAL_PORT = Number(process.env.DSH_AGENT_RELAY_PORT ?? 37421);
const DEFAULT_REMOTE_PORT = Number(process.env.DSH_AGENT_RELAY_REMOTE_PORT ?? 37422);

function stateFilePath(env = process.env) {
  const root = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(resolve(root), 'agent-relay', 'remote-tunnel-ngrok.json');
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function checkPortListening(port, host = '127.0.0.1') {
  return new Promise((resolveDone) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolveDone(false);
    }, 1500);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolveDone(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolveDone(false);
    });
  });
}

function pickFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4041;
      srv.close(() => resolvePort(port));
    });
    srv.once('error', reject);
  });
}

function checkNgrokCli() {
  const res = spawnSync('ngrok', ['version'], { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) {
    return { installed: false, version: null, error: '未找到 ngrok CLI；macOS 可用 brew install ngrok，Windows 可用 winget install Ngrok.Ngrok' };
  }
  return { installed: true, version: (res.stdout || res.stderr || '').trim(), error: null };
}

function checkNgrokConfig() {
  const res = spawnSync('ngrok', ['config', 'check'], { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) {
    return { configured: false, detail: (res.stderr || res.stdout || '请先运行 ngrok config add-authtoken <TOKEN>').trim() };
  }
  return { configured: true, detail: (res.stdout || 'ok').trim() };
}

async function fetchPublicUrl(apiPort) {
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/tunnels`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const json = await res.json();
    const tunnel = Array.isArray(json?.tunnels)
      ? json.tunnels.find((t) => typeof t?.public_url === 'string' && t.public_url.startsWith('https://'))
      : null;
    return tunnel?.public_url ?? null;
  } catch {
    return null;
  }
}

export async function runHelper(command, opts = {}) {
  const port = Number(opts.port ?? DEFAULT_REMOTE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口号无效');
  }
  if (port === FORBIDDEN_LOCAL_PORT) {
    throw new Error(`安全拒绝：严禁将 ngrok 指向本机通知/通道端口 ${FORBIDDEN_LOCAL_PORT}，请指向海螺远程设备端口（默认 37422）`);
  }
  const file = stateFilePath();

  if (command === 'check') {
    const cli = checkNgrokCli();
    const cfg = cli.installed ? checkNgrokConfig() : { configured: false, detail: '需先安装 ngrok CLI' };
    const gateListening = await checkPortListening(port);
    return {
      status: cli.installed && cfg.configured && gateListening ? 'ready' : gateListening ? 'needs_ngrok_setup' : 'gate_closed',
      port,
      gate_listening: gateListening,
      ngrok_cli: cli,
      ngrok_config: cfg,
    };
  }

  if (command === 'status') {
    const state = readState(file);
    if (!state || !isPidAlive(state.pid)) {
      return { status: 'stopped', public_url: null, gate_listening: await checkPortListening(port) };
    }
    const publicUrl = await fetchPublicUrl(state.api_port);
    const gateListening = await checkPortListening(state.port ?? port);
    return {
      status: gateListening ? 'running' : 'gate_closed',
      pid: state.pid,
      port: state.port,
      api_port: state.api_port,
      public_url: publicUrl ?? state.public_url ?? null,
      gate_listening: gateListening,
    };
  }

  if (command === 'stop') {
    const state = readState(file);
    if (state && isPidAlive(state.pid)) {
      try {
        process.kill(state.pid, 'SIGTERM');
      } catch {
        /* 已退出 */
      }
    }
    if (existsSync(file)) rmSync(file, { force: true });
    return { status: 'stopped' };
  }

  if (command === 'start') {
    const cli = checkNgrokCli();
    if (!cli.installed) throw new Error(cli.error);
    const cfg = checkNgrokConfig();
    if (!cfg.configured) throw new Error(`ngrok 未配置 Authtoken：${cfg.detail}`);
    const gateListening = await checkPortListening(port);
    if (!gateListening) {
      throw new Error(`本机海螺远程访问总闸（127.0.0.1:${port}）尚未开启，请先在「设置 → 设备连接」中开启总闸`);
    }
    const existing = readState(file);
    if (existing && isPidAlive(existing.pid)) {
      const url = await fetchPublicUrl(existing.api_port);
      if (url) {
        return { status: 'running', reused: true, pid: existing.pid, port: existing.port, public_url: url };
      }
      try { process.kill(existing.pid, 'SIGTERM'); } catch { /* ignore */ }
    }
    const apiPort = await pickFreePort();
    const args = ['http', `http://127.0.0.1:${port}`, '--log=false'];
    if (typeof opts.domain === 'string' && opts.domain.trim()) {
      args.push(`--url=${opts.domain.trim()}`);
    }
    // 通过临时片段配置独立 web_addr，避免与用户自用的 127.0.0.1:4040 冲突
    const tmpCfg = join(dirname(file), `ngrok-web-${apiPort}.yml`);
    mkdirSync(dirname(tmpCfg), { recursive: true, mode: 0o700 });
    writeFileSync(tmpCfg, `version: "2"\nweb_addr: 127.0.0.1:${apiPort}\n`, { mode: 0o600 });
    const defaultCfg = join(homedir(), process.platform === 'darwin' ? 'Library/Application Support/ngrok/ngrok.yml' : '.config/ngrok/ngrok.yml');
    const configArgs = existsSync(defaultCfg) ? ['--config', defaultCfg, '--config', tmpCfg] : ['--config', tmpCfg];
    const child = spawn('ngrok', [...args, ...configArgs], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    let publicUrl = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (!isPidAlive(child.pid)) break;
      publicUrl = await fetchPublicUrl(apiPort);
      if (publicUrl) break;
    }
    if (!publicUrl) {
      try { if (child.pid) process.kill(child.pid, 'SIGTERM'); } catch { /* ignore */ }
      throw new Error('ngrok 启动超时或未能取得公网 HTTPS 地址，请检查 Authtoken 与网络连通性');
    }
    const record = { pid: child.pid, port, api_port: apiPort, public_url: publicUrl, started_at: Date.now() };
    writeState(file, record);
    return {
      status: 'running',
      reused: false,
      ...record,
      note: '请将 public_url 回填到主控端「设置 → 设备连接」进行测通和配对；不再使用时运行 helper.mjs stop 关闭隧道。',
    };
  }

  throw new Error('用法：node helper.mjs <check|start|status|stop> [--port 37422] [--domain <域名>]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--port' && rest[i + 1]) opts.port = Number(rest[++i]);
    else if (rest[i] === '--domain' && rest[i + 1]) opts.domain = rest[++i];
  }
  runHelper(cmd, opts)
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
