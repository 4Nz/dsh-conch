import { migrateTeamDefault } from "./services/migrate-team-default.js";
import { createRelayProgressMonitor } from "./services/relay/progress-monitor.js";
import { createNotificationStatusRoutes } from "./services/notification-status.js";
import { createSessionTitleSync } from "./services/session-title-sync.js";
import { createBridgeService } from "./services/bridge.js";
import type { Context } from "@deepseek-ai/cordis";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { openRelayStore } from "./storage/index.js";
import { registerTools } from "./tools.js";
import { startHistoryCleanup } from "./services/cleanup.js";
import { createCleanupSettingsStore } from "./services/cleanup-settings.js";

import { createAdapterRegistry } from "./adapters/registry.js";
import { createClaudeAdapter, createClaudeSessionWatcher } from "./adapters/claude/index.js";
import { createCodexAdapter } from "./adapters/codex/index.js";
import { createAgyAdapter } from "./adapters/agy/index.js";
import {
  createDoubaoAdapter,
  createDoubaoModeStore,
  resolveDoubaoCliCommand,
} from "./adapters/doubao/index.js";
import { resolveAgyCommand } from "./adapters/agy/paths.js";
import { createHermesAdapter } from "./adapters/hermes/index.js";
import { resolveHermesCommand } from "./adapters/hermes/paths.js";
import { createGrokAdapter } from "./adapters/grok/index.js";
import { resolveGrokCommand } from "./adapters/grok/paths.js";
import { createWorkBuddyAccess } from "./providers/workbuddy/index.js";
import { createWorkBuddyAdapter } from "./adapters/workbuddy/index.js";
import { createAgyBridgeService } from "./services/agy-bridge.js";
import { createAgyBridgeRoutes } from "./services/agy-bridge-http.js";
import { createDshScheduler } from "./services/scheduler.js";
import { createSubscriptionService } from "./services/subscriptions.js";
import { createCheckService } from "./services/checks.js";
import { createNotificationService } from "./services/notifications.js";
import {
  createDshDelivery,
  type DshDeliveryContext,
} from "./services/delivery.js";
import {
  createRelayService,
  type RelayResponse,
  type RelayService,
} from "./services/relay.js";
import { createDshSessions } from "./services/dsh-sessions.js";
import {
  acquireRuntimeLock,
  isRuntimeLockConflictError,
  RUNTIME_LOCK_CONFLICT_CODE,
  RUNTIME_LOCK_CONFLICT_MESSAGE,
} from "./services/lock.js";
import { startRelayRuntime } from "./services/runtime.js";
import { registerRelayApi, type RelayConnection } from "./api.js";
import {
  createChannelCredentialService,
  createNotificationCredentialService,
} from "./services/credentials.js";
import { createPushHandler, createPushServer } from "./services/push.js";
import { createClaudeChannelService } from "./services/claude-channel.js";
import { createTeamRelayBootstrap } from "./services/team-relay/bootstrap.js";
import type {} from "./team-mode.js";
import { createChannelRoutes } from "./services/channel-http.js";
import { createMessageRoutes } from "./services/message-http.js";
import { createClaudeAgentList } from "./adapters/claude/agents.js";
import {
  createRunner,
  createResolvedRunner,
} from "./adapters/claude/runner.js";
import { resolveCodexCommand } from "./adapters/codex/cli.js";
import { createSetupService } from "./services/setup.js";
import {
  createAgentAliasStore,
  formatAgentAliasConflicts,
} from "./services/agent-aliases.js";
import { randomUUID } from "node:crypto";
import { PLUGIN_VERSION } from "./version.js";
import {
  createRelayReceiveSession,
  RELAY_GROUP_TITLE,
  type ReceiveSessionContext,
} from "./services/receive-session.js";

