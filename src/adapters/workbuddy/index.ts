import { randomUUID } from "node:crypto";
import {
  WorkBuddyApiError,
  type WorkBuddyAccessService,
  type WorkBuddyMessage,
  type WorkBuddyMode,
} from "../../providers/workbuddy/index.js";
import {
  AdapterError,
  type AgentAdapter,
  type IncrementalEvent,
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
  createWorkBuddyTurnStore,
  type WorkBuddyTurnRecord,
  type WorkBuddyTurnStore,
} from "./store.js";

export const WORKBUDDY_LOCAL_SESSION_ID = "local-assistant";
export const WORKBUDDY_LOCAL_SESSION_TITLE = "WorkBuddy 本地助理";

const MAX_PROGRESS_REPLY = 16_000;
const MAX_STORED_REPLY = 40_000;
const DEFAULT_POLL_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_BACKOFFS_MS = [1000, 2000, 3000, 4000, 5000] as const;

export function isValidWorkBuddySessionId(id: unknown): id is string {
  return id === WORKBUDDY_LOCAL_SESSION_ID;
}

export interface WorkBuddyAdapterOptions {
  access: WorkBuddyAccessService;
  turnsFile?: string | null;
  turns?: WorkBuddyTurnStore;
  now?: () => number;
  pollTimeoutMs?: number;
  pollBackoffsMs?: readonly number[];
  platform?: NodeJS.Platform;
}

