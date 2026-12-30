import {
  defaultAgentAliasConfig,
  findAgentAliasConflicts,
  formatAgentAliasSummary,
} from "../agent-aliases.js";
import { DEFAULT_CLEANUP_SETTINGS } from "../cleanup-settings.js";
import { listRelayRecords } from "./relay-records.js";
import { fail, type EndpointHandler, type RelayContext } from "./types.js";
import { relayFilters, type RelayFilterState } from "../../relay-history.js";
import { parseAgent, agentFilters, integer, text, object } from "./validators.js";

export function createSessionHandlers(
  ctx: RelayContext,
): Record<
  | "agents"
  | "agent_aliases"
  | "agent_aliases_save"
  | "cleanup_settings"
  | "cleanup_settings_save"
  | "relay_records"
  | "relay_check_progress"
  | "create_session"
  | "resolve_session"
  | "sessions"
  | "inspect"
  | "dsh_sessions"
  | "dsh_session_status"
  | "unread"
  | "mark_read"
  | "notify_poll"
  | "runtime_retry",
  EndpointHandler
> {
  const {
    store,
    adapters,
    bridge,
    subscriptions,
    notifications,
    observeTitle,
    listDshSessions,
    dshSessionStatus,
    setup,
    dataDir,
    agentAliases,
    cleanupSettings,
    agent,
  } = ctx;

  return {
    agents: () => adapters.list(),
    agent_aliases() {
      const defaults = defaultAgentAliasConfig();
      return agentAliases
        ? agentAliases.read()
        : {
            ...defaults,
            file: null,
            summary: formatAgentAliasSummary(defaults),
            conflicts: findAgentAliasConflicts(defaults),
          };
    },
    agent_aliases_save(args) {
      if (!agentAliases) {
        return fail("unavailable", "当前环境未启用昵称配置存储");
      }
      const next =
        args.reset === true
          ? agentAliases.save(defaultAgentAliasConfig())
          : agentAliases.save(
              args.agents && typeof args.agents === "object"
                ? { format: 1, agents: args.agents }
                : args,
            );
      try {
        setup?.syncClaudeAliases?.();
      } catch {
        /* 后台 watch 也会兜底同步，不因同步警告阻塞保存 */
      }
      return next;
    },
    cleanup_settings() {
      return cleanupSettings?.read() ?? { ...DEFAULT_CLEANUP_SETTINGS, file: null };
    },
    cleanup_settings_save(args) {
      if (!cleanupSettings) {
        return fail("unavailable", "当前环境未启用清理设置存储");
      }
      return cleanupSettings.save({
        ...(args.auto_cleanup !== undefined ? { auto_cleanup: args.auto_cleanup } : {}),
        ...(args.relay_retention_days !== undefined
          ? { relay_retention_days: args.relay_retention_days }
          : {}),
        ...(args.subscription_retention_days !== undefined
          ? { subscription_retention_days: args.subscription_retention_days }
          : {}),
      });
    },
    async relay_records(args) {
      const limit =
        args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100);
      const filter = (args.filter ?? "all") as RelayFilterState;
      if (!relayFilters.includes(filter)) throw new TypeError("接力状态筛选无效");
      const raw = args.cursor == null ? null : object(args.cursor);
      const cursor = raw ? {
        key: text(raw.key, "cursor.key", 4096),
        created_at: integer(raw.created_at, "cursor.created_at", 0, Number.MAX_SAFE_INTEGER),
      } : undefined;
      const agents = agentFilters(args.agents, value => value === "dsh" || value === "unknown" ? value : parseAgent(value, agentAliases));
      return listRelayRecords({
        store, dataDir, limit, filter, cursor, agents,
        includePageCursors: args.include_page_cursors === true,
      });
    },
    async relay_check_progress(args) {
      if (!ctx.progressMonitor) throw new Error("进度调度器未就绪");
      await ctx.progressMonitor.check(text(args.id, "id", 4096));
      return { checked: true };
    },
    runtime_retry: () => ({ active: true }),
    async create_session(args) {
      const selected = agent(args.agent);
      if (setup) await setup.requireReady(selected);
      const adapter = adapters.get(selected);
      if (!adapter.capabilities().createSession || !adapter.createSession)
        throw new TypeError("该 Agent 不支持新建专用会话");
      return adapter.createSession({ cwd: text(args.cwd, "cwd") });
    },
    async resolve_session(args) {
      const selected = agent(args.agent);
      const name = text(args.session_name, "session_name").trim();
      const adapter = adapters.get(selected);
      if (!adapter.capabilities().listSessions)
        throw new TypeError("该 Agent 不支持查找会话");
      const sessions = await adapter.listSessions({ limit: 1000 });
      const candidates = [
        ...new Map(
          sessions
            .filter((session) => session.title?.trim() === name)
            .map((session) => [session.id, session]),
        ).values(),
      ].map(({ id, title, cwd, last_activity_at }) => ({
        id,
        title,
        cwd,
        last_activity_at,
      }));
      return {
        agent: selected,
        status:
          sessions.length >= 1000
            ? "incomplete"
            : candidates.length === 1
              ? "unique"
              : candidates.length
                ? "ambiguous"
                : "not_found",
        candidates,
      };
    },
    async sessions(args) {
      const adapter = adapters.get(agent(args.agent));
      if (!adapter.capabilities().listSessions)
        throw new TypeError("该 Agent 不支持列出会话");
      return adapter.listSessions({
        limit:
          args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100),
      });
    },
    async inspect(args) {
      const selected = agent(args.agent);
      const external = text(args.external_session_id, "external_session_id");
      const adapter = adapters.get(selected);
      if (!adapter.capabilities().snapshot)
        throw new TypeError("该 Agent 不支持查阅会话");
      const result = bridge
        ? await bridge.inspect(selected, external)
        : await (async () => {
            const snapshot = await subscriptions.inspect(selected, external);
            if (!snapshot.closed && !snapshot.check_error)
              observeTitle?.(selected, external, snapshot.title);
            await notifications.drain();
            return snapshot;
          })();
      if (
        result &&
        typeof result === "object" &&
        !("closed" in result && (result as { closed?: boolean }).closed) &&
        !("check_error" in result && (result as { check_error?: string | null }).check_error) &&
        adapter.probeReceive
      ) {
        const probe = await adapter
          .probeReceive(external, { fresh: false })
          .catch(() => null);
        if (probe) {
          return { ...result, receive_probe: probe };
        }
      }
      return result;
    },
    dsh_sessions: () => listDshSessions(),
    async dsh_session_status(args) {
      const id = text(args.dsh_session_id, "dsh_session_id");
      if (!dshSessionStatus)
        throw new Error("DSH 会话状态查询不可用，请刷新页面或升级插件后重试");
      return { id, status: await dshSessionStatus(id) };
    },
    unread: () => store.unread.list(),
    mark_read(args) {
      const session = text(args.dsh_session_id, "dsh_session_id");
      const sequence = integer(
        args.sequence,
        "sequence",
        1,
        Number.MAX_SAFE_INTEGER,
      );
      if (!store.unread.markRead(session, sequence))
        throw new TypeError("已读水位不属于该接收会话");
      return { read: true };
    },
    notify_poll(args) {
      // 前端轮询接口：按 created_at 游标拉取新增通知，用于浏览器弹窗提醒。
      const after =
        args.after === undefined
          ? 0
          : integer(args.after, "after", 0, Number.MAX_SAFE_INTEGER);
      const limit =
        args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100);
      return bridge
        ? store.bridge.notices(
            after,
            args.after_id === undefined
              ? undefined
              : text(args.after_id, "after_id"),
            limit,
          )
        : store.notifications.listRecent({ after, limit });
    },
  };
}
