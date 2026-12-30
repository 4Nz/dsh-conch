import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { WorkBuddyCredentialStore } from "./credentials.js";
import {
  WORKBUDDY_OAUTH_SCOPE,
  WorkBuddyApiError,
  type WorkBuddyTokenSet,
} from "./types.js";

const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export interface PendingOAuthSession {
  state: string;
  codeVerifier: string;
  authorizeUrl: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
  callbackListening: boolean;
}

export interface WorkBuddyOAuthOptions {
  store: WorkBuddyCredentialStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
  pendingTtlMs?: number;
  onAuthorized?: (tokens: WorkBuddyTokenSet) => void;
  onAuthError?: (error: Error) => void;
}

export function generatePkce(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function callbackHtml(title: string, detail: string, ok: boolean): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;margin:0;padding:40px 20px;background:#f7f8fa;color:#1f2328}
  .card{max-width:460px;margin:0 auto;background:#fff;border:1px solid #d8dee4;border-radius:12px;padding:24px}
  h1{font-size:18px;margin:0 0 10px;color:${ok ? "#14805e" : "#bc3939"}}
  p{font-size:14px;line-height:1.6;margin:0;color:#57606a}
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

function extractTokenPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkBuddyApiError("invalid_response", "WorkBuddy OAuth 令牌响应格式无效");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.access_token === "string") return obj;
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    const data = obj.data as Record<string, unknown>;
    if (typeof data.access_token === "string") return data;
  }
  throw new WorkBuddyApiError("invalid_response", "WorkBuddy OAuth 响应缺少 access_token");
}

function parseCallbackInput(rawInput: string): {
  code: string | null;
  state: string | null;
  error: string | null;
  errorDescription: string | null;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new TypeError("请粘贴回调 URL 或授权码（code）");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new TypeError("回调 URL 格式无效，请完整复制浏览器地址栏中的回调链接");
    }
    return {
      code: url.searchParams.get("code")?.trim() || null,
      state: url.searchParams.get("state")?.trim() || null,
      error: url.searchParams.get("error")?.trim() || null,
      errorDescription: url.searchParams.get("error_description")?.trim() || null,
    };
  }
  if (trimmed.includes("code=") || trimmed.includes("error=")) {
    const qs = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    const params = new URLSearchParams(qs);
    return {
      code: params.get("code")?.trim() || null,
      state: params.get("state")?.trim() || null,
      error: params.get("error")?.trim() || null,
      errorDescription: params.get("error_description")?.trim() || null,
    };
  }
  return { code: trimmed, state: null, error: null, errorDescription: null };
}

