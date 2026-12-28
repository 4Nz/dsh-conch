import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  AdapterError,
  type IncrementalEvent,
  type MessageProgress,
  type SessionCursor,
  type TurnResult,
} from "../types.js";
import { HERMES_SESSION_ID_PATTERN } from "./paths.js";

const REPLY_LIMIT = 4000;
const EVENT_LIMIT = 8000;
const TITLE_LIMIT = 120;
const SOURCE_SUFFIX_MARKER = "\n\n[接力来源]\n";
const ENCRYPTED_PREFIX = /^(?:enc:v\d+:|aes256gcm:|hermes-enc:)/i;
const HIDDEN_SOURCES = new Set(["subagent", "tool"]);
const LOCAL_POLICY_PREFIX = "gateway.local_policy.v1:";

export interface HermesLaunchRequest {
  accept_hooks?: boolean;
  pass_session_id?: boolean;
  [key: string]: unknown;
}

export interface HermesSessionRow {
  id: string;
  source: string;
  title: string | null;
  cwd: string | null;
  startedAt: number | null;
  lastActivityAt: number | null;
  endedAt: number | null;
  endReason: string | null;
  messageCount: number;
  archived: boolean;
  hidden: boolean;
  expiryFinalized: boolean;
  parentSessionId: string | null;
}

export interface HermesMessageRow {
  id: number;
  sessionId: string;
  role: string;
  content: string;
  finishReason: string | null;
  hasToolCalls: boolean;
  timestamp: number;
  active: boolean;
  compressedSummary: boolean;
}

export interface HermesTranscript {
  session: HermesSessionRow;
  launchRequest: HermesLaunchRequest | null;
  messages: HermesMessageRow[];
  events: IncrementalEvent[];
  maxMessageId: number;
  cursor: SessionCursor | null;
  lastActivityAt: number | null;
  lastReply: string | null;
  encrypted: boolean;
}

function toMs(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > TITLE_LIMIT
    ? `${cleaned.slice(0, TITLE_LIMIT - 1)}…`
    : cleaned;
}

function trimText(text: string, limit: number): { text: string; truncated: boolean } {
  const normalized = text.trim();
  if (normalized.length <= limit) return { text: normalized, truncated: false };
  return { text: `${normalized.slice(0, limit)}…`, truncated: true };
}

