import type { RelayStore } from "../storage/index.js";
import type { DshSessionStatus } from "./dsh-sessions.js";

export const NOTIFICATION_STATUS_PATH = "/api/agent-relay/notifications/status";
export const NOTIFICATION_PROGRESS_PATH = "/api/agent-relay/notifications/progress";

const MAX_PROGRESS_REPLY = 8_000;
const SUSPECTED_UNRECEIVED_SECONDS = 60;

export interface DshSessionEventLike {
  type: string;
  data: unknown;
}

export interface DshNotificationProgressInspector {
  sessionStatus?(sessionId: string): Promise<DshSessionStatus>;
  agentRuntime?(sessionId: string): Promise<"idle" | "busy" | "unknown">;
  readSession(sessionId: string): Promise<{ events: readonly DshSessionEventLike[] }>;
}

function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = (block as { text: string }).text.trim();
      if (text) parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function isMatchingDeliveryEvent(event: DshSessionEventLike, deliveryKey: string): boolean {
  const data = event.data as { id?: unknown; inserted?: readonly { id?: unknown }[] } | null;
  if (!data || typeof data !== "object") return false;
  if (event.type === "user/message" && data.id === deliveryKey) return true;
  if (
    event.type === "agent/inbox/spliced" &&
    Array.isArray(data.inserted) &&
    data.inserted.some((item) => item && item.id === deliveryKey)
  ) {
    return true;
  }
  return false;
}

function clipReply(text: string): { reply: string; truncated: boolean } {
  if (text.length <= MAX_PROGRESS_REPLY) return { reply: text, truncated: false };
  return { reply: text.slice(0, MAX_PROGRESS_REPLY), truncated: true };
}

function inspectDshTurnEvents(
  events: readonly DshSessionEventLike[],
  deliveryKey: string,
  runtime: "idle" | "busy" | "unknown",
): {
  status: "not_observed" | "running" | "observed" | "completed" | "failed" | "unknown";
  reply: string | null;
  truncated: boolean;
  note: string;
} {
  let admittedIndex = -1;
  let userMessageIndex = -1;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (!isMatchingDeliveryEvent(ev, deliveryKey)) continue;
    if (admittedIndex < 0) admittedIndex = i;
    if (ev.type === "user/message") userMessageIndex = i;
  }
  if (admittedIndex < 0) {
    return {
      status: "not_observed",
      reply: null,
      truncated: false,
      note: "尚未在目标 DSH 会话记录中观察到该通知",
    };
  }
  const startIndex = userMessageIndex >= 0 ? userMessageIndex : admittedIndex;
  const replies: string[] = [];
  for (let i = startIndex + 1; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "user/message") {
      const data = ev.data as { id?: unknown } | null;
      if (data?.id !== deliveryKey) {
        // 已进入后续其他用户消息；若之前未记录 turn/end，按已有回复或 unknown 收口。
        break;
      }
      continue;
    }
    if (ev.type === "assistant/message") {
      const data = ev.data as { message?: { content?: unknown }; content?: unknown } | null;
      const text = extractTextBlocks(data?.message?.content ?? data?.content);
      if (text) replies.push(text);
      continue;
    }
    if (ev.type === "turn/end") {
      const reason = (ev.data as { reason?: { kind?: unknown; error?: { message?: unknown } } } | null)?.reason;
      const kind = typeof reason?.kind === "string" ? reason.kind : "completed";
      const joined = replies.length ? replies[replies.length - 1]! : "";
      const clipped = joined ? clipReply(joined) : { reply: null, truncated: false };
      if (kind === "completed") {
        return {
          status: "completed",
          reply: clipped.reply,
          truncated: clipped.truncated,
          note: clipped.reply ? "DSH 已完成本轮处理" : "DSH 已完成本轮处理（无文本回复）",
        };
      }
      const errMsg =
        typeof reason?.error?.message === "string" && reason.error.message.trim()
          ? `：${reason.error.message.trim().slice(0, 200)}`
          : "";
      return {
        status: "failed",
        reply: clipped.reply,
        truncated: clipped.truncated,
        note: `DSH 本轮处理未正常完成（${kind}${errMsg}）`,
      };
    }
  }
  const latest = replies.length ? clipReply(replies[replies.length - 1]!) : { reply: null, truncated: false };
  if (runtime === "busy") {
    return {
      status: "running",
      reply: latest.reply,
      truncated: latest.truncated,
      note: "通知已进入 DSH 会话，DSH 正在处理中",
    };
  }
  return {
    status: "observed",
    reply: latest.reply,
    truncated: latest.truncated,
    note:
      userMessageIndex < 0
        ? "通知已进入 DSH 收件箱，等待开始处理"
        : "通知已进入 DSH 会话，尚未观察到本轮结束事件",
  };
}

