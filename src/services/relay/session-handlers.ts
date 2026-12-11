import { LOCAL_DEVICE_ID } from "../../storage/index.js";
import {
  defaultAgentAliasConfig,
  formatAgentAliasSummary,
} from "../agent-aliases.js";
import type { EndpointHandler, RelayContext } from "./types.js";
import { integer, text } from "./validators.js";

export function createSessionHandlers(
  ctx: RelayContext,
): Record<
  | "agents"
  | "agent_aliases"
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
    agentAliases,
    agent,
    deviceId,
    getAdapter,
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
          };
    },
    runtime_retry: () => ({ active: true }),
    async create_session(args) {
      const targetDevice = deviceId(args.device_id);
      if (targetDevice !== LOCAL_DEVICE_ID)
        throw new TypeError("首版不支持跨设备新建会话，仅支持向远端已有可见会话发送或订阅");
      const selected = agent(args.agent);
      if (setup) await setup.requireReady(selected);
      const adapter = adapters.get(selected);
      if (!adapter.capabilities().createSession || !adapter.createSession)
        throw new TypeError("该 Agent 不支持新建专用会话");
      return adapter.createSession({ cwd: text(args.cwd, "cwd") });
    },
    async resolve_session(args) {
      const targetDevice = deviceId(args.device_id);
      const selected = agent(args.agent);
      const name = text(args.session_name, "session_name").trim();
      const adapter = getAdapter(targetDevice, selected);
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
        cwd: targetDevice === LOCAL_DEVICE_ID ? cwd : null,
        last_activity_at,
      }));
      return {
        device_id: targetDevice,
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
      const targetDevice = deviceId(args.device_id);
      const adapter = getAdapter(targetDevice, agent(args.agent));
      if (!adapter.capabilities().listSessions)
        throw new TypeError("该 Agent 不支持列出会话");
      return adapter.listSessions({
        limit:
          args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100),
      });
    },
    async inspect(args) {
      const targetDevice = deviceId(args.device_id);
      const selected = agent(args.agent);
      const external = text(args.external_session_id, "external_session_id");
      if (!getAdapter(targetDevice, selected).capabilities().snapshot)
        throw new TypeError("该 Agent 不支持查阅会话");
      if (bridge) return bridge.inspect(selected, external, targetDevice);
      if (targetDevice !== LOCAL_DEVICE_ID)
        throw new TypeError("跨设备查阅需要启用会话桥梁");
      const snapshot = await subscriptions.inspect(selected, external);
      if (!snapshot.closed && !snapshot.check_error) {
        if (targetDevice === LOCAL_DEVICE_ID) observeTitle?.(selected, external, snapshot.title);
        else observeTitle?.(selected, external, snapshot.title, targetDevice);
      }
      await notifications.drain();
      return snapshot;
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
