import { join } from "node:path";
import {
  createWorkBuddyCredentialStore,
  type WorkBuddyCredentialStore,
} from "./credentials.js";
import { createWorkBuddyOAuth, type WorkBuddyOAuthService } from "./oauth.js";
import { createWorkBuddyClient, type WorkBuddyClient } from "./client.js";
import {
  createWorkBuddyModeStore,
  parseWorkBuddyMode,
  type WorkBuddyModeStore,
} from "./mode.js";
import {
  createDingTalkWorkBuddyChannelPlaceholder,
  createFeishuWorkBuddyChannel,
  type CliRunner,
  type WorkBuddyChannelTransport,
} from "./channels/index.js";
import {
  WorkBuddyApiError,
  type WorkBuddyAccessState,
  type WorkBuddyChannelDiscovery,
  type WorkBuddyConfigInput,
  type WorkBuddyConnectionTestResult,
  type WorkBuddyMode,
  type WorkBuddyStatusView,
} from "./types.js";

export interface WorkBuddyAccessOptions {
  directory: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  existsFile?: (path: string) => boolean;
  workbuddySettingsFile?: string;
  runCli?: CliRunner;
  feishuChannel?: WorkBuddyChannelTransport;
  dingtalkChannel?: WorkBuddyChannelTransport;
  probeTimeoutMs?: number;
  probePollIntervalMs?: number;
  pendingTtlMs?: number;
  timeoutMs?: number;
  refreshSkewMs?: number;
  rateLimitBackoffsMs?: readonly number[];
}

function mapRemoteDiscoveryToAccessState(
  discovery: WorkBuddyChannelDiscovery | null,
): { state: WorkBuddyAccessState; message: string; online: boolean | null } {
  if (!discovery) {
    return {
      state: "unconfigured",
      message:
        "尚未检测本机 WorkBuddy 远程通道，请点击「重新检测」自动发现已打通的飞书通道",
      online: null,
    };
  }
  if (discovery.ready) {
    return {
      state: "authorized",
      message: discovery.message,
      online: true,
    };
  }
  if (discovery.state === "channel_not_configured") {
    return {
      state: "unconfigured",
      message: discovery.message,
      online: false,
    };
  }
  if (discovery.state === "chat_not_found") {
    return {
      state: "offline",
      message: discovery.message,
      online: false,
    };
  }
  return {
    state: "unauthorized",
    message: discovery.message,
    online: false,
  };
}

