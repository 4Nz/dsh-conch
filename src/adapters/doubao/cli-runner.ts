import { createHash } from "node:crypto";
import type { ClaudeRunner, RunResult } from "../claude/runner.js";
import type { IncrementalEvent, SessionCursor } from "../types.js";
import {
  DOUBAO_CLI_INSTALL_CMD,
  DOUBAO_CLI_LOGIN_CMD,
  resolveDoubaoCliCommand,
  type DoubaoCliPathOptions,
} from "./cli-paths.js";

export const DOUBAO_CLI_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type DoubaoCliEffort = (typeof DOUBAO_CLI_EFFORTS)[number];

export interface DoubaoCliAuthStatus {
  installed: boolean;
  version: string | null;
  command: string | null;
  state: "not_installed" | "signed_out" | "expired" | "connected" | "unavailable";
  user_id: string | null;
  device_id: string | null;
  message: string;
}

export interface DoubaoCliSessionItem {
  session_id: string;
  title: string | null;
  updated_at: number | null;
  cwd: string | null;
}

export interface DoubaoCliExportEntry {
  query: string;
  response: string;
}

export type DoubaoCliErrorKind =
  | "none"
  | "session_busy"
  | "interaction_required"
  | "auth_required"
  | "not_found"
  | "timeout"
  | "execution_error";

export interface DoubaoCliTurnResult {
  ok: boolean;
  session_id: string | null;
  message_id: string | null;
  reply: string | null;
  error_kind: DoubaoCliErrorKind;
  error_message: string | null;
  permission_denials: unknown[];
  tool_calls_count: number;
}

const SYNTHETIC_CURSOR_RE = /^doubao-cli:(\d+):([a-f0-9]+|empty)$/;

export function parseDoubaoVersion(output: string): string | null {
  const match = output.match(/\bdoubao\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i)
    ?? output.match(/\bv?(\d+\.\d+\.\d+)\b/);
  return match?.[1] ?? null;
}

export function parseDoubaoAuthStatus(
  result: RunResult,
): Pick<DoubaoCliAuthStatus, "state" | "user_id" | "device_id" | "message"> {
  if (result.timedOut) {
    return {
      state: "unavailable",
      user_id: null,
      device_id: null,
      message: "检测豆包 CLI 登录状态超时，请稍后点击「重新检测」重试",
    };
  }
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const userId =
    combined.match(/用户\s*ID\s*[:：]\s*([A-Za-z0-9_-]+)/i)?.[1] ??
    combined.match(/user[_\s]?id\s*[:：]\s*([A-Za-z0-9_-]+)/i)?.[1] ??
    null;
  const deviceId =
    combined.match(/设备\s*ID\s*[:：]\s*([A-Za-z0-9_-]+)/i)?.[1] ??
    combined.match(/device[_\s]?id\s*[:：]\s*([A-Za-z0-9_-]+)/i)?.[1] ??
    null;

  const isExpired = /已失效|已过期|登录过期|expired|re-?login/i.test(combined);
  const isSignedOut =
    /未登录|尚未登录|login_required|not\s+logged|please\s+login|运行\s*`?doubao\s+login`?/i.test(
      combined,
    );
  const isLoggedIn =
    result.code === 0 &&
    !isExpired &&
    !isSignedOut &&
    (/登录成功|已通过验证|已登录|authenticated|logged\s*in/i.test(combined) ||
      Boolean(userId));

  if (isLoggedIn) {
    return {
      state: "connected",
      user_id: userId,
      device_id: deviceId,
      message: userId
        ? `豆包 CLI 已扫码登录（用户 ID：${userId}）`
        : "豆包 CLI 已登录并通过验证",
    };
  }
  if (isExpired) {
    return {
      state: "expired",
      user_id: userId,
      device_id: deviceId,
      message: `豆包 CLI 登录已失效（与网页版登录态独立），请在终端运行 ${DOUBAO_CLI_LOGIN_CMD} 重新扫码登录`,
    };
  }
  if (isSignedOut) {
    return {
      state: "signed_out",
      user_id: null,
      device_id: deviceId,
      message: `首次安装豆包 CLI 后需要完成扫码登录（与网页版登录态独立），请在终端运行 ${DOUBAO_CLI_LOGIN_CMD}`,
    };
  }
  const detail = combined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? "";
  return {
    state: "unavailable",
    user_id: null,
    device_id: null,
    message: detail
      ? `豆包 CLI 登录态检测失败：${detail.slice(0, 200)}`
      : `豆包 CLI 登录态检测失败（退出码 ${result.code ?? "未知"}）`,
  };
}

