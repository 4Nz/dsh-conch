import { realpath, stat } from "node:fs/promises";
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
  HERMES_SESSION_ID_PATTERN,
  resolveHermesCommand,
  resolveHermesDbPath,
} from "./paths.js";
import {
  hermesFindPrompt,
  hermesFinishedTurn,
  hermesMessageProgress,
  listHermesSessions,
  parseHermesCursorId,
  readHermesTranscript,
  type HermesLaunchRequest,
} from "./store.js";

const HEADLESS_NOTE =
  "Hermes 采用无头 CLI 续接模式，无需打开桌面端或终端会话；历史记录读取不代表进程实时状态";
const ENCRYPTED_NOTE =
  "检测到 Hermes 会话内容已开启静态加密，只读模式无法解析明文内容";
const CREATE_SESSION_PROMPT =
  "这是一条用于初始化新 Hermes 会话的空载握手消息。请勿调用任何工具，直接简短回复“就绪”即可，等待后续正式指令。";
const OPTIONAL_RESUME_FLAGS = ["--accept-hooks", "--pass-session-id"] as const;
const RESUME_POLICY_MISMATCH_PATTERN =
  /Resume retains gateway session policy|creation overrides are unsupported on resume|differs? from this session's launch/i;
const SESSION_READ_ONLY_PATTERN =
  /\b(?:cron_)?session_read_only\b|can be read but not continued/i;
const SESSION_READ_ONLY_REASON =
  "该 Hermes 会话为只读历史会话（已结束、过期或归属其他平台路由，Hermes 返回 session_read_only），无法继续续写；请改用新建 Hermes 会话（relay_create_session）或选择其他可续接会话。";
const SESSION_EXPIRED_REASON =
  "该 Hermes 会话已过期并结束（只读历史会话），无法继续续写；请改用新建 Hermes 会话（relay_create_session）或选择其他可续接会话。";

function buildResumeArgs(
  sessionId: string,
  launchRequest: HermesLaunchRequest | null,
): string[] {
  const args = ["chat", "-Q", "--query-file", "-", "--resume", sessionId];
  if (launchRequest?.accept_hooks === true) {
    args.push("--accept-hooks");
  }
  if (launchRequest?.pass_session_id === true) {
    args.push("--pass-session-id");
  }
  return args;
}

function stripConflictingResumeFlags(
  args: string[],
  errorText: string,
): string[] | null {
  const present = OPTIONAL_RESUME_FLAGS.filter((flag) => args.includes(flag));
  if (present.length === 0) return null;
  const mentioned = present.filter((flag) => errorText.includes(flag));
  const toRemove = new Set<string>(mentioned.length > 0 ? mentioned : present);
  const next = args.filter((arg) => !toRemove.has(arg));
  return next.length < args.length ? next : null;
}

function extractSessionIdFromText(
  raw: string,
  pattern: RegExp,
): string | null {
  let matched: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const match = line.trim().match(pattern);
    const candidate = match?.[1]?.trim();
    if (candidate && HERMES_SESSION_ID_PATTERN.test(candidate)) {
      matched = candidate;
    }
  }
  return matched;
}

function extractCreatedSessionId(stderr: string, stdout: string): string | null {
  const exitPattern = /^session_id:\s*([A-Za-z0-9][A-Za-z0-9_-]{5,127})$/i;
  const startPattern = /^Session:\s*([A-Za-z0-9][A-Za-z0-9_-]{5,127})$/;
  return (
    extractSessionIdFromText(stderr, exitPattern) ??
    extractSessionIdFromText(stdout, exitPattern) ??
    extractSessionIdFromText(stderr, startPattern) ??
    extractSessionIdFromText(stdout, startPattern)
  );
}