export function createWorkBuddyAccess(options: WorkBuddyAccessOptions) {
  const now = options.now ?? Date.now;
  const store: WorkBuddyCredentialStore = createWorkBuddyCredentialStore(
    options.directory,
    { now, platform: options.platform },
  );
  const modeStore: WorkBuddyModeStore = createWorkBuddyModeStore(
    join(options.directory, "mode.json"),
    { now, platform: options.platform },
  );
  const feishuChannel: WorkBuddyChannelTransport =
    options.feishuChannel ??
    createFeishuWorkBuddyChannel({
      homeDir: options.homeDir,
      workbuddySettingsFile: options.workbuddySettingsFile,
      env: options.env,
      platform: options.platform,
      existsFile: options.existsFile,
      runCli: options.runCli,
      now,
      probeTimeoutMs: options.probeTimeoutMs,
      probePollIntervalMs: options.probePollIntervalMs,
    });
  const dingtalkChannel: WorkBuddyChannelTransport =
    options.dingtalkChannel ?? createDingTalkWorkBuddyChannelPlaceholder(now);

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

  let lastRemoteDiscovery: WorkBuddyChannelDiscovery | null = null;
  let lastTestResult: WorkBuddyConnectionTestResult | null = null;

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
        message: "已完成 OAuth 2.1 授权，可点击「连通测试」核对 PC 本地助理在线状态",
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

  function openApiState(): {
    state: WorkBuddyAccessState;
    message: string;
    online: boolean | null;
    checkedAt: number | null;
    safe: ReturnType<WorkBuddyCredentialStore["readSafe"]>;
    pending: ReturnType<WorkBuddyOAuthService["pending"]>;
  } {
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
      online: runtimeState.online,
      checkedAt: runtimeState.checkedAt,
      safe,
      pending,
    };
  }

  function status(): WorkBuddyStatusView {
    const activeMode = modeStore.mode();
    const api = openApiState();

    if (activeMode === "remote-channel") {
      const remoteMapped = mapRemoteDiscoveryToAccessState(lastRemoteDiscovery);
      return {
        mode: activeMode,
        state: remoteMapped.state,
        message: remoteMapped.message,
        config: {
          configured: api.safe.configured,
          client_id: api.safe.client_id,
          has_client_secret: api.safe.has_client_secret,
          redirect_uri: api.safe.redirect_uri,
          api_base_url: api.safe.api_base_url,
        },
        scope: api.safe.scope,
        open_id: api.safe.open_id,
        expires_at: api.safe.expires_at,
        has_refresh_token: api.safe.has_refresh_token,
        online: remoteMapped.online,
        authorize_url: api.pending?.authorizeUrl ?? null,
        callback_listening: api.pending?.callbackListening ?? false,
        checked_at: lastRemoteDiscovery?.checked_at ?? null,
        remote: lastRemoteDiscovery,
        last_test: lastTestResult?.mode === "remote-channel" ? lastTestResult : null,
      };
    }

    return {
      mode: activeMode,
      state: api.state,
      message: api.message,
      config: {
        configured: api.safe.configured,
        client_id: api.safe.client_id,
        has_client_secret: api.safe.has_client_secret,
        redirect_uri: api.safe.redirect_uri,
        api_base_url: api.safe.api_base_url,
      },
      scope: api.safe.scope,
      open_id: api.safe.open_id,
      expires_at: api.safe.expires_at,
      has_refresh_token: api.safe.has_refresh_token,
      online: api.online,
      authorize_url: api.pending?.authorizeUrl ?? null,
      callback_listening: api.pending?.callbackListening ?? false,
      checked_at: api.checkedAt,
      remote: lastRemoteDiscovery,
      last_test: lastTestResult?.mode === "openapi" ? lastTestResult : null,
    };
  }

  async function discoverRemote(fresh = true): Promise<WorkBuddyStatusView> {
    lastRemoteDiscovery = await feishuChannel.discover({ fresh });
    return status();
  }

  async function checkOpenApi(): Promise<WorkBuddyStatusView> {
    const safe = store.readSafe();
    if (!safe.configured || !safe.has_access_token) {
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
  }

  return {
    store,
    modeStore,
    oauth,
    client,
    channels: {
      feishu: feishuChannel,
      dingtalk: dingtalkChannel,
    },
    channel(): WorkBuddyChannelTransport {
      return feishuChannel;
    },
    mode(): WorkBuddyMode {
      return modeStore.mode();
    },
    status,

    setMode(nextMode: WorkBuddyMode): WorkBuddyStatusView {
      const validated = parseWorkBuddyMode(nextMode);
      if (validated !== "openapi") {
        oauth.cancel();
      }
      modeStore.write(validated);
      return status();
    },

    discoverRemote,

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
      if (lastTestResult?.mode === "openapi") lastTestResult = null;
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
      if (modeStore.mode() === "remote-channel") {
        return await discoverRemote(true);
      }
      return await checkOpenApi();
    },

    async testConnection(opts?: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      signal?: AbortSignal;
    }): Promise<WorkBuddyStatusView> {
      if (modeStore.mode() === "remote-channel") {
        const result = await feishuChannel.testConnection(opts);
        lastRemoteDiscovery = await feishuChannel.discover({ fresh: false });
        lastTestResult = result;
        return status();
      }
      const startedAt = now();
      const view = await checkOpenApi();
      const ok = view.state === "authorized" && view.online === true;
      lastTestResult = {
        ok,
        mode: "openapi",
        channel: null,
        duration_ms: Math.max(0, now() - startedAt),
        message: view.message,
        checked_at: now(),
      };
      return status();
    },

    disconnect(): WorkBuddyStatusView {
      oauth.cancel();
      store.clearTokens();
      clearRuntimeState();
      if (lastTestResult?.mode === "openapi") lastTestResult = null;
      return status();
    },

    dispose(): void {
      oauth.dispose();
    },
  };
}

export type WorkBuddyAccessService = ReturnType<typeof createWorkBuddyAccess>;