function normalizePrompt(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function stripSourceSuffix(value: string): string {
  const index = value.indexOf(SOURCE_SUFFIX_MARKER);
  return index >= 0 ? value.slice(0, index).trim() : value.trim();
}

export function parseHermesCursorId(
  cursor: SessionCursor | null | undefined,
): number | null {
  if (!cursor?.uuid) return null;
  const match = cursor.uuid.match(/^hermes:(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

function openReadOnlyDb(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
    } catch {
      /* 部分只读模式或环境不支持 busy_timeout 时忽略。 */
    }
    return db;
  } catch (error) {
    db?.close();
    const detail = error instanceof Error ? error.message : String(error);
    throw new AdapterError("unavailable", `无法读取 Hermes 状态库：${detail}`);
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as { name?: string }[];
  return new Set(
    rows
      .map((row) => (typeof row.name === "string" ? row.name : ""))
      .filter(Boolean),
  );
}

function ensureCoreSchema(db: DatabaseSync): {
  sessionCols: Set<string>;
  messageCols: Set<string>;
} {
  const sessionCols = tableColumns(db, "sessions");
  const messageCols = tableColumns(db, "messages");
  if (!sessionCols.has("id") || !sessionCols.has("started_at")) {
    throw new AdapterError(
      "schema_incompatible",
      "检测到本机 Hermes sessions 表结构不兼容，请升级插件后重试",
    );
  }
  if (
    !messageCols.has("id") ||
    !messageCols.has("session_id") ||
    !messageCols.has("role") ||
    !messageCols.has("content")
  ) {
    throw new AdapterError(
      "schema_incompatible",
      "检测到本机 Hermes messages 表结构不兼容，请升级插件后重试",
    );
  }
  return { sessionCols, messageCols };
}

function selectColumn(cols: Set<string>, name: string, fallback = "NULL"): string {
  return cols.has(name) ? name : `${fallback} AS ${name}`;
}

function mapSessionRow(row: Record<string, unknown>): HermesSessionRow | null {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id || !HERMES_SESSION_ID_PATTERN.test(id)) return null;
  const startedAt = toMs(row.started_at);
  const endedAt = toMs(row.ended_at);
  const lastActivityAt = toMs(row.last_activity_at) ?? endedAt ?? startedAt;
  const title = cleanTitle(row.title) ?? cleanTitle(row.display_name);
  const cwd =
    typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null;
  return {
    id,
    source: typeof row.source === "string" && row.source.trim() ? row.source.trim() : "cli",
    title,
    cwd,
    startedAt,
    lastActivityAt,
    endedAt,
    endReason:
      typeof row.end_reason === "string" && row.end_reason.trim()
        ? row.end_reason.trim()
        : null,
    messageCount: Number(row.message_count ?? 0) || 0,
    archived: Number(row.archived ?? 0) === 1,
    hidden: Number(row.hidden ?? 0) === 1,
    expiryFinalized: Number(row.expiry_finalized ?? 0) === 1,
    parentSessionId:
      typeof row.parent_session_id === "string" && row.parent_session_id.trim()
        ? row.parent_session_id.trim()
        : null,
  };
}

function buildSessionSelect(cols: Set<string>): string {
  return [
    "id",
    selectColumn(cols, "source", "'cli'"),
    selectColumn(cols, "title"),
    selectColumn(cols, "display_name"),
    selectColumn(cols, "cwd"),
    "started_at",
    selectColumn(cols, "last_activity_at"),
    selectColumn(cols, "ended_at"),
    selectColumn(cols, "end_reason"),
    selectColumn(cols, "message_count", "0"),
    selectColumn(cols, "archived", "0"),
    selectColumn(cols, "hidden", "0"),
    selectColumn(cols, "expiry_finalized", "0"),
    selectColumn(cols, "parent_session_id"),
  ].join(", ");
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table) as { ok?: number } | undefined;
  return row?.ok === 1;
}

function parsePolicyLaunchRequest(rawValue: unknown): HermesLaunchRequest | null {
  if (typeof rawValue !== "string" || !rawValue.trim()) return null;
  try {
    const parsed = JSON.parse(rawValue) as {
      policy?: { request_json?: unknown };
    };
    const rawRequest = parsed?.policy?.request_json;
    if (typeof rawRequest === "string" && rawRequest.trim()) {
      const request = JSON.parse(rawRequest) as unknown;
      if (request && typeof request === "object" && !Array.isArray(request)) {
        return request as HermesLaunchRequest;
      }
    } else if (
      rawRequest &&
      typeof rawRequest === "object" &&
      !Array.isArray(rawRequest)
    ) {
      return rawRequest as HermesLaunchRequest;
    }
  } catch {
    /* 忽略格式异常的冻结策略记录，交由调用方回退无参续接。 */
  }
  return null;
}

function readFrozenLaunchRequest(
  db: DatabaseSync,
  sessionCols: Set<string>,
  sessionId: string,
  parentSessionId: string | null,
): HermesLaunchRequest | null {
  if (!hasTable(db, "state_meta")) return null;
  const metaCols = tableColumns(db, "state_meta");
  if (!metaCols.has("key") || !metaCols.has("value")) return null;
  const policyStmt = db.prepare(
    "SELECT value FROM state_meta WHERE key = ? LIMIT 1",
  );
  const parentStmt = sessionCols.has("parent_session_id")
    ? db.prepare("SELECT parent_session_id FROM sessions WHERE id = ? LIMIT 1")
    : null;

  const visited = new Set<string>();
  let currentId: string | null = sessionId;
  let nextParent: string | null = parentSessionId;
  for (let depth = 0; depth < 16 && currentId; depth += 1) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const row = policyStmt.get(`${LOCAL_POLICY_PREFIX}${currentId}`) as
      | { value?: unknown }
      | undefined;
    if (row?.value !== undefined) {
      return parsePolicyLaunchRequest(row.value);
    }
    if (!nextParent && parentStmt && depth > 0) {
      const parentRow = parentStmt.get(currentId) as
        | { parent_session_id?: unknown }
        | undefined;
      nextParent =
        typeof parentRow?.parent_session_id === "string" &&
        parentRow.parent_session_id.trim()
          ? parentRow.parent_session_id.trim()
          : null;
    }
    currentId = nextParent;
    nextParent = null;
  }
  return null;
}

