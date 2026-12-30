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

const MAX_STORED_TURNS = 200;

export type WorkBuddyTurnStatus =
  | "running"
  | "observed"
  | "completed"
  | "failed"
  | "unknown";

export interface WorkBuddyTurnRecord {
  message_id: string;
  remote_message_id: string | null;
  mode?: "remote-channel" | "openapi";
  chat_id?: string | null;
  status: WorkBuddyTurnStatus;
  reply: string | null;
  thinking: string | null;
  reply_message_id: string | null;
  permission_request: boolean;
  note: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkBuddyTurnStore {
  get(messageId: string): WorkBuddyTurnRecord | null;
  findByRemoteId(remoteMessageId: string): WorkBuddyTurnRecord | null;
  latest(): WorkBuddyTurnRecord | null;
  upsert(record: WorkBuddyTurnRecord): WorkBuddyTurnRecord;
  list(limit?: number): WorkBuddyTurnRecord[];
}

interface PersistedTurnsFile {
  format: 1;
  turns: WorkBuddyTurnRecord[];
}

export function createWorkBuddyTurnStore(
  file: string | null,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): WorkBuddyTurnStore {
  const memory = new Map<string, WorkBuddyTurnRecord>();

  function loadFromDisk(): void {
    if (!file || !existsSync(file)) return;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedTurnsFile>;
      if (parsed?.format !== 1 || !Array.isArray(parsed.turns)) return;
      for (const item of parsed.turns) {
        if (!item || typeof item !== "object" || typeof item.message_id !== "string") continue;
        memory.set(item.message_id, {
          message_id: item.message_id,
          remote_message_id:
            typeof item.remote_message_id === "string" ? item.remote_message_id : null,
          ...(item.mode === "remote-channel" || item.mode === "openapi"
            ? { mode: item.mode }
            : {}),
          ...(typeof item.chat_id === "string" ? { chat_id: item.chat_id } : {}),
          status: ["running", "observed", "completed", "failed", "unknown"].includes(item.status)
            ? item.status
            : "unknown",
          reply: typeof item.reply === "string" ? item.reply : null,
          thinking: typeof item.thinking === "string" ? item.thinking : null,
          reply_message_id:
            typeof item.reply_message_id === "string" ? item.reply_message_id : null,
          permission_request: item.permission_request === true,
          note: typeof item.note === "string" ? item.note : null,
          created_at:
            typeof item.created_at === "number" && Number.isFinite(item.created_at)
              ? item.created_at
              : Date.now(),
          updated_at:
            typeof item.updated_at === "number" && Number.isFinite(item.updated_at)
              ? item.updated_at
              : Date.now(),
        });
      }
    } catch {
      /* 损坏的历史轮次文件不阻塞运行，仅作为本地缓存对账 */
    }
  }

  function trimAndSort(): WorkBuddyTurnRecord[] {
    const sorted = [...memory.values()].sort(
      (a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at,
    );
    if (sorted.length > MAX_STORED_TURNS) {
      for (const dropped of sorted.slice(MAX_STORED_TURNS)) {
        memory.delete(dropped.message_id);
      }
    }
    return sorted.slice(0, MAX_STORED_TURNS);
  }

  function persist(turns: WorkBuddyTurnRecord[]): void {
    if (!file) return;
    const dir = dirname(file);
    let temporary: string | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (platform !== "win32") chmodSync(dir, 0o700);
      temporary = join(dir, `.turns-${randomUUID()}.tmp`);
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(
          descriptor,
          JSON.stringify({ format: 1, turns } satisfies PersistedTurnsFile, null, 2) + "\n",
          "utf8",
        );
      } finally {
        closeSync(descriptor);
      }
      if (platform !== "win32") chmodSync(temporary, 0o600);
      renameSync(temporary, file);
      if (platform !== "win32") chmodSync(file, 0o600);
    } catch {
      /* 本地缓存写入失败不中断已发出的远端请求 */
    } finally {
      if (temporary) rmSync(temporary, { force: true });
    }
  }

  loadFromDisk();

  return {
    get(messageId) {
      return memory.get(messageId) ?? null;
    },
    findByRemoteId(remoteMessageId) {
      for (const record of memory.values()) {
        if (record.remote_message_id === remoteMessageId) return record;
      }
      return null;
    },
    latest() {
      const sorted = trimAndSort();
      return sorted[0] ?? null;
    },
    upsert(record) {
      memory.set(record.message_id, record);
      const sorted = trimAndSort();
      persist(sorted);
      return record;
    },
    list(limit = 50) {
      return trimAndSort().slice(0, Math.max(1, limit));
    },
  };
}
