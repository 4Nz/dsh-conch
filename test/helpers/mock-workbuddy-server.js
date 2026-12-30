import { createHash } from "node:crypto";
import { createServer } from "node:http";

/**
 * 本地 mock WorkBuddy 开放平台服务，模拟 OAuth 2.1（PKCE S256 / refresh_token）
 * 与 /openapi/v2/localassistant 及 /openapi/v2/localassistant/message 接口。
 */
export async function startMockWorkBuddyServer(initialOptions = {}) {
  const state = {
    expectedClientId: initialOptions.clientId ?? "wb_client_test",
    expectedClientSecret: initialOptions.clientSecret ?? "wb_secret_test_super_secret",
    expectedRedirectUri: initialOptions.redirectUri ?? "http://127.0.0.1:18765/workbuddy/callback",
    validCodes: new Map(), // code -> { codeChallenge, scope }
    activeAccessToken: initialOptions.accessToken ?? "wb_at_initial_token",
    activeRefreshToken: initialOptions.refreshToken ?? "wb_rt_initial_token",
    accessTokenExpiresIn: initialOptions.expiresIn ?? 3600,
    openId: initialOptions.openId ?? "wb_open_user_001",
    online: initialOptions.online ?? true,
    failRefresh: false,
    rejectAccessTokenOnce: false,
    rateLimitGetRemaining: 0,
    forceOnlineStatus: null,
    forceSendStatus: null,
    sendDelayMs: 0,
    sendCount: 0,
    pollCount: 0,
    refreshCount: 0,
    tokenRequests: [],
    messages: [],
    nextMsgSeq: 1,
    // 每个已发送的 user message_id 对应的模拟回复行为
    replyScript: new Map(),
    defaultReply: {
      pollsBeforeComplete: 1,
      thinking: "正在分析本机任务需求",
      replyText: "WorkBuddy 本地助理已完成处理",
      intermediateStreaming: false,
      permissionRequest: false,
      neverReply: false,
    },
  };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function verifyBearer(req, res) {
    const auth = req.headers.authorization ?? "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match || match[1] !== state.activeAccessToken || state.rejectAccessTokenOnce) {
      if (state.rejectAccessTokenOnce) state.rejectAccessTokenOnce = false;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 401, error: "invalid_token", msg: "access token expired or invalid" }));
      return false;
    }
    return true;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/openapi/v2/token") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const grantType = params.get("grant_type");
      const clientId = params.get("client_id");
      const clientSecret = params.get("client_secret");
      state.tokenRequests.push(Object.fromEntries(params.entries()));

      if (clientId !== state.expectedClientId || clientSecret !== state.expectedClientSecret) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client", error_description: "client credentials mismatch" }));
        return;
      }

      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const codeVerifier = params.get("code_verifier") ?? "";
        const entry = state.validCodes.get(code);
        if (!entry) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "authorization code invalid or used" }));
          return;
        }
        if (redirectUri !== state.expectedRedirectUri) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "redirect_uri mismatch" }));
          return;
        }
        if (entry.codeChallenge) {
          const computed = createHash("sha256").update(codeVerifier).digest("base64url");
          if (computed !== entry.codeChallenge) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE code_verifier mismatch" }));
            return;
          }
        }
        state.validCodes.delete(code);
        state.activeAccessToken = `wb_at_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        state.activeRefreshToken = `wb_rt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: state.activeAccessToken,
          token_type: "Bearer",
          expires_in: state.accessTokenExpiresIn,
          refresh_token: state.activeRefreshToken,
          scope: entry.scope ?? "user.localassistant.readable user.localassistant.invokable",
          open_id: state.openId,
        }));
        return;
      }

      if (grantType === "refresh_token") {
        state.refreshCount++;
        const rt = params.get("refresh_token") ?? "";
        if (state.failRefresh || rt !== state.activeRefreshToken) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "refresh token expired" }));
          return;
        }
        state.activeAccessToken = `wb_at_refreshed_${state.refreshCount}_${Math.random().toString(36).slice(2, 8)}`;
        state.activeRefreshToken = `wb_rt_refreshed_${state.refreshCount}_${Math.random().toString(36).slice(2, 8)}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: state.activeAccessToken,
          token_type: "Bearer",
          expires_in: state.accessTokenExpiresIn,
          refresh_token: state.activeRefreshToken,
          scope: "user.localassistant.readable user.localassistant.invokable",
          open_id: state.openId,
        }));
        return;
      }

      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/openapi/v2/localassistant") {
      if (!verifyBearer(req, res)) return;
      if (state.rateLimitGetRemaining > 0) {
        state.rateLimitGetRemaining--;
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.02" });
        res.end(JSON.stringify({ code: 429, error: "rate_limited", msg: "too many requests" }));
        return;
      }
      if (state.forceOnlineStatus) {
        res.writeHead(state.forceOnlineStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: state.forceOnlineStatus, error: "forbidden", msg: "forced error" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        msg: "success",
        request_id: `req_online_${Date.now()}`,
        data: { online: state.online },
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/openapi/v2/localassistant/message") {
      if (!verifyBearer(req, res)) return;
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 400, msg: "invalid json" }));
        return;
      }
      if (state.sendDelayMs > 0) {
        await new Promise((r) => setTimeout(r, state.sendDelayMs));
      }
      if (state.forceSendStatus) {
        res.writeHead(state.forceSendStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: state.forceSendStatus, msg: "forced send error" }));
        return;
      }
      state.sendCount++;
      const messageId = `wb-msg-${state.nextMsgSeq++}`;
      const createdAt = new Date().toISOString();
      state.messages.push({
        message_id: messageId,
        role: "user",
        content: [{ type: "text", text: String(body.content ?? "") }],
        msg_type: body.msg_type ?? "text",
        created_at: createdAt,
        attachments: [],
        metadata: {},
      });
      state.replyScript.set(messageId, {
        ...state.defaultReply,
        pollsSeen: 0,
        emitted: false,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        msg: "success",
        request_id: `req_send_${state.sendCount}`,
        data: { message_id: messageId },
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/openapi/v2/localassistant/message") {
      if (!verifyBearer(req, res)) return;
      state.pollCount++;
      if (state.rateLimitGetRemaining > 0) {
        state.rateLimitGetRemaining--;
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.02" });
        res.end(JSON.stringify({ code: 429, error: "rate_limited", msg: "too many requests" }));
        return;
      }
      const afterId = url.searchParams.get("message_id");
      if (afterId) {
        const script = state.replyScript.get(afterId);
        if (script && !script.emitted && !script.neverReply) {
          script.pollsSeen++;
          if (script.pollsSeen >= script.pollsBeforeComplete) {
            script.emitted = true;
            const blocks = [];
            if (script.thinking) blocks.push({ type: "thinking", thinking: script.thinking });
            if (script.replyText) blocks.push({ type: "text", text: script.replyText });
            state.messages.push({
              message_id: `wb-reply-${state.nextMsgSeq++}`,
              role: "assistant",
              content: blocks,
              msg_type: "text",
              created_at: new Date().toISOString(),
              attachments: [],
              metadata: { state: "completed", reply_to: afterId },
            });
          } else if (script.permissionRequest) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              code: 0,
              msg: "success",
              request_id: `req_poll_${state.pollCount}`,
              data: {
                messages: [
                  {
                    message_id: `wb-perm-${afterId}`,
                    role: "assistant",
                    content: [{ type: "text", text: "请确认是否允许执行本机命令" }],
                    msg_type: "permission_request",
                    created_at: new Date().toISOString(),
                    attachments: [],
                    metadata: { state: "running", requestId: "perm-1", questions: [{ id: "q_0" }] },
                  },
                ],
              },
            }));
            return;
          } else if (script.intermediateStreaming) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              code: 0,
              msg: "success",
              request_id: `req_poll_${state.pollCount}`,
              data: {
                messages: [
                  {
                    message_id: `wb-stream-${afterId}`,
                    role: "assistant",
                    content: [{ type: "text", text: "处理中…" }],
                    msg_type: "text",
                    created_at: new Date().toISOString(),
                    attachments: [],
                    metadata: { state: "streaming" },
                  },
                ],
              },
            }));
            return;
          }
        }
        const idx = state.messages.findIndex((m) => m.message_id === afterId);
        const tail = idx >= 0 ? state.messages.slice(idx + 1) : [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          code: 0,
          msg: "success",
          request_id: `req_poll_${state.pollCount}`,
          data: { messages: tail },
        }));
        return;
      }

      const limit = Number(url.searchParams.get("limit") ?? 20);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        msg: "success",
        request_id: `req_list_${state.pollCount}`,
        data: { messages: state.messages.slice(offset, offset + limit) },
      }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 404, msg: "not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    state,
    issueAuthCodeFromAuthorizeUrl(authorizeUrl, code = `code_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`) {
      const parsed = new URL(authorizeUrl);
      const challenge = parsed.searchParams.get("code_challenge");
      const scope = parsed.searchParams.get("scope");
      const st = parsed.searchParams.get("state");
      state.validCodes.set(code, { codeChallenge: challenge, scope });
      return { code, state: st, codeChallenge: challenge, scope };
    },
    pushAssistantReply(replyText, { thinking = null } = {}) {
      const blocks = [];
      if (thinking) blocks.push({ type: "thinking", thinking });
      blocks.push({ type: "text", text: replyText });
      const msg = {
        message_id: `wb-reply-${state.nextMsgSeq++}`,
        role: "assistant",
        content: blocks,
        msg_type: "text",
        created_at: new Date().toISOString(),
        attachments: [],
        metadata: { state: "completed" },
      };
      state.messages.push(msg);
      return msg;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
