import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { WorkBuddyMode } from "./types.js";

export interface WorkBuddyModeConfig {
  mode: WorkBuddyMode;
  updated_at: number | null;
}

export interface WorkBuddyModeStore {
  readonly file: string | null;
  mode(): WorkBuddyMode;
  read(): WorkBuddyModeConfig;
  write(mode: WorkBuddyMode): WorkBuddyModeConfig;
}

export const DEFAULT_WORKBUDDY_MODE: WorkBuddyMode = "remote-channel";

export function parseWorkBuddyMode(value: unknown): WorkBuddyMode {
  if (value === "remote-channel" || value === "openapi") return value;
  throw new TypeError("WorkBuddy 接入模式必须为 remote-channel 或 openapi");
}

export function createWorkBuddyModeStore(
  file: string | null,
  {
    now = Date.now,
    platform = process.platform,
  }: { now?: () => number; platform?: NodeJS.Platform } = {},
): WorkBuddyModeStore {
  let memory: WorkBuddyModeConfig = {
    mode: DEFAULT_WORKBUDDY_MODE,
    updated_at: null,
  };

  function read(): WorkBuddyModeConfig {
    if (!file) return { ...memory };
    try {
      if (!existsSync(file)) return { ...memory };
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return { ...memory };
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        mode?: unknown;
        updated_at?: unknown;
      };
      const mode: WorkBuddyMode =
        parsed?.mode === "openapi" || parsed?.mode === "remote-channel"
          ? parsed.mode
          : DEFAULT_WORKBUDDY_MODE;
      const updatedAt =
        typeof parsed?.updated_at === "number" && Number.isFinite(parsed.updated_at)
          ? parsed.updated_at
          : null;
      memory = { mode, updated_at: updatedAt };
      return { ...memory };
    } catch {
      return { ...memory };
    }
  }

  function write(mode: WorkBuddyMode): WorkBuddyModeConfig {
    const validated = parseWorkBuddyMode(mode);
    const next: WorkBuddyModeConfig = {
      mode: validated,
      updated_at: now(),
    };
    memory = next;
    if (!file) return { ...next };
    const dir = dirname(file);
    let temporary: string | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (platform !== "win32") chmodSync(dir, 0o700);
      temporary = join(dir, `.mode-${randomUUID()}.tmp`);
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(
          descriptor,
          JSON.stringify({ format: 1, ...next }, null, 2) + "\n",
          "utf8",
        );
      } finally {
        closeSync(descriptor);
      }
      if (platform !== "win32") chmodSync(temporary, 0o600);
      renameSync(temporary, file);
      if (platform !== "win32") chmodSync(file, 0o600);
    } catch {
      throw new Error("WorkBuddy 模式配置保存失败");
    } finally {
      if (temporary) rmSync(temporary, { force: true });
    }
    return { ...next };
  }

  return {
    file,
    mode: () => read().mode,
    read,
    write,
  };
}
