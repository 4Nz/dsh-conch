import { closeSync, openSync, readSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface NodeRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  versions?: Partial<NodeJS.ProcessVersions>;
  existsFile?: (path: string) => boolean;
  isDesktopWrapper?: (path: string) => boolean;
}

function defaultExistsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// DSH 桌面版的 runtime/bin/node(.cmd) 依赖宿主传入 DSH_DESKTOP_NODE_EXECUTABLE，
// 不能写入外部 Agent（Claude MCP / Antigravity Sidecar）的独立启动配置。
function defaultIsDesktopWrapper(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > 4096) return false;
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(Math.min(stat.size, 512));
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytes).toString("utf8");
    return head.includes("DSH_DESKTOP_NODE_EXECUTABLE") || head.includes("ELECTRON_RUN_AS_NODE");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 忽略关闭错误 */ }
    }
  }
}

export function isElectronRuntime({
  versions = process.versions,
  env = process.env,
}: Pick<NodeRuntimeOptions, "versions" | "env"> = {}): boolean {
  return Boolean(versions?.electron) || env?.ELECTRON_RUN_AS_NODE === "1";
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// 解析独立的 Node 可执行文件：
// - 普通 Node / dsh web 宿主直接返回 execPath，保持既有行为；
// - DSH 桌面版（Electron ELECTRON_RUN_AS_NODE=1）下优先定位桌面版随包独立 Node
//   （DSH_PRIMARY_RUNTIME/dependencies/node/...），其次查找 PATH 中非 wrapper 的真实 node。
export function resolveNodeExecutable({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  versions = process.versions,
  existsFile = defaultExistsFile,
  isDesktopWrapper = defaultIsDesktopWrapper,
}: NodeRuntimeOptions = {}): string {
  if (!isElectronRuntime({ versions, env })) return execPath;

  const paths = platform === "win32" ? win32 : posix;
  const primaryRuntime = env.DSH_PRIMARY_RUNTIME?.trim();
  const wrapperPaths = new Set<string>();
  const bundledCandidates: string[] = [];

  if (primaryRuntime) {
    const runtimeRoot = paths.dirname(primaryRuntime);
    wrapperPaths.add(paths.join(runtimeRoot, "bin", "node"));
    wrapperPaths.add(paths.join(runtimeRoot, "bin", "node.cmd"));
    if (platform === "win32") {
      bundledCandidates.push(
        paths.join(primaryRuntime, "dependencies", "node", "node.exe"),
        paths.join(primaryRuntime, "dependencies", "node", "bin", "node.exe"),
      );
    } else {
      bundledCandidates.push(
        paths.join(primaryRuntime, "dependencies", "node", "bin", "node"),
        paths.join(primaryRuntime, "dependencies", "node", "node"),
      );
    }
  }

  // 兜底：从 Electron 可执行文件相对位置推断桌面版 primary-runtime 内置 Node。
  if (execPath) {
    const execDir = paths.dirname(execPath);
    if (platform === "darwin") {
      const resourcesDir = paths.resolve(execDir, "..", "Resources");
      wrapperPaths.add(paths.join(resourcesDir, "runtime", "bin", "node"));
      bundledCandidates.push(
        paths.join(resourcesDir, "runtime", "primary-runtime", "dependencies", "node", "bin", "node"),
      );
    } else if (platform === "win32") {
      const resourcesDir = paths.join(execDir, "resources");
      wrapperPaths.add(paths.join(resourcesDir, "runtime", "bin", "node.cmd"));
      wrapperPaths.add(paths.join(resourcesDir, "runtime", "bin", "node"));
      bundledCandidates.push(
        paths.join(resourcesDir, "runtime", "primary-runtime", "dependencies", "node", "node.exe"),
        paths.join(resourcesDir, "runtime", "primary-runtime", "dependencies", "node", "bin", "node.exe"),
      );
    } else {
      const resourcesDir = paths.join(execDir, "resources");
      wrapperPaths.add(paths.join(resourcesDir, "runtime", "bin", "node"));
      bundledCandidates.push(
        paths.join(resourcesDir, "runtime", "primary-runtime", "dependencies", "node", "bin", "node"),
      );
    }
  }

  for (const candidate of bundledCandidates) {
    if (existsFile(candidate)) return candidate;
  }

  const isKnownWrapper = (candidate: string) => {
    for (const wrapper of wrapperPaths) {
      if (samePath(candidate, wrapper, platform)) return true;
    }
    return isDesktopWrapper(candidate);
  };

  const pathEntry = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["node.exe"] : ["node"];
  for (const rawDir of pathEntry.split(separator).filter(Boolean)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    for (const name of names) {
      const candidate = paths.join(dir, name);
      if (samePath(candidate, execPath, platform)) continue;
      if (!existsFile(candidate)) continue;
      if (isKnownWrapper(candidate)) continue;
      return candidate;
    }
  }

  if (platform !== "win32") {
    for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
      if (samePath(candidate, execPath, platform)) continue;
      if (existsFile(candidate) && !isKnownWrapper(candidate)) return candidate;
    }
  }

  return execPath;
}

export function needsElectronRunAsNode(
  command: string,
  {
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    versions = process.versions,
  }: Pick<NodeRuntimeOptions, "env" | "platform" | "execPath" | "versions"> = {},
): boolean {
  return isElectronRuntime({ versions, env }) && samePath(command, execPath, platform);
}

// 隔离 DSH 桌面版 Electron 宿主的 ELECTRON_RUN_AS_NODE 环境变量：
// 当拉起外部 CLI / 独立 Node / 浏览器时剥离该标记，避免子进程拉起桌面应用时误入 Node 模式。
export function buildChildEnv(
  command: string,
  {
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    versions = process.versions,
  }: Pick<NodeRuntimeOptions, "env" | "platform" | "execPath" | "versions"> = {},
): NodeJS.ProcessEnv | undefined {
  const hasDesktopMarkers =
    env.ELECTRON_RUN_AS_NODE !== undefined || env.DSH_DESKTOP_NODE_EXECUTABLE !== undefined;
  if (!hasDesktopMarkers) return undefined;
  if (needsElectronRunAsNode(command, { env, platform, execPath, versions })) {
    return { ...env, ELECTRON_RUN_AS_NODE: "1" };
  }
  const cleaned = { ...env };
  delete cleaned.ELECTRON_RUN_AS_NODE;
  delete cleaned.DSH_DESKTOP_NODE_EXECUTABLE;
  return cleaned;
}
