import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { resolveNodeExecutable } from "../../services/node-runtime.js";

export const DOUBAO_CLI_INSTALL_CMD = "npm i -g @bytedance/doubao-cli --foreground-scripts";
export const DOUBAO_CLI_LOGIN_CMD = "doubao login";
export const DOUBAO_CLI_LOGIN_PNG_CMD = "doubao login --qr=png";

export interface DoubaoCliPathOptions {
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
  if (!homeDir || /^[a-zA-Z]:[\\/]/.test(homeDir) || homeDir.startsWith("\\\\")) {
    return win32;
  }
  return posix;
}

function expandHome(
  raw: string,
  homeDir: string,
  paths: typeof posix | typeof win32,
): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return paths.join(homeDir, raw.slice(2));
  }
  return paths.resolve(raw);
}

/**
 * 豆包 CLI 默认用户本地技能目录（`doubao skill list --json` 实测默认扫描 `~/.agents/skills`）。
 */
export function resolveDoubaoSkillsDir({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
}: DoubaoCliPathOptions = {}): string {
  const paths = selectPathModule(platform, homeDir);
  const custom = env.DSH_DOUBAO_SKILLS_DIR?.trim() || env.DOUBAO_SKILLS_DIR?.trim();
  if (custom) return expandHome(custom, homeDir, paths);
  return paths.join(homeDir, ".agents", "skills");
}

export function resolveDoubaoCliCommand({
  cliPath,
  cliArgs = [],
  env = process.env,
  platform = process.platform,
  nodePath,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
}: DoubaoCliPathOptions = {}): { command: string; args: string[]; found: boolean } {
  const resolvedNode =
    nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const paths = selectPathModule(platform, homeDir);

  const wrap = (command: string, found: boolean) => {
    // Node 在 Windows 上不能直接 spawn npm 生成的 .cmd。
    if (platform === "win32" && /\.cmd$/i.test(command)) {
      const entry = paths.join(paths.dirname(command), "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs");
      if (existsFile(entry)) return { command: resolvedNode, args: [entry, ...cliArgs], found: true };
    }
    if (/\.[cm]?js$/i.test(command)) {
      return { command: resolvedNode, args: [command, ...cliArgs], found };
    }
    return { command, args: cliArgs, found };
  };

  const specified = cliPath ?? env.DSH_DOUBAO_BIN?.trim();
  if (specified) return wrap(specified, existsFile(specified));

  const pathEntry =
    Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const names =
    platform === "win32" ? ["doubao.exe", "doubao.cmd", "doubao"] : ["doubao"];

  for (const rawDir of pathEntry.split(separator).filter(Boolean)) {
    const dir = rawDir.replace(/^"(.*)"$/, "$1");
    for (const name of names) {
      const candidate = paths.join(dir, name);
      if (existsFile(candidate)) return wrap(candidate, true);
    }
  }

  const prefix = env.npm_config_prefix?.trim() || env.NPM_CONFIG_PREFIX?.trim();
  if (prefix && paths.isAbsolute(prefix)) {
    const command = platform === "win32" ? paths.join(prefix, "doubao.cmd") : paths.join(prefix, "bin", "doubao");
    if (existsFile(command)) return wrap(command, true);
  }

  const fallbacks =
    platform === "win32"
      ? [
          ...(env.APPDATA ? [win32.join(env.APPDATA, "npm", "doubao.cmd")] : []),
          ...(env.LOCALAPPDATA
            ? [win32.join(env.LOCALAPPDATA, "Programs", "doubao", "doubao.exe")]
            : []),
          win32.join(homeDir, "AppData", "Roaming", "npm", "doubao.cmd"),
        ]
      : [
          "/opt/homebrew/bin/doubao",
          "/usr/local/bin/doubao",
          posix.join(homeDir, ".local", "bin", "doubao"),
          posix.join(homeDir, ".npm-global", "bin", "doubao"),
        ];

  for (const candidate of fallbacks) {
    if (existsFile(candidate)) return wrap(candidate, true);
  }

  return wrap(platform === "win32" ? "doubao.cmd" : "doubao", false);
}
