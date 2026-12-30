import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkBuddyAccess,
  createWorkBuddyCredentialStore,
  parseWorkBuddyMessage,
  WORKBUDDY_OAUTH_SCOPE,
  WorkBuddyApiError,
} from "../../lib/providers/workbuddy/index.js";
import { startMockWorkBuddyServer } from "../helpers/mock-workbuddy-server.js";

async function allocateFreePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(() => resolve()));
  return port;
}

test("WorkBuddy 凭据存储：0o600 权限落盘、前端脱敏零泄露、保留原密钥与更换应用清令牌", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-creds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createWorkBuddyCredentialStore(dir);

  const initial = store.readSafe();
  assert.equal(initial.configured, false);
  assert.equal(initial.has_client_secret, false);

  store.saveAppConfig({
    client_id: "wb_app_01",
    client_secret: "sk_live_very_secret_value_12345",
    redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
    api_base_url: "https://open.workbuddy.cn/",
  });

  if (process.platform !== "win32") {
    assert.equal(statSync(store.file).mode & 0o777, 0o600);
  }
  const safe = store.readSafe();
  assert.equal(safe.configured, true);
  assert.equal(safe.client_id, "wb_app_01");
  assert.equal(safe.has_client_secret, true);
  assert.equal(safe.api_base_url, "https://open.workbuddy.cn");
  assert.equal(JSON.stringify(safe).includes("sk_live_very_secret_value_12345"), false);

  store.saveTokens({
    access_token: "wb_at_secret_999",
    refresh_token: "wb_rt_secret_888",
    expires_at: Date.now() + 3600_000,
    scope: WORKBUDDY_OAUTH_SCOPE,
    open_id: "open_123",
    token_type: "Bearer",
    updated_at: Date.now(),
  });

  // 仅修改 redirect_uri 且 client_secret 留空时保留原密钥和原令牌。
  store.saveAppConfig({
    client_id: "wb_app_01",
    client_secret: "",
    redirect_uri: "http://127.0.0.1:19999/cb",
  });
  const afterUpdate = store.read();
  assert.equal(afterUpdate.app.client_secret, "sk_live_very_secret_value_12345");
  assert.equal(afterUpdate.tokens.access_token, "wb_at_secret_999");

  // 脱敏器必须清除所有密钥和令牌。
  const redacted = store.sanitize(
    "failed with sk_live_very_secret_value_12345 / wb_at_secret_999 / wb_rt_secret_888",
  );
  assert.equal(redacted.includes("sk_live_very_secret_value_12345"), false);
  assert.equal(redacted.includes("wb_at_secret_999"), false);
  assert.equal(redacted.includes("wb_rt_secret_888"), false);
  assert.match(redacted, /\[已隐藏\]/);

  // 更换 client_id 自动清除旧令牌。
  store.saveAppConfig({
    client_id: "wb_app_02",
    client_secret: "sk_live_second_secret",
    redirect_uri: "http://127.0.0.1:19999/cb",
  });
  assert.equal(store.read().tokens, null);

  // 非 https 且非回环的 api_base_url 被拒绝。
  assert.throws(
    () =>
      store.saveAppConfig({
        client_id: "wb_app_02",
        redirect_uri: "http://127.0.0.1:19999/cb",
        api_base_url: "http://evil.example.com",
      }),
    /https:\/\//,
  );

  // 文件中确实不含明文泄露到 readSafe
  const rawDisk = readFileSync(store.file, "utf8");
  assert.match(rawDisk, /sk_live_second_secret/);
  assert.equal(JSON.stringify(store.readSafe()).includes("sk_live_second_secret"), false);
});

test("WorkBuddy OAuth 2.1：PKCE S256、本机回环回调自动换 token、state 防 CSRF 与手动回调兜底", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-oauth-"));
  const port = await allocateFreePort();
  const redirectUri = `http://127.0.0.1:${port}/workbuddy/callback`;
  const mock = await startMockWorkBuddyServer({
    clientId: "wb_client_oauth",
    clientSecret: "wb_secret_oauth_xyz",
    redirectUri,
  });
  const access = createWorkBuddyAccess({ directory: dir });
  access.setMode("openapi");
  t.after(async () => {
    access.dispose();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(access.status().state, "unconfigured");

  const saved = access.saveConfig({
    client_id: "wb_client_oauth",
    client_secret: "wb_secret_oauth_xyz",
    redirect_uri: redirectUri,
    api_base_url: mock.baseUrl,
  });
  assert.equal(saved.state, "unauthorized");
  assert.equal(JSON.stringify(saved).includes("wb_secret_oauth_xyz"), false);

  const started = await access.startAuth();
  assert.equal(started.state, "authorizing");
  assert.equal(started.callback_listening, true);
  assert.ok(started.authorize_url);
  const authUrl = new URL(started.authorize_url);
  assert.equal(authUrl.pathname, "/openapi/v2/authorize");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("scope"), WORKBUDDY_OAUTH_SCOPE);

  const issued = mock.issueAuthCodeFromAuthorizeUrl(started.authorize_url);

  // 1) state 不匹配被拒绝（CSRF 防护），不换取令牌。
  const csrfRes = await fetch(`${redirectUri}?code=${issued.code}&state=wrong_state`);
  assert.equal(csrfRes.status, 400);
  assert.equal(access.status().state, "authorizing");

  // 2) 合法 state + code 触发自动回环换取 token（同时 mock 服务端验证 PKCE S256）。
  const okRes = await fetch(`${redirectUri}?code=${issued.code}&state=${issued.state}`);
  assert.equal(okRes.status, 200);
  assert.equal(access.status().state, "authorized");
  assert.equal(access.status().open_id, "wb_open_user_001");
  assert.equal(access.status().has_refresh_token, true);
  assert.equal(JSON.stringify(access.status()).includes(mock.state.activeAccessToken), false);

  // 3) 断开授权保留应用配置；手动回调 URL 兜底也可完成授权。
  const disconnected = access.disconnect();
  assert.equal(disconnected.state, "unauthorized");
  assert.equal(disconnected.config.configured, true);

  const started2 = await access.startAuth();
  const issued2 = mock.issueAuthCodeFromAuthorizeUrl(started2.authorize_url);
  await assert.rejects(
    () => access.completeAuth(`${redirectUri}?code=${issued2.code}&state=tampered`),
    /state/,
  );
  const completed = await access.completeAuth(`${redirectUri}?code=${issued2.code}&state=${issued2.state}`);
  assert.equal(completed.state, "authorized");
});