export async function inspectDoubaoCliAuth(
  runner: ClaudeRunner,
  pathOptions: DoubaoCliPathOptions = {},
  options: { timeoutMs?: number; skipPathCheck?: boolean } = {},
): Promise<DoubaoCliAuthStatus> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const resolved = resolveDoubaoCliCommand(pathOptions);
  let versionResult: RunResult | null = null;
  try {
    versionResult = await runner(["--version"], { timeoutMs });
  } catch {
    versionResult = null;
  }
  const versionOutput = versionResult
    ? `${versionResult.stdout}\n${versionResult.stderr}`
    : "";
  const version =
    versionResult?.code === 0 ? parseDoubaoVersion(versionOutput) : null;
  if (!versionResult || versionResult.code !== 0) {
    const foundLocally = options.skipPathCheck ? false : resolved.found;
    if (!foundLocally) {
      return {
        installed: false,
        version: null,
        command: null,
        state: "not_installed",
        user_id: null,
        device_id: null,
        message: `未检测到本地 doubao CLI；请先安装：${DOUBAO_CLI_INSTALL_CMD}`,
      };
    }
    const detail = versionOutput.trim().split(/\r?\n/)[0]?.slice(0, 200);
    return {
      installed: true,
      version: null,
      command: resolved.command,
      state: "unavailable",
      user_id: null,
      device_id: null,
      message: `已找到 ${resolved.command}，但执行 doubao --version 失败${detail ? `：${detail}` : ""}`,
    };
  }

  let authResult: RunResult;
  try {
    authResult = await runner(["auth", "status"], { timeoutMs });
  } catch (error) {
    return {
      installed: true,
      version,
      command: resolved.found ? resolved.command : "doubao",
      state: "unavailable",
      user_id: null,
      device_id: null,
      message: `无法执行 doubao auth status：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const parsed = parseDoubaoAuthStatus(authResult);
  return {
    installed: true,
    version,
    command: resolved.found ? resolved.command : "doubao",
    ...parsed,
  };
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // 兼容末尾附带噪声或前置非 JSON 日志的情况，尝试提取最后一个完整 JSON 对象/数组。
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (line.startsWith("{") || line.startsWith("[")) {
        try {
          return JSON.parse(line);
        } catch {
          /* 继续向前尝试 */
        }
      }
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        /* 无法解析 */
      }
    }
    return null;
  }
}

export function extractDoubaoResultText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.text === "string") return obj.text;
  }
  return null;
}

export function classifyDoubaoCliError(
  errorCode: string | null,
  messages: string[],
  permissionDenials: unknown[],
  timedOut: boolean,
): { kind: DoubaoCliErrorKind; message: string } {
  if (timedOut) {
    return {
      kind: "timeout",
      message: "豆包 CLI 执行超时，结果未确认，请先核对原会话，不要盲目重发",
    };
  }
  const joined = messages.filter(Boolean).join("；");
  const codeLower = (errorCode ?? "").toLowerCase();

  if (
    codeLower === "session_busy" ||
    codeLower === "-32901" ||
    /session_busy|-32901|会话正忙|session is busy/i.test(joined)
  ) {
    return {
      kind: "session_busy",
      message:
        "该豆包会话正忙（可能正在前台终端 TUI 或另一轮任务中执行），请等待完成后再试",
    };
  }
  if (
    codeLower === "interaction_required" ||
    permissionDenials.length > 0 ||
    /interaction_required|需要确认|需要授权|permission_denial/i.test(joined)
  ) {
    const deniedTools = permissionDenials
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          return String(rec.tool ?? rec.name ?? rec.action ?? "").trim();
        }
        return "";
      })
      .filter(Boolean);
    const suffix = deniedTools.length
      ? `（受限工具：${deniedTools.slice(0, 5).join("、")}）`
      : "";
    return {
      kind: "interaction_required",
      message: `豆包 CLI 在无头模式下触发了权限审批而被拦截${suffix}；可在「Conch 海螺 → 配置 → 豆包 → 本地 CLI 模式」调整权限策略或在终端交互完成`,
    };
  }
  if (
    codeLower === "login_required" ||
    codeLower === "auth_required" ||
    /未登录|登录已失效|登录已过期|doubao login|login_required|auth_required|session has expired/i.test(
      joined,
    )
  ) {
    return {
      kind: "auth_required",
      message: `豆包 CLI 尚未扫码登录或登录已过期（与网页版登录态独立），请在终端运行 ${DOUBAO_CLI_LOGIN_CMD} 完成扫码登录后重试`,
    };
  }
  if (
    codeLower === "not_found" ||
    /712017001|数据不存在|资源不存在|not_found|conversation.*not found/i.test(
      joined,
    )
  ) {
    return {
      kind: "not_found",
      message: joined || "目标豆包会话不存在或已删除",
    };
  }
  return {
    kind: "execution_error",
    message: joined || "豆包 CLI 执行失败",
  };
}

export function parseDoubaoJsonResult(result: RunResult): DoubaoCliTurnResult {
  if (result.timedOut) {
    return {
      ok: false,
      session_id: null,
      message_id: null,
      reply: null,
      error_kind: "timeout",
      error_message: "豆包 CLI 执行超时，结果未确认，请先核对原会话，不要盲目重发",
      permission_denials: [],
      tool_calls_count: 0,
    };
  }

  const parsed = tryParseJson(result.stdout);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const sessionId =
      typeof obj.session_id === "string" && obj.session_id.trim()
        ? obj.session_id.trim()
        : null;
    const messageId =
      typeof obj.message_id === "string" && obj.message_id.trim()
        ? obj.message_id.trim()
        : null;
    const permissionDenials = Array.isArray(obj.permission_denials)
      ? obj.permission_denials
      : [];
    const toolCallsCount = Array.isArray(obj.tool_calls) ? obj.tool_calls.length : 0;
    const errorObj =
      obj.error && typeof obj.error === "object"
        ? (obj.error as Record<string, unknown>)
        : null;
    const errorCode =
      typeof errorObj?.code === "string"
        ? errorObj.code
        : typeof obj.code === "string"
          ? obj.code
          : null;
    const errors: string[] = [];
    if (Array.isArray(obj.errors)) {
      for (const item of obj.errors) {
        if (typeof item === "string" && item.trim()) errors.push(item.trim());
      }
    }
    if (typeof errorObj?.message === "string" && errorObj.message.trim()) {
      errors.push(errorObj.message.trim());
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      errors.push(obj.error.trim());
    }

    const reply = extractDoubaoResultText(obj.result);
    const isError =
      obj.is_error === true ||
      obj.subtype === "error_during_execution" ||
      result.code !== 0 ||
      permissionDenials.length > 0;

    if (!isError) {
      return {
        ok: true,
        session_id: sessionId,
        message_id: messageId,
        reply,
        error_kind: "none",
        error_message: null,
        permission_denials: [],
        tool_calls_count: toolCallsCount,
      };
    }

    if (errors.length === 0 && result.stderr.trim()) {
      const errLines = result.stderr
        .split(/\r?\n/)
        .map((l: string) => l.trim())
        .filter((l: string) => l && !l.startsWith("[cli-chat]"));
      if (errLines.length) errors.push(errLines.join("；").slice(0, 500));
    }
    const classified = classifyDoubaoCliError(
      errorCode,
      errors,
      permissionDenials,
      false,
    );
    return {
      ok: false,
      session_id: sessionId,
      message_id: messageId,
      reply,
      error_kind: classified.kind,
      error_message: classified.message,
      permission_denials: permissionDenials,
      tool_calls_count: toolCallsCount,
    };
  }

  const rawText = [result.stderr, result.stdout]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
  const filteredLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("[cli-chat]"));
  const classified = classifyDoubaoCliError(
    null,
    filteredLines.length ? [filteredLines.join("；").slice(0, 500)] : [`豆包 CLI 退出码 ${result.code ?? "未知"}`],
    [],
    false,
  );
  return {
    ok: false,
    session_id: null,
    message_id: null,
    reply: null,
    error_kind: classified.kind,
    error_message: classified.message,
    permission_denials: [],
    tool_calls_count: 0,
  };
}

export function parseDoubaoSessionList(result: RunResult): {
  ok: boolean;
  sessions: DoubaoCliSessionItem[];
  error_kind: DoubaoCliErrorKind;
  error_message: string | null;
} {
  if (result.timedOut) {
    return {
      ok: false,
      sessions: [],
      error_kind: "timeout",
      error_message: "读取豆包 CLI 会话列表超时",
    };
  }
  const parsed = tryParseJson(result.stdout);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj.is_error === true || result.code !== 0) {
      const turnErr = parseDoubaoJsonResult(result);
      return {
        ok: false,
        sessions: [],
        error_kind: turnErr.error_kind,
        error_message: turnErr.error_message,
      };
    }
    const inner =
      obj.result && typeof obj.result === "object"
        ? (obj.result as Record<string, unknown>)
        : obj;
    const rawSessions = Array.isArray(inner.sessions) ? inner.sessions : [];
    const sessions: DoubaoCliSessionItem[] = [];
    for (const item of rawSessions) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.session_id === "string" && rec.session_id.trim()
          ? rec.session_id.trim()
          : null;
      if (!id) continue;
      const title =
        typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : null;
      const cwd =
        typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : null;
      let updatedAt: number | null = null;
      if (typeof rec.updated_at === "number" && Number.isFinite(rec.updated_at)) {
        updatedAt = rec.updated_at;
      } else if (typeof rec.updated_at === "string" && rec.updated_at.trim()) {
        const ts = Date.parse(rec.updated_at);
        if (!Number.isNaN(ts)) updatedAt = ts;
      }
      sessions.push({ session_id: id, title, updated_at: updatedAt, cwd });
    }
    return { ok: true, sessions, error_kind: "none", error_message: null };
  }
  const turnErr = parseDoubaoJsonResult(result);
  return {
    ok: false,
    sessions: [],
    error_kind: turnErr.error_kind,
    error_message: turnErr.error_message ?? "无法解析豆包 CLI 会话列表输出",
  };
}

export function parseDoubaoExport(result: RunResult): {
  ok: boolean;
  entries: DoubaoCliExportEntry[];
  error_kind: DoubaoCliErrorKind;
  error_message: string | null;
} {
  if (result.timedOut) {
    return {
      ok: false,
      entries: [],
      error_kind: "timeout",
      error_message: "导出豆包 CLI 会话历史超时",
    };
  }
  const parsed = tryParseJson(result.stdout);
  if (result.code === 0 && Array.isArray(parsed)) {
    const entries: DoubaoCliExportEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      entries.push({
        query: typeof rec.query === "string" ? rec.query : "",
        response: typeof rec.response === "string" ? rec.response : "",
      });
    }
    return { ok: true, entries, error_kind: "none", error_message: null };
  }
  const turnErr = parseDoubaoJsonResult(result);
  return {
    ok: false,
    entries: [],
    error_kind: turnErr.error_kind,
    error_message: turnErr.error_message ?? "无法解析豆包 CLI 导出历史",
  };
}

function hashExportEntry(index: number, entry: DoubaoCliExportEntry): string {
  return createHash("sha256")
    .update(`${index}:${entry.query}\0${entry.response}`)
    .digest("hex")
    .slice(0, 16);
}

export function parseDoubaoSyntheticCursor(
  cursor?: SessionCursor | null,
): { count: number; hash: string } | null {
  if (!cursor?.uuid) return null;
  const match = cursor.uuid.match(SYNTHETIC_CURSOR_RE);
  if (!match) return null;
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count < 0) return null;
  return { count, hash: match[2]! };
}

export function buildDoubaoSyntheticCursor(
  entries: readonly DoubaoCliExportEntry[],
  observedAt: number,
): SessionCursor {
  if (entries.length === 0) {
    return {
      uuid: "doubao-cli:0:empty",
      timestamp: observedAt,
      turn_status: "idle",
    };
  }
  const lastIndex = entries.length - 1;
  const last = entries[lastIndex]!;
  const hash = hashExportEntry(lastIndex, last);
  return {
    uuid: `doubao-cli:${entries.length}:${hash}`,
    timestamp: observedAt,
    turn_status: last.response.trim() ? "completed" : "running",
  };
}

export function diffDoubaoExportIncremental(
  entries: readonly DoubaoCliExportEntry[],
  baseline: SessionCursor | null | undefined,
  observedAt: number,
): {
  cursor: SessionCursor;
  events: IncrementalEvent[];
  finished_turn: { result: "completed"; external_ref: string } | null;
  last_reply: string | null;
} {
  const cursor = buildDoubaoSyntheticCursor(entries, observedAt);
  const lastReply =
    [...entries]
      .reverse()
      .map((item) => item.response.trim())
      .find(Boolean) ?? null;

  const base = parseDoubaoSyntheticCursor(baseline);
  const baseCount = base?.count ?? 0;
  const events: IncrementalEvent[] = [];

  if (entries.length > baseCount) {
    for (let i = baseCount; i < entries.length; i++) {
      const entry = entries[i]!;
      const hash = hashExportEntry(i, entry);
      const entryCursor: SessionCursor = {
        uuid: `doubao-cli:${i + 1}:${hash}`,
        timestamp: observedAt,
        turn_status: entry.response.trim() ? "completed" : "running",
      };
      if (entry.query.trim()) {
        events.push({
          id: `doubao-cli:${i}:user:${hash}`,
          kind: "user",
          text: entry.query.trim(),
          cursor: entryCursor,
        });
      }
      if (entry.response.trim()) {
        events.push({
          id: `doubao-cli:${i}:assistant:${hash}`,
          kind: "assistant",
          text: entry.response.trim(),
          cursor: entryCursor,
        });
      }
    }
  } else if (
    base &&
    entries.length === baseCount &&
    entries.length > 0
  ) {
    const lastIdx = entries.length - 1;
    const last = entries[lastIdx]!;
    const currentHash = hashExportEntry(lastIdx, last);
    if (currentHash !== base.hash && last.response.trim()) {
      events.push({
        id: `doubao-cli:${lastIdx}:assistant:${currentHash}`,
        kind: "assistant",
        text: last.response.trim(),
        cursor,
      });
    }
  }

  let finished_turn: { result: "completed"; external_ref: string } | null = null;
  if (base) {
    const lastAssistantEvent = [...events]
      .reverse()
      .find((ev) => ev.kind === "assistant");
    if (lastAssistantEvent) {
      finished_turn = {
        result: "completed",
        external_ref: lastAssistantEvent.id,
      };
    }
  } else if (entries.length > 0 && entries[entries.length - 1]!.response.trim()) {
    const lastIdx = entries.length - 1;
    const hash = hashExportEntry(lastIdx, entries[lastIdx]!);
    finished_turn = {
      result: "completed",
      external_ref: `doubao-cli:${lastIdx}:assistant:${hash}`,
    };
  }

  return { cursor, events, finished_turn, last_reply: lastReply };
}

export function validateDoubaoCliEffort(value: unknown): DoubaoCliEffort | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value === "string" &&
    (DOUBAO_CLI_EFFORTS as readonly string[]).includes(value)
  ) {
    return value as DoubaoCliEffort;
  }
  throw new TypeError(
    `effort 必须为 ${DOUBAO_CLI_EFFORTS.join(" / ")} 之一`,
  );
}

export function buildDoubaoCliPrompt(
  content: string,
  options?: {
    sessionId?: string | null;
    attachDshNotify?: boolean;
  },
): string {
  if (!options?.attachDshNotify) return content;
  const sessionNote = options.sessionId
    ? `当前豆包会话 ID：${options.sessionId}（调用 dsh-notify 回传时请传入 --agent doubao --external-session-id ${options.sessionId}）。`
    : "本轮已挂载 dsh-notify 技能；如需主动回传 DSH，仅在用户明确要求时调用 dsh-notify。";
  return `${content}\n\n[DSH 回传上下文]\n${sessionNote}`;
}
