import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  DoubaoCliPermissionMode,
  DoubaoMode,
  DoubaoModeConfig,
  DoubaoModePatch,
} from "./mode-types.js";

export type {
  DoubaoCliPermissionMode,
  DoubaoMode,
  DoubaoModeConfig,
  DoubaoModePatch,
};

export interface DoubaoModeStore {
  readonly file: string | null;
  read(): DoubaoModeConfig;
  write(patch: DoubaoModePatch): DoubaoModeConfig;
  mode(): DoubaoMode;
}

export const DEFAULT_DOUBAO_MODE_CONFIG: Readonly<DoubaoModeConfig> = Object.freeze({
  mode: "web",
  cli_model: null,
  cli_permission_mode: "ask_always",
  updated_at: null,
});

const VALID_MODES = new Set<DoubaoMode>(["web", "cli"]);
const VALID_PERMISSIONS = new Set<DoubaoCliPermissionMode>([
  "ask_always",
  "ask_risky",
  "always_allow",
]);

export function parseDoubaoMode(value: unknown): DoubaoMode {
  if (typeof value === "string" && VALID_MODES.has(value as DoubaoMode)) {
    return value as DoubaoMode;
  }
  throw new TypeError("豆包模式必须为 web 或 cli");
}

export function parseDoubaoCliPermissionMode(value: unknown): DoubaoCliPermissionMode {
  if (
    typeof value === "string" &&
    VALID_PERMISSIONS.has(value as DoubaoCliPermissionMode)
  ) {
    return value as DoubaoCliPermissionMode;
  }
  throw new TypeError("豆包 CLI 权限策略必须为 ask_always、ask_risky 或 always_allow");
}

export function parseDoubaoCliModel(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("豆包 CLI 模型必须为字符串或空");
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return null;
  if (trimmed.length > 120 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new TypeError("豆包 CLI 模型名称格式无效");
  }
  return trimmed;
}

function normalizeStored(raw: unknown): DoubaoModeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DOUBAO_MODE_CONFIG };
  }
  const data = raw as Record<string, unknown>;
  const mode: DoubaoMode =
    data.mode === "cli" || data.mode === "web" ? data.mode : "web";
  const cli_permission_mode: DoubaoCliPermissionMode =
    typeof data.cli_permission_mode === "string" &&
    VALID_PERMISSIONS.has(data.cli_permission_mode as DoubaoCliPermissionMode)
      ? (data.cli_permission_mode as DoubaoCliPermissionMode)
      : "ask_always";
  let cli_model: string | null = null;
  if (typeof data.cli_model === "string") {
    const trimmed = data.cli_model.trim();
    if (trimmed && trimmed.toLowerCase() !== "auto" && trimmed.length <= 120 && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
      cli_model = trimmed;
    }
  }
  const updated_at =
    typeof data.updated_at === "number" && Number.isSafeInteger(data.updated_at) && data.updated_at >= 0
      ? data.updated_at
      : null;
  return { mode, cli_model, cli_permission_mode, updated_at };
}

/**
 * 持久化豆包双模式配置（默认 web，保证老用户零破坏向后兼容）。
 * 未写入前不主动创建文件或目录；切换模式不删除网页 Cookie 或 CLI 登录目录。
 */
export function createDoubaoModeStore(
  file?: string | null,
  options: { platform?: NodeJS.Platform; now?: () => number; initial?: Partial<DoubaoModeConfig> } = {},
): DoubaoModeStore {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  let memoryState: DoubaoModeConfig = normalizeStored(options.initial);

  function read(): DoubaoModeConfig {
    if (!file) return { ...memoryState };
    if (!existsSync(file)) return { ...DEFAULT_DOUBAO_MODE_CONFIG };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return normalizeStored(parsed);
    } catch {
      return { ...DEFAULT_DOUBAO_MODE_CONFIG };
    }
  }

  function write(patch: DoubaoModePatch): DoubaoModeConfig {
    const current = read();
    const next: DoubaoModeConfig = {
      mode: patch.mode !== undefined ? parseDoubaoMode(patch.mode) : current.mode,
      cli_model:
        patch.cli_model !== undefined
          ? parseDoubaoCliModel(patch.cli_model)
          : current.cli_model,
      cli_permission_mode:
        patch.cli_permission_mode !== undefined
          ? parseDoubaoCliPermissionMode(patch.cli_permission_mode)
          : current.cli_permission_mode,
      updated_at: now(),
    };
    if (!file) {
      memoryState = next;
      return { ...next };
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    if (platform !== "win32") chmodSync(temp, 0o600);
    renameSync(temp, file);
    return { ...next };
  }

  return {
    file: file ?? null,
    read,
    write,
    mode: () => read().mode,
  };
}