function buildMessageSelect(cols: Set<string>): string {
  return [
    "id",
    "session_id",
    "role",
    "content",
    selectColumn(cols, "finish_reason"),
    selectColumn(cols, "tool_calls"),
    selectColumn(cols, "timestamp", "0"),
    selectColumn(cols, "active", "1"),
    selectColumn(cols, "_compressed_summary", "0"),
  ].join(", ");
}

export function listHermesSessions(
  dbPath: string,
  limit = 50,
): HermesSessionRow[] {
  if (!existsSync(dbPath)) return [];
  const db = openReadOnlyDb(dbPath);
  try {
    const { sessionCols } = ensureCoreSchema(db);
    const selectSql = buildSessionSelect(sessionCols);
    const orderExpr = sessionCols.has("last_activity_at")
      ? "COALESCE(last_activity_at, ended_at, started_at) DESC"
      : sessionCols.has("ended_at")
        ? "COALESCE(ended_at, started_at) DESC"
        : "started_at DESC";
    const rows = db
      .prepare(`SELECT ${selectSql} FROM sessions ORDER BY ${orderExpr} LIMIT ?`)
      .all(Math.max(limit * 3, 150)) as Record<string, unknown>[];

    const fallbackTitleStmt = db.prepare(
      `SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND content IS NOT NULL AND length(trim(content)) > 0 ORDER BY id ASC LIMIT 1`,
    );

    const results: HermesSessionRow[] = [];
    for (const raw of rows) {
      const session = mapSessionRow(raw);
      if (!session) continue;
      if (session.archived || session.hidden) continue;
      if (HIDDEN_SOURCES.has(session.source)) continue;
      if (session.messageCount <= 0 && !session.title) continue;
      if (!session.title) {
        const firstUser = fallbackTitleStmt.get(session.id) as
          | { content?: unknown }
          | undefined;
        if (
          typeof firstUser?.content === "string" &&
          !ENCRYPTED_PREFIX.test(firstUser.content.trim())
        ) {
          session.title = cleanTitle(stripSourceSuffix(firstUser.content));
        }
      }
      results.push(session);
      if (results.length >= limit) break;
    }
    return results;
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(detail)) {
      throw new AdapterError(
        "schema_incompatible",
        `检测到本机 Hermes 会话库表结构已变更，请升级插件后重试（${detail}）`,
      );
    }
    throw new AdapterError("unavailable", `无法读取 Hermes 会话列表：${detail}`);
  } finally {
    db.close();
  }
}

