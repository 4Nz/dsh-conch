import { LOCAL_DEVICE_ID, type SubscriptionFilter, type SubscriptionStatus } from "../../storage/index.js";
import { fail, type EndpointHandler, type RelayContext } from "./types.js";
import { integer, object, text } from "./validators.js";

export function createSubscriptionHandlers(
  ctx: RelayContext,
): Record<
  | "subscribe"
  | "update"
  | "list"
  | "get"
  | "pause"
  | "resume"
  | "stop"
  | "check"
  | "delete_subscription"
  | "cleanup_subscriptions",
  EndpointHandler
> {
  const {
    store,
    bridge,
    subscriptions,
    checks,
    notifications,
    setup,
    hasDshSession,
    createDshSession,
    agent,
    deviceId,
  } = ctx;

  async function lifecycleAction(
    endpoint: "get" | "pause" | "resume" | "stop" | "check",
    args: Record<string, unknown>,
    currentSession?: string,
  ) {
    const id = text(args.subscription_id, "subscription_id");
    const sub = store.subscriptions.get(id);
    if (!sub) return fail("not_found", "订阅不存在");
    if (endpoint === "get") {
      return {
        ...(bridge ? bridge.view(sub) : sub),
        notification: store.notifications.getBySubscription(id),
      };
    }
    if (endpoint === "check") {
      const result = bridge
        ? await bridge.check(id, !!currentSession)
        : await checks.check(id);
      if (!bridge) await notifications.drain();
      return result;
    }
    const result = await (bridge ?? subscriptions)[endpoint](id);
    if (!result.ok) return fail(result.code, result.message);
    return bridge ? bridge.view(result.subscription!) : result.subscription;
  }

  return {
    async subscribe(args, currentSession) {
      const targetDevice = deviceId(args.device_id);
      const type = args.type === undefined ? "poll" : args.type;
      if (type !== "poll" && type !== "push")
        throw new TypeError("订阅类型无效");
      const selected = agent(args.agent);
      const external = text(args.external_session_id, "external_session_id");
      if (targetDevice === LOCAL_DEVICE_ID && setup) await setup.requireReady(selected);
      let session =
        type === "poll"
          ? args.dsh_session_id === undefined || args.dsh_session_id === null
            ? ((bridge
                ? store.bridge.route(selected, external, targetDevice)?.dsh_session_id
                : null) ??
              currentSession ??
              null)
            : text(args.dsh_session_id, "dsh_session_id")
          : args.dsh_session_id === undefined || args.dsh_session_id === null
            ? null
            : text(args.dsh_session_id, "dsh_session_id");
      if (session !== null) session = text(session, "dsh_session_id");
      if (session && hasDshSession && !(await hasDshSession(session)))
        throw new TypeError("接收通知的 DSH 会话不存在");
      const maxFailures =
        args.max_consecutive_failures === undefined
          ? undefined
          : integer(
              args.max_consecutive_failures,
              "max_consecutive_failures",
              1,
              100,
            );
      // 新建接收会话在所有配置校验后、取到有效基线后进行。
      const result = await (bridge ?? subscriptions).subscribe({
        device_id: targetDevice,
        ...(bridge
          ? {
              topic:
                args.topic === undefined
                  ? undefined
                  : text(args.topic || "定期汇报新的进展或回复", "topic"),
              request_planning: !currentSession,
            }
          : {}),
        type,
        agent: selected,
        external_session_id: external,
        dsh_session_id: session,
        create_dsh_session:
          type === "poll" && !session ? createDshSession : undefined,
        max_consecutive_failures: maxFailures,
        ...(args.idle_timeout_seconds !== undefined
          ? {
              idle_timeout_seconds: integer(
                args.idle_timeout_seconds,
                "idle_timeout_seconds",
                60,
                86400,
              ),
            }
          : {}),
        ...(type === "poll" && args.check_interval_seconds !== undefined
          ? {
              check_interval_seconds: integer(
                args.check_interval_seconds,
                "check_interval_seconds",
                60,
                86400,
              ),
            }
          : {}),
        ...(args.max_lifetime_seconds !== undefined
          ? {
              max_lifetime_seconds: integer(
                args.max_lifetime_seconds,
                "max_lifetime_seconds",
                60,
                86400,
              ),
            }
          : {}),
      });
      if (!result.ok) return fail(result.code, result.message);
      return {
        subscription: bridge
          ? bridge.view(result.subscription)
          : result.subscription,
        schedule_ready: result.subscription.schedule_task_id !== null,
      };
    },
    async update(args) {
      const id = text(args.subscription_id, "subscription_id");
      if (bridge) {
        if (
          args.max_lifetime_seconds !== undefined ||
          args.idle_timeout_seconds !== undefined ||
          args.expires_at !== undefined
        )
          throw new TypeError("关注期固定24小时，不接受时间修改");
        const current = store.subscriptions.get(id);
        if (!current) return fail("not_found", "订阅不存在");
        if (args.check_interval_seconds !== undefined) {
          const result = await bridge.plan(
            id,
            integer(
              args.check_interval_seconds,
              "check_interval_seconds",
              60,
              86400,
            ),
          );
          if (!result.ok) return fail(result.code!, result.message!);
        }
        if (args.max_consecutive_failures !== undefined) {
          const updated = await bridge.updateMaxFailures(
            id,
            integer(
              args.max_consecutive_failures,
              "max_consecutive_failures",
              1,
              100,
            ),
          );
          if (!updated.ok) return fail(updated.code!, updated.message!);
        }
        if (
          args.check_interval_seconds === undefined &&
          args.max_consecutive_failures === undefined
        )
          throw new TypeError("至少指定一个可修改配置");
        return bridge.view(store.subscriptions.get(id)!);
      }
      const result = await subscriptions.update(id, {
        ...(args.max_consecutive_failures !== undefined
          ? {
              max_consecutive_failures: integer(
                args.max_consecutive_failures,
                "max_consecutive_failures",
                1,
                100,
              ),
            }
          : {}),
        ...(args.idle_timeout_seconds !== undefined
          ? {
              idle_timeout_seconds: integer(
                args.idle_timeout_seconds,
                "idle_timeout_seconds",
                60,
                86400,
              ),
            }
          : {}),
        ...(args.check_interval_seconds !== undefined
          ? {
              check_interval_seconds: integer(
                args.check_interval_seconds,
                "check_interval_seconds",
                60,
                3600,
              ),
            }
          : {}),
        ...(args.max_lifetime_seconds !== undefined
          ? {
              max_lifetime_seconds: integer(
                args.max_lifetime_seconds,
                "max_lifetime_seconds",
                60,
                86400,
              ),
            }
          : {}),
        ...(args.expires_at !== undefined
          ? {
              expires_at: integer(
                args.expires_at,
                "expires_at",
                0,
                Number.MAX_SAFE_INTEGER,
              ),
            }
          : {}),
      });
      if (!result.ok) return fail(result.code, result.message);
      return result.subscription;
    },
    list(args) {
      const options: SubscriptionFilter = {
        limit:
          args.limit === undefined ? 50 : integer(args.limit, "limit", 1, 100),
      };
      if (args.device_id !== undefined && args.device_id !== null && args.device_id !== "")
        options.device_id = deviceId(args.device_id);
      if (args.agent !== undefined) options.agent = agent(args.agent);
      if (args.type !== undefined) {
        if (args.type !== "poll" && args.type !== "push")
          throw new TypeError("订阅类型无效");
        options.type = args.type;
      }
      if (args.status !== undefined) {
        if (!["active", "paused", "ended"].includes(String(args.status)))
          throw new TypeError("订阅状态无效");
        options.status = args.status as SubscriptionStatus;
      }
      if (args.cursor !== undefined && args.cursor !== null) {
        const c = object(args.cursor);
        options.cursor = {
          id: text(c.id, "cursor.id"),
          created_at: integer(
            c.created_at,
            "cursor.created_at",
            0,
            Number.MAX_SAFE_INTEGER,
          ),
        };
      }
      const page = store.subscriptions.list(options);
      return {
        ...page,
        items: page.items.map((sub) => ({
          ...(bridge ? bridge.view(sub) : sub),
          notification: store.notifications.getBySubscription(sub.id),
        })),
      };
    },
    get: (args, session) => lifecycleAction("get", args, session),
    pause: (args, session) => lifecycleAction("pause", args, session),
    resume: (args, session) => lifecycleAction("resume", args, session),
    stop: (args, session) => lifecycleAction("stop", args, session),
    check: (args, session) => lifecycleAction("check", args, session),
    async delete_subscription(args) {
      const id = text(args.subscription_id, "subscription_id");
      const result = bridge
        ? await bridge.deleteSubscription(id)
        : await subscriptions.delete(id);
      if (!result.ok) return fail(result.code, result.message);
      return { deleted: true };
    },
    async cleanup_subscriptions(args) {
      const retentionDays =
        args.retention_days === undefined
          ? 7
          : integer(args.retention_days, "retention_days", 1, 3650);
      const value = store.cleanupSubscriptions({
        now: Date.now(),
        retention_days: retentionDays,
      });
      if (bridge) await bridge.reconcile().catch(() => {});
      return value;
    },
  };
}
