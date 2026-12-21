import { AdapterError } from "../../adapters/types.js";
import type { Agent } from "../../storage/index.js";
import { createBridgeHandlers } from "./bridge-handlers.js";
import { createMessagingHandlers } from "./messaging-handlers.js";
import { createSessionHandlers } from "./session-handlers.js";
import { createSetupAndTeamHandlers } from "./setup-team-handlers.js";
import { createSubscriptionHandlers } from "./subscription-handlers.js";
import {
  RelayFailure,
  endpoints,
  type Endpoint,
  type EndpointHandler,
  type RelayContext,
  type RelayEndpoint,
  type RelayResponse,
  type RelayServiceOptions,
  type DshSessionOption,
} from "./types.js";
import { isConflict, object, parseAgent } from "./validators.js";

export {
  endpoints,
  type DshSessionOption,
  type Endpoint,
  type RelayEndpoint,
  type RelayResponse,
  type RelayServiceOptions,
};

export function createRelayService(options: RelayServiceOptions) {
  const ctx: RelayContext = {
    ...options,
    agent: (value: unknown): Agent =>
      parseAgent(value, options.agentAliases, options.adapters),
    sending: new Set<string>(),
    sendLocks: new Map<string, Promise<void>>(),
  };

  const handlers: Record<RelayEndpoint, EndpointHandler> = {
    ...createSetupAndTeamHandlers(ctx),
    ...createBridgeHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createSubscriptionHandlers(ctx),
    ...createMessagingHandlers(ctx),
  };

  return {
    async call(
      endpoint: string,
      payload: unknown,
      currentSession?: string,
    ): Promise<RelayResponse> {
      try {
        const args = object(payload);
        const handler = Object.prototype.hasOwnProperty.call(handlers, endpoint)
          ? handlers[endpoint as RelayEndpoint]
          : undefined;
        if (!handler) {
          return {
            ok: false,
            error: { code: "unsupported", message: "不支持的 Relay 操作" },
          };
        }
        const value = await handler(args, currentSession);
        if (value instanceof RelayFailure) {
          return {
            ok: false,
            error: { code: value.code, message: value.message },
          };
        }
        return { ok: true, value };
      } catch (error) {
        const code =
          error instanceof TypeError
            ? "invalid_input"
            : error instanceof AdapterError &&
                error.code === "schema_incompatible"
              ? "schema_incompatible"
              : isConflict(error)
                ? "conflict"
                : "unavailable";
        return {
          ok: false,
          error: {
            code,
            message:
              error instanceof Error
                ? error.message.slice(0, 1000)
                : "操作失败",
          },
        };
      }
    },
  };
}

export type RelayService = ReturnType<typeof createRelayService>;