export function readHermesTranscript(
  dbPath: string,
  sessionId: string,
): HermesTranscript | null {
  if (!existsSync(dbPath)) return null;
  const db = openReadOnlyDb(dbPath);
  try {
    const { sessionCols, messageCols } = ensureCoreSchema(db);
    const sessionRaw = db
      .prepare(`SELECT ${buildSessionSelect(sessionCols)} FROM sessions WHERE id = ? LIMIT 1`)
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!sessionRaw) return null;
    const session = mapSessionRow(sessionRaw);
    if (!session) return null;
    const launchRequest = readFrozenLaunchRequest(
      db,
      sessionCols,
      session.id,
      session.parentSessionId,
    );

    const rawMessages = db
      .prepare(
        `SELECT ${buildMessageSelect(messageCols)} FROM messages WHERE session_id = ? ORDER BY id ASC`,
      )
      .all(sessionId) as Record<string, unknown>[];

    const messages: HermesMessageRow[] = [];
    const events: IncrementalEvent[] = [];
    let encrypted = false;
    let maxMessageId = 0;
    let lastTimestamp = session.lastActivityAt;
    let lastReply: string | null = null;

    for (const raw of rawMessages) {
      const id = Number(raw.id);
      if (!Number.isSafeInteger(id)) continue;
      if (id > maxMessageId) maxMessageId = id;
      const role = typeof raw.role === "string" ? raw.role : "";
      if (!role || role === "session_meta") continue;
      const compressedSummary = Number(raw._compressed_summary ?? 0) === 1;
      if (compressedSummary) continue;
      const content = typeof raw.content === "string" ? raw.content.trim() : "";
      if (content && ENCRYPTED_PREFIX.test(content)) {
        encrypted = true;
      }
      const hasToolCalls =
        typeof raw.tool_calls === "string" &&
        raw.tool_calls.trim().length > 0 &&
        raw.tool_calls.trim() !== "[]" &&
        raw.tool_calls.trim() !== "null";
      const finishReason =
        typeof raw.finish_reason === "string" && raw.finish_reason.trim()
          ? raw.finish_reason.trim()
          : null;
      const timestamp = toMs(raw.timestamp) ?? session.lastActivityAt ?? Date.now();
      if (lastTimestamp === null || timestamp > lastTimestamp) {
        lastTimestamp = timestamp;
      }
      const active = Number(raw.active ?? 1) !== 0;

      const msg: HermesMessageRow = {
        id,
        sessionId,
        role,
        content,
        finishReason,
        hasToolCalls,
        timestamp,
        active,
        compressedSummary,
      };
      messages.push(msg);

      if (!session.title && role === "user" && content && !ENCRYPTED_PREFIX.test(content)) {
        session.title = cleanTitle(stripSourceSuffix(content));
      }

      if (role === "user" && content) {
        const clipped = trimText(content, EVENT_LIMIT).text;
        events.push({
          id: `hermes:${id}`,
          kind: "user",
          text: clipped,
          cursor: { uuid: `hermes:${id}`, timestamp },
        });
      } else if (role === "assistant" && content) {
        const isFinalAssistant =
          finishReason === "stop" || (!hasToolCalls && finishReason !== "tool_calls");
        if (isFinalAssistant) {
          lastReply = trimText(content, REPLY_LIMIT).text;
        }
        const clipped = trimText(content, EVENT_LIMIT).text;
        events.push({
          id: `hermes:${id}`,
          kind: "assistant",
          text: clipped,
          cursor: {
            uuid: `hermes:${id}`,
            timestamp,
            ...(finishReason ? { turn_status: finishReason } : {}),
          },
        });
      }
    }

    const cursor: SessionCursor | null =
      maxMessageId > 0
        ? {
            uuid: `hermes:${maxMessageId}`,
            timestamp: lastTimestamp ?? Date.now(),
          }
        : null;

    return {
      session,
      launchRequest,
      messages,
      events,
      maxMessageId,
      cursor,
      lastActivityAt: lastTimestamp,
      lastReply,
      encrypted,
    };
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(detail)) {
      throw new AdapterError(
        "schema_incompatible",
        `检测到本机 Hermes 会话库表结构已变更，请升级插件后重试（${detail}）`,
      );
    }
    throw new AdapterError("unavailable", `无法读取 Hermes 会话记录：${detail}`);
  } finally {
    db.close();
  }
}

export function hermesFinishedTurn(
  transcript: HermesTranscript,
  baseline?: SessionCursor | null,
): { result: TurnResult; external_ref: string } | null {
  const baseId = parseHermesCursorId(baseline) ?? 0;
  let completed: { result: TurnResult; external_ref: string } | null = null;
  for (const msg of transcript.messages) {
    if (msg.id <= baseId) continue;
    if (msg.role !== "assistant") continue;
    const isFinal =
      msg.finishReason === "stop" ||
      (!msg.hasToolCalls && msg.finishReason !== "tool_calls" && msg.content.length > 0);
    if (isFinal) {
      completed = { result: "completed", external_ref: `hermes:${msg.id}` };
    } else if (
      msg.finishReason === "error" ||
      msg.finishReason === "incomplete"
    ) {
      completed = { result: "failed", external_ref: `hermes:${msg.id}` };
    }
  }
  return completed;
}