function buildDshDeliveryHint({
  deliveryStatus,
  progressStatus,
  targetRuntime,
  elapsedSeconds,
}: {
  deliveryStatus: string;
  progressStatus: string;
  targetRuntime: string;
  elapsedSeconds: number;
}): { suspectedUnreceived: boolean; hint: string | null } {
  if (deliveryStatus === "muted") {
    return { suspectedUnreceived: false, hint: "该来源默认推送已在 DSH 侧被屏蔽，不会自动投递" };
  }
  if (deliveryStatus === "failed" || deliveryStatus === "exhausted") {
    return { suspectedUnreceived: false, hint: "通知投递失败或重试次数已耗尽，请检查目标 DSH 会话状态" };
  }
  if (progressStatus === "completed" || progressStatus === "failed") {
    return { suspectedUnreceived: false, hint: null };
  }
  if (targetRuntime === "archived") {
    return { suspectedUnreceived: false, hint: "目标 DSH 会话已归档，请先恢复该会话或改发其他未归档会话" };
  }
  if (targetRuntime === "missing") {
    return { suspectedUnreceived: false, hint: "目标 DSH 会话不存在或已删除" };
  }
  if (deliveryStatus === "pending" || deliveryStatus === "delivering") {
    return {
      suspectedUnreceived: false,
      hint:
        targetRuntime === "busy"
          ? "目标 DSH 会话正在处理中，通知已排队等待空闲后自动投递，请稍后再查，不要重发"
          : "通知正在等待投递到 DSH 会话，请稍后再查，不要重发",
    };
  }
  if (progressStatus === "running" || progressStatus === "observed") {
    return {
      suspectedUnreceived: false,
      hint:
        targetRuntime === "busy"
          ? "DSH 正在处理该通知，请稍后再查"
          : "通知已进入 DSH 会话，请稍后再查处理结果",
    };
  }
  if (
    deliveryStatus === "delivered" &&
    progressStatus === "not_observed" &&
    targetRuntime === "idle" &&
    elapsedSeconds >= SUSPECTED_UNRECEIVED_SECONDS
  ) {
    return {
      suspectedUnreceived: true,
      hint: "DSH 会话当前空闲且超过 60 秒未在会话记录中观测到该通知，疑似未生效；请核对 DSH 会话或确认后用新 request_id 重发",
    };
  }
  if (deliveryStatus === "delivered" && progressStatus === "not_observed") {
    return {
      suspectedUnreceived: false,
      hint:
        targetRuntime === "busy"
          ? "目标 DSH 会话正在处理中，请稍后再查，不要重发"
          : "通知已确认投递，正在等待 DSH 写入并处理，请稍后再查",
    };
  }
  return { suspectedUnreceived: false, hint: null };
}

