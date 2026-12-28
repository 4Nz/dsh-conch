import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AdapterError } from "../types.js";
import type {
  AgentAdapter,
  IncrementalPage,
  MessageProgress,
  ReceiveProbeResult,
  RunPromptResult,
  SendResult,
  SessionCursor,
  SessionInfo,
  Snapshot,
} from "../types.js";
import { createResolvedRunner, type ClaudeRunner } from "../claude/runner.js";
import {
  GROK_SESSION_ID_PATTERN,
  resolveGrokActiveSessionsPath,
  resolveGrokCommand,
  resolveGrokSearchDbPath,
  resolveGrokSessionsDir,
} from "./paths.js";
import {
  findActiveGrokSession,
  grokFindPrompt,
  grokFinishedTurn,
  grokMessageProgress,
  listGrokSessions,
  parseGrokCursorSeq,
  readGrokActiveSessions,
  readGrokTranscript,
  type GrokActiveSession,
  type GrokStorePaths,
} from "./store.js";

const HEADLESS_NOTE =
  "Grok 采用无头 CLI 续接模式（保留本机权限策略，不自动开启 --always-approve）；历史记录读取不代表进程实时状态";
const HELD_NOTE =
  "此 Grok 会话正被活跃的终端 TUI 进程持有；历史查阅不受影响，但为避免并发写冲突已禁止无头续接";

const PERMISSION_DENIED_RE =
  /permission\s*denied|requires?\s+(?:interactive\s+)?approval|not\s+approved|tool\s+execution\s+denied|approval\s+required|denied\s+by\s+permission/i;
const AUTH_ERROR_RE =
  /not\s+logged\s+in|unauthenticated|unauthorized|auth(?:entication)?\s+(?:required|expired|failed)|login\s+required|run\s+`?grok\s+login`?|missing\s+xai_api_key|\b401\b/i;

export interface GrokJsonOutput {
  text: string | null;
  stopReason: string | null;
  sessionId: string | null;
  requestId: string | null;
  error: string | null;
}

export function parseGrokJsonOutput(stdout: string): GrokJsonOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const tryParse = (candidate: string): GrokJsonOutput | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      const sessionId =
        typeof obj.sessionId === "string" && obj.sessionId.trim()
          ? obj.sessionId.trim()
          : typeof obj.session_id === "string" && obj.session_id.trim()
            ? obj.session_id.trim()
            : null;
      const text =
        typeof obj.text === "string"
          ? obj.text
          : typeof obj.result === "string"
            ? obj.result
            : typeof obj.response === "string"
              ? obj.response
              : null;
      const stopReason =
        typeof obj.stopReason === "string" && obj.stopReason.trim()
          ? obj.stopReason.trim()
          : typeof obj.stop_reason === "string" && obj.stop_reason.trim()
            ? obj.stop_reason.trim()
            : null;
      const requestId =
        typeof obj.requestId === "string" && obj.requestId.trim()
          ? obj.requestId.trim()
          : typeof obj.request_id === "string" && obj.request_id.trim()
            ? obj.request_id.trim()
            : null;
      const error =
        typeof obj.error === "string" && obj.error.trim()
          ? obj.error.trim()
          : obj.error &&
              typeof obj.error === "object" &&
              typeof (obj.error as Record<string, unknown>).message === "string"
            ? String((obj.error as Record<string, unknown>).message).trim()
            : null;
      if (
        text === null &&
        stopReason === null &&
        sessionId === null &&
        error === null
      ) {
        return null;
      }
      return { text, stopReason, sessionId, requestId, error };
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const parsed = tryParse(lines[i]!);
    if (parsed) return parsed;
  }
  return null;
}

function classifyGrokFailure(
  stdout: string,
  stderr: string,
  code: number | null,
  parsed: GrokJsonOutput | null,
): string {
  const detail = (
    parsed?.error ||
    stderr.trim() ||
    stdout.trim() ||
    `退出码 ${code ?? "unknown"}`
  ).slice(0, 500);
  if (AUTH_ERROR_RE.test(detail)) {
    return `Grok 未登录或凭证已失效，请先在终端运行 grok login 或配置 XAI_API_KEY 后重试（${detail}）`;
  }
  if (
    PERMISSION_DENIED_RE.test(detail) ||
    (parsed?.stopReason &&
      /^(?:PermissionDenied|Refusal|Cancelled)$/i.test(parsed.stopReason))
  ) {
    return `Grok 工具权限被本机策略拒绝（默认不启用 --always-approve），请核对本机权限规则或在交互会话中处理（${detail}）`;
  }
  return detail;
}