export function hermesFindPrompt(
  transcript: HermesTranscript,
  baselineId: number,
  content: string,
): string | null {
  const full = normalizePrompt(content);
  const body = normalizePrompt(stripSourceSuffix(content));
  for (const msg of transcript.messages) {
    if (msg.id <= baselineId || msg.role !== "user") continue;
    const candidate = normalizePrompt(msg.content);
    if (!candidate) continue;
    if (candidate === full || (body && normalizePrompt(stripSourceSuffix(candidate)) === body)) {
      return `hermes:${msg.id}`;
    }
  }
  return null;
}

export function hermesMessageProgress(
  transcript: HermesTranscript | null,
  message: {
    message_id: string;
    content: string;
    external_ref: string | null;
    created_at: number;
  },
): MessageProgress {
  if (!transcript) {
    return {
      status: "unknown",
      turn_id: null,
      reply: null,
      truncated: false,
      note: "未找到对应 Hermes 会话记录",
    };
  }
  if (transcript.encrypted) {
    return {
      status: "unknown",
      turn_id: null,
      reply: null,
      truncated: false,
      note: "Hermes 会话内容已加密，无法只读解析进度",
    };
  }

  const exactMatch = message.external_ref?.match(/^hermes:(\d+)$/);
  const afterMatch = message.external_ref?.match(/^hermes-after:(-?\d+)$/);

  let promptIndex = -1;
  if (exactMatch) {
    const targetId = Number(exactMatch[1]);
    promptIndex = transcript.messages.findIndex(
      (msg) => msg.id === targetId && msg.role === "user",
    );
  }
  if (promptIndex < 0) {
    const afterId = afterMatch ? Number(afterMatch[1]) : 0;
    const full = normalizePrompt(message.content);
    const body = normalizePrompt(stripSourceSuffix(message.content));
    for (let i = 0; i < transcript.messages.length; i++) {
      const msg = transcript.messages[i]!;
      if (msg.role !== "user") continue;
      if (afterMatch && msg.id <= afterId) continue;
      if (!afterMatch && msg.timestamp + 60_000 < message.created_at) continue;
      const candidate = normalizePrompt(msg.content);
      if (candidate === full || (body && normalizePrompt(stripSourceSuffix(candidate)) === body)) {
        promptIndex = i;
        break;
      }
    }
  }

  if (promptIndex < 0) {
    return {
      status: "not_observed",
      turn_id: null,
      reply: null,
      truncated: false,
      note: "尚未在 Hermes 会话记录中观察到该消息",
    };
  }

  const promptMsg = transcript.messages[promptIndex]!;
  let finalReply: HermesMessageRow | null = null;
  let failedMsg: HermesMessageRow | null = null;
  let sawAnyAssistant = false;

  for (let i = promptIndex + 1; i < transcript.messages.length; i++) {
    const msg = transcript.messages[i]!;
    if (msg.role === "user") break;
    if (msg.role !== "assistant") continue;
    sawAnyAssistant = true;
    const isFinal =
      msg.finishReason === "stop" ||
      (!msg.hasToolCalls && msg.finishReason !== "tool_calls" && msg.content.length > 0);
    if (isFinal) {
      finalReply = msg;
    } else if (msg.finishReason === "error" || msg.finishReason === "incomplete") {
      failedMsg = msg;
    }
  }

  if (finalReply) {
    const clipped = trimText(finalReply.content, REPLY_LIMIT);
    return {
      status: "completed",
      turn_id: `hermes:${finalReply.id}`,
      reply: clipped.text,
      truncated: clipped.truncated,
      note: "已在 Hermes 会话记录中关联到原消息对应回复",
    };
  }

  if (failedMsg) {
    const clipped = failedMsg.content
      ? trimText(failedMsg.content, REPLY_LIMIT)
      : { text: null, truncated: false };
    return {
      status: "failed",
      turn_id: `hermes:${failedMsg.id}`,
      reply: clipped.text,
      truncated: clipped.truncated,
      note: `Hermes 回复未正常完成（${failedMsg.finishReason ?? "failed"}）`,
    };
  }

  return {
    status: "observed",
    turn_id: `hermes:${promptMsg.id}`,
    reply: null,
    truncated: false,
    note: sawAnyAssistant
      ? "Hermes 已收到消息并正在处理工具调用，尚未产生最终回复"
      : "Hermes 已写入原消息，尚未观察到最终回复",
  };
}
