import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoubaoSessionStore } from "../../storage/doubao-sessions.js";
import { createResolvedRunner, type ClaudeRunner } from "../claude/runner.js";
import {
  AdapterError,
  type IncrementalPage,
  type MessageProgress,
  type ReceiveProbeResult,
  type SendResult,
  type SessionCursor,
  type SessionInfo,
  type Snapshot,
  type StartVisibleSessionResult,
} from "../types.js";
import {
  DOUBAO_CLI_LOGIN_CMD,
  resolveDoubaoCliCommand,
} from "./cli-paths.js";
import {
  buildDoubaoCliPrompt,
  diffDoubaoExportIncremental,
  inspectDoubaoCliAuth,
  parseDoubaoExport,
  parseDoubaoJsonResult,
  parseDoubaoSessionList,
  validateDoubaoCliEffort,
  type DoubaoCliAuthStatus,
} from "./cli-runner.js";
import {
  parseDoubaoCliModel,
  parseDoubaoCliPermissionMode,
  type DoubaoModeStore,
} from "./config.js";

const DOUBAO_SESSION_ID = /^[A-Za-z0-9_-]{6,64}$/;
const MAX_PROGRESS_REPLY = 16_000;
const MAX_STORED_REPLY = 40_000;
const CLI_NOTE =
  "豆包本地 CLI 模式通过 doubao --export 读取历史并构造合成游标；历史读取不代表前台 TUI 实时状态";
const AUTH_CACHE_TTL_MS = 15_000;

export interface DoubaoCliEngineOptions {
  sessions: DoubaoSessionStore;
  modeStore: DoubaoModeStore;
  runner?: ClaudeRunner;
  now?: () => number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFile?: (path: string) => boolean;
  skillsDir?: string;
  turnTimeoutMs?: number;
  readTimeoutMs?: number;
}

interface CachedSessionMeta {
  title: string | null;
  cwd: string | null;
  updated_at: number | null;
}

function deriveTitle(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "豆包会话";
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
}

function isExistingDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function createDoubaoCliEngine(options: DoubaoCliEngineOptions) {
  const { sessions, modeStore } = options;
  const now = options.now ?? Date.now;
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const skillsDir =
    options.skillsDir ??
    fileURLToPath(new URL("../../../skills", import.meta.url));
  const turnTimeoutMs = options.turnTimeoutMs ?? 180_000;
  const readTimeoutMs = options.readTimeoutMs ?? 20_000;

  const run: ClaudeRunner =
    options.runner ??
    createResolvedRunner((args) => {
      const resolved = resolveDoubaoCliCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      });
      return { command: resolved.command, args: resolved.args };
    });

  // 按会话维度的串行写队列：避免对同一豆包会话并发启动多个无头 --resume 子进程。
  const sessionChains = new Map<string, Promise<unknown>>();
  const activeSessions = new Map<string, number>();
  const sessionMetaCache = new Map<string, CachedSessionMeta>();
  const disposeController = new AbortController();
  let authCache: { value: DoubaoCliAuthStatus; at: number } | null = null;

  function enqueueSessionWrite<T>(
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = sessionChains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    sessionChains.set(sessionId, tail);
    void tail.finally(() => {
      if (sessionChains.get(sessionId) === tail) {
        sessionChains.delete(sessionId);
      }
    });
    return next;
  }

  function resolveDshNotifySkillDir(): string | null {
    const candidate = join(skillsDir, "dsh-notify");
    if (existsSync(join(candidate, "SKILL.md"))) return candidate;
    return null;
  }

  async function checkAuth(fresh = false): Promise<DoubaoCliAuthStatus> {
    const ts = now();
    if (
      !fresh &&
      authCache &&
      authCache.value.state === "connected" &&
      ts - authCache.at < AUTH_CACHE_TTL_MS
    ) {
      return authCache.value;
    }
    const status = await inspectDoubaoCliAuth(
      run,
      { env, homeDir, platform, existsFile: options.existsFile },
      { timeoutMs: readTimeoutMs, skipPathCheck: Boolean(options.runner) },
    );
    authCache = { value: status, at: now() };
    return status;
  }

  function buildTurnArgs(opts: {
    cwd?: string;
    sessionId?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    attachDshNotify?: boolean;
  }): string[] {
    const cfg = modeStore.read();
    const args: string[] = [];
    if (opts.cwd) {
      args.push("-C", opts.cwd);
    }
    if (opts.attachDshNotify) {
      const skillDir = resolveDshNotifySkillDir();
      if (skillDir) {
        args.push("--skill-dir", skillDir);
      }
    }
    if (opts.sessionId) {
      args.push("--resume", opts.sessionId);
    }
    const resolvedModel =
      opts.model !== undefined
        ? parseDoubaoCliModel(opts.model)
        : cfg.cli_model;
    if (resolvedModel) {
      args.push("--model", resolvedModel);
    }
    const resolvedEffort = validateDoubaoCliEffort(opts.effort);
    if (resolvedEffort) {
      args.push("--effort", resolvedEffort);
    }
    const resolvedPerm =
      opts.permissionMode !== undefined
        ? parseDoubaoCliPermissionMode(opts.permissionMode)
        : cfg.cli_permission_mode;
    args.push("--permission-mode", resolvedPerm);
    args.push("-p", "-", "--output-format", "json");
    return args;
  }

  function checkId(sessionId: string) {
    if (typeof sessionId !== "string" || !DOUBAO_SESSION_ID.test(sessionId)) {
      throw new AdapterError("invalid_input", "豆包会话 ID 格式无效");
    }
  }

  function mapErrorToSendResult(
    errorKind: ReturnType<typeof parseDoubaoJsonResult>["error_kind"],
    errorMessage: string | null,
  ): SendResult {
    const msg = errorMessage ?? "豆包 CLI 执行失败";
    if (
      errorKind === "auth_required" ||
      errorKind === "session_busy" ||
      errorKind === "not_found"
    ) {
      return { status: "rejected", reason: msg };
    }
    if (errorKind === "timeout") {
      return { status: "unknown", error: msg };
    }
    return { status: "failed", error: msg };
  }

  function mapErrorToStartResult(
    errorKind: ReturnType<typeof parseDoubaoJsonResult>["error_kind"],
    errorMessage: string | null,
  ): StartVisibleSessionResult {
    const msg = errorMessage ?? "豆包 CLI 新建会话失败";
    if (errorKind === "auth_required" || errorKind === "session_busy") {
      return { status: "rejected", reason: msg };
    }
    if (errorKind === "timeout") {
      return { status: "unknown", error: msg };
    }
    return { status: "failed", error: msg };
  }

  async function listSessions(opts?: { limit?: number }): Promise<SessionInfo[]> {
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 1000);
    let result;
    try {
      result = await run(["--list", "--limit", String(limit), "--json"], {
        timeoutMs: readTimeoutMs,
        signal: disposeController.signal,
      });
    } catch (error) {
      throw new AdapterError(
        "unavailable",
        `无法执行豆包 CLI 列出会话：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const parsed = parseDoubaoSessionList(result);
    if (!parsed.ok) {
      throw new AdapterError(
        "unavailable",
        parsed.error_message ?? "读取豆包 CLI 会话列表失败",
      );
    }
    return parsed.sessions.map((item): SessionInfo => {
      sessionMetaCache.set(item.session_id, {
        title: item.title,
        cwd: item.cwd,
        updated_at: item.updated_at,
      });
      const busy = activeSessions.has(item.session_id);
      return {
        id: item.session_id,
        title: item.title,
        cwd: item.cwd,
        last_activity_at: item.updated_at,
        runtime: busy ? "busy" : "unknown",
        held: false,
        send_allowed: !busy,
        ...(busy ? { send_reason: "该豆包 CLI 会话正在执行上一轮任务" } : {}),
      };
    });
  }

  async function snapshot(
    sessionId: string,
    baseline?: SessionCursor | null,
    opts?: { incremental?: boolean; fresh?: boolean },
  ): Promise<Snapshot> {
    checkId(sessionId);
    const observedAt = now();
    const cached = sessionMetaCache.get(sessionId);
    const localRecord = sessions.getSession(sessionId);
    const title = cached?.title ?? localRecord?.title ?? null;
    const cwd = cached?.cwd ?? null;

    let result;
    try {
      result = await run(["--export", sessionId], {
        timeoutMs: readTimeoutMs,
        signal: disposeController.signal,
      });
    } catch (error) {
      return {
        closed: false,
        title,
        cwd,
        cursor: baseline ?? null,
        last_activity_at: cached?.updated_at ?? localRecord?.updated_at ?? null,
        runtime: activeSessions.has(sessionId) ? "busy" : "unknown",
        held: false,
        runtime_error: null,
        check_error: `无法执行豆包 CLI 导出会话：${error instanceof Error ? error.message : String(error)}`,
        finished_turn: null,
        last_reply: null,
        observed_at: observedAt,
      };
    }

    const parsed = parseDoubaoExport(result);
    if (!parsed.ok) {
      if (parsed.error_kind === "not_found") {
        return {
          closed: true,
          title,
          cwd,
          cursor: null,
          last_activity_at: cached?.updated_at ?? localRecord?.updated_at ?? null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
          send_allowed: false,
          send_reason: parsed.error_message ?? "目标豆包会话不存在或已删除",
          observed_at: observedAt,
        };
      }
      return {
        closed: false,
        title,
        cwd,
        cursor: baseline ?? null,
        last_activity_at: cached?.updated_at ?? localRecord?.updated_at ?? null,
        runtime: activeSessions.has(sessionId) ? "busy" : "unknown",
        held: false,
        runtime_error: null,
        check_error: parsed.error_message ?? "导出豆包 CLI 会话失败",
        finished_turn: null,
        last_reply: null,
        observed_at: observedAt,
      };
    }

    const diff = diffDoubaoExportIncremental(parsed.entries, baseline, observedAt);
    const busy = activeSessions.has(sessionId);
    const lastActivityAt =
      cached?.updated_at ?? localRecord?.updated_at ?? null;
    const lastActivityAgeSeconds =
      lastActivityAt !== null
        ? Math.max(0, Math.floor((observedAt - lastActivityAt) / 1000))
        : null;

    return {
      ...(opts?.incremental === true ? { events: diff.events } : {}),
      closed: false,
      title,
      cwd,
      cursor: diff.cursor,
      last_activity_at: lastActivityAt,
      runtime: busy ? "busy" : "unknown",
      held: false,
      runtime_error: null,
      runtime_note: CLI_NOTE,
      status_context: {
        runtime_source: "doubao_cli_export",
        turn_status_source: "persisted_history",
        turn_status_scope: "historical",
        note: CLI_NOTE,
      },
      observed_at: observedAt,
      last_activity_age_seconds: lastActivityAgeSeconds,
      send_allowed: !busy,
      ...(busy ? { send_reason: "该豆包 CLI 会话正在执行上一轮任务" } : {}),
      check_error: null,
      finished_turn: diff.finished_turn,
      last_reply: diff.last_reply,
    };
  }

  async function incremental(
    sessionId: string,
    baseline?: SessionCursor | null,
  ): Promise<IncrementalPage> {
    checkId(sessionId);
    const observedAt = now();
    const cached = sessionMetaCache.get(sessionId);
    const localRecord = sessions.getSession(sessionId);
    const title = cached?.title ?? localRecord?.title ?? null;

    const result = await run(["--export", sessionId], {
      timeoutMs: readTimeoutMs,
      signal: disposeController.signal,
    });
    const parsed = parseDoubaoExport(result);
    if (!parsed.ok) {
      if (parsed.error_kind === "not_found") {
        return {
          title,
          events: [],
          cursor: baseline ?? null,
          has_more: false,
          closed: true,
        };
      }
      throw new AdapterError(
        "unavailable",
        parsed.error_message ?? "豆包 CLI 增量读取失败",
      );
    }

    const diff = diffDoubaoExportIncremental(parsed.entries, baseline, observedAt);
    return {
      title,
      events: diff.events,
      cursor: diff.cursor,
      has_more: false,
      closed: false,
    };
  }

  async function probeReceive(
    sessionId: string,
    opts?: { visibleOnly?: boolean; fresh?: boolean },
  ): Promise<ReceiveProbeResult> {
    checkId(sessionId);
    const checkedAt = now();
    const activeSince = activeSessions.get(sessionId);
    if (activeSince !== undefined) {
      return {
        status: "unready",
        method: "doubao_cli_probe",
        reason: "该豆包 CLI 会话正在执行上一轮任务，请等待完成后再发",
        blocked: {
          message_id: "",
          reason: "serial_busy",
          message: "豆包 CLI 单会话串行写队列占用中",
          waiting_seconds: Math.max(0, Math.floor((checkedAt - activeSince) / 1000)),
          since: activeSince,
        },
        checked_at: checkedAt,
      };
    }

    const auth = await checkAuth(opts?.fresh === true);
    if (!auth.installed || auth.state === "not_installed") {
      return {
        status: "unready",
        method: "doubao_cli_probe",
        reason: auth.message,
        hint: "请先安装 @bytedance/doubao-cli 并完成扫码登录",
        checked_at: checkedAt,
      };
    }
    if (auth.state === "signed_out" || auth.state === "expired") {
      return {
        status: "unready",
        method: "doubao_cli_probe",
        reason: auth.message,
        hint: `请在终端运行 ${DOUBAO_CLI_LOGIN_CMD} 完成扫码登录（与网页版登录态独立）`,
        checked_at: checkedAt,
      };
    }
    if (auth.state === "unavailable") {
      return {
        status: "uncertain",
        method: "doubao_cli_probe",
        reason: auth.message,
        checked_at: checkedAt,
      };
    }
    return {
      status: "ready",
      method: "doubao_cli_probe",
      process_key: null,
      blocked: null,
      checked_at: checkedAt,
    };
  }

  async function startVisibleSession(input: {
    cwd?: string;
    content: string;
    title?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    attachDshNotify?: boolean;
    messageId?: string;
  }): Promise<StartVisibleSessionResult> {
    if (disposeController.signal.aborted) {
      return { status: "failed", error: "插件正在停止，未创建豆包 CLI 会话" };
    }
    const content = input.content?.trim();
    if (!content) {
      throw new AdapterError("invalid_input", "豆包会话初始正文不能为空");
    }
    const cwd = input.cwd?.trim();
    if (!cwd) {
      throw new AdapterError(
        "invalid_input",
        "豆包本地 CLI 模式新建会话必须指定真实工作目录（cwd）",
      );
    }
    if (!options.runner && !isExistingDirectory(cwd)) {
      throw new AdapterError("invalid_input", `工作目录不存在或不可访问：${cwd}`);
    }

    let cliArgs: string[];
    try {
      cliArgs = buildTurnArgs({
        cwd,
        model: input.model,
        effort: input.effort,
        permissionMode: input.permissionMode,
        attachDshNotify: input.attachDshNotify === true,
      });
    } catch (error) {
      throw new AdapterError(
        "invalid_input",
        error instanceof Error ? error.message : String(error),
      );
    }

    const promptText = buildDoubaoCliPrompt(content, {
      attachDshNotify: input.attachDshNotify === true,
    });
    const turnMessageId = input.messageId ?? randomUUID();
    const resolvedTitle = input.title?.trim() || deriveTitle(content);

    let result;
    try {
      result = await run(cliArgs, {
        cwd: isExistingDirectory(cwd) ? cwd : undefined,
        input: promptText,
        timeoutMs: turnTimeoutMs,
        signal: disposeController.signal,
      });
    } catch (error) {
      return {
        status: "failed",
        error: `无法执行 doubao CLI：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const parsed = parseDoubaoJsonResult(result);
    if (!parsed.ok) {
      return mapErrorToStartResult(parsed.error_kind, parsed.error_message);
    }
    if (!parsed.session_id || !DOUBAO_SESSION_ID.test(parsed.session_id)) {
      return {
        status: "unknown",
        error: "豆包 CLI 未返回有效 session_id，请先在豆包对话列表核对，不要盲目重发",
      };
    }

    const ts = now();
    sessionMetaCache.set(parsed.session_id, {
      title: resolvedTitle,
      cwd,
      updated_at: ts,
    });
    sessions.upsertSession({
      conversation_id: parsed.session_id,
      title: resolvedTitle,
      now: ts,
    });
    sessions.upsertTurn({
      message_id: turnMessageId,
      conversation_id: parsed.session_id,
      question_id: parsed.message_id,
      reply_message_id: parsed.message_id,
      deep_think: false,
      status: "completed",
      reply: parsed.reply ? parsed.reply.slice(0, MAX_STORED_REPLY) : null,
      error: null,
      now: ts,
    });

    // 若调用方显式指定标题，尽最大努力同步会话标题，不阻塞主结果。
    if (input.title?.trim() && !disposeController.signal.aborted) {
      void run(["rename", parsed.session_id, input.title.trim()], {
        timeoutMs: 10_000,
        signal: disposeController.signal,
      }).catch(() => {});
    }

    return {
      status: "started",
      session_id: parsed.session_id,
      external_ref: parsed.message_id ?? parsed.session_id,
      title: resolvedTitle,
    };
  }

  async function sendMessage(
    sessionId: string,
    text: string,
    opts?: {
      visibleOnly?: boolean;
      cwd?: string;
      model?: string;
      effort?: string;
      permissionMode?: string;
      attachDshNotify?: boolean;
      messageId?: string;
    },
  ): Promise<SendResult> {
    if (disposeController.signal.aborted) {
      return { status: "failed", error: "插件正在停止，未发送消息" };
    }
    if (typeof sessionId !== "string" || !DOUBAO_SESSION_ID.test(sessionId)) {
      return { status: "rejected", reason: "豆包会话 ID 格式无效" };
    }
    const content = text.trim();
    if (!content) {
      return { status: "rejected", reason: "发送正文不能为空" };
    }
    const cwd = opts?.cwd?.trim() || sessionMetaCache.get(sessionId)?.cwd || undefined;
    if (opts?.cwd?.trim() && !options.runner && !isExistingDirectory(opts.cwd.trim())) {
      return { status: "rejected", reason: `工作目录不存在或不可访问：${opts.cwd.trim()}` };
    }

    let cliArgs: string[];
    try {
      cliArgs = buildTurnArgs({
        cwd,
        sessionId,
        model: opts?.model,
        effort: opts?.effort,
        permissionMode: opts?.permissionMode,
        attachDshNotify: opts?.attachDshNotify === true,
      });
    } catch (error) {
      return {
        status: "rejected",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const turnMessageId = opts?.messageId ?? randomUUID();
    const promptText = buildDoubaoCliPrompt(content, {
      sessionId,
      attachDshNotify: opts?.attachDshNotify === true,
    });

    return await enqueueSessionWrite(sessionId, async (): Promise<SendResult> => {
      if (disposeController.signal.aborted) {
        return { status: "failed", error: "插件正在停止，未发送消息" };
      }
      const startTs = now();
      activeSessions.set(sessionId, startTs);
      try {
        // 确保外键会话行存在（兼容跨端/网页已有会话首次续聊）。
        sessions.upsertSession({
          conversation_id: sessionId,
          title: sessionMetaCache.get(sessionId)?.title ?? null,
          now: startTs,
        });
        sessions.upsertTurn({
          message_id: turnMessageId,
          conversation_id: sessionId,
          deep_think: false,
          status: "running",
          now: startTs,
        });

        let result;
        try {
          result = await run(cliArgs, {
            cwd: cwd && isExistingDirectory(cwd) ? cwd : undefined,
            input: promptText,
            timeoutMs: turnTimeoutMs,
            signal: disposeController.signal,
          });
        } catch (error) {
          const errMsg = `无法执行 doubao CLI：${error instanceof Error ? error.message : String(error)}`;
          try {
            sessions.finishTurn({
              message_id: turnMessageId,
              status: "failed",
              error: errMsg,
              now: now(),
            });
          } catch { /* ignore */ }
          return { status: "failed", error: errMsg };
        }

        const parsed = parseDoubaoJsonResult(result);
        const endTs = now();
        if (!parsed.ok) {
          try {
            sessions.finishTurn({
              message_id: turnMessageId,
              status: parsed.error_kind === "timeout" ? "unknown" : "failed",
              reply: null,
              error: parsed.error_message,
              now: endTs,
            });
          } catch { /* ignore */ }
          return mapErrorToSendResult(parsed.error_kind, parsed.error_message);
        }

        sessions.upsertSession({
          conversation_id: sessionId,
          title: sessionMetaCache.get(sessionId)?.title ?? null,
          now: endTs,
        });
        sessions.finishTurn({
          message_id: turnMessageId,
          status: "completed",
          reply: parsed.reply ? parsed.reply.slice(0, MAX_STORED_REPLY) : null,
          error: null,
          question_id: parsed.message_id,
          reply_message_id: parsed.message_id,
          now: endTs,
        });
        return {
          status: "sent",
          external_ref: parsed.message_id ?? sessionId,
        };
      } finally {
        activeSessions.delete(sessionId);
      }
    });
  }

  async function messageProgress(
    sessionId: string,
    message: {
      message_id: string;
      content: string;
      external_ref: string | null;
      created_at: number;
    },
  ): Promise<MessageProgress> {
    const turn = sessions.getTurn(message.message_id);
    if (turn && turn.conversation_id === sessionId) {
      if (turn.status === "running") {
        return {
          status: "observed",
          turn_id: turn.question_id,
          reply: null,
          truncated: false,
          note: "豆包 CLI 正在执行本轮任务，请稍后再查询",
        };
      }
      if (turn.status === "completed") {
        const raw = turn.reply ?? "";
        const truncated = raw.length > MAX_PROGRESS_REPLY;
        return {
          status: "completed",
          turn_id: turn.reply_message_id ?? turn.question_id,
          reply: truncated ? raw.slice(0, MAX_PROGRESS_REPLY) : raw,
          truncated,
          note: "豆包 CLI 已完成本轮回复",
        };
      }
      if (turn.status === "failed") {
        return {
          status: "failed",
          turn_id: turn.question_id,
          reply: null,
          truncated: false,
          note: turn.error ?? "豆包 CLI 本轮执行失败",
        };
      }
      return {
        status: "unknown",
        turn_id: turn.question_id,
        reply: null,
        truncated: false,
        note: turn.error ?? "豆包 CLI 本轮结果未知，请前往豆包核对",
      };
    }

    // 兜底：若本地轮次记录已过保留期，通过只读 --export 尝试回查对应消息。
    try {
      const exported = await run(["--export", sessionId], {
        timeoutMs: readTimeoutMs,
        signal: disposeController.signal,
      });
      const parsed = parseDoubaoExport(exported);
      if (parsed.ok) {
        const needle = message.content.trim();
        const match = [...parsed.entries]
          .reverse()
          .find((entry) => entry.query.trim() === needle || entry.query.includes(needle));
        if (match && match.response.trim()) {
          const raw = match.response;
          const truncated = raw.length > MAX_PROGRESS_REPLY;
          return {
            status: "completed",
            turn_id: message.external_ref,
            reply: truncated ? raw.slice(0, MAX_PROGRESS_REPLY) : raw,
            truncated,
            note: "已从豆包 CLI 导出历史匹配到本轮回复",
          };
        }
      }
    } catch {
      /* 忽略兜底读取失败 */
    }

    return {
      status: "not_observed",
      turn_id: null,
      reply: null,
      truncated: false,
      note: "未找到该请求的豆包 CLI 轮次记录（可能已过保留期或尚未受理）",
    };
  }

  async function dispose() {
    disposeController.abort();
    if (sessionChains.size) {
      await Promise.allSettled([...sessionChains.values()]);
    }
  }

  return {
    listSessions,
    snapshot,
    incremental,
    probeReceive,
    startVisibleSession,
    sendMessage,
    messageProgress,
    checkAuth,
    dispose,
  };
}
