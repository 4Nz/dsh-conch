import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { resolveNodeExecutable } from "../../services/node-runtime.js";

// Grok 会话 ID 默认为 UUIDv7（如 01a2b857-7daa-7c32-a8e5-0de94310fd28），
// 同时 -s <id> 亦允许字母/数字/连字符/下划线命名会话 ID。
export const GROK_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

export interface GrokPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  cliPath?: string;
  cliArgs?: string[];
  existsFile?: (path: string) => boolean;
}

function defaultExistsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function selectPathModule(
  platform: NodeJS.Platform,
  homeDir?: string,
): typeof posix | typeof win32 {
  if (platform !== "win32") return posix;
  if (process.platform === "win32") return win32;
  if (!homeDir || /^[a-zA-Z]:[\\/]/.test(homeDir) || homeDir.startsWith("\\\\"))
    return win32;
  return posix;
}

function expandHome(
  raw: string,
  homeDir: string,
  paths: typeof posix | typeof win32,
): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\"))
    return paths.join(homeDir, raw.slice(2));
  return paths.resolve(raw);
}

export function resolveGrokHome({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
}: GrokPathOptions = {}): string {
  const paths = selectPathModule(platform, homeDir);
  const custom = env.GROK_HOME?.trim();
  if (custom) return expandHome(custom, homeDir, paths);
  return paths.join(homeDir, ".grok");
}

export function resolveGrokAuthPath(options: GrokPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveGrokHome(options), "auth.json");
}

export function resolveGrokActiveSessionsPath(
  options: GrokPathOptions = {},
): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveGrokHome(options), "active_sessions.json");
}

export function resolveGrokSessionsDir(options: GrokPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveGrokHome(options), "sessions");
}

export function resolveGrokSearchDbPath(options: GrokPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveGrokSessionsDir(options), "session_search.sqlite");
}

export function resolveGrokSkillsDir(options: GrokPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveGrokHome(options), "skills");
}

// Grok 按 URL 编码后的工作目录组织会话目录：~/.grok/sessions/<urlencoded-cwd>/<session-id>/
export function encodeGrokCwdDir(cwd: string): string {
  return encodeURIComponent(cwd);
}

export function decodeGrokCwdDir(encoded: string): string | null {
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.trim() ? decoded : null;
  } catch {
    return null;
  }
}

export function resolveGrokSessionDir(
  sessionsDir: string,
  cwd: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = selectPathModule(platform, sessionsDir);
  return paths.join(sessionsDir, encodeGrokCwdDir(cwd), sessionId);
}

export function resolveGrokCommand({
  cliPath,
  cliArgs = [],
  env = process.env,
  platform = process.platform,
  nodePath,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
}: GrokPathOptions = {}): { command: string; args: string[]; found: boolean } {
  const resolvedNode =
    nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const paths = selectPathModule(platform, homeDir);
  const wrap = (command: string, found: boolean) => {
    if (/\.[cm]?js$/i.test(command)) {
      return { command: resolvedNode, args: [command, ...cliArgs], found };
    }
    if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
      const siblingExe = paths.join(paths.dirname(command), "grok.exe");
      if (existsFile(siblingExe)) {
        return { command: siblingExe, args: cliArgs, found: true };
      }
      return { command, args: cliArgs, found: false };
    }
    return { command, args: cliArgs, found };
  };

  const specified = cliPath ?? env.DSH_GROK_BIN?.trim();
  if (specified) return wrap(specified, existsFile(specified));

  const pathEntry =
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ??
    "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["grok.exe"] : ["grok"];
  for (const rawDir of pathEntry.split(separator).filter(Boolean)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    for (const name of names) {
      const candidate = paths.join(dir, name);
      if (existsFile(candidate)) return wrap(candidate, true);
    }
  }

  const grokHome = resolveGrokHome({ env, homeDir, platform, existsFile });
  const fallbacks =
    platform === "win32"
      ? [
          paths.join(grokHome, "bin", "grok.exe"),
          paths.join(homeDir, ".grok", "bin", "grok.exe"),
          ...(env.LOCALAPPDATA
            ? [win32.join(env.LOCALAPPDATA, "grok", "bin", "grok.exe")]
            : []),
          win32.join(homeDir, "AppData", "Local", "grok", "bin", "grok.exe"),
        ]
      : [
          posix.join(grokHome, "bin", "grok"),
          posix.join(homeDir, ".local", "bin", "grok"),
          posix.join(homeDir, ".grok", "bin", "grok"),
          "/opt/homebrew/bin/grok",
          "/usr/local/bin/grok",
        ];

  for (const candidate of fallbacks) {
    if (existsFile(candidate)) return wrap(candidate, true);
  }
  return wrap(platform === "win32" ? "grok.exe" : "grok", false);
}