test("WorkBuddy OpenAPI 客户端：在线状态、自动 refresh_token、401 刷新重试、过期标记与 429 退避", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-client-"));
  const redirectUri = "https://example.com/workbuddy/callback";
  const mock = await startMockWorkBuddyServer({
    clientId: "wb_client_api",
    clientSecret: "wb_secret_api_999",
    redirectUri,
    expiresIn: 2,
  });
  let currentNow = 1_700_000_000_000;
  const access = createWorkBuddyAccess({
    directory: dir,
    now: () => currentNow,
    refreshSkewMs: 60_000,
    rateLimitBackoffsMs: [10, 20],
  });
  access.setMode("openapi");
  t.after(async () => {
    access.dispose();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  access.saveConfig({
    client_id: "wb_client_api",
    client_secret: "wb_secret_api_999",
    redirect_uri: redirectUri,
    api_base_url: mock.baseUrl,
  });
  const auth = await access.startAuth();
  const issued = mock.issueAuthCodeFromAuthorizeUrl(auth.authorize_url);
  await access.completeAuth(`${redirectUri}?code=${issued.code}&state=${issued.state}`);

  // 到期前主动触发无感刷新，并通过 429 退避重试成功拿到在线状态。
  mock.state.accessTokenExpiresIn = 3600;
  mock.state.rateLimitGetRemaining = 1;
  const checked = await access.check();
  assert.equal(checked.state, "authorized");
  assert.equal(checked.online, true);
  assert.equal(mock.state.refreshCount, 1);

  // 发送消息并增量轮询回复（含 thinking + text 结构化解析）。
  const sent = await access.client.sendMessage({ content: "查一下日历" });
  assert.match(sent.message_id, /^wb-msg-/);
  const listed = await access.client.listMessages({ message_id: sent.message_id });
  assert.equal(listed.messages.length, 1);
  assert.equal(listed.messages[0].role, "assistant");
  assert.equal(listed.messages[0].thinking, "正在分析本机任务需求");
  assert.equal(listed.messages[0].text, "WorkBuddy 本地助理已完成处理");
  assert.equal(listed.messages[0].is_completed, true);

  // PC 助理离线明确归类为 offline。
  mock.state.online = false;
  const offlineView = await access.check();
  assert.equal(offlineView.state, "offline");
  assert.equal(offlineView.online, false);

  // 401 时尝试 refresh_token 刷新并重试一次；若 refresh 失败则明确标记 expired。
  mock.state.online = true;
  mock.state.accessTokenExpiresIn = 7200;
  await access.oauth.refreshAccessToken();
  const beforeCount = mock.state.refreshCount;
  mock.state.rejectAccessTokenOnce = true;
  const onlineAfter401 = await access.client.checkOnline();
  assert.equal(onlineAfter401.online, true);
  assert.equal(mock.state.refreshCount, beforeCount + 1);

  mock.state.failRefresh = true;
  mock.state.rejectAccessTokenOnce = true;
  const expiredView = await access.check();
  assert.equal(expiredView.state, "expired");
  assert.match(expiredView.message, /重新/);

  // 验证 403 权限不足诊断
  mock.state.failRefresh = false;
  const auth2 = await access.startAuth();
  const issued2 = mock.issueAuthCodeFromAuthorizeUrl(auth2.authorize_url);
  await access.completeAuth(`${redirectUri}?code=${issued2.code}&state=${issued2.state}`);
  mock.state.forceOnlineStatus = 403;
  await assert.rejects(
    () => access.client.checkOnline(),
    (err) => err instanceof WorkBuddyApiError && err.code === "forbidden",
  );
});

test("parseWorkBuddyMessage：解析 thinking、正文、streaming 与 permission_request", () => {
  const streaming = parseWorkBuddyMessage({
    message_id: "m1",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "思考中" },
      { type: "text", text: "半截内容" },
    ],
    msg_type: "text",
    metadata: { state: "streaming" },
  });
  assert.equal(streaming.is_completed, false);
  assert.equal(streaming.thinking, "思考中");
  assert.equal(streaming.text, "半截内容");

  const perm = parseWorkBuddyMessage({
    message_id: "m2",
    role: "assistant",
    content: [{ type: "text", text: "是否允许执行" }],
    msg_type: "permission_request",
    metadata: { requestId: "req-1", questions: [{ id: "q_0" }], state: "running" },
  });
  assert.equal(perm.is_permission_request, true);
  assert.equal(perm.is_completed, false);
});
