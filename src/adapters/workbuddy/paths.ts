import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export interface WorkBuddyPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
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
 * WorkBuddy 桌面端配置根目录（与 WorkBuddy 5.13.2 `getWorkbuddyConfigDir()` 一致：
 * 优先 `WORKBUDDY_CONFIG_DIR`，默认 `~/.workbuddy`）。
 */
export function resolveWorkBuddyConfigDir({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
}: WorkBuddyPathOptions = {}): string {
  const paths = selectPathModule(platform, homeDir);
  const custom = env.WORKBUDDY_CONFIG_DIR?.trim();
  if (custom) return expandHome(custom, homeDir, paths);
  return paths.join(homeDir, ".workbuddy");
}

/**
 * WorkBuddy 桌面端与本地助理会话（含 `~/WorkBuddy/Claw`）统一扫描的用户级技能目录。
 * 实机核实与源码一致：`<configDir>/skills`（默认 `~/.workbuddy/skills`），
 * 支持通过 `DSH_WORKBUDDY_SKILLS_DIR` 或 `WORKBUDDY_CONFIG_DIR` 覆写（便于隔离测试）。
 */
export function resolveWorkBuddySkillsDir({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
}: WorkBuddyPathOptions = {}): string {
  const paths = selectPathModule(platform, homeDir);
  const custom = env.DSH_WORKBUDDY_SKILLS_DIR?.trim();
  if (custom) return expandHome(custom, homeDir, paths);
  return paths.join(resolveWorkBuddyConfigDir({ env, homeDir, platform }), "skills");
}