export interface HermesAdapterOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dbPath?: string;
  runner?: ClaudeRunner;
  existsFile?: (path: string) => boolean;
  acceptTimeoutMs?: number;
  createTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function createHermesAdapter(
  options: HermesAdapterOptions = {},
): AgentAdapter {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dbPath =
    options.dbPath ??
    resolveHermesDbPath({
      env,
      homeDir,
      platform,
      existsFile: options.existsFile,
    });
  const run =
    options.runner ??
    createResolvedRunner((args) => {
      const resolved = resolveHermesCommand({
        cliArgs: args,
        env,
        homeDir,
        platform,
        existsFile: options.existsFile,
      });
      return { command: resolved.command, args: resolved.args };
    });
  const acceptTimeoutMs = options.acceptTimeoutMs ?? 120_000;
  const createTimeoutMs = options.createTimeoutMs ?? acceptTimeoutMs;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  // 串行写队列：避免多个无头 hermes chat 子进程同时写 state.db 触发 SQLite 锁竞争。
  let writeChain: Promise<unknown> = Promise.resolve();
  const activeWrites = new Set<string>();

  function checkId(sessionId: string) {
    if (
      typeof sessionId !== "string" ||
      !HERMES_SESSION_ID_PATTERN.test(sessionId.trim())
    ) {
      throw new AdapterError("invalid_input", "Hermes 会话 ID 格式无效");
    }
  }

  function cliPermission(): { send_allowed: boolean; send_reason?: string } {
    if (options.runner) return { send_allowed: true };
    const cli = resolveHermesCommand({
      env,
      homeDir,
      platform,
      existsFile: options.existsFile,
    });
    return cli.found
      ? { send_allowed: true }
      : {
          send_allowed: false,
          send_reason: "未检测到可用的 hermes CLI，无法执行无头续接",
        };
  }

  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = writeChain.then(task, task);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function sendHeadless(sessionId: string, text: string): Promise<SendResult> {
    const transcript = readHermesTranscript(dbPath, sessionId);
    if (!transcript) {
      return { status: "rejected", reason: "外部会话不存在" };
    }
    if (transcript.session.archived || transcript.session.hidden) {
      return { status: "rejected", reason: "外部会话已归档或已隐藏" };
    }
    if (transcript.session.expiryFinalized) {
      return { status: "rejected", reason: SESSION_EXPIRED_REASON };
    }
    const perm = cliPermission();
    if (!perm.send_allowed) {
      return { status: "rejected", reason: perm.send_reason ?? "Hermes CLI 不可用" };
    }
    if (activeWrites.has(sessionId)) {
      return {
        status: "rejected",
        reason: "此 Hermes 会话正在后台执行无头续接，请等待当前轮次落库",
      };
    }

    const baselineId = transcript.maxMessageId;
    activeWrites.add(sessionId);

    // 通过串行队列依次启动无头 hermes chat，避免并发写 state.db 冲突。
    return await new Promise<SendResult>((resolveSend) => {
      let settled = false;
      const done = (result: SendResult) => {
        if (settled) return;
        settled = true;
        resolveSend(result);
      };

      async function runResumeAttempt(
        cliArgs: string[],
      ): Promise<
        | { outcome: "done"; result: SendResult }
        | { outcome: "retry"; nextArgs: string[] }
      > {
        const child = run(cliArgs, {
          cwd: transcript!.session.cwd ?? undefined,
          input: text,
        }).then(
          (result) => ({ result }),
          (error: unknown) => ({
            error: error instanceof Error ? error.message : String(error),
          }),
        );

        const state: { exited: Awaited<typeof child> | null } = { exited: null };
        void child.then((res) => {
          state.exited = res;
        });

        let attemptResult: SendResult | null = null;
        let retryArgs: string[] | null = null;
        const deadline = Date.now() + acceptTimeoutMs;

        while (!attemptResult && !retryArgs) {
          const latest = (() => {
            try {
              return readHermesTranscript(dbPath, sessionId);
            } catch {
              return null;
            }
          })();
          const ref = latest ? hermesFindPrompt(latest, baselineId, text) : null;
          if (ref) {
            attemptResult = { status: "sent", external_ref: ref };
            done(attemptResult);
            break;
          }
          if (state.exited) {
            const afterExit = (() => {
              try {
                return readHermesTranscript(dbPath, sessionId);
              } catch {
                return null;
              }
            })();
            const finalRef = afterExit
              ? hermesFindPrompt(afterExit, baselineId, text)
              : null;
            if (finalRef) {
              attemptResult = { status: "sent", external_ref: finalRef };
              done(attemptResult);
              break;
            }
            if ("error" in state.exited) {
              attemptResult = {
                status: "failed",
                error: `无法执行 hermes：${state.exited.error}`,
              };
              break;
            }
            const { code, stdout, stderr, timedOut } = state.exited.result;
            if (timedOut) {
              attemptResult = {
                status: "unknown",
                error: "Hermes 无头续接执行超时，结果未知，请核对原会话",
              };
              break;
            }
            if (code !== 0) {
              const combined = [stderr.trim(), stdout.trim()]
                .filter(Boolean)
                .join("\n");
              if (RESUME_POLICY_MISMATCH_PATTERN.test(combined)) {
                const stripped = stripConflictingResumeFlags(cliArgs, combined);
                if (stripped) {
                  retryArgs = stripped;
                  break;
                }
              }
              if (SESSION_READ_ONLY_PATTERN.test(combined)) {
                attemptResult = {
                  status: "rejected",
                  reason: SESSION_READ_ONLY_REASON,
                };
                break;
              }
              const errText = (
                stderr.trim() ||
                stdout.trim() ||
                `退出码 ${code}`
              ).slice(0, 500);
              attemptResult = { status: "failed", error: errText };
              break;
            }
            attemptResult = {
              status: "sent",
              external_ref: `hermes-after:${baselineId}`,
            };
            done(attemptResult);
            break;
          }
          if (Date.now() >= deadline) {
            attemptResult = {
              status: "unknown",
              error: "等待消息写入 Hermes 会话记录超时，结果未知，请核对原会话",
            };
            done(attemptResult);
            break;
          }
          await sleep(pollIntervalMs);
        }

        // 保持队列占位直到子进程完全退出，确保下一条写请求不与当前进程竞争 state.db。
        await child;

        if (retryArgs) return { outcome: "retry", nextArgs: retryArgs };
        return {
          outcome: "done",
          result: attemptResult ?? {
            status: "unknown",
            error: "Hermes 无头续接结果未确认，请核对原会话",
          },
        };
      }

      void enqueueWrite(async () => {
        try {
          let currentArgs = buildResumeArgs(sessionId, transcript.launchRequest);
          for (
            let attempt = 0;
            attempt <= OPTIONAL_RESUME_FLAGS.length;
            attempt += 1
          ) {
            const outcome = await runResumeAttempt(currentArgs);
            if (outcome.outcome === "done") {
              done(outcome.result);
              break;
            }
            currentArgs = outcome.nextArgs;
          }
          done({
            status: "failed",
            error: "Hermes 无头续接参数校验重试次数已达上限",
          });
        } finally {
          activeWrites.delete(sessionId);
        }
      });
    });
  }

  return {
    agent: "hermes",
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
        throw new AdapterError("invalid_input", "工作目录必须为绝对路径");
      }
      let directory: string;
      try {
        directory = await realpath(cwd.trim());
        if (!(await stat(directory)).isDirectory()) {
          throw new Error("not directory");
        }
      } catch {
        throw new AdapterError("invalid_input", "工作目录不存在或不可访问");
      }
      const perm = cliPermission();
      if (!perm.send_allowed) {
        throw new AdapterError(
          "unavailable",
          perm.send_reason ?? "未检测到可用的 hermes CLI，无法新建会话",
        );
      }
      const cliArgs = [
        "chat",
        "-Q",
        "--query-file",
        "-",
        "--in",
        directory,
        "--accept-hooks",
        "--pass-session-id",
      ];
      const result = await enqueueWrite(() =>
        run(cliArgs, {
          cwd: directory,
          input: CREATE_SESSION_PROMPT,
          timeoutMs: createTimeoutMs,
        }),
      ).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        throw new AdapterError("unavailable", `无法执行 hermes 新建会话：${detail}`);
      });

      if (result.timedOut) {
        throw new AdapterError(
          "unavailable",
          "Hermes 新建会话超时，请先检查会话列表，不自动重试",
        );
      }
      if (result.code !== 0) {
        const errText = (
          result.stderr.trim() ||
          result.stdout.trim() ||
          `退出码 ${result.code}`
        ).slice(0, 500);
        throw new AdapterError("unavailable", `Hermes 新建会话失败：${errText}`);
      }

      const sessionId = extractCreatedSessionId(result.stderr, result.stdout);
      if (!sessionId) {
        throw new AdapterError(
          "parse_error",
          "Hermes 新建会话已退出，但未能从输出中解析出 session_id，请检查会话列表",
        );
      }

      const transcript = (() => {
        try {
          return readHermesTranscript(dbPath, sessionId);
        } catch {
          return null;
        }
      })();

      return {
        id: sessionId,
        title: transcript?.session.title ?? null,
        cwd: transcript?.session.cwd ?? directory,
        last_activity_at: transcript?.lastActivityAt ?? Date.now(),
        runtime: "unknown",
        held: false,
        send_allowed: true,
      };
    },

    async probeReceive(sessionId): Promise<ReceiveProbeResult> {
      checkId(sessionId);
      const checkedAt = Date.now();
      const transcript = readHermesTranscript(dbPath, sessionId);
      if (!transcript) {
        return {
          status: "unready",
          method: "hermes_cli_probe",
          reason: "外部会话不存在",
          checked_at: checkedAt,
        };
      }
      if (transcript.session.archived || transcript.session.hidden) {
        return {
          status: "unready",
          method: "hermes_cli_probe",
          reason: "外部会话已归档或已隐藏",
          checked_at: checkedAt,
        };
      }
      if (transcript.session.expiryFinalized) {
        return {
          status: "unready",
          method: "hermes_cli_probe",
          reason: "该 Hermes 会话已过期并结束（只读历史会话），无法继续续写",
          hint: "请改用新建 Hermes 会话（relay_create_session）或选择其他可续接会话",
          checked_at: checkedAt,
        };
      }
      const perm = cliPermission();
      if (!perm.send_allowed) {
        return {
          status: "unready",
          method: "hermes_cli_probe",
          reason: perm.send_reason ?? "未检测到可用的 hermes CLI",
          checked_at: checkedAt,
        };
      }
      if (activeWrites.has(sessionId)) {
        return {
          status: "unready",
          method: "hermes_cli_probe",
          reason: "该 Hermes 会话正在执行无头续接，请等待本轮完成后再发",
          blocked: {
            message_id: "",
            reason: "serial_busy",
            message: "无头续接串行写队列占用中",
            waiting_seconds: 0,
            since: checkedAt,
          },
          checked_at: checkedAt,
        };
      }
      return {
        status: "ready",
        method: "hermes_cli_probe",
        process_key: null,
        blocked: null,
        checked_at: checkedAt,
      };
    },

    async listSessions({ limit = 50 } = {}): Promise<SessionInfo[]> {
      const perm = cliPermission();
      const rows = listHermesSessions(dbPath, limit);
      return rows.map((row) => {
        const sendAllowed = perm.send_allowed && !row.expiryFinalized;
        const sendReason = !perm.send_allowed
          ? perm.send_reason
          : row.expiryFinalized
            ? SESSION_EXPIRED_REASON
            : undefined;
        return {
          id: row.id,
          title: row.title,
          cwd: row.cwd,
          last_activity_at: row.lastActivityAt,
          runtime: activeWrites.has(row.id) ? "busy" : "unknown",
          held: false,
          send_allowed: sendAllowed,
          ...(sendReason ? { send_reason: sendReason } : {}),
        };
      });
    },

    async snapshot(
      sessionId: string,
      baseline?: SessionCursor | null,
      options_?: { incremental?: boolean },
    ): Promise<Snapshot> {
      checkId(sessionId);
      const transcript = readHermesTranscript(dbPath, sessionId);
      const observedAt = Date.now();
      if (!transcript || transcript.session.archived || transcript.session.hidden) {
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
      const baseId = parseHermesCursorId(baseline) ?? 0;
      const incrementalEvents =
        options_?.incremental === true
          ? transcript.events.filter((ev) => {
              const id = parseHermesCursorId(ev.cursor);
              return id !== null && id > baseId;
            })
          : undefined;

      const lastActivityAgeSeconds =
        transcript.lastActivityAt !== null
          ? Math.max(0, Math.floor((observedAt - transcript.lastActivityAt) / 1000))
          : null;

      const sendAllowed = perm.send_allowed && !transcript.session.expiryFinalized;
      const sendReason = !perm.send_allowed
        ? perm.send_reason
        : transcript.session.expiryFinalized
          ? SESSION_EXPIRED_REASON
          : undefined;

      return {
        ...(incrementalEvents !== undefined ? { events: incrementalEvents } : {}),
        closed: false,
        title: transcript.session.title,
        cwd: transcript.session.cwd,
        cursor: transcript.cursor,
        last_activity_at: transcript.lastActivityAt,
        runtime: activeWrites.has(sessionId) ? "busy" : "unknown",
        held: false,
        runtime_error: transcript.encrypted ? ENCRYPTED_NOTE : null,
        runtime_note: transcript.encrypted ? ENCRYPTED_NOTE : HEADLESS_NOTE,
        status_context: {
          runtime_source: "hermes_history_reader",
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note: HEADLESS_NOTE,
        },
        observed_at: observedAt,
        last_activity_age_seconds: lastActivityAgeSeconds,
        send_allowed: sendAllowed,
        ...(sendReason ? { send_reason: sendReason } : {}),
        check_error: null,
        finished_turn: transcript.encrypted
          ? null
          : hermesFinishedTurn(transcript, baseline),
        last_reply: transcript.encrypted ? null : transcript.lastReply,
      };
    },

    async incremental(
      sessionId: string,
      baseline?: SessionCursor | null,
    ): Promise<IncrementalPage> {
      checkId(sessionId);
      const transcript = readHermesTranscript(dbPath, sessionId);
      if (!transcript || transcript.session.archived || transcript.session.hidden) {
        return {
          title: transcript?.session.title ?? null,
          events: [],
          cursor: baseline ?? null,
          has_more: false,
          closed: true,
        };
      }
      const baseId = parseHermesCursorId(baseline) ?? 0;
      const events = transcript.encrypted
        ? []
        : transcript.events.filter((ev) => {
            const id = parseHermesCursorId(ev.cursor);
            return id !== null && id > baseId;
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
      const transcript = readHermesTranscript(dbPath, sessionId);
      return hermesMessageProgress(transcript, message);
    },

    async sendMessage(
      sessionId: string,
      text: string,
      _options?: { visibleOnly?: boolean },
    ): Promise<SendResult> {
      checkId(sessionId);
      // Hermes 采用无头 CLI 续接模式，不依赖打开桌面端或终端会话。
      return await sendHeadless(sessionId, text);
    },

    async runPrompt(): Promise<RunPromptResult> {
      return { status: "rejected", reason: "Hermes Adapter 不支持一次性 runPrompt" };
    },
  };
}
