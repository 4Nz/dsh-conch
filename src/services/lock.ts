import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

export const RUNTIME_LOCK_CONFLICT_CODE = "runtime_lock_conflict";
export const RUNTIME_LOCK_CONFLICT_MESSAGE =
  "检测到另一个 DSH 实例正在运行，请先关闭后重试";

function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  if (typeof candidate.errcode === "number") {
    const primary = candidate.errcode & 0xff;
    if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return true;
  }
  const text = `${typeof candidate.errstr === "string" ? candidate.errstr : ""} ${typeof candidate.message === "string" ? candidate.message : ""}`;
  return /database(?: table)? is locked/i.test(text);
}

export class RuntimeLockConflictError extends Error {
  readonly code = RUNTIME_LOCK_CONFLICT_CODE;
  constructor(cause?: unknown) {
    super("Agent Relay 数据目录已有执行实例，不能进行启动恢复", { cause });
    this.name = "RuntimeLockConflictError";
  }
}

export function isRuntimeLockConflictError(
  error: unknown,
): error is RuntimeLockConflictError {
  return (
    error instanceof RuntimeLockConflictError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === RUNTIME_LOCK_CONFLICT_CODE)
  );
}

// 独立数据库只作进程生命周期锁，不向业务库长时间持有事务。
// OS 在异常退出时释放 SQLite 文件锁，重启无须猜测 PID 或删除陈旧锁。
export function acquireRuntimeLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, "runtime-lock.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
  } catch (error) {
    db.close();
    if (isSqliteLockError(error)) {
      throw new RuntimeLockConflictError(error);
    }
    throw error;
  }
  return () => {
    if (db.isOpen) db.close();
  };
}
