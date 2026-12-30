import { agentFilters } from "./validators.js";
import type {
  Subscription,
  SubscriptionFilter,
  SubscriptionStatus,
} from "../../storage/index.js";
import { fail, type EndpointHandler, type RelayContext } from "./types.js";
import { DEFAULT_CLEANUP_SETTINGS } from "../cleanup-settings.js";
import { integer, object, text } from "./validators.js";

const AGENT_DISPLAY: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  hermes: "Hermes",
  grok: "Grok",
  doubao: "豆包",
  workbuddy: "WorkBuddy",
};

function formatPausedNotice(paused: readonly Subscription[]): string {
  const labels = paused.map((sub) => {
    const name = AGENT_DISPLAY[sub.agent] ?? sub.agent;
    const title =
      sub.external_session_title?.trim() || sub.external_session_id.slice(0, 8);
    return `${name} · ${title}`;
  });
  const scope =
    labels.length === 1
      ? `「${labels[0]}」`
      : `${labels.length} 条订阅（${labels.join("、")}）`;
  return `[Agent Relay · 系统提示] 订阅已暂停：${scope}。已删除对应的 Relay 定时提醒，固定 24 小时截止时间不顺延，已有事件和消息记录保留；不会触发额外检查。如需恢复，可在「海螺」面板或本会话顶部提示条点击「继续关注」。`;
}

function toSessionSubscriptionItem(sub: Subscription) {
  return {
    id: sub.id,
    agent: sub.agent,
    external_session_id: sub.external_session_id,
    external_session_title: sub.external_session_title,
    dsh_session_id: sub.dsh_session_id!,
    status: sub.status as "active" | "paused",
    topic: sub.topic ?? null,
    hard_expires_at: sub.hard_expires_at,
    updated_at: sub.updated_at,
  };
}

export function createSubscriptionHandlers(
  ctx: RelayContext,
): Record<
  | "subscribe"
  | "update"
  | "list"
  | "session_subscriptions"
  | "pause_session_subscriptions"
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
    cleanupSettings,
    hasDshSession,
    createDshSession,
    injectSystemNotice,
    agent,
  } = ctx;

  function listByStatus(status: "active" | "paused"): Subscription[] {
    const items: Subscription[] = [];
    let cursor: { created_at: number; id: string } | undefined;
    for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
      const page = store.subscriptions.list({ status, limit: 100, cursor });
      for (const item of page.items) {
        if (item.dsh_session_id) items.push(item);
      }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    return items;
  }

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
    if (
      endpoint === "pause" &&
      args.notify_session === true &&
      result.subscription?.dsh_session_id &&
      injectSystemNotice
    ) {
      await injectSystemNotice(
        result.subscription.dsh_session_id,
        formatPausedNotice([result.subscription]),
      ).catch(() => false);
    }
    return bridge ? bridge.view(result.subscription!) : result.subscription;
  }

  return {
    async subscribe(args, currentSession) {
      const type = args.type === undefined ? "poll" : args.type;
      if (type !== "poll" && type !== "push")
        throw new TypeError("订阅类型无效");
      const selected = agent(args.agent);
      const external = text(args.external_session_id, "external_session_id");
      if (setup) await setup.requireReady(selected);
      let session =
        type === "poll"
          ? args.dsh_session_id === undefined || args.dsh_session_id === null
            ? ((bridge
                ? store.bridge.route(selected, external)?.dsh_session_id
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
      if (args.agent !== undefined) options.agent = agent(args.agent);
      if (args.agents !== undefined) options.agents = agentFilters(args.agents, agent);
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
    session_subscriptions() {
      const items = [
        ...listByStatus("active"),
        ...listByStatus("paused"),
      ].map(toSessionSubscriptionItem);
      return { items };
    },
    async pause_session_subscriptions(args) {
      const dshSessionId = text(args.dsh_session_id, "dsh_session_id");
      let filterIds: Set<string> | null = null;
      if (args.subscription_ids !== undefined) {
        if (
          !Array.isArray(args.subscription_ids) ||
          args.subscription_ids.length === 0 ||
          args.subscription_ids.some(
            (id) => typeof id !== "string" || !id.trim(),
          )
        ) {
          throw new TypeError("subscription_ids 必须是非空字符串数组");
        }
        filterIds = new Set(args.subscription_ids.map((id) => id.trim()));
      }
      const candidates = listByStatus("active").filter(
        (sub) =>
          sub.dsh_session_id === dshSessionId &&
          (!filterIds || filterIds.has(sub.id)),
      );
      if (candidates.length === 0) {
        return fail("conflict", "当前会话没有活跃中的 Agent Relay 订阅可暂停");
      }
      const pausedSubs: Subscription[] = [];
      const skipped: { id: string; message: string }[] = [];
      for (const candidate of candidates) {
        const result = await (bridge ?? subscriptions).pause(candidate.id);
        if (result.ok && result.subscription) {
          pausedSubs.push(result.subscription);
        } else {
          skipped.push({
            id: candidate.id,
            message: result.ok ? "暂停未生效" : result.message,
          });
        }
      }
      if (pausedSubs.length === 0) {
        return fail(
          "conflict",
          skipped[0]?.message ?? "没有可暂停的活跃订阅",
        );
      }
      const noticeText = formatPausedNotice(pausedSubs);
      const noticeInjected = injectSystemNotice
        ? await injectSystemNotice(dshSessionId, noticeText).catch(() => false)
        : false;
      return {
        dsh_session_id: dshSessionId,
        paused: pausedSubs.map((sub) =>
          bridge ? bridge.view(sub) : toSessionSubscriptionItem(sub),
        ),
        skipped,
        notice_text: noticeText,
        notice_injected: noticeInjected,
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
      // 旧页面不传确认天数，不能按可能已被其他窗口缩短的期限直接删除。
      if (args.retention_days === undefined) {
        return fail("invalid_input", "未确认订阅保留期，请刷新页面后重新确认清理。");
      }
      const retentionDays = integer(args.retention_days, "retention_days", 1, 3650);
      const current = cleanupSettings?.read() ?? DEFAULT_CLEANUP_SETTINGS;
      if (retentionDays !== current.subscription_retention_days) {
        return fail("retention_changed", "订阅保留期已变更，未清理任何记录。请重新确认。");
      }
      const value = store.cleanupSubscriptions({
        now: Date.now(),
        retention_days: retentionDays,
      });
      if (bridge) await bridge.reconcile().catch(() => {});
      return value;
    },
  };
}