export function createWorkBuddyOAuth({
  store,
  fetchImpl = fetch,
  now = Date.now,
  pendingTtlMs = PENDING_AUTH_TTL_MS,
  onAuthorized,
  onAuthError,
}: WorkBuddyOAuthOptions) {
  let pending: PendingOAuthSession | null = null;
  let callbackServer: Server | null = null;
  let expireTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInFlight: Promise<WorkBuddyTokenSet> | null = null;

  function stopCallbackServer(): void {
    if (expireTimer) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
    if (callbackServer) {
      const server = callbackServer;
      callbackServer = null;
      try {
        server.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
  }

  function clearPending(): void {
    stopCallbackServer();
    pending = null;
  }

  function getActivePending(): PendingOAuthSession | null {
    if (!pending) return null;
    if (now() >= pending.expiresAt) {
      clearPending();
      return null;
    }
    return pending;
  }

  async function requestToken(
    params: URLSearchParams,
    mode: "exchange" | "refresh",
  ): Promise<WorkBuddyTokenSet> {
    const snapshot = store.read();
    const app = snapshot?.app;
    if (!app) {
      throw new WorkBuddyApiError("not_configured", "尚未配置 WorkBuddy 开放平台应用凭据");
    }
    const tokenUrl = `${app.api_base_url}/openapi/v2/token`;
    let response: Response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: params.toString(),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      const isTimeout = (error as { name?: string })?.name === "TimeoutError";
      throw new WorkBuddyApiError(
        isTimeout ? "timeout" : "network",
        isTimeout
          ? "请求 WorkBuddy OAuth 令牌超时，请检查网络连接后重试"
          : "无法连接 WorkBuddy 开放平台令牌接口，请检查网络与 api_base_url 配置",
      );
    }

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const obj =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const apiErr =
      typeof obj?.error === "string"
        ? obj.error
        : typeof obj?.msg === "string"
          ? obj.msg
          : "";
    const apiDesc =
      typeof obj?.error_description === "string" ? obj.error_description : "";

    if (!response.ok) {
      const detail = store.sanitize([apiErr, apiDesc].filter(Boolean).join("："));
      if (response.status === 429) {
        throw new WorkBuddyApiError(
          "rate_limited",
          "WorkBuddy OAuth 接口限流（HTTP 429），请稍后重试",
          { httpStatus: 429 },
        );
      }
      if (mode === "refresh" && [400, 401, 403].includes(response.status)) {
        throw new WorkBuddyApiError(
          "expired",
          `WorkBuddy 授权已失效或刷新令牌被拒绝，请重新完成 OAuth 授权${detail ? `（${detail}）` : ""}`,
          { httpStatus: response.status },
        );
      }
      if ([400, 401, 403].includes(response.status)) {
        throw new WorkBuddyApiError(
          "unauthorized",
          `WorkBuddy OAuth 换取令牌失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
          { httpStatus: response.status },
        );
      }
      throw new WorkBuddyApiError(
        "server_error",
        `WorkBuddy 开放平台服务暂不可用（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
        { httpStatus: response.status },
      );
    }

    if (typeof obj?.code === "number" && obj.code !== 0) {
      const detail = store.sanitize(String(obj.msg ?? obj.error ?? ""));
      throw new WorkBuddyApiError(
        mode === "refresh" ? "expired" : "unauthorized",
        `WorkBuddy OAuth 接口返回错误（code=${obj.code}）${detail ? `：${detail}` : ""}`,
      );
    }

    const payload = extractTokenPayload(body);
    const accessToken = String(payload.access_token).trim();
    if (!accessToken) {
      throw new WorkBuddyApiError("invalid_response", "WorkBuddy OAuth 返回空的 access_token");
    }
    const rawExpiresIn = Number(payload.expires_in);
    const expiresInSeconds =
      Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : 3600;
    const prevTokens = snapshot.tokens;
    const refreshToken =
      typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : mode === "refresh"
          ? (prevTokens?.refresh_token ?? null)
          : null;
    const scope =
      typeof payload.scope === "string" && payload.scope.trim()
        ? payload.scope.trim()
        : mode === "refresh"
          ? (prevTokens?.scope ?? WORKBUDDY_OAUTH_SCOPE)
          : WORKBUDDY_OAUTH_SCOPE;
    const openId =
      typeof payload.open_id === "string" && payload.open_id.trim()
        ? payload.open_id.trim()
        : mode === "refresh"
          ? (prevTokens?.open_id ?? null)
          : null;
    const tokenType =
      typeof payload.token_type === "string" && payload.token_type.trim()
        ? payload.token_type.trim()
        : "Bearer";
    const ts = now();
    const tokens: WorkBuddyTokenSet = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: ts + Math.round(expiresInSeconds * 1000),
      scope,
      open_id: openId,
      token_type: tokenType,
      updated_at: ts,
    };
    store.saveTokens(tokens);
    return tokens;
  }

  async function exchangeCode(
    code: string,
    codeVerifier?: string | null,
  ): Promise<WorkBuddyTokenSet> {
    const snapshot = store.read();
    const app = snapshot?.app;
    if (!app) {
      throw new WorkBuddyApiError("not_configured", "尚未配置 WorkBuddy 开放平台应用凭据");
    }
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: app.client_id,
      client_secret: app.client_secret,
      redirect_uri: app.redirect_uri,
    });
    if (codeVerifier) {
      params.set("code_verifier", codeVerifier);
    }
    const tokens = await requestToken(params, "exchange");
    clearPending();
    onAuthorized?.(tokens);
    return tokens;
  }

  async function startLoopbackListener(redirectUrl: URL): Promise<boolean> {
    const host = redirectUrl.hostname.toLowerCase();
    if (redirectUrl.protocol !== "http:" || !LOOPBACK_HOSTS.has(host)) {
      return false;
    }
    const port = Number(redirectUrl.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return false;
    }
    const expectedPath = redirectUrl.pathname || "/";
    const server = createServer((req, res) => {
      if (req.method !== "GET" || !req.url) {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }
      const incoming = new URL(req.url, `http://127.0.0.1:${port}`);
      if (incoming.pathname !== expectedPath) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const active = getActivePending();
      if (!active) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(callbackHtml("授权会话已过期", "请返回 DSH 重新发起 WorkBuddy OAuth 授权。", false));
        return;
      }
      const errParam = incoming.searchParams.get("error");
      if (errParam) {
        const desc = incoming.searchParams.get("error_description") ?? errParam;
        clearPending();
        const err = new WorkBuddyApiError(
          "unauthorized",
          `WorkBuddy 授权未通过：${store.sanitize(desc)}`,
        );
        onAuthError?.(err);
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(callbackHtml("授权未完成", store.sanitize(desc), false));
        return;
      }
      const code = incoming.searchParams.get("code")?.trim() ?? "";
      const state = incoming.searchParams.get("state")?.trim() ?? "";
      if (!code || !state || !safeEqual(state, active.state)) {
        const err = new WorkBuddyApiError(
          "unauthorized",
          "WorkBuddy OAuth 回调校验失败（state 不匹配或缺少 code），已拒绝以防范 CSRF",
        );
        onAuthError?.(err);
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(callbackHtml("安全校验失败", "授权回调的 state 参数不匹配，请返回 DSH 重新发起授权。", false));
        return;
      }
      void exchangeCode(code, active.codeVerifier)
        .then(() => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            callbackHtml(
              "WorkBuddy 授权成功",
              "已完成 OAuth 2.1 令牌换取并安全保存至本机。你可以关闭此页面并返回 DSH 检测连通性。",
              true,
            ),
          );
        })
        .catch((error) => {
          const err = error instanceof Error ? error : new Error(String(error));
          onAuthError?.(err);
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            callbackHtml(
              "令牌换取失败",
              store.sanitize(err.message),
              false,
            ),
          );
        });
    });

    const bound = await new Promise<boolean>((resolve) => {
      const onError = () => {
        try {
          server.close();
        } catch {
          /* 忽略 */
        }
        resolve(false);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        resolve(true);
      });
    });
    if (!bound) return false;
    callbackServer = server;
    return true;
  }

  return {
    pending(): PendingOAuthSession | null {
      return getActivePending();
    },

    async startAuthorization(): Promise<PendingOAuthSession> {
      const snapshot = store.read();
      const app = snapshot?.app;
      if (!app) {
        throw new WorkBuddyApiError("not_configured", "尚未配置 WorkBuddy 开放平台应用凭据，请先填写 client_id、client_secret 与 redirect_uri");
      }
      clearPending();
      const state = randomBytes(24).toString("base64url");
      const pkce = generatePkce();
      const redirectUrl = new URL(app.redirect_uri);
      const callbackListening = await startLoopbackListener(redirectUrl);

      const authorize = new URL(`${app.api_base_url}/openapi/v2/authorize`);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", app.client_id);
      authorize.searchParams.set("redirect_uri", app.redirect_uri);
      authorize.searchParams.set("scope", WORKBUDDY_OAUTH_SCOPE);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("code_challenge", pkce.codeChallenge);
      authorize.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);

      const createdAt = now();
      const session: PendingOAuthSession = {
        state,
        codeVerifier: pkce.codeVerifier,
        authorizeUrl: authorize.toString(),
        redirectUri: app.redirect_uri,
        createdAt,
        expiresAt: createdAt + pendingTtlMs,
        callbackListening,
      };
      pending = session;
      expireTimer = setTimeout(() => {
        if (pending === session) clearPending();
      }, pendingTtlMs);
      expireTimer.unref?.();
      return session;
    },

    async completeManualCallback(rawInput: string): Promise<WorkBuddyTokenSet> {
      const parsed = parseCallbackInput(rawInput);
      if (parsed.error) {
        clearPending();
        throw new WorkBuddyApiError(
          "unauthorized",
          `WorkBuddy 授权被拒绝：${store.sanitize(parsed.errorDescription || parsed.error)}`,
        );
      }
      if (!parsed.code) {
        throw new TypeError("未在回调内容中找到有效的授权码（code）");
      }
      const active = getActivePending();
      if (parsed.state) {
        if (!active || !safeEqual(parsed.state, active.state)) {
          throw new WorkBuddyApiError(
            "unauthorized",
            "回调中的 state 与当前待授权会话不匹配（可能已过期或非本次授权），请重新发起授权",
          );
        }
      }
      return await exchangeCode(parsed.code, active?.codeVerifier ?? null);
    },

    async refreshAccessToken(): Promise<WorkBuddyTokenSet> {
      if (refreshInFlight) return await refreshInFlight;
      const snapshot = store.read();
      const app = snapshot?.app;
      if (!app) {
        throw new WorkBuddyApiError("not_configured", "尚未配置 WorkBuddy 开放平台应用凭据");
      }
      const refreshToken = snapshot.tokens?.refresh_token;
      if (!refreshToken) {
        throw new WorkBuddyApiError("expired", "WorkBuddy 授权令牌已过期且无 refresh_token，请重新授权");
      }
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: app.client_id,
        client_secret: app.client_secret,
      });
      const task = requestToken(params, "refresh").finally(() => {
        if (refreshInFlight === task) refreshInFlight = null;
      });
      refreshInFlight = task;
      return await task;
    },

    cancel(): void {
      clearPending();
    },

    dispose(): void {
      clearPending();
    },
  };
}

export type WorkBuddyOAuthService = ReturnType<typeof createWorkBuddyOAuth>;