function formatHeldReason(active: GrokActiveSession): string {
  return `此 Grok 会话正被活跃的 Grok TUI 进程（PID ${active.pid}）持有；为避免并发写冲突，请先退出该 TUI 会话后再无头续接，或新建独立 Grok 会话`;
}

function cleanGrokChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  delete next.CODEX_THREAD_ID;
  delete next.CODEX_SESSION_ID;
  delete next.CLAUDE_CODE_SESSION_ID;
  delete next.HERMES_SESSION_ID;
  delete next.HERMES_AGENT;
  delete next.GROK_SESSION_ID;
  for (const key of Object.keys(next)) {
    if (key.startsWith("ANTIGRAVITY_") && key !== "ANTIGRAVITY_GEMINI_DIR") {
      delete next[key];
    }
  }
  return next;
}

export interface GrokAdapterOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  sessionsDir?: string;
  searchDbPath?: string;
  activeSessionsPath?: string;
  runner?: ClaudeRunner;
  existsFile?: (path: string) => boolean;
  isPidAlive?: (pid: number) => boolean;
  newSessionId?: () => string;
  acceptTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function createGrokAdapter(
  options: GrokAdapterOptions = {},
): AgentAdapter {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const storePaths: GrokStorePaths = {
    sessionsDir:
      options.sessionsDir ??
      resolveGrokSessionsDir({
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      }),
    searchDbPath:
      options.searchDbPath ??
      resolveGrokSearchDbPath({
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      }),
    activeSessionsPath:
      options.activeSessionsPath ??
      resolveGrokActiveSessionsPath({
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      }),
  };
  const run =
    options.runner ??
    createResolvedRunner((args) => {
      const resolved = resolveGrokCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      });
      return { command: resolved.command, args: resolved.args };
    });
  const acceptTimeoutMs = options.acceptTimeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const newSessionId = options.newSessionId ?? randomUUID;

  // 单会话串行写队列：同一 sessionId 的无头续接严格串行执行，避免并发写 chat_history.jsonl / summary.json。
  const sessionWriteChains = new Map<string, Promise<unknown>>();
  const activeWriteCounts = new Map<string, number>();
  // 通过 createSession 预登记但尚未写入首轮历史的会话（首条消息用 -s <uuid> 创建，不直接篡改 ~/.grok/sessions/）。
  const pendingCreated = new Map<
    string,
    { id: string; cwd: string; createdAt: number }
  >();

  function isWriting(sessionId: string): boolean {
    return (activeWriteCounts.get(sessionId) ?? 0) > 0;
  }

  function enqueueSessionWrite<T>(
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = sessionWriteChains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const cleanup = next.then(
      () => {
        if (sessionWriteChains.get(sessionId) === cleanup) {
          sessionWriteChains.delete(sessionId);
        }
      },
      () => {
        if (sessionWriteChains.get(sessionId) === cleanup) {
          sessionWriteChains.delete(sessionId);
        }
      },
    );
    sessionWriteChains.set(sessionId, cleanup);
    return next;
  }

  function checkId(sessionId: string) {
    if (
      typeof sessionId !== "string" ||
      !GROK_SESSION_ID_PATTERN.test(sessionId.trim())
    ) {
      throw new AdapterError("invalid_input", "Grok 会话 ID 格式无效");
    }
  }

  function cliPermission(): { send_allowed: boolean; send_reason?: string } {
    if (options.runner) return { send_allowed: true };
    const cli = resolveGrokCommand({
      env,
      homeDir,
      platform,
      existsFile: options.existsFile,
    });
    return cli.found
      ? { send_allowed: true }
      : {
          send_allowed: false,
          send_reason: "未检测到可用的 grok CLI，无法执行无头续接",
        };
  }

  async function sendHeadless(
    sessionId: string,
    text: string,
  ): Promise<SendResult> {
    const perm = cliPermission();
    if (!perm.send_allowed) {
      return {
        status: "rejected",
        reason: perm.send_reason ?? "Grok CLI 不可用",
      };
    }

    const activeBefore = findActiveGrokSession(
      storePaths.activeSessionsPath,
      sessionId,
      options.isPidAlive,
    );
    if (activeBefore) {
      return { status: "rejected", reason: formatHeldReason(activeBefore) };
    }

    const existingBefore = readGrokTranscript(storePaths, sessionId);
    const pendingBefore = pendingCreated.get(sessionId) ?? null;
    if (!existingBefore && !pendingBefore) {
      return { status: "rejected", reason: "外部会话不存在" };
    }
    if (existingBefore?.session.archived) {
      return { status: "rejected", reason: "外部会话已归档" };
    }

    activeWriteCounts.set(
      sessionId,
      (activeWriteCounts.get(sessionId) ?? 0) + 1,
    );

    return await new Promise<SendResult>((resolveSend) => {
      let settled = false;
      const done = (result: SendResult) => {
        if (settled) return;
        settled = true;
        resolveSend(result);
      };

      void enqueueSessionWrite(sessionId, async () => {
        try {
          // 在实际启动子进程前复核活跃 TUI 持有与会话状态，避免排队期间被 TUI 打开造成并发写冲突。
          const activeNow = findActiveGrokSession(
            storePaths.activeSessionsPath,
            sessionId,
            options.isPidAlive,
          );
          if (activeNow) {
            done({ status: "rejected", reason: formatHeldReason(activeNow) });
            return;
          }

          const currentTranscript = readGrokTranscript(storePaths, sessionId);
          const pending = pendingCreated.get(sessionId) ?? null;
          if (!currentTranscript && !pending) {
            done({ status: "rejected", reason: "外部会话不存在" });
            return;
          }
          if (currentTranscript?.session.archived) {
            done({ status: "rejected", reason: "外部会话已归档" });
            return;
          }

          const isFirstTurnForCreated = !currentTranscript && pending !== null;
          const cwd = currentTranscript?.session.cwd ?? pending?.cwd ?? null;
          const baselineSeq = currentTranscript?.maxSeq ?? 0;

          // 不默认开启 --always-approve，保留本机权限策略；将 -p 放在末尾以从 stdin 读取正文，无 shell 转义风险。
          const cliArgs = [
            ...(isFirstTurnForCreated
              ? ["-s", sessionId]
              : ["-r", sessionId]),
            ...(cwd ? ["--cwd", cwd] : []),
            "--output-format",
            "json",
            "-p",
          ];

          const child = run(cliArgs, {
            cwd: cwd ?? undefined,
            input: text,
            env: cleanGrokChildEnv(env),
          }).then(
            (result) => ({ result }),
            (error: unknown) => ({
              error: error instanceof Error ? error.message : String(error),
            }),
          );

          const state: { exited: Awaited<typeof child> | null } = {
            exited: null,
          };
          void child.then((res) => {
            state.exited = res;
          });

          const deadline = Date.now() + acceptTimeoutMs;
          while (!settled) {
            const latest = (() => {
              try {
                return readGrokTranscript(storePaths, sessionId);
              } catch {
                return null;
              }
            })();
            const ref = latest
              ? grokFindPrompt(latest, baselineSeq, text)
              : null;
            if (ref) {
              pendingCreated.delete(sessionId);
              done({ status: "sent", external_ref: ref });
              break;
            }
            if (state.exited) {
              const afterExit = (() => {
                try {
                  return readGrokTranscript(storePaths, sessionId);
                } catch {
                  return null;
                }
              })();
              const finalRef = afterExit
                ? grokFindPrompt(afterExit, baselineSeq, text)
                : null;
              if (finalRef) {
                pendingCreated.delete(sessionId);
                done({ status: "sent", external_ref: finalRef });
                break;
              }
              if ("error" in state.exited) {
                done({
                  status: "failed",
                  error: `无法执行 grok：${state.exited.error}`,
                });
                break;
              }
              const { code, stdout, stderr, timedOut } = state.exited.result;
              if (timedOut) {
                done({
                  status: "unknown",
                  error: "Grok 无头续接执行超时，结果未知，请核对原会话",
                });
                break;
              }
              const parsed = parseGrokJsonOutput(stdout);
              if (
                code !== 0 ||
                parsed?.error ||
                (parsed?.stopReason &&
                  /^(?:PermissionDenied|Refusal|Cancelled|Error|Failed)$/i.test(
                    parsed.stopReason,
                  ))
              ) {
                done({
                  status: "failed",
                  error: classifyGrokFailure(stdout, stderr, code, parsed),
                });
                break;
              }
              if (afterExit) pendingCreated.delete(sessionId);
              done({
                status: "sent",
                external_ref: parsed?.requestId
                  ? `grok-req:${parsed.requestId}`
                  : `grok-after:${baselineSeq}`,
              });
              break;
            }
            if (Date.now() >= deadline) {
              done({
                status: "unknown",
                error:
                  "等待消息写入 Grok 会话记录超时，结果未知，请核对原会话",
              });
              break;
            }
            await sleep(pollIntervalMs);
          }

          // 保持单会话串行锁直到子进程完全退出，避免下一条写请求并发修改同一会话文件。
          await child;
          try {
            if (readGrokTranscript(storePaths, sessionId)) {
              pendingCreated.delete(sessionId);
            }
          } catch {
            /* 忽略收尾检查异常 */
          }
        } finally {
          const remaining = (activeWriteCounts.get(sessionId) ?? 1) - 1;
          if (remaining <= 0) activeWriteCounts.delete(sessionId);
          else activeWriteCounts.set(sessionId, remaining);
        }
      });
    });
  }

  return {
    agent: "grok",
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: true,
      runPrompt: false,
      createSession: true,
      receiveProbe: true,
    }),

    async createSession({ cwd }): Promise<SessionInfo> {
      if (typeof cwd !== "string" || !cwd.trim() || !isAbsolute(cwd.trim())) {
        throw new AdapterError(
          "invalid_input",
          "新建 Grok 会话必须提供有效的绝对工作目录",
        );
      }
      let resolvedCwd: string;
      try {
        resolvedCwd = realpathSync(cwd.trim());
        if (!statSync(resolvedCwd).isDirectory()) {
          throw new Error("not directory");
        }
      } catch {
        throw new AdapterError(
          "invalid_input",
          "新建 Grok 会话的工作目录不存在或不是目录",
        );
      }
      const perm = cliPermission();
      if (!perm.send_allowed) {
        throw new AdapterError(
          "unavailable",
          perm.send_reason ?? "未检测到可用的 grok CLI",
        );
      }
      const id = newSessionId();
      checkId(id);
      const createdAt = Date.now();
      pendingCreated.set(id, { id, cwd: resolvedCwd, createdAt });
      return {
        id,
        title: null,
        cwd: resolvedCwd,
        last_activity_at: createdAt,
        runtime: "idle",
        held: false,
        send_allowed: true,
      };
    },

    async probeReceive(sessionId): Promise<ReceiveProbeResult> {
      checkId(sessionId);
      const checkedAt = Date.now();
      const transcript = readGrokTranscript(storePaths, sessionId);
      const pending = pendingCreated.get(sessionId) ?? null;
      if (!transcript && !pending) {
        return {
          status: "unready",
          method: "grok_cli_probe",
          reason: "外部会话不存在",
          checked_at: checkedAt,
        };
      }
      if (transcript?.session.archived) {
        return {
          status: "unready",
          method: "grok_cli_probe",
          reason: "外部会话已归档",
          checked_at: checkedAt,
        };
      }
      const perm = cliPermission();
      if (!perm.send_allowed) {
        return {
          status: "unready",
          method: "grok_cli_probe",
          reason: perm.send_reason ?? "未检测到可用的 grok CLI",
          checked_at: checkedAt,
        };
      }
      const active = findActiveGrokSession(
        storePaths.activeSessionsPath,
        sessionId,
        options.isPidAlive,
      );
      if (active) {
        const since = active.openedAt ?? checkedAt;
        return {
          status: "unready",
          method: "grok_cli_probe",
          reason: formatHeldReason(active),
          hint: "退出该终端中的 Grok TUI 后即可恢复无头续接，或使用新建会话独立执行",
          process_key: `grok:pid:${active.pid}:session:${sessionId}`,
          blocked: {
            message_id: "",
            reason: "busy",
            message: `活跃 Grok TUI 进程（PID ${active.pid}）持有此会话`,
            waiting_seconds: Math.max(0, Math.floor((checkedAt - since) / 1000)),
            since,
          },
          checked_at: checkedAt,
        };
      }
      if (isWriting(sessionId)) {
        return {
          status: "unready",
          method: "grok_cli_probe",
          reason: "该 Grok 会话正在执行无头续接，请等待当前轮次完成后再发",
          blocked: {
            message_id: "",
            reason: "serial_busy",
            message: "无头续接单会话串行写队列占用中",
            waiting_seconds: 0,
            since: checkedAt,
          },
          checked_at: checkedAt,
        };
      }
      return {
        status: "ready",
        method: "grok_cli_probe",
        process_key: null,
        blocked: null,
        checked_at: checkedAt,
      };
    },

    async listSessions({ limit = 50 } = {}): Promise<SessionInfo[]> {
      const perm = cliPermission();
      const activeMap = readGrokActiveSessions(
        storePaths.activeSessionsPath,
        options.isPidAlive,
      );
      const rows = listGrokSessions(storePaths, limit, options.isPidAlive);
      const seen = new Set<string>();
      const list: SessionInfo[] = [];

      for (const row of rows) {
        seen.add(row.id);
        const active = activeMap.get(row.id) ?? null;
        const held = active !== null;
        const sendAllowed = perm.send_allowed && !held;
        const sendReason = !perm.send_allowed
          ? perm.send_reason
          : active
            ? formatHeldReason(active)
            : undefined;
        list.push({
          id: row.id,
          title: row.title,
          cwd: row.cwd,
          last_activity_at: row.lastActivityAt,
          runtime: isWriting(row.id) ? "busy" : "unknown",
          held,
          send_allowed: sendAllowed,
          ...(sendReason ? { send_reason: sendReason } : {}),
        });
      }

      for (const pending of pendingCreated.values()) {
        if (seen.has(pending.id)) {
          pendingCreated.delete(pending.id);
          continue;
        }
        list.push({
          id: pending.id,
          title: null,
          cwd: pending.cwd,
          last_activity_at: pending.createdAt,
          runtime: isWriting(pending.id) ? "busy" : "idle",
          held: false,
          send_allowed: perm.send_allowed,
          ...(perm.send_reason ? { send_reason: perm.send_reason } : {}),
        });
      }

      list.sort(
        (a, b) => (b.last_activity_at ?? 0) - (a.last_activity_at ?? 0),
      );
      return list.slice(0, limit);
    },

    async snapshot(
      sessionId: string,
      baseline?: SessionCursor | null,
      options_?: { incremental?: boolean },
    ): Promise<Snapshot> {
      checkId(sessionId);
      const transcript = readGrokTranscript(storePaths, sessionId);
      const pending = pendingCreated.get(sessionId) ?? null;
      const observedAt = Date.now();
      if ((!transcript && !pending) || transcript?.session.archived) {
        return {
          closed: true,
          title: transcript?.session.title ?? null,
          cwd: transcript?.session.cwd ?? null,
          cursor: null,
          last_activity_at: transcript?.lastActivityAt ?? null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
          observed_at: observedAt,
        };
      }

      const perm = cliPermission();
      const active = findActiveGrokSession(
        storePaths.activeSessionsPath,
        sessionId,
        options.isPidAlive,
      );
      const held = active !== null;
      const sendAllowed = perm.send_allowed && !held;
      const sendReason = !perm.send_allowed
        ? perm.send_reason
        : active
          ? formatHeldReason(active)
          : undefined;

      if (!transcript && pending) {
        return {
          ...(options_?.incremental === true ? { events: [] } : {}),
          closed: false,
          title: null,
          cwd: pending.cwd,
          cursor: null,
          last_activity_at: pending.createdAt,
          runtime: isWriting(sessionId) ? "busy" : "idle",
          held,
          runtime_error: null,
          runtime_note: held ? HELD_NOTE : HEADLESS_NOTE,
          status_context: {
            runtime_source: "grok_history_reader",
            turn_status_source: "persisted_history",
            turn_status_scope: "historical",
            note: held ? HELD_NOTE : HEADLESS_NOTE,
          },
          observed_at: observedAt,
          last_activity_age_seconds: Math.max(
            0,
            Math.floor((observedAt - pending.createdAt) / 1000),
          ),
          send_allowed: sendAllowed,
          ...(sendReason ? { send_reason: sendReason } : {}),
          check_error: null,
          finished_turn: null,
          last_reply: null,
        };
      }

      const resolved = transcript!;
      const baseSeq = parseGrokCursorSeq(baseline) ?? 0;
      const incrementalEvents =
        options_?.incremental === true
          ? resolved.events.filter((ev) => {
              const seq = parseGrokCursorSeq(ev.cursor);
              return seq !== null && seq > baseSeq;
            })
          : undefined;

      const lastActivityAgeSeconds =
        resolved.lastActivityAt !== null
          ? Math.max(
              0,
              Math.floor((observedAt - resolved.lastActivityAt) / 1000),
            )
          : null;

      return {
        ...(incrementalEvents !== undefined
          ? { events: incrementalEvents }
          : {}),
        closed: false,
        title: resolved.session.title,
        cwd: resolved.session.cwd,
        cursor: resolved.cursor,
        last_activity_at: resolved.lastActivityAt,
        runtime: isWriting(sessionId) ? "busy" : "unknown",
        held,
        runtime_error: null,
        runtime_note: held ? HELD_NOTE : HEADLESS_NOTE,
        status_context: {
          runtime_source: "grok_history_reader",
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note: held ? HELD_NOTE : HEADLESS_NOTE,
        },
        observed_at: observedAt,
        last_activity_age_seconds: lastActivityAgeSeconds,
        send_allowed: sendAllowed,
        ...(sendReason ? { send_reason: sendReason } : {}),
        check_error: null,
        finished_turn: grokFinishedTurn(resolved, baseline),
        last_reply: resolved.lastReply,
      };
    },

    async incremental(
      sessionId: string,
      baseline?: SessionCursor | null,
    ): Promise<IncrementalPage> {
      checkId(sessionId);
      const transcript = readGrokTranscript(storePaths, sessionId);
      const pending = pendingCreated.get(sessionId) ?? null;
      if ((!transcript && !pending) || transcript?.session.archived) {
        return {
          title: transcript?.session.title ?? null,
          events: [],
          cursor: baseline ?? null,
          has_more: false,
          closed: true,
        };
      }
      if (!transcript) {
        return {
          title: null,
          events: [],
          cursor: baseline ?? null,
          has_more: false,
          closed: false,
        };
      }
      const baseSeq = parseGrokCursorSeq(baseline) ?? 0;
      const events = transcript.events.filter((ev) => {
        const seq = parseGrokCursorSeq(ev.cursor);
        return seq !== null && seq > baseSeq;
      });
      return {
        title: transcript.session.title,
        events,
        cursor: transcript.cursor ?? baseline ?? null,
        has_more: false,
        closed: false,
      };
    },

    async messageProgress(
      sessionId: string,
      message: {
        message_id: string;
        content: string;
        external_ref: string | null;
        created_at: number;
      },
    ): Promise<MessageProgress> {
      checkId(sessionId);
      const transcript = readGrokTranscript(storePaths, sessionId);
      return grokMessageProgress(transcript, message);
    },

    async sendMessage(
      sessionId: string,
      text: string,
      _options?: { visibleOnly?: boolean },
    ): Promise<SendResult> {
      checkId(sessionId);
      return await sendHeadless(sessionId, text);
    },

    async runPrompt(): Promise<RunPromptResult> {
      return {
        status: "rejected",
        reason: "Grok Adapter 不支持一次性 runPrompt",
      };
    },
  };
}
