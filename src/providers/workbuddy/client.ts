import type { WorkBuddyCredentialStore } from "./credentials.js";
import type { WorkBuddyOAuthService } from "./oauth.js";
import {
  WorkBuddyApiError,
  type WorkBuddyContentBlock,
  type WorkBuddyListMessagesResult,
  type WorkBuddyMessage,
  type WorkBuddyOnlineResult,
  type WorkBuddySendMessageResult,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const REFRESH_SKEW_MS = 60_000;
const RATE_LIMIT_BACKOFFS_MS = [1000, 2000, 4000];

export interface WorkBuddyClientOptions {
  store: WorkBuddyCredentialStore;
  oauth: WorkBuddyOAuthService;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  refreshSkewMs?: number;
  rateLimitBackoffsMs?: readonly number[];
  onTokenExpired?: (message: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseContentBlocks(raw: unknown): {
  blocks: WorkBuddyContentBlock[];
  text: string;
  thinking: string | null;
} {
  const blocks: WorkBuddyContentBlock[] = [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];

  const pushBlock = (item: unknown) => {
    if (typeof item === "string") {
      if (item) {
        blocks.push({ type: "text", text: item });
        textParts.push(item);
      }
      return;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const obj = item as Record<string, unknown>;
    const type = typeof obj.type === "string" && obj.type.trim() ? obj.type.trim() : "text";
    const block: WorkBuddyContentBlock = { ...obj, type };
    blocks.push(block);
    const low = type.toLowerCase();
    if (low === "thinking" || low === "reasoning" || low === "thought") {
      const value =
        typeof obj.thinking === "string"
          ? obj.thinking
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.content === "string"
              ? obj.content
              : "";
      if (value) thinkingParts.push(value);
      return;
    }
    const value =
      typeof obj.text === "string"
        ? obj.text
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.markdown === "string"
            ? obj.markdown
            : "";
    if (value) textParts.push(value);
  };

  if (Array.isArray(raw)) {
    for (const item of raw) pushBlock(item);
  } else if (raw !== undefined && raw !== null) {
    pushBlock(raw);
  }

  return {
    blocks,
    text: textParts.join("\n").trim(),
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n").trim() : null,
  };
}

export function parseWorkBuddyMessage(raw: unknown): WorkBuddyMessage | null {
  const obj = asRecord(raw);
  const messageId = typeof obj.message_id === "string" ? obj.message_id.trim() : "";
  if (!messageId) return null;
  const role = typeof obj.role === "string" && obj.role.trim() ? obj.role.trim() : "assistant";
  const msgType = typeof obj.msg_type === "string" && obj.msg_type.trim() ? obj.msg_type.trim() : "text";
  const createdAt = typeof obj.created_at === "string" && obj.created_at.trim() ? obj.created_at.trim() : null;
  const parsedTime = createdAt ? Date.parse(createdAt) : NaN;
  const createdAtMs = Number.isFinite(parsedTime) ? parsedTime : null;
  const attachments = Array.isArray(obj.attachments) ? obj.attachments : [];
  const metadata = asRecord(obj.metadata);
  const { blocks, text, thinking } = parseContentBlocks(obj.content);

  const isPermissionRequest =
    msgType === "permission_request" ||
    msgType === "ask_question" ||
    metadata.permission_request !== undefined ||
    metadata.type === "permission_request" ||
    (typeof metadata.requestId === "string" && Array.isArray(metadata.questions));

  const rawState = String(metadata.state ?? metadata.status ?? "").toLowerCase();
  let isCompleted = false;
  if (role === "assistant") {
    if (
      metadata.is_final === false ||
      metadata.finished === false ||
      metadata.completed === false ||
      metadata.done === false ||
      ["running", "streaming", "pending", "in_progress", "thinking", "generating"].includes(rawState)
    ) {
      isCompleted = false;
    } else if (
      metadata.is_final === true ||
      metadata.finished === true ||
      metadata.completed === true ||
      metadata.done === true ||
      ["completed", "done", "finished", "final"].includes(rawState)
    ) {
      isCompleted = true;
    } else {
      isCompleted = text.length > 0 || attachments.length > 0;
    }
  }

  return {
    message_id: messageId,
    role,
    content: blocks,
    text,
    thinking,
    msg_type: msgType,
    created_at: createdAt,
    created_at_ms: createdAtMs,
    attachments,
    metadata,
    is_permission_request: isPermissionRequest,
    is_completed: isCompleted,
  };
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 30_000);
  return undefined;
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

export function createWorkBuddyClient({
  store,
  oauth,
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  refreshSkewMs = REFRESH_SKEW_MS,
  rateLimitBackoffsMs = RATE_LIMIT_BACKOFFS_MS,
  onTokenExpired,
}: WorkBuddyClientOptions) {
  async function resolveAccessToken(forceRefresh = false): Promise<{
    apiBaseUrl: string;
    accessToken: string;
  }> {
    const snapshot = store.read();
    if (!snapshot?.app) {
      throw new WorkBuddyApiError("not_configured", "尚未配置 WorkBuddy 开放平台应用凭据");
    }
    const tokens = snapshot.tokens;
    if (!tokens) {
      throw new WorkBuddyApiError("unauthorized", "尚未完成 WorkBuddy OAuth 2.1 授权");
    }
    if (forceRefresh || tokens.expires_at <= now() + refreshSkewMs) {
      if (!tokens.refresh_token) {
        const msg = "WorkBuddy OAuth 令牌已过期且无刷新令牌，请重新授权";
        onTokenExpired?.(msg);
        throw new WorkBuddyApiError("expired", msg);
      }
      try {
        const refreshed = await oauth.refreshAccessToken();
        return {
          apiBaseUrl: snapshot.app.api_base_url,
          accessToken: refreshed.access_token,
        };
      } catch (error) {
        if (error instanceof WorkBuddyApiError && error.code === "expired") {
          onTokenExpired?.(error.message);
        }
        throw error;
      }
    }
    return {
      apiBaseUrl: snapshot.app.api_base_url,
      accessToken: tokens.access_token,
    };
  }

  async function requestOpenApi(
    method: "GET" | "POST",
    pathWithQuery: string,
    payload?: Record<string, unknown>,
    options?: { signal?: AbortSignal; retryRateLimit?: boolean; timeoutMs?: number },
  ): Promise<{ data: Record<string, unknown>; requestId: string | null }> {
    const retryRateLimit = options?.retryRateLimit === true && method === "GET";
    let refreshedOnce = false;
    let rateAttempt = 0;

    while (true) {
      const { apiBaseUrl, accessToken } = await resolveAccessToken(false);
      const url = `${apiBaseUrl}${pathWithQuery}`;
      const effectiveTimeout = options?.timeoutMs ?? timeoutMs;
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(new Error("timeout")), effectiveTimeout);
      timeoutTimer.unref?.();
      const onExternalAbort = () => controller.abort(options?.signal?.reason ?? new Error("aborted"));
      if (options?.signal) {
        if (options.signal.aborted) {
          clearTimeout(timeoutTimer);
          throw new WorkBuddyApiError("timeout", "WorkBuddy 请求已取消");
        }
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json",
            ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
          signal: controller.signal,
          redirect: "error",
        });
      } catch (error) {
        clearTimeout(timeoutTimer);
        options?.signal?.removeEventListener("abort", onExternalAbort);
        const abortedByTimeout =
          controller.signal.aborted && (!options?.signal || !options.signal.aborted);
        if (abortedByTimeout || (error as { name?: string })?.name === "TimeoutError") {
          throw new WorkBuddyApiError(
            "timeout",
            "WorkBuddy 开放平台接口请求超时",
          );
        }
        throw new WorkBuddyApiError(
          "network",
          "无法连接 WorkBuddy 开放平台接口，请检查网络与 api_base_url",
        );
      }
      clearTimeout(timeoutTimer);
      options?.signal?.removeEventListener("abort", onExternalAbort);

      let parsedBody: unknown = null;
      try {
        parsedBody = await response.json();
      } catch {
        parsedBody = null;
      }
      const envelope = asRecord(parsedBody);
      const requestId =
        typeof envelope.request_id === "string" && envelope.request_id.trim()
          ? envelope.request_id.trim()
          : null;
      const errCode = String(envelope.error ?? envelope.code ?? "").toLowerCase();
      const errMsg = store.sanitize(
        String(envelope.msg ?? envelope.error_description ?? envelope.message ?? ""),
      );

      if (response.status === 401) {
        if (!refreshedOnce && store.read()?.tokens?.refresh_token) {
          refreshedOnce = true;
          try {
            await oauth.refreshAccessToken();
            continue;
          } catch (error) {
            if (error instanceof WorkBuddyApiError && error.code === "expired") {
              onTokenExpired?.(error.message);
            }
            throw error;
          }
        }
        const msg = `WorkBuddy 授权已过期或无效（HTTP 401）${errMsg ? `：${errMsg}` : ""}，请重新授权`;
        onTokenExpired?.(msg);
        throw new WorkBuddyApiError("expired", msg, { httpStatus: 401 });
      }

      if (response.status === 403) {
        const scopeHint =
          errCode.includes("insufficient_scope")
            ? "（请确认授权包含 user.localassistant.readable 与 user.localassistant.invokable 权限）"
            : "";
        throw new WorkBuddyApiError(
          "forbidden",
          `WorkBuddy 本地助理权限不足或访问被拒绝（HTTP 403）${scopeHint}${errMsg ? `：${errMsg}` : ""}`,
          { httpStatus: 403 },
        );
      }

      if (response.status === 429) {
        const retryAfterMs =
          parseRetryAfterMs(response.headers) ?? rateLimitBackoffsMs[rateAttempt];
        if (retryRateLimit && rateAttempt < rateLimitBackoffsMs.length) {
          rateAttempt++;
          await sleep(retryAfterMs ?? 1000, options?.signal);
          continue;
        }
        throw new WorkBuddyApiError(
          "rate_limited",
          `WorkBuddy 开放平台接口限流（HTTP 429），请稍后重试${errMsg ? `：${errMsg}` : ""}`,
          { httpStatus: 429, retryAfterMs },
        );
      }

      if (!response.ok) {
        const combined = `${errCode} ${errMsg}`.toLowerCase();
        if (
          combined.includes("offline") ||
          combined.includes("not online") ||
          combined.includes("离线")
        ) {
          throw new WorkBuddyApiError(
            "offline",
            `WorkBuddy PC 本地助理当前离线${errMsg ? `：${errMsg}` : ""}`,
            { httpStatus: response.status },
          );
        }
        throw new WorkBuddyApiError(
          "server_error",
          `WorkBuddy 开放平台返回异常（HTTP ${response.status}）${errMsg ? `：${errMsg}` : ""}`,
          { httpStatus: response.status },
        );
      }

      if (typeof envelope.code === "number" && envelope.code !== 0) {
        const lowMsg = errMsg.toLowerCase();
        if (lowMsg.includes("offline") || lowMsg.includes("离线")) {
          throw new WorkBuddyApiError(
            "offline",
            `WorkBuddy PC 本地助理当前离线${errMsg ? `：${errMsg}` : ""}`,
          );
        }
        throw new WorkBuddyApiError(
          "server_error",
          `WorkBuddy 开放平台返回业务错误（code=${envelope.code}）${errMsg ? `：${errMsg}` : ""}`,
        );
      }

      const data = asRecord(envelope.data ?? envelope);
      return { data, requestId };
    }
  }

  return {
    async checkOnline(options?: { signal?: AbortSignal }): Promise<WorkBuddyOnlineResult> {
      const { data, requestId } = await requestOpenApi(
        "GET",
        "/openapi/v2/localassistant",
        undefined,
        { signal: options?.signal, retryRateLimit: true },
      );
      if (typeof data.online !== "boolean") {
        throw new WorkBuddyApiError(
          "invalid_response",
          "WorkBuddy 在线状态响应缺少 online 布尔字段",
        );
      }
      return { online: data.online, request_id: requestId };
    },

    async sendMessage(
      input: { content: string; msg_type?: "text" | "permission_response" },
      options?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<WorkBuddySendMessageResult> {
      const msgType = input.msg_type ?? "text";
      const { data, requestId } = await requestOpenApi(
        "POST",
        "/openapi/v2/localassistant/message",
        { content: input.content, msg_type: msgType },
        { signal: options?.signal, timeoutMs: options?.timeoutMs },
      );
      const messageId = typeof data.message_id === "string" ? data.message_id.trim() : "";
      if (!messageId) {
        throw new WorkBuddyApiError(
          "invalid_response",
          "WorkBuddy 发送响应缺少 message_id",
        );
      }
      return { message_id: messageId, request_id: requestId };
    },

    async listMessages(
      query: { message_id?: string; limit?: number; offset?: number } = {},
      options?: { signal?: AbortSignal },
    ): Promise<WorkBuddyListMessagesResult> {
      const params = new URLSearchParams();
      if (query.message_id) {
        params.set("message_id", query.message_id);
      } else {
        if (query.limit !== undefined) {
          params.set("limit", String(Math.min(Math.max(Math.trunc(query.limit), 1), 100)));
        }
        if (query.offset !== undefined) {
          params.set("offset", String(Math.max(Math.trunc(query.offset), 0)));
        }
      }
      const qs = params.toString();
      const { data, requestId } = await requestOpenApi(
        "GET",
        `/openapi/v2/localassistant/message${qs ? `?${qs}` : ""}`,
        undefined,
        { signal: options?.signal, retryRateLimit: true },
      );
      const rawMessages = Array.isArray(data.messages) ? data.messages : [];
      const messages: WorkBuddyMessage[] = [];
      for (const item of rawMessages) {
        const parsed = parseWorkBuddyMessage(item);
        if (parsed) messages.push(parsed);
      }
      return { messages, request_id: requestId };
    },
  };
}

export type WorkBuddyClient = ReturnType<typeof createWorkBuddyClient>;
