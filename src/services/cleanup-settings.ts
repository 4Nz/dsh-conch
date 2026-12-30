import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const CLEANUP_RETENTION_OPTIONS = [7, 14, 30, 60, 90] as const;
export type CleanupRetentionDays = (typeof CLEANUP_RETENTION_OPTIONS)[number];

export interface CleanupSettings {
  format: 1;
  auto_cleanup: boolean;
  relay_retention_days: CleanupRetentionDays;
  subscription_retention_days: CleanupRetentionDays;
}

export interface CleanupSettingsSnapshot extends CleanupSettings {
  file: string;
}

export interface CleanupSettingsStore {
  readonly file: string;
  ensure(): { created: boolean; file: string };
  read(): CleanupSettingsSnapshot;
  save(raw: unknown): CleanupSettingsSnapshot;
}

export interface CleanupSettingsStoreOptions {
  onWarn?: (message: string, error?: unknown) => void;
}

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = {
  format: 1,
  auto_cleanup: true,
  relay_retention_days: 30,
  subscription_retention_days: 7,
};

export const FAIL_CLOSED_CLEANUP_SETTINGS: CleanupSettings = {
  ...DEFAULT_CLEANUP_SETTINGS,
  auto_cleanup: false,
};

function isRetentionDays(value: unknown): value is CleanupRetentionDays {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    (CLEANUP_RETENTION_OPTIONS as readonly number[]).includes(value)
  );
}

function parseSettingsStrict(raw: unknown): CleanupSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("清理设置根节点必须是对象");
  }
  const value = raw as Record<string, unknown>;
  if (
    value.auto_cleanup !== undefined &&
    typeof value.auto_cleanup !== "boolean"
  ) {
    throw new TypeError("auto_cleanup 字段无效");
  }
  if (
    value.relay_retention_days !== undefined &&
    !isRetentionDays(value.relay_retention_days)
  ) {
    throw new TypeError("relay_retention_days 字段无效");
  }
  if (
    value.subscription_retention_days !== undefined &&
    !isRetentionDays(value.subscription_retention_days)
  ) {
    throw new TypeError("subscription_retention_days 字段无效");
  }
  return {
    format: 1,
    auto_cleanup:
      typeof value.auto_cleanup === "boolean"
        ? value.auto_cleanup
        : DEFAULT_CLEANUP_SETTINGS.auto_cleanup,
    relay_retention_days: isRetentionDays(value.relay_retention_days)
      ? value.relay_retention_days
      : DEFAULT_CLEANUP_SETTINGS.relay_retention_days,
    subscription_retention_days: isRetentionDays(value.subscription_retention_days)
      ? value.subscription_retention_days
      : DEFAULT_CLEANUP_SETTINGS.subscription_retention_days,
  };
}

function assertSettings(raw: unknown): asserts raw is Partial<CleanupSettings> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("清理设置必须是对象");
  }
  const value = raw as Record<string, unknown>;
  if (value.auto_cleanup !== undefined && typeof value.auto_cleanup !== "boolean") {
    throw new TypeError("auto_cleanup 必须是布尔值");
  }
  for (const key of ["relay_retention_days", "subscription_retention_days"] as const) {
    if (value[key] !== undefined && !isRetentionDays(value[key])) {
      throw new TypeError(
        `${key} 必须是 ${CLEANUP_RETENTION_OPTIONS.join("、")} 天之一`,
      );
    }
  }
}

export function createCleanupSettingsStore(
  file: string,
  options?: CleanupSettingsStoreOptions,
): CleanupSettingsStore {
  function writeAtomically(settings: CleanupSettings): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function load(): CleanupSettings {
    let rawText: string;
    try {
      rawText = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { ...DEFAULT_CLEANUP_SETTINGS };
      }
      options?.onWarn?.(
        `cleanup-settings read failed (fail-closed auto_cleanup=false): ${file}`,
        error,
      );
      return { ...FAIL_CLOSED_CLEANUP_SETTINGS };
    }
    try {
      return parseSettingsStrict(JSON.parse(rawText));
    } catch (error) {
      options?.onWarn?.(
        `cleanup-settings invalid or corrupted (fail-closed auto_cleanup=false): ${file}`,
        error,
      );
      return { ...FAIL_CLOSED_CLEANUP_SETTINGS };
    }
  }

  return {
    file,
    ensure() {
      if (!existsSync(file)) {
        writeAtomically(DEFAULT_CLEANUP_SETTINGS);
        return { created: true, file };
      }
      load();
      return { created: false, file };
    },
    read() {
      return { ...load(), file };
    },
    save(raw) {
      assertSettings(raw);
      const settings: CleanupSettings = {
        ...load(),
        ...raw,
        format: 1,
      };
      if (!isRetentionDays(settings.relay_retention_days)) {
        throw new TypeError("relay_retention_days 配置无效");
      }
      if (!isRetentionDays(settings.subscription_retention_days)) {
        throw new TypeError("subscription_retention_days 配置无效");
      }
      writeAtomically(settings);
      return { ...settings, file };
    },
  };
}
