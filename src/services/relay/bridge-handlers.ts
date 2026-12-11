import { fail, type EndpointHandler, type RelayContext } from "./types.js";
import { integer, text } from "./validators.js";

export function createBridgeHandlers(
  ctx: RelayContext,
): Record<
  "routes" | "batch" | "events" | "current" | "plan" | "decide" | "mute",
  EndpointHandler
> {
  const { store, bridge, agent, deviceId } = ctx;
  return {
    routes(args) {
      if (!bridge) throw new Error("桥梁未就绪");
      return bridge.routes(
        args.cursor === undefined || args.cursor === null
          ? ""
          : text(args.cursor, "cursor"),
        args.limit === undefined ? 20 : integer(args.limit, "limit", 1, 100),
        args.device_id === undefined || args.device_id === null || args.device_id === ""
          ? undefined
          : deviceId(args.device_id),
      );
    },
    batch(args) {
      if (!bridge) throw new Error("桥梁未就绪");
      return bridge.batch(text(args.batch_id, "batch_id"));
    },
    events(args) {
      const selected = args.subscription_id
        ? store.subscriptions.get(text(args.subscription_id, "subscription_id"))
        : null;
      const route = selected
        ? store.bridge.route(
            selected.agent,
            selected.external_session_id,
            selected.device_id,
          )
        : store.bridge.route(
            agent(args.agent),
            text(args.external_session_id, "external_session_id"),
            deviceId(args.device_id),
          );
      if (!route) return fail("not_found", "会话路由不存在");
      return store.bridge.eventPage(
        route.id,
        args.after_sequence === undefined
          ? 0
          : integer(
              args.after_sequence,
              "after_sequence",
              0,
              Number.MAX_SAFE_INTEGER,
            ),
        args.limit === undefined ? 20 : integer(args.limit, "limit", 1, 100),
      );
    },
    current(args) {
      const route = store.bridge.route(
        agent(args.agent),
        text(args.external_session_id, "external_session_id"),
        deviceId(args.device_id),
      );
      const current = route ? store.bridge.live(route) : null;
      return {
        route,
        subscription: current ? (bridge ? bridge.view(current) : current) : null,
      };
    },
    async plan(args) {
      if (!bridge) throw new Error("会话桥梁未就绪");
      const result = await bridge.plan(
        text(args.subscription_id, "subscription_id"),
        integer(
          args.check_interval_seconds,
          "check_interval_seconds",
          60,
          86400,
        ),
      );
      if (!result.ok) return fail(result.code!, result.message!);
      return bridge.view(result.subscription!);
    },
    async decide(args) {
      if (!bridge) throw new Error("会话桥梁未就绪");
      if (!["continue", "end", "needs_user"].includes(String(args.decision)))
        throw new TypeError("decision 无效");
      const result = await bridge.decide({
        batch_id: text(args.batch_id, "batch_id"),
        decision_version: integer(
          args.decision_version,
          "decision_version",
          1,
          Number.MAX_SAFE_INTEGER,
        ),
        decision: args.decision as "continue" | "end" | "needs_user",
        ...(args.subscription_id
          ? { subscription_id: text(args.subscription_id, "subscription_id") }
          : {}),
        ...(args.check_interval_seconds !== undefined
          ? {
              check_interval_seconds: integer(
                args.check_interval_seconds,
                "check_interval_seconds",
                60,
                86400,
              ),
            }
          : {}),
      });
      if (!result.ok) return fail(result.code!, result.message!);
      return result;
    },
    async mute(args) {
      if (!bridge) throw new Error("会话桥梁未就绪");
      if (typeof args.muted !== "boolean")
        throw new TypeError("muted 必须为布尔值");
      const result = await bridge.mute(
        agent(args.agent),
        text(args.external_session_id, "external_session_id"),
        args.muted,
        deviceId(args.device_id),
      );
      if (!result.ok) return fail(result.code!, result.message!);
      return result;
    },
  };
}