interface ActiveTurnLock {
  messageId: string;
  remoteMessageId: string | null;
  startedAt: number;
  done: Promise<void>;
  release: () => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function summarizeAssistantMessages(messages: readonly WorkBuddyMessage[]): {
  completed: boolean;
  observed: boolean;
  permissionRequest: boolean;
  reply: string | null;
  thinking: string | null;
  replyMessageId: string | null;
} {
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  if (assistantMessages.length === 0) {
    return {
      completed: false,
      observed: false,
      permissionRequest: false,
      reply: null,
      thinking: null,
      replyMessageId: null,
    };
  }
  const permissionRequest = assistantMessages.some((m) => m.is_permission_request);
  const completedMessages = assistantMessages.filter((m) => m.is_completed);
  const lastCompleted = completedMessages.at(-1) ?? null;
  const textParts = completedMessages.map((m) => m.text).filter(Boolean);
  const thinkingParts = assistantMessages
    .map((m) => m.thinking)
    .filter((v): v is string => Boolean(v));
  const lastAny = assistantMessages.at(-1)!;
  return {
    completed: lastCompleted !== null,
    observed: true,
    permissionRequest,
    reply: textParts.length > 0 ? textParts.join("\n\n") : lastAny.text || null,
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : null,
    replyMessageId: lastCompleted?.message_id ?? lastAny.message_id,
  };
}

function toIncrementalEvent(msg: WorkBuddyMessage, fallbackTs: number): IncrementalEvent {
  const ts = msg.created_at_ms ?? fallbackTs;
  const text =
    msg.text ||
    (msg.is_permission_request
      ? "[WorkBuddy 本地助理请求权限或问卷确认]"
      : msg.thinking
        ? `[思考] ${msg.thinking}`
        : "");
  return {
    id: msg.message_id,
    kind: msg.role === "assistant" ? "assistant_message" : "user_message",
    text,
    cursor: {
      uuid: msg.message_id,
      timestamp: ts,
      turn_status: msg.is_completed ? "completed" : "running",
    },
  };
}

function openApiAuthRejectionReason(state: string, fallback: string): string | null {
  if (state === "unconfigured") {
    return "尚未配置 WorkBuddy 开放平台应用凭据，请先在「Conch 海螺 → 配置 → WorkBuddy」填写 client_id、client_secret 与 redirect_uri";
  }
  if (state === "unauthorized" || state === "authorizing") {
    return "尚未完成 WorkBuddy OAuth 2.1 授权，请先在「Conch 海螺 → 配置 → WorkBuddy」发起并完成授权";
  }
  if (state === "expired") {
    return "WorkBuddy OAuth 令牌已失效，请先在「Conch 海螺 → 配置 → WorkBuddy」重新完成 OAuth 授权";
  }
  return fallback ? null : null;
}

export function createWorkBuddyAdapter(
  options: WorkBuddyAdapterOptions,
): AgentAdapter {
  const { access } = options;
  const now = options.now ?? Date.now;
  const pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const pollBackoffsMs =
    options.pollBackoffsMs && options.pollBackoffsMs.length > 0
      ? options.pollBackoffsMs
      : DEFAULT_POLL_BACKOFFS_MS;
  const turns =
    options.turns ??
    createWorkBuddyTurnStore(options.turnsFile ?? null, {
      platform: options.platform,
    });

  let activeTurn: ActiveTurnLock | null = null;
  const pendingPolls = new Set<Promise<void>>();
  const disposeController = new AbortController();

  function trackPoll(task: Promise<void>): void {
    pendingPolls.add(task);
    void task.finally(() => {
      pendingPolls.delete(task);
    });
  }

  function formatReply(raw: string | null): { reply: string | null; truncated: boolean } {
    if (!raw) return { reply: null, truncated: false };
    const truncated = raw.length > MAX_PROGRESS_REPLY;
    return {
      reply: truncated ? raw.slice(0, MAX_PROGRESS_REPLY) : raw,
      truncated,
    };
  }

  async function fetchReplyMessages(params: {
    mode: WorkBuddyMode;
    remoteMessageId: string;
    createdAt: number;
    chatId?: string | null;
    signal?: AbortSignal;
  }): Promise<WorkBuddyMessage[]> {
    if (params.mode === "remote-channel") {
      return await access.channel().listMessages(
        {
          afterMessageId: params.remoteMessageId,
          afterTimestampMs: params.createdAt - 5_000,
          chatId: params.chatId ?? null,
          limit: 20,
        },
        { signal: params.signal },
      );
    }
    const res = await access.client.listMessages(
      { message_id: params.remoteMessageId },
      { signal: params.signal },
    );
    return res.messages;
  }

  async function pollTurnInBackground(
    mode: WorkBuddyMode,
    turnMessageId: string,
    remoteMessageId: string,
    chatId: string | null,
    createdAt: number,
    onDone: () => void,
  ): Promise<void> {
    const deadline = createdAt + pollTimeoutMs;
    let attempt = 0;
    try {
      while (!disposeController.signal.aborted) {
        const existing = turns.get(turnMessageId);
        if (existing && (existing.status === "completed" || existing.status === "failed")) {
          return;
        }
        const remaining = deadline - now();
        if (remaining <= 0) {
          turns.upsert({
            message_id: turnMessageId,
            remote_message_id: remoteMessageId,
            mode,
            chat_id: chatId,
            status: "unknown",
            reply: null,
            thinking: null,
            reply_message_id: null,
            permission_request: false,
            note: "等待 WorkBuddy 本地助理回复超时，任务可能仍在 PC 端执行，请勿自动重发，请稍后查询原请求或在 WorkBuddy 桌面端核对",
            created_at: createdAt,
            updated_at: now(),
          });
          return;
        }
        const delay = Math.min(
          pollBackoffsMs[Math.min(attempt, pollBackoffsMs.length - 1)]!,
          remaining,
        );
        attempt++;
        try {
          await sleep(delay, disposeController.signal);
        } catch {
          break;
        }
        if (disposeController.signal.aborted) break;

        try {
          const messages = await fetchReplyMessages({
            mode,
            remoteMessageId,
            createdAt,
            chatId,
            signal: disposeController.signal,
          });
          const summary = summarizeAssistantMessages(messages);
          if (summary.completed) {
            turns.upsert({
              message_id: turnMessageId,
              remote_message_id: remoteMessageId,
              mode,
              chat_id: chatId,
              status: "completed",
              reply: summary.reply ? summary.reply.slice(0, MAX_STORED_REPLY) : null,
              thinking: summary.thinking
                ? summary.thinking.slice(0, MAX_STORED_REPLY)
                : null,
              reply_message_id: summary.replyMessageId,
              permission_request: summary.permissionRequest,
              note: "WorkBuddy 本地助理已完成本轮回复",
              created_at: createdAt,
              updated_at: now(),
            });
            return;
          }
          if (summary.observed) {
            turns.upsert({
              message_id: turnMessageId,
              remote_message_id: remoteMessageId,
              mode,
              chat_id: chatId,
              status: "observed",
              reply: summary.reply ? summary.reply.slice(0, MAX_STORED_REPLY) : null,
              thinking: summary.thinking
                ? summary.thinking.slice(0, MAX_STORED_REPLY)
                : null,
              reply_message_id: summary.replyMessageId,
              permission_request: summary.permissionRequest,
              note: summary.permissionRequest
                ? "WorkBuddy 本地助理正在等待权限或问卷确认，请在 WorkBuddy 桌面端核对处理"
                : "WorkBuddy 本地助理正在处理并生成回复，请稍后再查",
              created_at: createdAt,
              updated_at: now(),
            });
          }
        } catch (error) {
          if (disposeController.signal.aborted) break;
          if (error instanceof WorkBuddyApiError) {
            if (error.code === "expired" || error.code === "offline" || error.code === "forbidden") {
              // 消息已经成功发送给本地助理，轮询阶段遇令牌失效或离线须收敛为 unknown，绝不标记失败诱发重发。
              turns.upsert({
                message_id: turnMessageId,
                remote_message_id: remoteMessageId,
                mode,
                chat_id: chatId,
                status: "unknown",
                reply: null,
                thinking: null,
                reply_message_id: null,
                permission_request: false,
                note: `消息已发送，但轮询回复中断（${error.message}）；结果未知，请勿自动重发，请先恢复连接后查询原请求或在 WorkBuddy 桌面端核对`,
                created_at: createdAt,
                updated_at: now(),
              });
              return;
            }
            if (error.code === "rate_limited" && error.retryAfterMs) {
              const extraWait = Math.min(error.retryAfterMs, Math.max(0, deadline - now()));
              try {
                await sleep(extraWait, disposeController.signal);
              } catch {
                break;
              }
            }
          }
          // 网络抖动或临时 5xx 继续在 pollTimeoutMs 窗口内退避重试。
        }
      }

      if (disposeController.signal.aborted) {
        const current = turns.get(turnMessageId);
        if (!current || current.status === "running" || current.status === "observed") {
          turns.upsert({
            message_id: turnMessageId,
            remote_message_id: remoteMessageId,
            mode,
            chat_id: chatId,
            status: "unknown",
            reply: current?.reply ?? null,
            thinking: current?.thinking ?? null,
            reply_message_id: current?.reply_message_id ?? null,
            permission_request: current?.permission_request ?? false,
            note: "插件正在停止，WorkBuddy 本地助理回复结果尚未确认，请勿自动重发",
            created_at: createdAt,
            updated_at: now(),
          });
        }
      }
    } finally {
      onDone();
    }
  }

  async function dispatchToLocalAssistant(
    content: string,
    turnMessageId: string,
  ): Promise<
    | { status: "sent"; external_ref: string }
    | { status: "rejected"; reason: string }
    | { status: "failed"; error: string }
    | { status: "unknown"; error: string }
  > {
    if (disposeController.signal.aborted) {
      return { status: "failed", error: "插件正在停止，未发送消息" };
    }
    // 严格单飞锁：WorkBuddy 本地助理为单一共享会话，禁止并发发送串上下文。
    if (activeTurn) {
      return {
        status: "rejected",
        reason:
          "WorkBuddy 本地助理为单一共享会话，当前已有在途任务，请等待完成后再发送（避免并发串上下文）",
      };
    }

    const mode = access.mode();

    // 同步占位单飞锁，避免在异步检查/发送间隙并发进入。
    let releaseLock!: () => void;
    const lockDone = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const currentLock: ActiveTurnLock = {
      messageId: turnMessageId,
      remoteMessageId: null,
      startedAt: now(),
      done: lockDone,
      release: () => {},
    };
    const release = () => {
      if (activeTurn === currentLock) activeTurn = null;
      releaseLock();
    };
    currentLock.release = release;
    activeTurn = currentLock;

    if (mode === "remote-channel") {
      try {
        const ch = access.channel();
        let info = await ch.discover({ fresh: false });
        if (!info.ready) info = await ch.discover({ fresh: true });
        if (!info.ready) {
          release();
          return {
            status: "rejected",
            reason:
              info.message ||
              "WorkBuddy 远程通道未就绪，请先在「Conch 海螺 → 配置 → WorkBuddy」重新检测",
          };
        }
        const sent = await ch.sendMessage(
          { content, requestId: turnMessageId },
          { signal: disposeController.signal },
        );
        currentLock.remoteMessageId = sent.message_id;
        turns.upsert({
          message_id: turnMessageId,
          remote_message_id: sent.message_id,
          mode: "remote-channel",
          chat_id: sent.chat_id,
          status: "running",
          reply: null,
          thinking: null,
          reply_message_id: null,
          permission_request: false,
          note: "消息已通过飞书远程通道送达 WorkBuddy 助理单聊，正在轮询卡片回复",
          created_at: sent.created_at_ms,
          updated_at: sent.created_at_ms,
        });
        const pollTask = pollTurnInBackground(
          "remote-channel",
          turnMessageId,
          sent.message_id,
          sent.chat_id,
          sent.created_at_ms,
          release,
        );
        trackPoll(pollTask);
        return { status: "sent", external_ref: sent.message_id };
      } catch (error) {
        release();
        const createdAt = now();
        if (error instanceof WorkBuddyApiError) {
          if (
            ["not_configured", "unauthorized", "expired", "forbidden", "offline"].includes(
              error.code,
            )
          ) {
            return { status: "rejected", reason: error.message };
          }
          turns.upsert({
            message_id: turnMessageId,
            remote_message_id: null,
            mode: "remote-channel",
            chat_id: null,
            status: "unknown",
            reply: null,
            thinking: null,
            reply_message_id: null,
            permission_request: false,
            note: `通过远程通道发送结果未确认（${error.message}），请勿自动重发，请先在飞书单聊或 WorkBuddy 桌面端核对`,
            created_at: createdAt,
            updated_at: now(),
          });
          return {
            status: "unknown",
            error: `${error.message}；结果未知，请勿自动重发，请先在飞书单聊或 WorkBuddy 桌面端核对`,
          };
        }
        const msg =
          error instanceof Error
            ? access.store.sanitize(error.message)
            : "通过远程通道发送至 WorkBuddy 助理结果未知";
        turns.upsert({
          message_id: turnMessageId,
          remote_message_id: null,
          mode: "remote-channel",
          chat_id: null,
          status: "unknown",
          reply: null,
          thinking: null,
          reply_message_id: null,
          permission_request: false,
          note: `${msg}，请勿自动重发`,
          created_at: createdAt,
          updated_at: now(),
        });
        return { status: "unknown", error: `${msg}，请勿自动重发` };
      }
    }

    // OpenAPI 模式
    const view = access.status();
    const authReason = openApiAuthRejectionReason(view.state, view.message);
    if (authReason) {
      release();
      return { status: "rejected", reason: authReason };
    }

    try {
      const onlineResult = await access.client.checkOnline({
        signal: disposeController.signal,
      });
      if (!onlineResult.online) {
        release();
        return {
          status: "rejected",
          reason:
            "WorkBuddy PC 本地助理当前离线，请确认电脑上的 WorkBuddy 桌面端已启动、已登录且助理服务在线",
        };
      }
    } catch (error) {
      release();
      if (error instanceof WorkBuddyApiError) {
        if (
          ["not_configured", "unauthorized", "expired", "forbidden", "offline"].includes(
            error.code,
          )
        ) {
          return { status: "rejected", reason: error.message };
        }
        return { status: "failed", error: error.message };
      }
      return {
        status: "failed",
        error:
          error instanceof Error
            ? access.store.sanitize(error.message)
            : "检查 WorkBuddy 本地助理在线状态失败",
      };
    }

    const createdAt = now();
    try {
      const sent = await access.client.sendMessage(
        { content, msg_type: "text" },
        { signal: disposeController.signal },
      );
      currentLock.remoteMessageId = sent.message_id;
      turns.upsert({
        message_id: turnMessageId,
        remote_message_id: sent.message_id,
        mode: "openapi",
        chat_id: null,
        status: "running",
        reply: null,
        thinking: null,
        reply_message_id: null,
        permission_request: false,
        note: "消息已送达 WorkBuddy 开放平台，正在轮询 PC 本地助理回复",
        created_at: createdAt,
        updated_at: createdAt,
      });
      const pollTask = pollTurnInBackground(
        "openapi",
        turnMessageId,
        sent.message_id,
        null,
        createdAt,
        release,
      );
      trackPoll(pollTask);
      return { status: "sent", external_ref: sent.message_id };
    } catch (error) {
      release();
      if (error instanceof WorkBuddyApiError) {
        if (
          ["not_configured", "unauthorized", "expired", "forbidden", "offline"].includes(
            error.code,
          )
        ) {
          return { status: "rejected", reason: error.message };
        }
        if (error.code === "rate_limited") {
          return { status: "failed", error: error.message };
        }
        turns.upsert({
          message_id: turnMessageId,
          remote_message_id: null,
          mode: "openapi",
          chat_id: null,
          status: "unknown",
          reply: null,
          thinking: null,
          reply_message_id: null,
          permission_request: false,
          note: `发送请求结果未确认（${error.message}），请勿自动重发，请先在 WorkBuddy 桌面端核对`,
          created_at: createdAt,
          updated_at: now(),
        });
        return {
          status: "unknown",
          error: `${error.message}；结果未知，请勿自动重发，请先在 WorkBuddy 桌面端核对`,
        };
      }
      const msg =
        error instanceof Error
          ? access.store.sanitize(error.message)
          : "发送至 WorkBuddy 本地助理结果未知";
      turns.upsert({
        message_id: turnMessageId,
        remote_message_id: null,
        mode: "openapi",
        chat_id: null,
        status: "unknown",
        reply: null,
        thinking: null,
        reply_message_id: null,
        permission_request: false,
        note: `${msg}，请勿自动重发`,
        created_at: createdAt,
        updated_at: now(),
      });
      return { status: "unknown", error: `${msg}，请勿自动重发` };
    }
  }

  return {
    agent: "workbuddy",

    capabilities() {
      return {
        listSessions: true,
        snapshot: true,
        sendMessage: true,
        runPrompt: false,
        createSession: false,
        receiveProbe: true,
      };
    },

    async listSessions(): Promise<SessionInfo[]> {
      const mode = access.mode();
      const latest = turns.latest();
      const busy = activeTurn !== null;

      if (mode === "remote-channel") {
        const discovery = await access.channel().discover({ fresh: false });
        if (!discovery.workbuddy_channel.found && !discovery.workbuddy_channel.enabled) {
          return [];
        }
        const sendAllowed = !busy && discovery.ready;
        const sendReason = busy
          ? "WorkBuddy 本地助理当前有在途任务，单会话串行保护中"
          : discovery.ready
            ? undefined
            : discovery.message;
        return [
          {
            id: WORKBUDDY_LOCAL_SESSION_ID,
            title: WORKBUDDY_LOCAL_SESSION_TITLE,
            cwd: null,
            last_activity_at: latest?.updated_at ?? discovery.checked_at,
            runtime: busy ? "busy" : discovery.ready ? "idle" : "unknown",
            held: false,
            send_allowed: sendAllowed,
            ...(sendReason ? { send_reason: sendReason } : {}),
          },
        ];
      }

      const view = access.status();
      if (!view.config.configured) return [];
      let online: boolean | null = view.online;
      let sendAllowed = false;
      let sendReason: string | undefined;

      const authReason = openApiAuthRejectionReason(view.state, view.message);
      if (authReason) {
        sendAllowed = false;
        sendReason = authReason;
      } else if (busy) {
        sendAllowed = false;
        sendReason = "WorkBuddy 本地助理当前有在途任务，单会话串行保护中";
      } else {
        try {
          const check = await access.client.checkOnline();
          online = check.online;
          if (online) {
            sendAllowed = true;
          } else {
            sendAllowed = false;
            sendReason = "WorkBuddy PC 本地助理当前离线";
          }
        } catch (error) {
          sendAllowed = false;
          sendReason =
            error instanceof Error
              ? access.store.sanitize(error.message)
              : "无法确认 WorkBuddy 本地助理在线状态";
        }
      }

      return [
        {
          id: WORKBUDDY_LOCAL_SESSION_ID,
          title: WORKBUDDY_LOCAL_SESSION_TITLE,
          cwd: null,
          last_activity_at: latest?.updated_at ?? view.checked_at,
          runtime: busy ? "busy" : online === true ? "idle" : "unknown",
          held: false,
          send_allowed: sendAllowed,
          ...(sendReason ? { send_reason: sendReason } : {}),
        },
      ];
    },

    async snapshot(sessionId, _baseline, snapOpts): Promise<Snapshot> {
      if (!isValidWorkBuddySessionId(sessionId)) {
        return {
          closed: true,
          title: null,
          cwd: null,
          cursor: null,
          last_activity_at: null,
          runtime: "unknown",
          held: false,
          runtime_error: null,
          check_error: null,
          finished_turn: null,
          last_reply: null,
          send_allowed: false,
          send_reason: `WorkBuddy 本地助理仅支持单一共享会话（${WORKBUDDY_LOCAL_SESSION_ID}）`,
        };
      }

      const mode = access.mode();
      const latestTurn = turns.latest();
      const busy = activeTurn !== null;

      if (mode === "remote-channel") {
        const discovery = await access.channel().discover({
          fresh: snapOpts?.fresh === true,
        });
        let runtimeError: string | null = discovery.ready ? null : discovery.message;
        let messages: WorkBuddyMessage[] = [];
        if (discovery.ready) {
          try {
            messages = await access.channel().listMessages({
              limit: 20,
              chatId: discovery.target.chat_id,
            });
          } catch (error) {
            runtimeError =
              error instanceof Error
                ? access.store.sanitize(error.message)
                : "读取飞书单聊消息失败";
          }
        }
        const lastMsg = messages.at(-1) ?? null;
        const lastAssistant =
          [...messages].reverse().find((m) => m.role === "assistant") ?? null;
        const tsNow = now();
        const lastActivity =
          lastMsg?.created_at_ms ?? latestTurn?.updated_at ?? discovery.checked_at;
        const sendAllowed = !busy && discovery.ready && !runtimeError;
        const sendReason = busy
          ? "WorkBuddy 本地助理当前有在途任务，单会话串行保护中"
          : runtimeError ?? undefined;

        return {
          closed: false,
          title: WORKBUDDY_LOCAL_SESSION_TITLE,
          cwd: null,
          cursor: lastMsg
            ? {
                uuid: lastMsg.message_id,
                timestamp: lastMsg.created_at_ms ?? tsNow,
                turn_status: lastMsg.is_completed ? "completed" : "running",
              }
            : latestTurn?.remote_message_id
              ? {
                  uuid: latestTurn.remote_message_id,
                  timestamp: latestTurn.updated_at,
                  turn_status: latestTurn.status,
                }
              : null,
          last_activity_at: lastActivity,
          runtime: busy ? "busy" : runtimeError ? "unknown" : "idle",
          held: false,
          runtime_error: runtimeError,
          runtime_note:
            "WorkBuddy 本地助理为单一共享会话，经已打通的飞书远程通道（单聊）接入",
          status_context: {
            runtime_source: "workbuddy_remote_channel",
            turn_status_source: "persisted_history",
            turn_status_scope: "historical",
            note: "WorkBuddy 本地助理为单一共享会话，经飞书单聊通道读写",
          },
          observed_at: tsNow,
          last_activity_age_seconds:
            lastActivity != null
              ? Math.max(0, Math.floor((tsNow - lastActivity) / 1000))
              : null,
          send_allowed: sendAllowed,
          ...(sendReason ? { send_reason: sendReason } : {}),
          check_error: null,
          finished_turn:
            lastAssistant && lastAssistant.is_completed
              ? { result: "completed", external_ref: lastAssistant.message_id }
              : latestTurn &&
                  (latestTurn.status === "completed" || latestTurn.status === "failed")
                ? {
                    result: latestTurn.status,
                    external_ref:
                      latestTurn.reply_message_id ??
                      latestTurn.remote_message_id ??
                      latestTurn.message_id,
                  }
                : null,
          last_reply: lastAssistant?.text || latestTurn?.reply || null,
        };
      }

      const view = access.status();
      const authReason = openApiAuthRejectionReason(view.state, view.message);
      if (authReason) {
        return {
          closed: false,
          title: WORKBUDDY_LOCAL_SESSION_TITLE,
          cwd: null,
          cursor: latestTurn?.remote_message_id
            ? {
                uuid: latestTurn.remote_message_id,
                timestamp: latestTurn.updated_at,
                turn_status: latestTurn.status,
              }
            : null,
          last_activity_at: latestTurn?.updated_at ?? null,
          runtime: "unknown",
          held: false,
          runtime_error: authReason,
          runtime_note: "WorkBuddy 本地助理为单一共享会话，需完成开放平台 OAuth 2.1 授权",
          status_context: {
            runtime_source: "workbuddy_openapi",
            turn_status_source: "persisted_history",
            turn_status_scope: "historical",
            note: "基于 WorkBuddy 开放平台本地助理 API 状态",
          },
          send_allowed: false,
          send_reason: authReason,
          check_error: null,
          finished_turn: null,
          last_reply: latestTurn?.reply ?? null,
        };
      }

      let online = false;
      let runtimeError: string | null = null;
      let messages: WorkBuddyMessage[] = [];
      try {
        const onlineRes = await access.client.checkOnline();
        online = onlineRes.online;
        const listRes = await access.client.listMessages({ limit: 20, offset: 0 });
        messages = listRes.messages;
      } catch (error) {
        runtimeError =
          error instanceof Error
            ? access.store.sanitize(error.message)
            : "查询 WorkBuddy 本地助理状态失败";
      }

      const lastMsg = messages.at(-1) ?? null;
      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant") ?? null;
      const tsNow = now();
      const lastActivity =
        lastMsg?.created_at_ms ?? latestTurn?.updated_at ?? view.checked_at;
      const sendAllowed = !busy && online && !runtimeError;
      const sendReason = busy
        ? "WorkBuddy 本地助理当前有在途任务，单会话串行保护中"
        : runtimeError
          ? runtimeError
          : !online
            ? "WorkBuddy PC 本地助理当前离线，请启动并登录 WorkBuddy 桌面端"
            : undefined;

      return {
        closed: false,
        title: WORKBUDDY_LOCAL_SESSION_TITLE,
        cwd: null,
        cursor: lastMsg
          ? {
              uuid: lastMsg.message_id,
              timestamp: lastMsg.created_at_ms ?? tsNow,
              turn_status: lastMsg.is_completed ? "completed" : "running",
            }
          : latestTurn?.remote_message_id
            ? {
                uuid: latestTurn.remote_message_id,
                timestamp: latestTurn.updated_at,
                turn_status: latestTurn.status,
              }
            : null,
        last_activity_at: lastActivity,
        runtime: busy ? "busy" : runtimeError ? "unknown" : online ? "idle" : "unknown",
        held: false,
        runtime_error: runtimeError,
        runtime_note:
          "WorkBuddy 本地助理为单一共享会话，经开放平台 OAuth 2.1 + REST 轮询接入",
        status_context: {
          runtime_source: "workbuddy_openapi",
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note: "WorkBuddy 本地助理为单一共享会话，不区分多窗口或工作区",
        },
        observed_at: tsNow,
        last_activity_age_seconds:
          lastActivity != null ? Math.max(0, Math.floor((tsNow - lastActivity) / 1000)) : null,
        send_allowed: sendAllowed,
        ...(sendReason ? { send_reason: sendReason } : {}),
        check_error: null,
        finished_turn:
          lastAssistant && lastAssistant.is_completed
            ? { result: "completed", external_ref: lastAssistant.message_id }
            : latestTurn &&
                (latestTurn.status === "completed" || latestTurn.status === "failed")
              ? {
                  result: latestTurn.status,
                  external_ref:
                    latestTurn.reply_message_id ??
                    latestTurn.remote_message_id ??
                    latestTurn.message_id,
                }
              : null,
        last_reply: lastAssistant?.text || latestTurn?.reply || null,
      };
    },

    async incremental(
      sessionId: string,
      baseline?: SessionCursor | null,
    ): Promise<IncrementalPage> {
      if (!isValidWorkBuddySessionId(sessionId)) {
        return {
          title: null,
          events: [],
          cursor: baseline ?? null,
          has_more: false,
          closed: true,
        };
      }
      try {
        const messages =
          access.mode() === "remote-channel"
            ? await access.channel().listMessages({
                afterMessageId: baseline?.uuid ?? null,
                afterTimestampMs: baseline?.timestamp ?? null,
                limit: 20,
              })
            : (
                await (baseline?.uuid
                  ? access.client.listMessages({ message_id: baseline.uuid })
                  : access.client.listMessages({ limit: 20, offset: 0 }))
              ).messages;
        const tsNow = now();
        const events = messages.map((m) => toIncrementalEvent(m, tsNow));
        const nextCursor = events.at(-1)?.cursor ?? baseline ?? null;
        return {
          title: WORKBUDDY_LOCAL_SESSION_TITLE,
          events,
          cursor: nextCursor,
          has_more: false,
          closed: false,
        };
      } catch (error) {
        throw new AdapterError(
          "unavailable",
          error instanceof Error
            ? access.store.sanitize(error.message)
            : "读取 WorkBuddy 本地助理增量消息失败",
        );
      }
    },

    async probeReceive(sessionId, probeOpts): Promise<ReceiveProbeResult> {
      const checkedAt = now();
      if (!isValidWorkBuddySessionId(sessionId)) {
        return {
          status: "unready",
          method:
            access.mode() === "remote-channel"
              ? "workbuddy_remote_channel"
              : "workbuddy_openapi_online",
          reason: `WorkBuddy 本地助理仅支持单一共享会话（${WORKBUDDY_LOCAL_SESSION_ID}）`,
          checked_at: checkedAt,
        };
      }
      if (activeTurn) {
        return {
          status: "unready",
          method: "workbuddy_single_flight",
          reason: "WorkBuddy 本地助理当前有在途任务，为防止单会话上下文冲突已拦截并发发送",
          hint: "请先通过 --progress / --status 等待当前任务完成后再发送",
          blocked: {
            message_id: activeTurn.messageId,
            reason: "serial_busy",
            message: "WorkBuddy 本地助理单会话串行锁占用中",
            waiting_seconds: Math.max(0, Math.floor((checkedAt - activeTurn.startedAt) / 1000)),
            since: activeTurn.startedAt,
          },
          checked_at: checkedAt,
        };
      }

      if (access.mode() === "remote-channel") {
        const discovery = await access.channel().discover({
          fresh: probeOpts?.fresh === true,
        });
        if (discovery.ready) {
          return {
            status: "ready",
            method: "workbuddy_remote_channel",
            checked_at: checkedAt,
          };
        }
        return {
          status: "unready",
          method: "workbuddy_remote_channel",
          reason: discovery.message,
          hint: "请前往「Conch 海螺 → 配置 → WorkBuddy」检查远程通道状态并点击「重新检测」",
          checked_at: checkedAt,
        };
      }

      const view = access.status();
      const authReason = openApiAuthRejectionReason(view.state, view.message);
      if (authReason) {
        return {
          status: "unready",
          method: "workbuddy_oauth_state",
          reason: authReason,
          hint: "请前往「Conch 海螺 → 配置 → WorkBuddy」完成应用凭据与 OAuth 2.1 授权",
          checked_at: checkedAt,
        };
      }
      try {
        const res = await access.client.checkOnline();
        if (res.online) {
          return {
            status: "ready",
            method: "workbuddy_openapi_online",
            checked_at: checkedAt,
          };
        }
        return {
          status: "unready",
          method: "workbuddy_openapi_online",
          reason: "WorkBuddy PC 本地助理当前离线",
          hint: "请确认电脑上的 WorkBuddy 桌面端已启动、已登录且助理服务在线",
          checked_at: checkedAt,
        };
      } catch (error) {
        if (
          error instanceof WorkBuddyApiError &&
          ["not_configured", "unauthorized", "expired", "forbidden", "offline"].includes(
            error.code,
          )
        ) {
          return {
            status: "unready",
            method: "workbuddy_openapi_online",
            reason: error.message,
            hint: "请前往「Conch 海螺 → 配置 → WorkBuddy」核对授权与连通性",
            checked_at: checkedAt,
          };
        }
        return {
          status: "uncertain",
          method: "workbuddy_openapi_online",
          reason:
            error instanceof Error
              ? access.store.sanitize(error.message)
              : "检测 WorkBuddy 在线状态失败",
          checked_at: checkedAt,
        };
      }
    },

    async startVisibleSession(input): Promise<StartVisibleSessionResult> {
      const content = input.content?.trim();
      if (!content) {
        throw new AdapterError("invalid_input", "发送给 WorkBuddy 本地助理的正文不能为空");
      }
      const turnMessageId = input.messageId ?? randomUUID();
      const result = await dispatchToLocalAssistant(content, turnMessageId);
      if (result.status === "sent") {
        return {
          status: "started",
          session_id: WORKBUDDY_LOCAL_SESSION_ID,
          external_ref: result.external_ref,
          title: WORKBUDDY_LOCAL_SESSION_TITLE,
        };
      }
      return result;
    },

    async sendMessage(sessionId, text, opts): Promise<SendResult> {
      if (!isValidWorkBuddySessionId(sessionId)) {
        return {
          status: "rejected",
          reason: `WorkBuddy 本地助理仅支持单一共享会话（请传 ${WORKBUDDY_LOCAL_SESSION_ID}）`,
        };
      }
      const content = text?.trim();
      if (!content) {
        return { status: "rejected", reason: "发送正文不能为空" };
      }
      const turnMessageId = opts?.messageId ?? randomUUID();
      return await dispatchToLocalAssistant(content, turnMessageId);
    },

    async messageProgress(sessionId, message): Promise<MessageProgress> {
      if (!isValidWorkBuddySessionId(sessionId)) {
        return {
          status: "not_observed",
          turn_id: null,
          reply: null,
          truncated: false,
          note: `无效的 WorkBuddy 会话 ID（仅支持 ${WORKBUDDY_LOCAL_SESSION_ID}）`,
        };
      }

      const localTurn: WorkBuddyTurnRecord | null =
        turns.get(message.message_id) ??
        (message.external_ref ? turns.findByRemoteId(message.external_ref) : null);

      if (localTurn?.status === "completed") {
        const { reply, truncated } = formatReply(localTurn.reply);
        return {
          status: "completed",
          turn_id: localTurn.reply_message_id ?? localTurn.remote_message_id,
          reply,
          truncated,
          note: localTurn.note ?? "WorkBuddy 本地助理已完成本轮回复",
        };
      }
      if (localTurn?.status === "failed") {
        return {
          status: "failed",
          turn_id: localTurn.remote_message_id,
          reply: null,
          truncated: false,
          note: localTurn.note ?? "WorkBuddy 本地助理执行失败",
        };
      }

      const remoteId = localTurn?.remote_message_id ?? message.external_ref;
      const turnMode: WorkBuddyMode = localTurn?.mode ?? access.mode();
      if (remoteId) {
        try {
          const messages = await fetchReplyMessages({
            mode: turnMode,
            remoteMessageId: remoteId,
            createdAt: localTurn?.created_at ?? message.created_at,
            chatId: localTurn?.chat_id ?? null,
          });
          const summary = summarizeAssistantMessages(messages);
          if (summary.completed) {
            const saved = turns.upsert({
              message_id: message.message_id,
              remote_message_id: remoteId,
              mode: turnMode,
              chat_id: localTurn?.chat_id ?? null,
              status: "completed",
              reply: summary.reply ? summary.reply.slice(0, MAX_STORED_REPLY) : null,
              thinking: summary.thinking
                ? summary.thinking.slice(0, MAX_STORED_REPLY)
                : null,
              reply_message_id: summary.replyMessageId,
              permission_request: summary.permissionRequest,
              note: "WorkBuddy 本地助理已完成本轮回复",
              created_at: localTurn?.created_at ?? message.created_at,
              updated_at: now(),
            });
            if (activeTurn?.messageId === message.message_id) {
              activeTurn.release();
            }
            const { reply, truncated } = formatReply(saved.reply);
            return {
              status: "completed",
              turn_id: saved.reply_message_id ?? remoteId,
              reply,
              truncated,
              note: saved.note ?? "WorkBuddy 本地助理已完成本轮回复",
            };
          }
          if (summary.observed) {
            return {
              status: "observed",
              turn_id: summary.replyMessageId ?? remoteId,
              reply: null,
              truncated: false,
              note: summary.permissionRequest
                ? "WorkBuddy 本地助理正在等待权限或问卷确认，请在 WorkBuddy 桌面端核对处理"
                : "WorkBuddy 本地助理正在处理并生成回复，请稍后再查",
            };
          }
        } catch {
          /* 只读核对失败时回退展示本地记录状态 */
        }
      }

      if (!localTurn) {
        return {
          status: "not_observed",
          turn_id: remoteId ?? null,
          reply: null,
          truncated: false,
          note: "尚未观测到 WorkBuddy 本地助理回复，请稍后再查或核对桌面端",
        };
      }
      if (localTurn.status === "running" || localTurn.status === "observed") {
        return {
          status: "observed",
          turn_id: localTurn.reply_message_id ?? localTurn.remote_message_id,
          reply: null,
          truncated: false,
          note: localTurn.note ?? "WorkBuddy 本地助理正在生成回复，请稍后再查",
        };
      }
      return {
        status: "unknown",
        turn_id: localTurn.remote_message_id,
        reply: null,
        truncated: false,
        note:
          localTurn.note ??
          "WorkBuddy 本地助理回复结果未知，请勿自动重发，请在桌面端核对",
      };
    },

    async runPrompt() {
      return {
        status: "rejected",
        reason: "WorkBuddy 接入不支持 runPrompt 一次性命令行任务",
      };
    },

    async dispose() {
      disposeController.abort();
      if (pendingPolls.size > 0) {
        await Promise.allSettled([...pendingPolls]);
      }
    },
  };
}
