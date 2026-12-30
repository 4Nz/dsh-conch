import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export interface ProgressState {
  checked_at: number | null;
  next_check_at: number | null;
  changed_at: number | null;
  unchanged_since: number;
  failures: number;
  unknowns: number;
  unchanged: number;
  fingerprint: string | null;
  status: "observed" | "completed" | "failed" | "unknown" | "not_observed" | null;
  reply: string | null;
  note: string | null;
  stopped: string | null;
}
export type ProgressStates = Record<string, ProgressState>;
const filename = "relay-progress.json";
export function readProgressStates(dataDir: string): ProgressStates {
  try {
    const value = JSON.parse(readFileSync(join(dataDir, filename), "utf8"));
    if (value.version !== 1 || !value.entries || typeof value.entries !== "object") throw new Error("接力进度状态文件格式无效");
    for (const entry of Object.values(value.entries)) {
      const s = entry as ProgressState;
      if (!s || typeof s !== "object" || !Number.isFinite(s.unchanged_since) ||
          ![s.checked_at, s.next_check_at, s.changed_at].every(time => time === null || Number.isFinite(time)) ||
          ![s.failures, s.unknowns, s.unchanged].every(count => Number.isSafeInteger(count) && count >= 0) ||
          ![s.fingerprint, s.reply, s.note, s.stopped].every(text => text === null || typeof text === "string") ||
          !["observed", "completed", "failed", "unknown", "not_observed", null].includes(s.status)) {
        throw new Error("接力进度状态记录格式无效");
      }
    }
    return Object.assign(Object.create(null), value.entries) as ProgressStates;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null) as ProgressStates;
    // 损坏时停止调度，避免丢失已保存的退避和人工核对状态。
    throw error;
  }
}
export function writeProgressStates(dataDir: string, entries: ProgressStates) {
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, filename);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}
