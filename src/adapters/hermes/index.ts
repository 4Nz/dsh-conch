import { homedir } from "node:os";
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
} from "./store.js";

const HEADLESS_NOTE =
  "Hermes 采用无头 CLI 续接模式，无需打开桌面端或终端会话；历史记录读取不代表进程实时状态";
const ENCRYPTED_NOTE =
  "检测到 Hermes 会话内容已开启静态加密，只读模式无法解析明文内容";

export interface HermesAdapterOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dbPath?: string;
  runner?: ClaudeRunner;
  existsFile?: (path: string) => boolean;
  acceptTimeoutMs?: number;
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

      void enqueueWrite(async () => {
        try {
          const cliArgs = [
            "chat",
            "-Q",
            "--query-file",
            "-",
            "--resume",
            sessionId,
            "--accept-hooks",
            "--pass-session-id",
          ];
          const child = run(cliArgs, {
            cwd: transcript.session.cwd ?? undefined,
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

          const deadline = Date.now() + acceptTimeoutMs;
          while (!settled) {
            const latest = (() => {
              try {
                return readHermesTranscript(dbPath, sessionId);
              } catch {
                return null;
              }
            })();
            const ref = latest ? hermesFindPrompt(latest, baselineId, text) : null;
            if (ref) {
              done({ status: "sent", external_ref: ref });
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
                done({ status: "sent", external_ref: finalRef });
                break;
              }
              if ("error" in state.exited) {
                done({
                  status: "failed",
                  error: `无法执行 hermes：${state.exited.error}`,
                });
                break;
              }
              const { code, stdout, stderr, timedOut } = state.exited.result;
              if (timedOut) {
                done({
                  status: "unknown",
                  error: "Hermes 无头续接执行超时，结果未知，请核对原会话",
                });
                break;
              }
              if (code !== 0) {
                const errText = (stderr.trim() || stdout.trim() || `退出码 ${code}`).slice(
                  0,
                  500,
                );
                done({ status: "failed", error: errText });
                break;
              }
              done({ status: "sent", external_ref: `hermes-after:${baselineId}` });
              break;
            }
            if (Date.now() >= deadline) {
              done({
                status: "unknown",
                error: "等待消息写入 Hermes 会话记录超时，结果未知，请核对原会话",
              });
              break;
            }
            await sleep(pollIntervalMs);
          }

          // 保持队列占位直到子进程完全退出，确保下一条写请求不与当前进程竞争 state.db。
          await child;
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
      receiveProbe: true,
    }),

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
      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        last_activity_at: row.lastActivityAt,
        runtime: activeWrites.has(row.id) ? "busy" : "unknown",
        held: false,
        send_allowed: perm.send_allowed,
        ...(perm.send_reason ? { send_reason: perm.send_reason } : {}),
      }));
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
        send_allowed: perm.send_allowed,
        ...(perm.send_reason ? { send_reason: perm.send_reason } : {}),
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
