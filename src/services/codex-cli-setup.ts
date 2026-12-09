import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
  isNpmCodexPsShim,
  resolveCodexNpmShimPaths,
} from "../adapters/codex/cli.js";
import { buildChildEnv, resolveNodeExecutable } from "./node-runtime.js";
import type { SetupItem } from "./setup.js";

export interface CodexInstaller {
  readonly available: boolean;
  install(): Promise<{ ok: boolean; prefix?: string | null; message: string }>;
}

export interface CodexPsShimItem extends SetupItem {
  ps1Path?: string;
  cmdPath?: string;
}

export type Ps1ProbeResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
} | null;

export type Ps1Probe = (ps1Path: string) => Promise<Ps1ProbeResult>;

function defaultExistsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function splitPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const sep = platform === "win32" ? ";" : ":";
  return pathValue.split(sep).filter(Boolean).map((d) => d.replace(/^"(.*)"$/, "$1"));
}

export function resolveNpmInvocation({
  env = process.env,
  platform = process.platform,
  nodePath,
  existsFile = defaultExistsFile,
  includeStandardFallbacks = false,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  existsFile?: (path: string) => boolean;
  includeStandardFallbacks?: boolean;
} = {}): { command: string; prefixArgs: string[] } | null {
  const resolvedNode = nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const paths = platform === "win32" ? win32 : posix;

  const dirs = [...splitPathDirs(env, platform)];
  if (includeStandardFallbacks) {
    if (platform === "win32") {
      if (env.ProgramFiles?.trim()) dirs.push(win32.join(env.ProgramFiles.trim(), "nodejs"));
      dirs.push("C:\\Program Files\\nodejs");
    } else {
      dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
    }
  }

  // 优先查找用户 PATH（及标准系统目录）中的 npm，避免 DSH 桌面版内置 Node 存在自带 npm 时安装到宿主私有目录。
  for (const dir of [...new Set(dirs)]) {
    if (platform === "win32") {
      const npmCmd = win32.join(dir, "npm.cmd");
      if (!existsFile(npmCmd)) continue;
      const cliJs = win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
      if (!existsFile(cliJs)) continue;
      const siblingNode = win32.join(dir, "node.exe");
      return {
        command: existsFile(siblingNode) ? siblingNode : resolvedNode,
        prefixArgs: [cliJs],
      };
    }
    const npmBin = posix.join(dir, "npm");
    if (!existsFile(npmBin)) continue;
    const cliJs = posix.join(paths.dirname(npmBin), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    if (existsFile(cliJs)) {
      const siblingNode = posix.join(dir, "node");
      return {
        command: existsFile(siblingNode) ? siblingNode : resolvedNode,
        prefixArgs: [cliJs],
      };
    }
    return { command: npmBin, prefixArgs: [] };
  }

  const nodeNpmCli =
    platform === "win32"
      ? win32.join(win32.dirname(resolvedNode), "node_modules", "npm", "bin", "npm-cli.js")
      : posix.join(posix.dirname(resolvedNode), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (existsFile(nodeNpmCli)) {
    return { command: resolvedNode, prefixArgs: [nodeNpmCli] };
  }
  return null;
}

function execCommand(
  command: string,
  args: string[],
  {
    env = process.env,
    platform = process.platform,
    timeoutMs = 180_000,
    windowsHide = true,
  }: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    windowsHide?: boolean;
  } = {},
): Promise<Ps1ProbeResult> {
  return new Promise((resolve) => {
    const baseEnv = buildChildEnv(command, { env, platform }) ?? { ...env };
    if (platform !== "win32" && command.includes("/")) {
      const binDir = posix.dirname(command);
      const currentPath = baseEnv.PATH ?? "";
      const parts = currentPath.split(":").filter(Boolean);
      if (!parts.includes(binDir)) baseEnv.PATH = [binDir, ...parts].join(":");
    }
    const child = spawn(command, args, {
      env: baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (value: Ps1ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 256 * 1024) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish({ code, stdout, stderr, timedOut }));
  });
}

export function createNpmCodexInstaller({
  env = process.env,
  platform = process.platform,
  nodePath,
  existsFile = defaultExistsFile,
  includeStandardFallbacks = false,
  log = () => {},
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  existsFile?: (path: string) => boolean;
  includeStandardFallbacks?: boolean;
  log?: (text: string) => void;
} = {}): CodexInstaller {
  const resolveCurrent = () =>
    resolveNpmInvocation({
      env,
      platform,
      nodePath,
      existsFile,
      includeStandardFallbacks,
    });
  return {
    get available() {
      return Boolean(resolveCurrent());
    },
    async install() {
      const invocation = resolveCurrent();
      if (!invocation) {
        return {
          ok: false,
          message: "未找到可用的 npm，请先安装 Node.js/npm 后手动执行 npm install -g @openai/codex",
        };
      }
      const installArgs = [...invocation.prefixArgs, "install", "-g", "@openai/codex"];
      const res = await execCommand(invocation.command, installArgs, {
        env,
        platform,
        timeoutMs: 180_000,
      });
      if (!res) {
        log("npm install -g @openai/codex → 无法执行 npm 命令");
        return {
          ok: false,
          message: "无法启动 npm 安装 Codex CLI，请手动执行 npm install -g @openai/codex",
        };
      }
      const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-1200);
      log(`npm install -g @openai/codex → 退出码 ${res.code}${res.timedOut ? "（超时）" : ""}\n${tail}`);
      if (res.timedOut || res.code !== 0) {
        const hint = res.timedOut
          ? "安装超时，请检查网络或 npm 镜像源后重试，或手动执行 npm install -g @openai/codex"
          : `自动安装 Codex CLI 失败（退出码 ${res.code ?? "未知"}），请手动执行 npm install -g @openai/codex`;
        return { ok: false, message: hint };
      }
      const prefixRes = await execCommand(invocation.command, [...invocation.prefixArgs, "prefix", "-g"], {
        env,
        platform,
        timeoutMs: 10_000,
      });
      const prefix = prefixRes?.code === 0 ? prefixRes.stdout.trim() || null : null;
      return { ok: true, prefix, message: "已安装 @openai/codex" };
    },
  };
}

export function isPowerShellPolicyBlocked(output: string): boolean {
  return /PSSecurityException|UnauthorizedAccess|about_Execution_Policies|running scripts is disabled|禁止运行脚本|无法加载文件/i.test(
    output,
  );
}

export function defaultProbePowerShellPs1(
  ps1Path: string,
  { env = process.env, platform = process.platform, existsFile = defaultExistsFile }: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    existsFile?: (path: string) => boolean;
  } = {},
): Promise<Ps1ProbeResult> {
  const systemRoot = env.SystemRoot?.trim() || "C:\\Windows";
  const psFull = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psExe = existsFile(psFull) ? psFull : "powershell.exe";
  const escaped = ps1Path.replaceAll("'", "''");
  return execCommand(psExe, ["-NoProfile", "-NonInteractive", "-Command", `& '${escaped}' --version`], {
    env,
    platform,
    timeoutMs: 8_000,
  });
}