interface RelayHost extends DshDeliveryContext {
  schedule: unknown;
  connection: RelayConnection;
  sessions: DshDeliveryContext["sessions"];
  // 接收会话须经 sessionController.create mint 并 compose 默认 preset，
  // 才能被 resolveAgent 成功 resume；不能用 sessions 的低级 create 只建记录。
  sessionController: DshDeliveryContext["sessionController"] & {
    create(request: {
      workspaceId: string;
      agentPreset?: string;
    }): Promise<{ sessionId: string }>;
    rename(request: { sessionId: string; title: string }): Promise<unknown>;
  };
  workspaceRegistry: {
    create(path: string, title?: string): Promise<{ id: string }>;
    readonly archivedSessionIds: readonly string[];
  };
  sessionQuery: DshDeliveryContext["sessionQuery"] & {
    listSessions(): Promise<{ header: { id: string } }[]>;
    readTitleSnapshots(ids: string[]): Promise<
      {
        sessionId: string;
        status: "fulfilled";
        value: { session: { id: string }; title?: { title: string } };
      }[]
    >;
  };
}
export const inject = [
  "tools",
  "workspaceRegistry",
  "schedule",
  "sessionController",
  "sessions",
  "sessionQuery",
  "connection",
];

export function apply(ctx: Context): void {
  void migrateTeamDefault(ctx).catch(() => {
    ctx.logger.warn("[agent-relay] 旧 TeamRelay 默认模式迁移失败，请在新建会话时选择标准模式。");
  });
  const host = ctx as unknown as RelayHost;
  const dataDir = join(resolveDshHome(), "agent-relay");
  const state: {
    stopping: boolean;
    activating: boolean;
    active: { relay: RelayService; stop: () => Promise<void> } | null;
  } = {
    stopping: false,
    activating: false,
    active: null,
  };

  function tryActivate(rethrowUnexpected: boolean): RelayResponse {
    if (state.active) return { ok: true, value: { active: true } };
    if (state.stopping)
      return {
        ok: false,
        error: { code: "unavailable", message: "插件正在停止" },
      };
    if (state.activating)
      return {
        ok: false,
        error: { code: "unavailable", message: "插件正在启动，请稍候重试" },
      };
    state.activating = true;
    try {
      let releaseLock: () => void;
      try {
        releaseLock = acquireRuntimeLock(dataDir);
      } catch (error) {
        if (isRuntimeLockConflictError(error)) {
          return {
            ok: false,
            error: {
              code: RUNTIME_LOCK_CONFLICT_CODE,
              message: RUNTIME_LOCK_CONFLICT_MESSAGE,
            },
          };
        }
        if (rethrowUnexpected) throw error;
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: error instanceof Error ? error.message : "插件启动失败",
          },
        };
      }
      state.active = startFullRuntime(
        ctx,
        host,
        dataDir,
        releaseLock,
        () => state.stopping,
      );
      return { ok: true, value: { active: true } };
    } catch (error) {
      if (rethrowUnexpected) throw error;
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: error instanceof Error ? error.message : "插件启动失败",
        },
      };
    } finally {
      state.activating = false;
    }
  }

  const initial = tryActivate(true);
  if (!initial.ok) {
    ctx.logger.warn(
      "[agent-relay] %s（数据目录：%s）；当前实例进入待机模式。",
      initial.error.message,
      dataDir,
    );
  }
  const relayProxy: RelayService = {
    call(endpoint, payload, currentSession) {
      if (state.stopping)
        return Promise.resolve({
          ok: false,
          error: { code: "unavailable", message: "插件正在停止" },
        });
      if (!state.active) {
        if (endpoint === "runtime_retry") {
          return Promise.resolve(tryActivate(false));
        }
        return Promise.resolve({
          ok: false,
          error: {
            code: RUNTIME_LOCK_CONFLICT_CODE,
            message: RUNTIME_LOCK_CONFLICT_MESSAGE,
          },
        });
      }
      return state.active.relay.call(endpoint, payload, currentSession);
    },
  };
  let stopApi = () => {};
  try {
    stopApi = registerRelayApi(host.connection, relayProxy);
  } catch (error) {
    if (state.active) void state.active.stop();
    throw error;
  }
  ctx.effect(() => async () => {
    state.stopping = true;
    stopApi();
    if (state.active) await state.active.stop();
  });
}