// 仅读取持久化投递事实与只读 DSH 会话记录；不 drain、不修改关注或路由、不唤醒模型。
export function createNotificationStatusRoutes({
  store,
  credentials,
  inspector,
  now = Date.now,
}: {
  store: RelayStore;
  credentials: { verify(token: string): boolean };
  inspector?: DshNotificationProgressInspector;
  now?: () => number;
}) {
  async function parseRequestId(request: Request): Promise<string | Response> {
    if (request.method !== "POST") return new Response("方法不支持", { status: 405 });
    const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
    if (!credentials.verify(token)) return new Response("凭证无效", { status: 401 });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
      return new Response("需要 application/json", { status: 415 });
    let input: unknown;
    try {
      input = await request.json();
    } catch {
      return new Response("JSON 无效", { status: 400 });
    }
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => k !== "request_id") ||
      typeof (input as { request_id?: unknown }).request_id !== "string" ||
      !(input as { request_id: string }).request_id.trim() ||
      (input as { request_id: string }).request_id.length > 1000
    ) {
      return new Response("查询仅接受原 request_id", { status: 400 });
    }
    return (input as { request_id: string }).request_id;
  }

  function locateRecord(id: string) {
    const targeted = store.targetedNotifications.get(id);
    if (targeted) {
      return {
        request_id: id,
        targeted: true,
        agent: targeted.agent as string | null,
        external_session_id: targeted.external_session_id as string | null,
        dsh_session_id: targeted.dsh_session_id as string | null,
        delivery_status: targeted.state as string,
        delivery_key: targeted.delivery_key as string | null,
        batch_id: null as string | null,
        attempts: targeted.attempts,
        retry_at: targeted.retry_at,
        processed_at: null as number | null,
        created_at: targeted.created_at,
      };
    }
    const event = store.bridge.event(`push:${id}`);
    if (event) {
      const route = store.bridge.routeById(event.bridge_id);
      const batch = event.batch_id ? store.bridge.batch(event.batch_id) : null;
      return {
        request_id: id,
        targeted: false,
        agent: (route?.agent ?? null) as string | null,
        external_session_id: (route?.external_session_id ?? null) as string | null,
        dsh_session_id: (batch?.dsh_session_id ?? route?.dsh_session_id ?? null) as string | null,
        delivery_status:
          event.processed_at !== null
            ? "processed"
            : route?.muted
              ? "muted"
              : (batch?.state ?? (event.batch_id ? "unknown" : "pending")),
        delivery_key: batch?.id ?? null,
        batch_id: event.batch_id,
        attempts: batch?.attempts ?? 0,
        retry_at: batch?.retry_at ?? null,
        processed_at: event.processed_at,
        created_at: event.created_at,
      };
    }
    // 兼容会话桥梁之前按 request_id 创建的一次性 push。
    const subscription = store.subscriptions.get(`push:${id}`);
    const notice = subscription ? store.notifications.getBySubscription(subscription.id) : null;
    if (notice) {
      return {
        request_id: id,
        targeted: false,
        agent: subscription!.agent as string | null,
        external_session_id: subscription!.external_session_id as string | null,
        dsh_session_id: subscription!.dsh_session_id as string | null,
        delivery_status: notice.delivery_status as string,
        delivery_key: notice.delivery_key as string | null,
        batch_id: null as string | null,
        attempts: notice.delivery_attempts,
        retry_at: notice.next_attempt_at,
        processed_at: null as number | null,
        created_at: notice.created_at,
      };
    }
    return null;
  }

  return {
    [NOTIFICATION_STATUS_PATH]: async (request: Request): Promise<Response> => {
      const id = await parseRequestId(request);
      if (id instanceof Response) return id;
      const record = locateRecord(id);
      if (!record) {
        return Response.json(
          { error: "未找到原通知记录；可能尚未受理、记录已清理或旧通知没有 request_id，不代表已完成" },
          { status: 404 },
        );
      }
      if (record.targeted) {
        return Response.json({
          request_id: record.request_id,
          targeted: true,
          agent: record.agent,
          external_session_id: record.external_session_id,
          dsh_session_id: record.dsh_session_id,
          delivery_status: record.delivery_status,
          attempts: record.attempts,
          retry_at: record.retry_at,
          created_at: record.created_at,
        });
      }
      if (record.batch_id !== null || record.processed_at !== null || store.bridge.event(`push:${id}`)) {
        return Response.json({
          request_id: record.request_id,
          targeted: false,
          agent: record.agent,
          external_session_id: record.external_session_id,
          dsh_session_id: record.dsh_session_id,
          delivery_status: record.delivery_status,
          batch_id: record.batch_id,
          attempts: record.attempts,
          retry_at: record.retry_at,
          processed_at: record.processed_at,
          created_at: record.created_at,
        });
      }
      return Response.json({
        request_id: record.request_id,
        targeted: false,
        agent: record.agent,
        external_session_id: record.external_session_id,
        dsh_session_id: record.dsh_session_id,
        delivery_status: record.delivery_status,
        attempts: record.attempts,
        retry_at: record.retry_at,
        created_at: record.created_at,
      });
    },

    [NOTIFICATION_PROGRESS_PATH]: async (request: Request): Promise<Response> => {
      const id = await parseRequestId(request);
      if (id instanceof Response) return id;
      const record = locateRecord(id);
      if (!record) {
        return Response.json(
          { error: "未找到原通知记录；可能尚未受理、记录已清理或旧通知没有 request_id，不代表已完成" },
          { status: 404 },
        );
      }
      const observedAt = now();
      const elapsedSeconds = Math.max(0, Math.floor((observedAt - record.created_at) / 1000));
      let targetRuntime: "idle" | "busy" | "archived" | "missing" | "unknown" = "unknown";
      let progress: {
        status: "not_observed" | "running" | "observed" | "completed" | "failed" | "unknown";
        reply: string | null;
        truncated: boolean;
        note: string;
      } = {
        status:
          record.delivery_status === "failed" || record.delivery_status === "exhausted"
            ? "failed"
            : record.delivery_status === "processed"
              ? "completed"
              : "not_observed",
        reply: null,
        truncated: false,
        note:
          record.delivery_status === "processed"
            ? "DSH 已确认处理该通知批次"
            : record.delivery_status === "muted"
              ? "该来源通知已被屏蔽"
              : "通知尚未投递到 DSH 会话",
      };

      if (inspector && record.dsh_session_id) {
        let sessionStatus: DshSessionStatus | "unknown" = "available";
        if (inspector.sessionStatus) {
          sessionStatus = await inspector.sessionStatus(record.dsh_session_id).catch(() => "unknown" as const);
        }
        if (sessionStatus === "archived" || sessionStatus === "missing") {
          targetRuntime = sessionStatus;
        } else {
          const liveRuntime: "idle" | "busy" | "unknown" = inspector.agentRuntime
            ? await inspector.agentRuntime(record.dsh_session_id).catch(() => "unknown" as const)
            : "unknown";
          targetRuntime = liveRuntime;
          if (record.delivery_key && record.delivery_status !== "muted") {
            try {
              const log = await inspector.readSession(record.dsh_session_id);
              const inspected = inspectDshTurnEvents(log.events, record.delivery_key, liveRuntime);
              // 若批次已明确 processed 但事件窗口里读到了回复，优先保留 completed 与回复正文。
              if (record.delivery_status === "processed" && inspected.status !== "completed" && inspected.status !== "failed") {
                progress = {
                  status: "completed",
                  reply: inspected.reply,
                  truncated: inspected.truncated,
                  note: "DSH 已确认处理该通知批次",
                };
              } else if (
                (record.delivery_status === "failed" || record.delivery_status === "exhausted") &&
                inspected.status === "not_observed"
              ) {
                progress = {
                  status: "failed",
                  reply: null,
                  truncated: false,
                  note: "通知投递失败或重试已耗尽，未在目标 DSH 会话中观察到该通知",
                };
              } else {
                progress = inspected;
              }
            } catch {
              progress = {
                status:
                  record.delivery_status === "processed"
                    ? "completed"
                    : record.delivery_status === "failed" || record.delivery_status === "exhausted"
                      ? "failed"
                      : "unknown",
                reply: null,
                truncated: false,
                note: "无法读取 DSH 会话记录，请稍后重试",
              };
            }
          }
        }
      }

      const { suspectedUnreceived, hint } = buildDshDeliveryHint({
        deliveryStatus: record.delivery_status,
        progressStatus: progress.status,
        targetRuntime,
        elapsedSeconds,
      });

      return Response.json({
        request_id: record.request_id,
        targeted: record.targeted,
        agent: record.agent,
        external_session_id: record.external_session_id,
        dsh_session_id: record.dsh_session_id,
        delivery_status: record.delivery_status,
        target_runtime: targetRuntime,
        elapsed_seconds: elapsedSeconds,
        observed_at: observedAt,
        suspected_unreceived: suspectedUnreceived,
        delivery_hint: hint,
        progress,
      });
    },
  };
}
