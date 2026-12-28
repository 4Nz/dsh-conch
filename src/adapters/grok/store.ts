import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AdapterError,
  type IncrementalEvent,
  type MessageProgress,
  type SessionCursor,
  type TurnResult,
} from "../types.js";
import {
  decodeGrokCwdDir,
  GROK_SESSION_ID_PATTERN,
  resolveGrokSessionDir,
} from "./paths.js";

const REPLY_LIMIT = 4000;
const EVENT_LIMIT = 8000;
const TITLE_LIMIT = 120;
const SOURCE_SUFFIX_MARKER = "\n\n[接力来源]\n";

export interface GrokActiveSession {
  sessionId: string;
  pid: number;
  cwd: string | null;
  openedAt: number | null;
}

export interface GrokSessionRow {
  id: string;
  title: string | null;
  cwd: string | null;
  sessionDir: string | null;
  createdAt: number | null;
  lastActivityAt: number | null;
  messageCount: number;
  archived: boolean;
  modelId: string | null;
}

export interface GrokMessageRow {
  seq: number;
  role: "user" | "assistant" | "reasoning" | "tool_result";
  content: string;
  hasToolCalls: boolean;
  stopReason: string | null;
  timestamp: number;
}

export interface GrokTranscript {
  session: GrokSessionRow;
  messages: GrokMessageRow[];
  events: IncrementalEvent[];
  maxSeq: number;
  cursor: SessionCursor | null;
  lastActivityAt: number | null;
  lastReply: string | null;
}

export interface GrokStorePaths {
  sessionsDir: string;
  searchDbPath: string;
  activeSessionsPath: string;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // EPERM 说明进程仍存在但属其他权限域，按活跃保守处理。
    return code === "EPERM";
  }
}

function toMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return null;
}

function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > TITLE_LIMIT
    ? `${cleaned.slice(0, TITLE_LIMIT - 1)}…`
    : cleaned;
}