function startFullRuntime(
  ctx: Context,
  host: RelayHost,
  dataDir: string,
  releaseLock: () => void,
  isStopping: () => boolean,
): { relay: RelayService; stop: () => Promise<void> } {
  const relayDir = join(dataDir, "conversations");
  const agentAliases = createAgentAliasStore(join(dataDir, "agent-aliases.json"));
  const cleanupSettings = createCleanupSettingsStore(
    join(dataDir, "cleanup-settings.json"),
    {
      onWarn: (message, error) =>
        ctx.logger.warn("[agent-relay] %s%s", message, error ? `: ${error}` : ""),
    },
  );
  try {
    cleanupSettings.ensure();
  } catch (error) {
    ctx.logger.warn("[agent-relay] cleanup settings init failed: %s", error);
  }
  try {
    agentAliases.ensure();
    const initialAliases = agentAliases.read();
    if (initialAliases.conflicts.length > 0) {
      ctx.logger.warn(
        "[agent-relay] agent aliases contain cross-agent conflicts (ignored): %s",
        formatAgentAliasConflicts(initialAliases.conflicts),
      );
    }
  } catch (error) {
    ctx.logger.warn("[agent-relay] agent aliases init failed: %s", error);
  }
  // 通知凭证：明文单文件，随前置安装接入自动生成；外部 Agent 发送脚本直接读取。
  const notificationCredentials = createNotificationCredentialService({
    file: join(dataDir, "notification-client.json"),
    endpoint: `http://127.0.0.1:${Number(process.env.DSH_AGENT_RELAY_PORT ?? 37421)}/api/agent-relay/notifications`,
  });
  let store: ReturnType<typeof openRelayStore>;
  try {
    store = openRelayStore({ dataDir });
  } catch (error) {
    releaseLock();
    throw error;
  }
  const codex = createCodexAdapter({ bindings: store.codexSessions });
  // Claude channel：独立凭证，明文由前置安装接入写入 Claude 侧供 channel server 读取。
  const channelCredentials = createChannelCredentialService({ dataDir });
  const agyBridgeCredentials = createChannelCredentialService({
    dataDir,
    name: "agy-bridge-credential.json",
  });
  const agyBridge = createAgyBridgeService();
  const claudeRunner = createRunner();
  let codexNpmPrefix: string | null = null;
  const codexRunner = createResolvedRunner((args) =>
    resolveCodexCommand({ cliArgs: args, npmPrefix: codexNpmPrefix }),
  );
  const agyRunner = createResolvedRunner((args) => {
    const resolved = resolveAgyCommand({ cliArgs: args });
    return { command: resolved.command, args: resolved.args };
  });
  const hermesRunner = createResolvedRunner((args) => {
    const resolved = resolveHermesCommand({ cliArgs: args });
    return { command: resolved.command, args: resolved.args };
  });
  const grokRunner = createResolvedRunner((args) => {
    const resolved = resolveGrokCommand({ cliArgs: args });
    return { command: resolved.command, args: resolved.args };
  });
  const doubaoCliRunner = createResolvedRunner((args) => {
    const resolved = resolveDoubaoCliCommand({ cliArgs: args });
    return { command: resolved.command, args: resolved.args };
  });
  const doubaoModeStore = createDoubaoModeStore(
    join(dataDir, "doubao-mode.json"),
  );
  const listClaudeAgents = createClaudeAgentList(claudeRunner);
  let claudeAdapter!: ReturnType<typeof createClaudeAdapter>;
  const channel = createClaudeChannelService({
    store,
    listAgents: listClaudeAgents,
    inspectMessage: (sessionId, message) =>
      claudeAdapter.messageProgress!(sessionId, {
        message_id: message.id,
        content: message.content,
        external_ref: message.external_ref,
        created_at: message.created_at,
      }),
    watchSession: createClaudeSessionWatcher(),
    onError: (error) =>
      ctx.logger.warn("[agent-relay] claude channel: %s", error),
  });
  claudeAdapter = createClaudeAdapter({ channel, listAgents: listClaudeAgents });
  const agy = createAgyAdapter({ bridge: agyBridge, runner: agyRunner });
  const hermes = createHermesAdapter({ runner: hermesRunner });
  const grok = createGrokAdapter({ runner: grokRunner });
  let teamBootstrap!: ReturnType<typeof createTeamRelayBootstrap>;
  const doubaoAdapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    transport: {
      chat: (input) => teamBootstrap.doubaoTransport.chat(input),
    },
    modeStore: doubaoModeStore,
    cliRunner: doubaoCliRunner,
  });
  const workbuddyDir = join(dataDir, "workbuddy");
  const workbuddyAccess = createWorkBuddyAccess({
    directory: workbuddyDir,
  });
  const workbuddyAdapter = createWorkBuddyAdapter({
    access: workbuddyAccess,
    turnsFile: join(workbuddyDir, "turns.json"),
  });
  const adapters = createAdapterRegistry([
    claudeAdapter,
    codex,
    agy,
    hermes,
    grok,
    doubaoAdapter,
    workbuddyAdapter,
  ]);
  teamBootstrap = createTeamRelayBootstrap({
    dataDir,
    store: store.teamRelay,
    adapters,
    codex,
    claudeRunner,
    doubaoModeStore,
    doubaoCliRunner,
  });
  const { teamRelay, dispatcher: teamDispatcher } = teamBootstrap;
  ctx.provide("teamRelayRuntime", { config: teamRelay, dispatcher: teamDispatcher });
  const scheduler = createDshScheduler(host.schedule);
  const subscriptions = createSubscriptionService({
    store,
    adapters,
    scheduler,
  });
  const checks = createCheckService({ store, adapters, scheduler });
  const dshDelivery = createDshDelivery(host, store.unread);
  const notifications = createNotificationService({
    store,
    transport: dshDelivery,
  });
  let getPushStatus = () => ({
    listening: false,
    host: "127.0.0.1",
    port: Number(process.env.DSH_AGENT_RELAY_PORT ?? 37421),
    error: "本机通知服务尚未启动" as string | null,
  });
  const setup = createSetupService({
    run: claudeRunner,
    codexRunner,
    allowStandardNpmFallback: true,
    onCodexPrefix: (prefix) => {
      codexNpmPrefix = prefix;
    },
    agyRunner,
    hermesRunner,
    grokRunner,
    doubaoCliRunner,
    doubaoModeStore,
    agyBridge,
    agyBridgeCredentials,
    pushServerStatus: () => getPushStatus(),
    doubaoStatus: () => teamBootstrap.doubaoAccess.status(),
    workbuddyAccess,
    supportedNotifyAgents: () => adapters.list().filter(item => item.capabilities.sendMessage).map(item => item.agent),
    agentAliases,
    channel,
    listAgents: listClaudeAgents,
    channelCredentials,
    notificationCredentials,
    stateFile: join(dataDir, "setup-state.json"),
    pluginVersion: PLUGIN_VERSION,
    log: (text) => ctx.logger.info("[agent-relay] setup: %s", text),
  });
  const createReceiveSession = (context?: ReceiveSessionContext) =>
    createRelayReceiveSession(host, relayDir, context);
  const titleSync = createSessionTitleSync({
    store,
    rename: (request) => host.sessionController.rename(request),
    onError: (error) => ctx.logger.warn("[agent-relay] session title sync failed: %s", error),
  });
  const dshSessions = createDshSessions(host.sessionQuery, host.workspaceRegistry);
  const bridge = createBridgeService({
    dshSessions,
    observeTitle: titleSync.observe,
    store,
    adapters,
    scheduler,
    transport: dshDelivery,
    createSession: createReceiveSession,
  });
  // 生产环境全部通知经 bridge 投递；旧表排空后短路，避免每 30 秒空轮询旧表。
  let legacyNotificationsDrained = false;
  const combinedNotifications = {
    hasPending: () =>
      (!legacyNotificationsDrained && notifications.hasPending()) ||
      bridge.hasPendingDelivery(),
    drain: async () => {
      if (!legacyNotificationsDrained) {
        if (notifications.hasPending()) {
          await notifications.drain();
        }
        if (!notifications.hasPending()) {
          legacyNotificationsDrained = true;
        }
      }
      await bridge.drain();
    },
  };
  const progressMonitor = createRelayProgressMonitor({ dataDir, store, adapters,
    onError: error => ctx.logger.warn("[agent-relay] progress monitor failed: %s", error),
  });
  const service = createRelayService({
    progressMonitor,
    teamRelay,
    agentAliases,
    observeTitle: titleSync.observe,
    bridge,
    store,
    adapters,
    subscriptions,
    checks,
    notifications,
    createDshSession: createReceiveSession,
    listDshSessions: () => dshSessions.list(),
    hasDshSession: (id) => dshSessions.has(id),
    dshSessionStatus: (id) => dshSessions.status(id),
    injectSystemNotice: (id, text) => dshDelivery.injectNotice(id, text),
    onQueued: () => channel.tick(),
    setup,
    cleanupSettings,
    doubaoMode: () => doubaoModeStore.mode(),
    dataDir,
  });
  const operations = new Set<Promise<unknown>>();
  bridge.recover();
  const runtime = startRelayRuntime({
    store,
    subscriptions: bridge,
    notifications: combinedNotifications,
    onError: (error) =>
      ctx.logger.warn("[agent-relay] reconciliation failed: %s", error),
    beforeClose: async () => {
      teamBootstrap.stop();
      await progressMonitor.stop();
      await Promise.allSettled([...operations]);
      await titleSync.drain();

      await codex.dispose?.();
      await doubaoAdapter.dispose?.();
      await workbuddyAdapter.dispose?.();
      workbuddyAccess.dispose();
    },
  });
  const relay: RelayService = {
    call(endpoint, payload, currentSession) {
      if (isStopping())
        return Promise.resolve({
          ok: false,
          error: { code: "unavailable", message: "插件正在停止" },
        });
      const operation = runtime.ready
        .then(() => service.call(endpoint, payload, currentSession))
        .catch(() => ({
          ok: false as const,
          error: { code: "unavailable", message: "插件启动对账失败" },
        }));
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
      return operation;
    },
  };
  let stopCleanup = () => {};
  const stopAliasWatch = agentAliases.watch(
    (snapshot) => {
      if (isStopping()) return;
      if (snapshot.conflicts.length > 0) {
        ctx.logger.warn(
          "[agent-relay] agent aliases contain cross-agent conflicts (ignored): %s",
          formatAgentAliasConflicts(snapshot.conflicts),
        );
      }
      try {
        if (setup.syncClaudeAliases()) {
          ctx.logger.info("[agent-relay] synced Claude aliases view from agent-aliases.json");
        }
      } catch (error) {
        ctx.logger.warn("[agent-relay] sync Claude aliases view failed: %s", error);
      }
    },
    {
      onError: (error) =>
        ctx.logger.warn("[agent-relay] agent-aliases watch error: %s", error),
    },
  );
  const pushHandler = createPushHandler({
    bridge,
    credentials: notificationCredentials,
    store,
    createSubscription: async (input) => subscriptions.createPush(input),
    createSession: (subscription) =>
      createReceiveSession({
        agent: subscription.agent,
        externalSessionId: subscription.external_session_id,
        externalSessionTitle: subscription.external_session_title,
        type: "push",
      }),
    drain: () => notifications.drain(),
    requireReady: (agent) => setup.requireReady(agent),
    isSupportedAgent: (agent) => adapters.has(agent),
  });
  const pushServer = createPushServer({
    handler: pushHandler,
    routes: {
      ...createChannelRoutes({ channel, credentials: channelCredentials }),
      ...createAgyBridgeRoutes({ agyBridge, credentials: agyBridgeCredentials }),
      ...createMessageRoutes({ relay, credentials: notificationCredentials }),
      ...createNotificationStatusRoutes({
        store,
        credentials: notificationCredentials,
        inspector: {
          sessionStatus: (id) => dshSessions.status(id),
          agentRuntime: async (id) => {
            const resolved = await host.sessionController.resolveAgent(id);
            if ("error" in resolved) return "unknown";
            return resolved.agent.status === "idle"
              ? "idle"
              : resolved.agent.status
                ? "busy"
                : "unknown";
          },
          readSession: (id) => host.sessionQuery.readSession(id),
        },
      }),
    },
  });
  getPushStatus = () => pushServer.status();
  const stopChannel = channel.start();
  const stop = async () => {
    teamBootstrap.stop();
    await progressMonitor.stop();
    stopCleanup();
    stopAliasWatch();
    stopChannel();
    channel.dispose();
    agyBridge.dispose();
    try {
      await pushServer.stop().catch(() => {});
      await runtime.stop();
    } finally {
      releaseLock();
    }
  };
  try {
    registerTools(ctx, store, relay, teamRelay, agentAliases, adapters);
    void runtime.ready.then(() => { if (!isStopping()) progressMonitor.start(); }).catch(() => {});
    stopCleanup = startHistoryCleanup({
      store,
      dataDir,
      settings: () => cleanupSettings.read(),
      onStaleExpired: (summary) =>
        ctx.logger.warn(
          "[agent-relay] reclaimed stale non-terminal relay records: jobs=%d messages=%d notices=%d",
          summary.jobs,
          summary.messages,
          summary.notices,
        ),
      onError: (error) =>
        ctx.logger.warn("[agent-relay] history cleanup failed: %s", error),
    });
  } catch (error) {
    void stop();
    throw error;
  }
  void ensureRelayWorkspace(ctx);
  void pushServer
    .start()
    .then(({ host: bindHost, port }) => {
      ctx.logger.info(
        `[agent-relay] push endpoint listening on ${bindHost}:${port}`,
      );
    })
    .catch((error) => {
      ctx.logger.warn("[agent-relay] push endpoint unavailable:", error);
    })
    .finally(() => {
      if (isStopping()) return;
      void setup
        .syncOnStartup()
        .then((overview) => {
          if (overview.auto_synced_count > 0 || overview.needs_attention) {
            ctx.logger.info(
              "[agent-relay] setup startup audit v%s: auto_synced=%d needs_attention=%s",
              overview.plugin_version,
              overview.auto_synced_count,
              String(overview.needs_attention),
            );
          }
        })
        .catch((error) => {
          ctx.logger.warn("[agent-relay] setup startup audit failed: %s", error);
        });
    });
  ctx.logger.info(
    "[agent-relay] server plugin loaded, version %s",
    PLUGIN_VERSION,
  );
  return { relay, stop };
}

// T6.3 通知会话分组的前置：在插件数据目录下建专用目录并注册为 workspace 项目，
// 实际新建会话时仍须指定该 workspaceId，仅 cwd 相同不会自动登记分组成员。
async function ensureRelayWorkspace(ctx: Context): Promise<void> {
  const relayDir = join(resolveDshHome(), "agent-relay", "conversations");
  try {
    await mkdir(relayDir, { recursive: true, mode: 0o700 });
    await (ctx as unknown as RelayHost).workspaceRegistry.create(
      relayDir,
      RELAY_GROUP_TITLE,
    );
    ctx.logger.info("[agent-relay] workspace group ready");
  } catch (error) {
    ctx.logger.warn("[agent-relay] workspace group init failed:", error);
  }
}
