import { AdapterError } from "../../adapters/types.js";
import { LOCAL_DEVICE_ID, type Agent } from "../../storage/index.js";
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
import { isConflict, object, parseAgent, parseDeviceId } from "./validators.js";

export {
  endpoints,
  type DshSessionOption,
  type Endpoint,
  type RelayEndpoint,
  type RelayResponse,
  type RelayServiceOptions,
};

function createRemotePlaceholderHandlers(ctx: RelayContext): Record<
  | "remote_devices"
  | "remote_probe"
  | "remote_config"
  | "remote_access_status"
  | "remote_access_toggle"
  | "remote_pair_code"
  | "remote_pair_approve"
  | "remote_pair_reject"
  | "remote_grant_update"
  | "remote_grant_revoke"
  | "remote_audit",
  EndpointHandler
> {
  const requireManager = () => {
    if (!ctx.remoteManager) {
      throw new Error("跨设备连接服务尚未就绪");
    }
    return ctx.remoteManager;
  };
  return {
    remote_devices: () =>
      ctx.remoteManager
        ? ctx.remoteManager.listDevices()
        : {
            local: { device_id: LOCAL_DEVICE_ID, name: "本机", status: "connected" },
            peers: ctx.store.remote.peers.list(),
            max_peers: 3,
          },
    remote_probe: (args) => requireManager().probe(args),
    remote_config: (args) => requireManager().configure(args),
    remote_access_status: () => requireManager().accessStatus(),
    remote_access_toggle: (args) => requireManager().toggleAccess(args),
    remote_pair_code: (args) => requireManager().generatePairingCode(args),
    remote_pair_approve: (args) => requireManager().approvePairing(args),
    remote_pair_reject: (args) => requireManager().rejectPairing(args),
    remote_grant_update: (args) => requireManager().updateGrant(args),
    remote_grant_revoke: (args) => requireManager().revokeGrant(args),
    remote_audit: (args) => requireManager().listAudit(args),
  };
}

export function createRelayService(options: RelayServiceOptions) {
  const resolveDeviceId = (value: unknown): string => {
    const raw = parseDeviceId(value);
    if (raw === LOCAL_DEVICE_ID) return LOCAL_DEVICE_ID;
    const byRemoteId = options.store.remote.peers.getByRemoteDeviceId(raw);
    if (byRemoteId) return byRemoteId.remote_device_id;
    const byPeerId = options.store.remote.peers.get(raw);
    if (byPeerId) return byPeerId.remote_device_id;
    const byName = options.store.remote.peers.findByName(raw);
    if (byName.length === 1) return byName[0]!.remote_device_id;
    if (byName.length > 1) {
      throw new TypeError(`存在多个名为「${raw}」的远程设备，请指定具体 device_id`);
    }
    throw new TypeError(`未找到远程设备：${raw}（不会静默回退到本机）`);
  };

  const ctx: RelayContext = {
    ...options,
    agent: (value: unknown): Agent =>
      parseAgent(value, options.agentAliases, options.adapters),
    deviceId: resolveDeviceId,
    getAdapter: (deviceId, selected) =>
      options.resolveAdapter
        ? options.resolveAdapter(deviceId, selected)
        : deviceId === LOCAL_DEVICE_ID
          ? options.adapters.get(selected)
          : (() => {
              throw new Error(`未配置远程设备传输代理：${deviceId}`);
            })(),
    sending: new Set<string>(),
  };

  const handlers: Record<RelayEndpoint, EndpointHandler> = {
    ...createSetupAndTeamHandlers(ctx),
    ...createBridgeHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createSubscriptionHandlers(ctx),
    ...createMessagingHandlers(ctx),
    ...createRemotePlaceholderHandlers(ctx),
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