export async function checkWindowsCodexPsShim({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  npmPrefix,
  existsFile = defaultExistsFile,
  readFile = defaultReadFile,
  probePs1,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  npmPrefix?: string | null;
  existsFile?: (path: string) => boolean;
  readFile?: (path: string) => string | null;
  probePs1?: Ps1Probe;
} = {}): Promise<CodexPsShimItem | null> {
  if (platform !== "win32") return null;
  const loc = resolveCodexNpmShimPaths({ env, platform, homeDir, npmPrefix, existsFile });
  if (!loc?.cmdPath) return null;
  if (!loc.ps1Path) {
    return {
      key: "codex_ps_shim",
      status: "ok",
      cmdPath: loc.cmdPath,
      message: `PowerShell 将直接解析到 ${loc.cmdPath}（无 .ps1 拦截风险）`,
    };
  }
  const runProbe = probePs1 ?? ((file: string) => defaultProbePowerShellPs1(file, { env, platform, existsFile }));
  const probe = await runProbe(loc.ps1Path);
  if (!probe || probe.timedOut) return null;
  if (probe.code === 0) {
    return {
      key: "codex_ps_shim",
      status: "ok",
      ps1Path: loc.ps1Path,
      cmdPath: loc.cmdPath,
      message: "Windows PowerShell 可正常执行 codex.ps1",
    };
  }
  const combined = `${probe.stdout}\n${probe.stderr}`;
  if (!isPowerShellPolicyBlocked(combined)) return null;
  const content = readFile(loc.ps1Path);
  if (content !== null && isNpmCodexPsShim(content)) {
    return {
      key: "codex_ps_shim",
      status: "outdated",
      ps1Path: loc.ps1Path,
      cmdPath: loc.cmdPath,
      message: `Windows PowerShell 执行策略拦截了 ${loc.ps1Path}（PSSecurityException），需备份移除 .ps1 使其解析到 ${loc.cmdPath}`,
    };
  }
  return {
    key: "codex_ps_shim",
    status: "conflict",
    ps1Path: loc.ps1Path,
    cmdPath: loc.cmdPath,
    message: `${loc.ps1Path} 被 Windows PowerShell 执行策略拦截，但非标准 npm shim，未自动移除；请在终端显式运行 codex.cmd`,
  };
}

export function fixWindowsCodexPsShim({
  ps1Path,
  cmdPath,
  now = Date.now,
}: {
  ps1Path: string;
  cmdPath: string;
  now?: () => number;
}): CodexPsShimItem {
  if (!existsSync(cmdPath) || !existsSync(ps1Path)) {
    return {
      key: "codex_ps_shim",
      status: existsSync(cmdPath) && !existsSync(ps1Path) ? "ok" : "conflict",
      action: "none",
      message: existsSync(cmdPath)
        ? `PowerShell 将直接解析到 ${cmdPath}`
        : `未找到同目录 ${cmdPath}，无法安全移除 ${ps1Path}`,
    };
  }
  const content = readFileSync(ps1Path, "utf8");
  if (!isNpmCodexPsShim(content)) {
    return {
      key: "codex_ps_shim",
      status: "conflict",
      action: "none",
      message: `${ps1Path} 非标准 npm shim，未自动移除；请在终端显式运行 codex.cmd`,
    };
  }
  const backup = `${ps1Path}.agent-relay-${now()}.bak`;
  try {
    renameSync(ps1Path, backup);
  } catch {
    return {
      key: "codex_ps_shim",
      status: "conflict",
      action: "none",
      message: `无法备份移除 ${ps1Path}（权限不足或文件被占用），请手动移除或在终端显式运行 codex.cmd`,
    };
  }
  return {
    key: "codex_ps_shim",
    status: "ok",
    action: "updated",
    backup,
    cmdPath,
    message: `已备份移除被 PowerShell 拦截的 codex.ps1，终端将直接解析到 ${cmdPath}`,
  };
}