function trimText(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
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

function unwrapGrokUserPrompt(raw: string): string {
  const trimmed = raw.trim();
  // Grok 在 chat_history.jsonl 中常用 <user_query>...</user_query> 包裹真实用户输入，前后可能附带 <image_files> / <system-reminder>。
  const match = trimmed.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (match && typeof match[1] === "string") {
    return match[1].trim();
  }
  return trimmed;
}

export function parseGrokCursorSeq(
  cursor: SessionCursor | null | undefined,
): number | null {
  if (!cursor?.uuid) return null;
  const match = cursor.uuid.match(/^grok:(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

export function readGrokActiveSessions(
  activeSessionsPath: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): Map<string, GrokActiveSession> {
  const active = new Map<string, GrokActiveSession>();
  if (!existsSync(activeSessionsPath)) return active;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(activeSessionsPath, "utf8"));
  } catch {
    return active;
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).sessions)
      ? ((parsed as Record<string, unknown>).sessions as unknown[])
      : [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const sessionId =
      typeof obj.session_id === "string"
        ? obj.session_id.trim()
        : typeof obj.sessionId === "string"
          ? obj.sessionId.trim()
          : "";
    const pid = typeof obj.pid === "number" ? obj.pid : Number(obj.pid);
    if (!sessionId || !GROK_SESSION_ID_PATTERN.test(sessionId)) continue;
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (!isPidAlive(pid)) continue;
    active.set(sessionId, {
      sessionId,
      pid,
      cwd:
        typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : null,
      openedAt: toMs(obj.opened_at ?? obj.openedAt),
    });
  }
  return active;
}

export function findActiveGrokSession(
  activeSessionsPath: string,
  sessionId: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): GrokActiveSession | null {
  return (
    readGrokActiveSessions(activeSessionsPath, isPidAlive).get(sessionId) ?? null
  );
}

function openReadOnlyDb(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
    } catch {
      /* 部分只读模式不支持 busy_timeout 时忽略。 */
    }
    return db;
  } catch (error) {
    db?.close();
    const detail = error instanceof Error ? error.message : String(error);
    throw new AdapterError("unavailable", `无法读取 Grok 会话索引库：${detail}`);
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

interface SearchDbRow {
  sessionId: string;
  cwd: string | null;
  updatedAt: number | null;
  title: string | null;
}

function querySearchDb(dbPath: string, limit: number): SearchDbRow[] {
  if (!existsSync(dbPath)) return [];
  const db = openReadOnlyDb(dbPath);
  try {
    const cols = tableColumns(db, "session_docs");
    if (cols.size === 0) {
      // 允许刚初始化尚未建表或非空库以外的空 sqlite，但若已有其他表而缺少 session_docs 则视为不兼容。
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name?: string }[];
      if (tables.length === 0) return [];
      throw new AdapterError(
        "schema_incompatible",
        "检测到本机 Grok session_search.sqlite 缺少 session_docs 表，请升级插件后重试",
      );
    }
    if (!cols.has("session_id") || !cols.has("updated_at")) {
      throw new AdapterError(
        "schema_incompatible",
        "检测到本机 Grok session_docs 表结构不兼容，请升级插件后重试",
      );
    }
    const selectCols = [
      "session_id",
      cols.has("cwd") ? "cwd" : "NULL AS cwd",
      "updated_at",
      cols.has("title") ? "title" : "NULL AS title",
    ].join(", ");
    const rows = db
      .prepare(
        `SELECT ${selectCols} FROM session_docs ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(Math.max(limit * 3, 200)) as Record<string, unknown>[];
    const results: SearchDbRow[] = [];
    for (const row of rows) {
      const id =
        typeof row.session_id === "string" ? row.session_id.trim() : "";
      if (!id || !GROK_SESSION_ID_PATTERN.test(id)) continue;
      results.push({
        sessionId: id,
        cwd:
          typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null,
        updatedAt: toMs(row.updated_at),
        title: cleanTitle(row.title),
      });
    }
    return results;
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(detail)) {
      throw new AdapterError(
        "schema_incompatible",
        `检测到本机 Grok 会话索引库表结构已变更，请升级插件后重试（${detail}）`,
      );
    }
    throw new AdapterError("unavailable", `无法读取 Grok 会话索引：${detail}`);
  } finally {
    db.close();
  }
}

function querySearchDbById(dbPath: string, sessionId: string): SearchDbRow | null {
  if (!existsSync(dbPath)) return null;
  const db = openReadOnlyDb(dbPath);
  try {
    const cols = tableColumns(db, "session_docs");
    if (cols.size === 0) return null;
    if (!cols.has("session_id") || !cols.has("updated_at")) {
      throw new AdapterError(
        "schema_incompatible",
        "检测到本机 Grok session_docs 表结构不兼容，请升级插件后重试",
      );
    }
    const selectCols = [
      "session_id",
      cols.has("cwd") ? "cwd" : "NULL AS cwd",
      "updated_at",
      cols.has("title") ? "title" : "NULL AS title",
    ].join(", ");
    const row = db
      .prepare(`SELECT ${selectCols} FROM session_docs WHERE session_id = ? LIMIT 1`)
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      sessionId,
      cwd:
        typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null,
      updatedAt: toMs(row.updated_at),
      title: cleanTitle(row.title),
    };
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(detail)) {
      throw new AdapterError(
        "schema_incompatible",
        `检测到本机 Grok 会话索引库表结构已变更，请升级插件后重试（${detail}）`,
      );
    }
    throw new AdapterError("unavailable", `无法读取 Grok 会话索引：${detail}`);
  } finally {
    db.close();
  }
}

interface GrokSummaryData {
  id: string;
  title: string | null;
  cwd: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  messageCount: number;
  archived: boolean;
  modelId: string | null;
}

function readSummaryFile(
  sessionDir: string,
  fallbackId: string,
  fallbackCwd: string | null,
): GrokSummaryData | null {
  const summaryPath = join(sessionDir, "summary.json");
  if (!existsSync(summaryPath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(summaryPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const info =
    obj.info && typeof obj.info === "object" && !Array.isArray(obj.info)
      ? (obj.info as Record<string, unknown>)
      : null;
  const id =
    (typeof info?.id === "string" && info.id.trim()) ||
    (typeof obj.session_id === "string" && obj.session_id.trim()) ||
    fallbackId;
  const cwd =
    (typeof info?.cwd === "string" && info.cwd.trim()) ||
    (typeof obj.cwd === "string" && obj.cwd.trim()) ||
    fallbackCwd;
  const title =
    cleanTitle(obj.custom_title) ??
    cleanTitle(obj.title) ??
    cleanTitle(obj.generated_title) ??
    cleanTitle(obj.session_summary);
  const createdAt = toMs(obj.created_at);
  const candidates = [
    toMs(obj.updated_at),
    toMs(obj.last_active_at),
    createdAt,
  ].filter((v): v is number => v !== null);
  const updatedAt = candidates.length > 0 ? Math.max(...candidates) : null;
  const messageCount =
    Math.max(
      Number(obj.num_messages ?? 0) || 0,
      Number(obj.num_chat_messages ?? 0) || 0,
    ) || 0;
  return {
    id,
    title,
    cwd: cwd || null,
    createdAt,
    updatedAt,
    messageCount,
    archived: obj.archived === true || Number(obj.archived ?? 0) === 1,
    modelId:
      typeof obj.current_model_id === "string" && obj.current_model_id.trim()
        ? obj.current_model_id.trim()
        : null,
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (
      (obj.type === "text" || obj.type === undefined) &&
      typeof obj.text === "string" &&
      obj.text.trim()
    ) {
      parts.push(obj.text);
    } else if (typeof obj.content === "string" && obj.content.trim()) {
      parts.push(obj.content);
    }
  }
  return parts.join("\n").trim();
}

function isRealUserEntry(
  obj: Record<string, unknown>,
  text: string,
): boolean {
  if (!text) return false;
  if (obj.synthetic_reason !== undefined && obj.synthetic_reason !== null) {
    return false;
  }
  // Grok 在每段会话开头会注入 <user_info> 环境上下文（无 prompt_index），不作为真实用户提问。
  if (
    obj.prompt_index === undefined &&
    text.trimStart().startsWith("<user_info>")
  ) {
    return false;
  }
  return true;
}

function readFirstUserTitle(sessionDir: string): string | null {
  const historyPath = join(sessionDir, "chat_history.jsonl");
  if (!existsSync(historyPath)) return null;
  let raw = "";
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return null;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const kind =
      typeof obj.type === "string"
        ? obj.type
        : typeof obj.role === "string"
          ? obj.role
          : "";
    if (kind !== "user") continue;
    const rawText = extractTextContent(obj.content);
    if (!isRealUserEntry(obj, rawText)) continue;
    const text = unwrapGrokUserPrompt(rawText);
    const title = cleanTitle(stripSourceSuffix(text));
    if (title) return title;
  }
  return null;
}

function locateSessionDir(
  sessionsDir: string,
  sessionId: string,
  hintCwd: string | null,
): { dir: string; cwd: string | null } | null {
  if (!existsSync(sessionsDir)) return null;
  if (hintCwd) {
    const direct = resolveGrokSessionDir(sessionsDir, hintCwd, sessionId);
    try {
      if (statSync(direct).isDirectory()) {
        return { dir: direct, cwd: hintCwd };
      }
    } catch {
      /* 继续全量扫描兜底 */
    }
  }
  let cwdEntries: string[];
  try {
    cwdEntries = readdirSync(sessionsDir);
  } catch {
    return null;
  }
  for (const encodedCwd of cwdEntries) {
    const cwdDir = join(sessionsDir, encodedCwd);
    let isDir = false;
    try {
      isDir = statSync(cwdDir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const candidate = join(cwdDir, sessionId);
    try {
      if (statSync(candidate).isDirectory()) {
        return {
          dir: candidate,
          cwd: hintCwd ?? decodeGrokCwdDir(encodedCwd),
        };
      }
    } catch {
      /* 忽略 */
    }
  }
  return null;
}

function scanDiskSessions(sessionsDir: string): Map<string, GrokSessionRow> {
  const found = new Map<string, GrokSessionRow>();
  if (!existsSync(sessionsDir)) return found;
  let cwdEntries: string[];
  try {
    cwdEntries = readdirSync(sessionsDir);
  } catch {
    return found;
  }
  for (const encodedCwd of cwdEntries) {
    const cwdDir = join(sessionsDir, encodedCwd);
    try {
      if (!statSync(cwdDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const decodedCwd = decodeGrokCwdDir(encodedCwd);
    let sessionIds: string[];
    try {
      sessionIds = readdirSync(cwdDir);
    } catch {
      continue;
    }
    for (const sid of sessionIds) {
      if (!GROK_SESSION_ID_PATTERN.test(sid)) continue;
      const sessionDir = join(cwdDir, sid);
      try {
        if (!statSync(sessionDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const summary = readSummaryFile(sessionDir, sid, decodedCwd);
      const historyPath = join(sessionDir, "chat_history.jsonl");
      let mtime: number | null = null;
      try {
        if (existsSync(historyPath)) mtime = Math.round(statSync(historyPath).mtimeMs);
        else mtime = Math.round(statSync(sessionDir).mtimeMs);
      } catch {
        /* 忽略 */
      }
      if (!summary && !existsSync(historyPath)) continue;
      const lastActivityAt = summary?.updatedAt ?? mtime ?? null;
      found.set(sid, {
        id: sid,
        title: summary?.title ?? null,
        cwd: summary?.cwd ?? decodedCwd,
        sessionDir,
        createdAt: summary?.createdAt ?? lastActivityAt,
        lastActivityAt,
        messageCount: summary?.messageCount ?? 0,
        archived: summary?.archived ?? false,
        modelId: summary?.modelId ?? null,
      });
    }
  }
  return found;
}

export function listGrokSessions(
  paths: GrokStorePaths,
  limit = 50,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): GrokSessionRow[] {
  const indexed = querySearchDb(paths.searchDbPath, limit);
  const diskMap = scanDiskSessions(paths.sessionsDir);
  const activeMap = readGrokActiveSessions(paths.activeSessionsPath, isPidAlive);

  const merged = new Map<string, GrokSessionRow>();
  for (const row of indexed) {
    const disk = diskMap.get(row.sessionId);
    const lastActivityAt =
      Math.max(row.updatedAt ?? 0, disk?.lastActivityAt ?? 0) || null;
    merged.set(row.sessionId, {
      id: row.sessionId,
      title: disk?.title ?? row.title,
      cwd: disk?.cwd ?? row.cwd,
      sessionDir: disk?.sessionDir ?? null,
      createdAt: disk?.createdAt ?? row.updatedAt,
      lastActivityAt,
      messageCount: disk?.messageCount ?? 0,
      archived: disk?.archived ?? false,
      modelId: disk?.modelId ?? null,
    });
  }
  for (const [sid, disk] of diskMap) {
    if (!merged.has(sid)) {
      merged.set(sid, disk);
    }
  }

  const results: GrokSessionRow[] = [];
  for (const session of merged.values()) {
    if (session.archived) continue;
    const isActive = activeMap.has(session.id);
    if (!session.title && session.sessionDir) {
      session.title = readFirstUserTitle(session.sessionDir);
    }
    if (!isActive && session.messageCount <= 0 && !session.title && !session.sessionDir) {
      continue;
    }
    results.push(session);
  }

  results.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  return results.slice(0, limit);
}

export function readGrokTranscript(
  paths: GrokStorePaths,
  sessionId: string,
): GrokTranscript | null {
  const indexed = querySearchDbById(paths.searchDbPath, sessionId);
  const located = locateSessionDir(
    paths.sessionsDir,
    sessionId,
    indexed?.cwd ?? null,
  );
  if (!indexed && !located) return null;

  const summary = located
    ? readSummaryFile(located.dir, sessionId, located.cwd)
    : null;
  const historyPath = located ? join(located.dir, "chat_history.jsonl") : null;
  let historyMtime: number | null = null;
  if (historyPath && existsSync(historyPath)) {
    try {
      historyMtime = Math.round(statSync(historyPath).mtimeMs);
    } catch {
      /* 忽略 */
    }
  }

  const lastActivityCandidates = [
    indexed?.updatedAt ?? null,
    summary?.updatedAt ?? null,
  ].filter((v): v is number => v !== null);
  let lastTimestamp =
    lastActivityCandidates.length > 0
      ? Math.max(...lastActivityCandidates)
      : historyMtime;

  const session: GrokSessionRow = {
    id: sessionId,
    title: summary?.title ?? indexed?.title ?? null,
    cwd: summary?.cwd ?? indexed?.cwd ?? located?.cwd ?? null,
    sessionDir: located?.dir ?? null,
    createdAt: summary?.createdAt ?? indexed?.updatedAt ?? historyMtime,
    lastActivityAt: lastTimestamp,
    messageCount: summary?.messageCount ?? 0,
    archived: summary?.archived ?? false,
    modelId: summary?.modelId ?? null,
  };

  const messages: GrokMessageRow[] = [];
  const events: IncrementalEvent[] = [];
  let maxSeq = 0;
  let lastReply: string | null = null;

  if (historyPath && existsSync(historyPath)) {
    let raw = "";
    try {
      raw = readFileSync(historyPath, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AdapterError(
        "unavailable",
        `无法读取 Grok 会话记录：${detail}`,
      );
    }

    const lines = raw.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const trimmed = lines[index]!.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // 兼容正在写入或残缺的 JSONL 行，不因单行损坏中断读取。
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      const seq = index + 1;
      if (seq > maxSeq) maxSeq = seq;

      const kind =
        typeof obj.type === "string"
          ? obj.type
          : typeof obj.role === "string"
            ? obj.role
            : "";
      if (!kind || kind === "system") continue;

      const lineTimestamp =
        toMs(obj.timestamp ?? obj.created_at) ?? lastTimestamp ?? Date.now();
      if (lastTimestamp === null || lineTimestamp > lastTimestamp) {
        lastTimestamp = lineTimestamp;
      }

      if (kind === "user") {
        const rawContent = extractTextContent(obj.content);
        if (!isRealUserEntry(obj, rawContent)) continue;
        const content = unwrapGrokUserPrompt(rawContent);
        if (!content) continue;
        messages.push({
          seq,
          role: "user",
          content,
          hasToolCalls: false,
          stopReason: null,
          timestamp: lineTimestamp,
        });
        if (!session.title) {
          session.title = cleanTitle(stripSourceSuffix(content));
        }
        events.push({
          id: `grok:${seq}`,
          kind: "user",
          text: trimText(content, EVENT_LIMIT).text,
          cursor: { uuid: `grok:${seq}`, timestamp: lineTimestamp },
        });
      } else if (kind === "reasoning") {
        const summaryText = extractTextContent(obj.summary ?? obj.content);
        messages.push({
          seq,
          role: "reasoning",
          content: summaryText,
          hasToolCalls: false,
          stopReason: null,
          timestamp: lineTimestamp,
        });
      } else if (kind === "tool_result" || kind === "tool") {
        const content = extractTextContent(obj.content);
        messages.push({
          seq,
          role: "tool_result",
          content,
          hasToolCalls: false,
          stopReason: null,
          timestamp: lineTimestamp,
        });
      } else if (kind === "assistant") {
        const content = extractTextContent(obj.content);
        const hasToolCalls =
          Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        const stopReason =
          typeof obj.stop_reason === "string" && obj.stop_reason.trim()
            ? obj.stop_reason.trim()
            : typeof obj.finish_reason === "string" && obj.finish_reason.trim()
              ? obj.finish_reason.trim()
              : null;
        messages.push({
          seq,
          role: "assistant",
          content,
          hasToolCalls,
          stopReason,
          timestamp: lineTimestamp,
        });
        const isFailed =
          stopReason !== null &&
          /^(?:error|failed|incomplete|permission_denied|refusal)$/i.test(
            stopReason,
          );
        const isFinal = !hasToolCalls && !isFailed && content.length > 0;
        if (isFinal) {
          lastReply = trimText(content, REPLY_LIMIT).text;
        }
        if (content) {
          events.push({
            id: `grok:${seq}`,
            kind: "assistant",
            text: trimText(content, EVENT_LIMIT).text,
            cursor: {
              uuid: `grok:${seq}`,
              timestamp: lineTimestamp,
              ...(stopReason ? { turn_status: stopReason } : {}),
            },
          });
        }
      }
    }
  }

  const cursor: SessionCursor | null =
    maxSeq > 0
      ? {
          uuid: `grok:${maxSeq}`,
          timestamp: lastTimestamp ?? Date.now(),
        }
      : null;

  return {
    session,
    messages,
    events,
    maxSeq,
    cursor,
    lastActivityAt: lastTimestamp,
    lastReply,
  };
}

export function grokFinishedTurn(
  transcript: GrokTranscript,
  baseline?: SessionCursor | null,
): { result: TurnResult; external_ref: string } | null {
  const baseSeq = parseGrokCursorSeq(baseline) ?? 0;
  let completed: { result: TurnResult; external_ref: string } | null = null;
  for (const msg of transcript.messages) {
    if (msg.seq <= baseSeq) continue;
    if (msg.role !== "assistant") continue;
    const isFailed =
      msg.stopReason !== null &&
      /^(?:error|failed|incomplete|permission_denied|refusal)$/i.test(
        msg.stopReason,
      );
    if (isFailed) {
      completed = { result: "failed", external_ref: `grok:${msg.seq}` };
    } else if (!msg.hasToolCalls && msg.content.length > 0) {
      completed = { result: "completed", external_ref: `grok:${msg.seq}` };
    }
  }
  return completed;
}

export function grokFindPrompt(
  transcript: GrokTranscript,
  baselineSeq: number,
  content: string,
): string | null {
  const full = normalizePrompt(content);
  const body = normalizePrompt(stripSourceSuffix(content));
  for (const msg of transcript.messages) {
    if (msg.seq <= baselineSeq || msg.role !== "user") continue;
    const candidate = normalizePrompt(msg.content);
    if (!candidate) continue;
    if (
      candidate === full ||
      (body && normalizePrompt(stripSourceSuffix(candidate)) === body)
    ) {
      return `grok:${msg.seq}`;
    }
  }
  return null;
}

export function grokMessageProgress(
  transcript: GrokTranscript | null,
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
      note: "未找到对应 Grok 会话记录",
    };
  }

  const exactMatch = message.external_ref?.match(/^grok:(\d+)$/);
  const afterMatch = message.external_ref?.match(/^grok-after:(-?\d+)$/);

  let promptIndex = -1;
  if (exactMatch) {
    const targetSeq = Number(exactMatch[1]);
    promptIndex = transcript.messages.findIndex(
      (msg) => msg.seq === targetSeq && msg.role === "user",
    );
  }
  if (promptIndex < 0) {
    const afterSeq = afterMatch ? Number(afterMatch[1]) : 0;
    const full = normalizePrompt(message.content);
    const body = normalizePrompt(stripSourceSuffix(message.content));
    for (let i = 0; i < transcript.messages.length; i++) {
      const msg = transcript.messages[i]!;
      if (msg.role !== "user") continue;
      if (afterMatch && msg.seq <= afterSeq) continue;
      const candidate = normalizePrompt(msg.content);
      if (
        candidate === full ||
        (body && normalizePrompt(stripSourceSuffix(candidate)) === body)
      ) {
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
      note: "尚未在 Grok 会话记录中观察到该消息",
    };
  }

  const promptMsg = transcript.messages[promptIndex]!;
  let finalReply: GrokMessageRow | null = null;
  let failedMsg: GrokMessageRow | null = null;
  let sawProgress = false;

  for (let i = promptIndex + 1; i < transcript.messages.length; i++) {
    const msg = transcript.messages[i]!;
    if (msg.role === "user") break;
    if (msg.role === "reasoning" || msg.role === "tool_result") {
      sawProgress = true;
      continue;
    }
    if (msg.role !== "assistant") continue;
    sawProgress = true;
    const isFailed =
      msg.stopReason !== null &&
      /^(?:error|failed|incomplete|permission_denied|refusal)$/i.test(
        msg.stopReason,
      );
    if (isFailed) {
      failedMsg = msg;
    } else if (!msg.hasToolCalls && msg.content.length > 0) {
      finalReply = msg;
    }
  }

  if (finalReply) {
    const clipped = trimText(finalReply.content, REPLY_LIMIT);
    return {
      status: "completed",
      turn_id: `grok:${finalReply.seq}`,
      reply: clipped.text,
      truncated: clipped.truncated,
      note: "已在 Grok 会话记录中关联到原消息对应回复",
    };
  }

  if (failedMsg) {
    const clipped = failedMsg.content
      ? trimText(failedMsg.content, REPLY_LIMIT)
      : { text: null, truncated: false };
    return {
      status: "failed",
      turn_id: `grok:${failedMsg.seq}`,
      reply: clipped.text,
      truncated: clipped.truncated,
      note: `Grok 回复未正常完成（${failedMsg.stopReason ?? "failed"}）`,
    };
  }

  return {
    status: "observed",
    turn_id: `grok:${promptMsg.seq}`,
    reply: null,
    truncated: false,
    note: sawProgress
      ? "Grok 已收到消息并正在推理或执行工具调用，尚未产生最终回复"
      : "Grok 已写入原消息，尚未观察到最终回复",
  };
}
