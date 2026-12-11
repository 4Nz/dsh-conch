import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { resolveNodeExecutable } from "../../services/node-runtime.js";

// Hermes 会话 ID 兼容时间戳-hex（如 20261029_105216_080a60）、cron_... 与 ACP UUID。
export const HERMES_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

export interface HermesPathOptions {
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

function defaultExistsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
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

export function resolveHermesHome({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsFile = defaultExistsFile,
}: HermesPathOptions = {}): string {
  const paths = selectPathModule(platform, homeDir);
  const custom = env.HERMES_HOME?.trim();
  if (custom) return expandHome(custom, homeDir, paths);
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA?.trim() || paths.join(homeDir, "AppData", "Local");
    const primary = paths.join(localAppData, "hermes");
    const legacy = paths.join(homeDir, ".hermes");
    if (existsFile(paths.join(primary, "state.db"))) return primary;
    if (existsFile(paths.join(legacy, "state.db"))) return legacy;
    if (defaultExistsDir(primary)) return primary;
    if (defaultExistsDir(legacy)) return legacy;
    return primary;
  }
  return paths.join(homeDir, ".hermes");
}

export function resolveHermesDbPath(options: HermesPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveHermesHome(options), "state.db");
}

export function resolveHermesSkillsDir(options: HermesPathOptions = {}): string {
  const paths = selectPathModule(
    options.platform ?? process.platform,
    options.homeDir,
  );
  return paths.join(resolveHermesHome(options), "skills");
}

export function resolveHermesCommand({
  cliPath,
  cliArgs = [],
  env = process.env,
  platform = process.platform,
  nodePath,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
}: HermesPathOptions = {}): { command: string; args: string[]; found: boolean } {
  const resolvedNode =
    nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const paths = selectPathModule(platform, homeDir);
  const wrap = (command: string, found: boolean) => {
    if (/\.[cm]?js$/i.test(command)) {
      return { command: resolvedNode, args: [command, ...cliArgs], found };
    }
    if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
      const siblingExe = paths.join(paths.dirname(command), "hermes.exe");
      if (existsFile(siblingExe)) {
        return { command: siblingExe, args: cliArgs, found: true };
      }
      return { command, args: cliArgs, found: false };
    }
    return { command, args: cliArgs, found };
  };

  const specified = cliPath ?? env.DSH_HERMES_BIN?.trim();
  if (specified) return wrap(specified, existsFile(specified));

  const pathEntry =
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ??
    "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["hermes.exe"] : ["hermes"];
  for (const rawDir of pathEntry.split(separator).filter(Boolean)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    for (const name of names) {
      const candidate = paths.join(dir, name);
      if (existsFile(candidate)) return wrap(candidate, true);
    }
  }

  const hermesHome = resolveHermesHome({ env, homeDir, platform, existsFile });
  const fallbacks =
    platform === "win32"
      ? [
          paths.join(hermesHome, "bin", "hermes.exe"),
          paths.join(hermesHome, "hermes-agent", "venv", "Scripts", "hermes.exe"),
          ...(env.LOCALAPPDATA
            ? [win32.join(env.LOCALAPPDATA, "hermes", "bin", "hermes.exe")]
            : []),
          win32.join(homeDir, "AppData", "Local", "hermes", "bin", "hermes.exe"),
        ]
      : [
          posix.join(homeDir, ".local", "bin", "hermes"),
          posix.join(hermesHome, "bin", "hermes"),
          posix.join(hermesHome, "hermes-agent", "venv", "bin", "hermes"),
          "/opt/homebrew/bin/hermes",
          "/usr/local/bin/hermes",
        ];

  for (const candidate of fallbacks) {
    if (existsFile(candidate)) return wrap(candidate, true);
  }
  return wrap(platform === "win32" ? "hermes.exe" : "hermes", false);
}
