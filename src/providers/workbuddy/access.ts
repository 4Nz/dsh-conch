import {
  createWorkBuddyCredentialStore,
  type WorkBuddyCredentialStore,
} from "./credentials.js";
import { createWorkBuddyOAuth, type WorkBuddyOAuthService } from "./oauth.js";
import { createWorkBuddyClient, type WorkBuddyClient } from "./client.js";
import {
  WorkBuddyApiError,
  type WorkBuddyAccessState,
  type WorkBuddyConfigInput,
  type WorkBuddyStatusView,
} from "./types.js";

export interface WorkBuddyAccessOptions {
  directory: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  pendingTtlMs?: number;
  timeoutMs?: number;
  refreshSkewMs?: number;
  rateLimitBackoffsMs?: readonly number[];
}

export function createWorkBuddyAccess(options: WorkBuddyAccessOptions) {
  const now = options.now ?? Date.now;
  const store: WorkBuddyCredentialStore = createWorkBuddyCredentialStore(
    options.directory,
    { now, platform: options.platform },
  );

  let runtimeState: {
    overrideState: WorkBuddyAccessState | null;
    message: string | null;
    online: boolean | null;
    checkedAt: number | null;
  } = {
    overrideState: null,
    message: null,
    online: null,
    checkedAt: null,
  };

  function clearRuntimeState(): void {
    runtimeState = {
      overrideState: null,
      message: null,
      online: null,
      checkedAt: null,
    };
  }

  const oauth: WorkBuddyOAuthService = createWorkBuddyOAuth({
    store,
    fetchImpl: options.fetchImpl,
    now,
    pendingTtlMs: options.pendingTtlMs,
    onAuthorized: () => {
      runtimeState = {
        overrideState: "authorized",
        message: "已完成 OAuth 2.1 授权，可点击「检测连通性」核对 PC 本地助理在线状态",
        online: null,
        checkedAt: now(),
      };
    },
    onAuthError: (error) => {
      runtimeState = {
        overrideState: null,
        message: store.sanitize(error.message),
        online: null,
        checkedAt: now(),
      };
    },
  });

  const client: WorkBuddyClient = createWorkBuddyClient({
    store,
    oauth,
    fetchImpl: options.fetchImpl,
    now,
    timeoutMs: options.timeoutMs,
    refreshSkewMs: options.refreshSkewMs,
    rateLimitBackoffsMs: options.rateLimitBackoffsMs,
    onTokenExpired: (message) => {
      runtimeState = {
        overrideState: "expired",
        message: store.sanitize(message),
        online: null,
        checkedAt: now(),
      };
    },
  });

  function status(): WorkBuddyStatusView {
    const safe = store.readSafe();
    const pending = oauth.pending();

    let state: WorkBuddyAccessState;
    let message: string;

    if (!safe.configured) {
      state = "unconfigured";
      message = "尚未配置 WorkBuddy 开放平台应用凭据（client_id、client_secret 与 redirect_uri）";
    } else if (pending) {
      state = "authorizing";
      message = pending.callbackListening
        ? "等待在浏览器完成 WorkBuddy OAuth 2.1 授权（本机回调服务已启动，授权后自动完成）"
        : "等待在浏览器完成 WorkBuddy OAuth 2.1 授权（完成后请粘贴回调链接或授权码）";
    } else if (!safe.has_access_token) {
      state = "unauthorized";
      message =
        runtimeState.message ||
        "已保存开放平台应用凭据，尚未完成 OAuth 2.1 用户授权";
    } else if (runtimeState.overrideState === "expired") {
      state = "expired";
      message = runtimeState.message || "WorkBuddy OAuth 令牌已失效，请重新发起授权";
    } else if (
      safe.expires_at !== null &&
      safe.expires_at <= now() &&
      !safe.has_refresh_token
    ) {
      state = "expired";
      message = "WorkBuddy OAuth 令牌已过期且无 refresh_token，请重新授权";
    } else if (runtimeState.overrideState === "offline") {
      state = "offline";
      message =
        runtimeState.message ||
        "已完成 OAuth 授权，但 WorkBuddy PC 本地助理当前离线；请启动并登录 WorkBuddy 桌面端";
    } else if (runtimeState.overrideState === "unavailable") {
      state = "unavailable";
      message = runtimeState.message || "WorkBuddy 开放平台连通性检查暂不可用";
    } else {
      state = "authorized";
      message =
        runtimeState.online === true
          ? "WorkBuddy 开放平台授权有效，PC 本地助理在线"
          : runtimeState.message ||
            "已完成 OAuth 2.1 授权（尚未检测 PC 本地助理在线状态）";
    }

    return {
      state,
      message,
      config: {
        configured: safe.configured,
        client_id: safe.client_id,
        has_client_secret: safe.has_client_secret,
        redirect_uri: safe.redirect_uri,
        api_base_url: safe.api_base_url,
      },
      scope: safe.scope,
      open_id: safe.open_id,
      expires_at: safe.expires_at,
      has_refresh_token: safe.has_refresh_token,
      online: runtimeState.online,
      authorize_url: pending?.authorizeUrl ?? null,
      callback_listening: pending?.callbackListening ?? false,
      checked_at: runtimeState.checkedAt,
    };
  }

  return {
    store,
    oauth,
    client,
    status,

    saveConfig(input: WorkBuddyConfigInput): WorkBuddyStatusView {
      oauth.cancel();
      store.saveAppConfig(input);
      clearRuntimeState();
      return status();
    },

    resetConfig(): WorkBuddyStatusView {
      oauth.cancel();
      store.reset();
      clearRuntimeState();
      return status();
    },

    async startAuth(): Promise<WorkBuddyStatusView> {
      clearRuntimeState();
      await oauth.startAuthorization();
      return status();
    },

    async completeAuth(callbackInput: string): Promise<WorkBuddyStatusView> {
      await oauth.completeManualCallback(callbackInput);
      return status();
    },

    cancelAuth(): WorkBuddyStatusView {
      oauth.cancel();
      if (runtimeState.overrideState === "authorizing") clearRuntimeState();
      return status();
    },

    async check(): Promise<WorkBuddyStatusView> {
      const safe = store.readSafe();
      if (!safe.configured) {
        clearRuntimeState();
        return status();
      }
      if (!safe.has_access_token) {
        clearRuntimeState();
        return status();
      }
      try {
        const result = await client.checkOnline();
        runtimeState = {
          overrideState: result.online ? "authorized" : "offline",
          message: result.online
            ? "WorkBuddy 开放平台授权有效，PC 本地助理在线"
            : "OAuth 授权有效，但 PC 本地助理当前离线；请确认 WorkBuddy 桌面端已启动并登录",
          online: result.online,
          checkedAt: now(),
        };
      } catch (error) {
        if (error instanceof WorkBuddyApiError) {
          if (error.code === "expired") {
            runtimeState = {
              overrideState: "expired",
              message: store.sanitize(error.message),
              online: null,
              checkedAt: now(),
            };
          } else if (error.code === "offline") {
            runtimeState = {
              overrideState: "offline",
              message: store.sanitize(error.message),
              online: false,
              checkedAt: now(),
            };
          } else if (error.code === "not_configured" || error.code === "unauthorized") {
            clearRuntimeState();
          } else {
            runtimeState = {
              overrideState: "unavailable",
              message: store.sanitize(error.message),
              online: null,
              checkedAt: now(),
            };
          }
        } else {
          runtimeState = {
            overrideState: "unavailable",
            message: store.sanitize(
              error instanceof Error ? error.message : "WorkBuddy 连通性检测失败",
            ),
            online: null,
            checkedAt: now(),
          };
        }
      }
      return status();
    },

    disconnect(): WorkBuddyStatusView {
      oauth.cancel();
      store.clearTokens();
      clearRuntimeState();
      return status();
    },

    dispose(): void {
      oauth.dispose();
    },
  };
}

export type WorkBuddyAccessService = ReturnType<typeof createWorkBuddyAccess>;
