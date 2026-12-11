import type { AdapterRegistry } from "../../adapters/registry.js";
import type { AgentAdapter } from "../../adapters/types.js";
import {
  LOCAL_DEVICE_ID,
  type Agent,
  type RelayStore,
  type RemoteOutboxItem,
  type RemotePeer,
  type RemotePermissions,
  type RemoteSessionScope,
} from "../../storage/index.js";
import type { BridgeService } from "../bridge/index.js";
import { createRemoteAdapterProxy } from "./adapter-proxy.js";
import { createRemoteClient } from "./client.js";
import { REPLAY_WINDOW_MS } from "./crypto.js";
import { createRemoteHostServer, type RemoteGateStartOptions } from "./host-server.js";
import type { ListenMode } from "./network.js";
import { RemoteProtocolError } from "./protocol.js";
import {
  createDeviceIdentityStore,
  createSecretKeyringStore,
} from "./secrets.js";

export interface RemoteManagerOptions {
  dataDir: string;
  store: RelayStore;
  adapters: AdapterRegistry;
  getBridge: () => BridgeService | null;
  port?: number;
  lookupFn?: (host: string) => Promise<string[]>;
  now?: () => number;
  log?: (message: string) => void;
}

export function createRemoteManager(options: RemoteManagerOptions) {
  const { dataDir, store, adapters, getBridge } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});

  const identity = createDeviceIdentityStore(dataDir, { now });
  const peerSecrets = createSecretKeyringStore(dataDir, "remote-peer-secrets.json");
  const grantSecrets = createSecretKeyringStore(dataDir, "remote-grant-secrets.json");

  const host = createRemoteHostServer({
    store,
    adapters,
    identity,
    grantSecrets,
    port: options.port,
    now,
    log,
  });

  const client = createRemoteClient({
    store,
    identity,
    peerSecrets,
    lookupFn: options.lookupFn,
    now,
    onPeerRevoked: async (remoteDeviceId) => {
      const bridge = getBridge();
      if (bridge) {
        await bridge.revokeDevice(
          remoteDeviceId,
          "credential_revoked",
          "远程设备已撤销配对授权，对应远程关注已停止。",
        );
      }
    },
  });

  // Outbox 后台轻量轮询（带单设备退避与单飞合并，避免并发调用静默跳过）
  let outboxTimer: NodeJS.Timeout | null = null;
  const outboxBackoff = new Map<string, { failures: number; nextAt: number }>();
  const pullingPeers = new Map<string, Promise<number>>();

  async function pullOutboxOnce(peer: RemotePeer): Promise<number> {
    if (peer.status === "disconnected" || peer.status === "credential_revoked") return 0;
    if (!peer.permissions.notify) return 0;
    const inflight = pullingPeers.get(peer.id);
    if (inflight) {
      await inflight.catch(() => 0);
      const latest = store.remote.peers.get(peer.id);
      if (!latest) return 0;
      return pullOutboxOnce(latest);
    }
    let work!: Promise<number>;
    work = (async () => {
      let processed = 0;
      try {
        let currentEpoch = peer.outbox_epoch;
        let currentSeq = peer.outbox_seq;
        for (let page = 0; page < 5; page++) {
          const res = await client.callPeerRpc<{
            epoch: string;
            items: RemoteOutboxItem[];
            has_more: boolean;
            gap_detected: boolean;
            oldest_available_seq: number;
          }>(peer, "outbox.pull", {
            after_seq: currentSeq,
            ...(currentEpoch ? { epoch: currentEpoch } : {}),
            limit: 50,
          });
          const bridge = getBridge();
          let maxSeq = res.epoch === currentEpoch ? currentSeq : 0;
          const gapMsg = res.gap_detected
            ? `远程设备「${peer.name}」存在已过期的历史通知缺口（从序号 ${res.oldest_available_seq} 恢复）`
            : null;
          for (let i = 0; i < res.items.length; i++) {
            const item = res.items[i]!;
            if (item.seq <= maxSeq) continue;
            if (bridge) {
              // 强制归属覆写为当前已验权的 peer.remote_device_id，绝不信任响应体自报设备 ID
              await bridge.pushRemoteOutbox({
                device_id: peer.remote_device_id,
                epoch: res.epoch,
                event_id: item.event_id,
                agent: item.agent,
                external_session_id: item.external_session_id,
                summary: item.summary,
                result: item.result,
                external_ref: item.external_ref,
                gap_warning: i === 0 ? gapMsg : null,
              });
            }
            maxSeq = item.seq;
            processed += 1;
          }
          currentEpoch = res.epoch;
          currentSeq = maxSeq;
          store.remote.peers.update(peer.id, {
            outbox_epoch: currentEpoch,
            outbox_seq: currentSeq,
            now: now(),
          });
          if (res.items.length > 0 || res.gap_detected) {
            await client.callPeerRpc(peer, "outbox.ack", {
              epoch: currentEpoch,
              ack_seq: currentSeq,
            });
          }
          if (!res.has_more) break;
        }
        outboxBackoff.delete(peer.id);
        return processed;
      } catch (err) {
        log(`Outbox 拉取失败（${peer.name}）：${err instanceof Error ? err.message : String(err)}`);
        const prev = outboxBackoff.get(peer.id) ?? { failures: 0, nextAt: 0 };
        const failures = Math.min(prev.failures + 1, 6);
        const delayMs = Math.min(300_000, 15_000 * 2 ** (failures - 1));
        outboxBackoff.set(peer.id, { failures, nextAt: now() + delayMs });
        return processed;
      } finally {
        if (pullingPeers.get(peer.id) === work) pullingPeers.delete(peer.id);
      }
    })();
    pullingPeers.set(peer.id, work);
    return work;
  }

  async function pollAllOutboxes() {
    const t = now();
    for (const peer of store.remote.peers.list()) {
      if (peer.status === "disconnected" || peer.status === "credential_revoked") continue;
      if (!peer.permissions.notify) continue;
      const backoff = outboxBackoff.get(peer.id);
      if (backoff && t < backoff.nextAt) continue;
      await pullOutboxOnce(peer);
    }
  }

  function startBackground() {
    // 启动时做一次孤儿密钥 GC
    host.gcOrphanSecrets();
    const validPeers = new Set(store.remote.peers.list().map((p) => p.id));
    peerSecrets.gc(validPeers);
    if (outboxTimer) clearInterval(outboxTimer);
    outboxTimer = setInterval(() => {
      void pollAllOutboxes().catch(() => {});
    }, 15_000);
    outboxTimer.unref?.();
  }

  async function stop() {
    if (outboxTimer) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    await host.stopGate();
  }

  function resolveAdapter(deviceId: string, agent: Agent): AgentAdapter {
    if (deviceId === LOCAL_DEVICE_ID) return adapters.get(agent);
    return createRemoteAdapterProxy({
      store,
      client,
      remoteDeviceId: deviceId,
      agent,
    });
  }

  function listDevices() {
    const self = identity.ensure();
    const peers = store.remote.peers.list();
    return {
      local: {
        device_id: LOCAL_DEVICE_ID,
        identity_id: self.device_id,
        name: self.device_name,
        status: "connected" as const,
        agents: adapters.ids(),
      },
      peers: peers.map((p) => ({
        ...p,
        credential_status:
          p.status === "credential_revoked"
            ? "revoked"
            : peerSecrets.get(p.id, p.grant_generation)
              ? "configured"
              : "missing",
      })),
      max_peers: 3,
      remaining_slots: Math.max(0, 3 - peers.length),
      permission_checks: [identity.permissionCheck(), peerSecrets.permissionCheck()],
    };
  }

  async function configure(args: Record<string, unknown>) {
    const op = String(args.action ?? "");
    if (op === "set_local_name") {
      const name = String(args.name ?? "");
      const updated = identity.setName(name);
      return { device_id: updated.device_id, device_name: updated.device_name };
    }
    if (op === "reset_local_identity") {
      if (args.confirm !== true) {
        throw new TypeError("重置本机设备身份会导致已有跨设备配对全部失效，请传 confirm=true 确认");
      }
      await host.stopGate();
      const updated = identity.resetIdentity();
      return { device_id: updated.device_id, device_name: updated.device_name };
    }
    if (op === "pair_start") {
      return client.startPairing({
        endpoint_url: String(args.endpoint_url ?? ""),
        pairing_code: String(args.pairing_code ?? ""),
        name: typeof args.name === "string" ? args.name : undefined,
        tls_ca_or_pin: typeof args.tls_ca_or_pin === "string" ? args.tls_ca_or_pin : null,
      });
    }
    if (op === "pair_poll") {
      return client.pollPairing(String(args.pairing_session_id ?? ""));
    }
    if (op === "update") {
      const peerId = String(args.peer_id ?? "");
      const peer = store.remote.peers.get(peerId);
      if (!peer) throw new Error("未找到指定的远程连接配置");
      const newUrl = typeof args.endpoint_url === "string" ? args.endpoint_url.trim() : undefined;
      const newTls =
        args.tls_ca_or_pin === undefined
          ? undefined
          : typeof args.tls_ca_or_pin === "string" && args.tls_ca_or_pin.trim()
            ? args.tls_ca_or_pin.trim()
            : null;
      let syncedPermissions: RemotePermissions | undefined;
      let syncedAgents: Agent[] | undefined;
      const endpointChanged =
        (newUrl !== undefined && newUrl !== peer.endpoint_url) ||
        (newTls !== undefined && newTls !== peer.tls_ca_or_pin);
      if (endpointChanged) {
        // 改地址强制先执行双向签名验签，确认仍是原 device_id 与原公钥！
        const probed = await client.probe({
          endpoint_url: newUrl ?? peer.endpoint_url,
          peer_id: peer.id,
          tls_ca_or_pin: newTls !== undefined ? newTls : peer.tls_ca_or_pin,
        });
        if (!probed.reachable) {
          throw new RemoteProtocolError(probed.code, `新地址校验未通过，未保存修改：${probed.message}`);
        }
        if ("device" in probed && probed.device) {
          syncedPermissions = probed.device.permissions;
          syncedAgents = probed.device.agents;
        }
      }
      const updated = store.remote.peers.update(peer.id, {
        ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
        ...(newUrl !== undefined ? { endpoint_url: newUrl } : {}),
        ...(newTls !== undefined ? { tls_ca_or_pin: newTls } : {}),
        ...(endpointChanged ? { bump_endpoint_generation: true, status: "connected" as const, last_error_code: null, last_error: null } : {}),
        ...(typeof args.allow_local_skill_relay === "boolean"
          ? { allow_local_skill_relay: args.allow_local_skill_relay }
          : {}),
        ...(syncedPermissions ? { permissions: syncedPermissions } : {}),
        ...(syncedAgents ? { agents: syncedAgents } : {}),
        now: now(),
      });
      return { peer: updated };
    }
    if (op === "disconnect") {
      const peerId = String(args.peer_id ?? "");
      const updated = store.remote.peers.update(peerId, {
        status: "disconnected",
        last_error_code: null,
        last_error: null,
        now: now(),
      });
      if (!updated) throw new Error("未找到指定的远程连接配置");
      return { peer: updated };
    }
    if (op === "reconnect") {
      const peerId = String(args.peer_id ?? "");
      const peer = store.remote.peers.get(peerId);
      if (!peer) throw new Error("未找到指定的远程连接配置");
      if (peer.status === "credential_revoked") {
        throw new RemoteProtocolError("credential_revoked", "配对凭证已失效，请重新配对");
      }
      const probed = await client.probe({
        endpoint_url: peer.endpoint_url,
        peer_id: peer.id,
      });
      if (!probed.reachable) {
        const updated = store.remote.peers.update(peer.id, {
          status: probed.code === "credential_revoked" ? "credential_revoked" : "unreachable",
          last_error_code: probed.code,
          last_error: probed.message,
          now: now(),
        });
        return { reconnected: false, code: probed.code, message: probed.message, peer: updated };
      }
      const updated = store.remote.peers.update(peer.id, {
        status: "connected",
        permissions: "device" in probed && probed.device ? probed.device.permissions : peer.permissions,
        agents: "device" in probed && probed.device ? probed.device.agents : peer.agents,
        last_error_code: null,
        last_error: null,
        last_seen_at: now(),
        now: now(),
      });
      outboxBackoff.delete(peer.id);
      if (updated) void pullOutboxOnce(updated);
      return { reconnected: true, peer: updated };
    }
    if (op === "remove") {
      const peerId = String(args.peer_id ?? "");
      const peer = store.remote.peers.get(peerId);
      if (!peer) throw new Error("未找到指定的远程连接配置");
      const liveSubs = store.subscriptions.listLiveByDevice(peer.remote_device_id);
      if (liveSubs.length > 0 && args.confirm !== true) {
        throw new TypeError(
          `该远程设备下仍有 ${liveSubs.length} 条未结束订阅，移除后将停止这些订阅（历史记录保留）；请传 confirm=true 确认`,
        );
      }
      const bridge = getBridge();
      if (bridge && liveSubs.length > 0) {
        await bridge.revokeDevice(
          peer.remote_device_id,
          "user_stopped",
          `远程设备「${peer.name}」已被移除，对应关注已停止。`,
        );
      }
      store.remote.peers.remove(peer.id);
      peerSecrets.delete(peer.id);
      outboxBackoff.delete(peer.id);
      return { removed: true, ended_subscriptions: liveSubs.length };
    }
    if (op === "pull_outbox") {
      const peerId = String(args.peer_id ?? "");
      const peer = store.remote.peers.get(peerId);
      if (!peer) throw new Error("未找到指定的远程连接配置");
      const count = await pullOutboxOnce(peer);
      return { pulled: count };
    }
    throw new TypeError(`不支持的 remote_config action：${op}`);
  }

  async function reconcileRemoteMessageStatus(
    remoteDeviceId: string,
    requestId: string,
    createdAt: number,
  ) {
    const peer = store.remote.peers.getByRemoteDeviceId(remoteDeviceId);
    if (!peer) return null;
    const res = await client.callPeerRpc<{
      found: boolean;
      status?: string;
      external_ref?: string | null;
      error?: string | null;
      acked_at?: number | null;
      ack_summary?: string | null;
    }>(peer, "message.status", { request_id: requestId });
    if (!res.found) {
      // ±5 分钟防重放窗口内，原请求可能仍在网络/ngrok 途中，绝不可判定未收到！
      const outsideWindow = now() - createdAt > REPLAY_WINDOW_MS;
      return {
        found: false,
        outside_replay_window: outsideWindow,
        note: outsideWindow
          ? "已超过原请求 5 分钟防重放窗口且对端无记录，可确认对端未收到该请求（如需重发请使用新 request_id）"
          : "仍在原请求 5 分钟防重放窗口内，原请求可能仍在途中，保持 unknown 不可重发",
      };
    }
    return {
      found: true,
      status: res.status,
      external_ref: res.external_ref ?? null,
      error: res.error ?? null,
      acked_at: res.acked_at ?? null,
      ack_summary: res.ack_summary ?? null,
    };
  }

  return {
    host,
    client,
    identity,
    resolveAdapter,
    startBackground,
    stop,
    pullOutboxOnce,
    pollAllOutboxes,
    listDevices,
    probe: (args: Record<string, unknown>) =>
      client.probe({
        endpoint_url: String(args.endpoint_url ?? ""),
        peer_id: typeof args.peer_id === "string" && args.peer_id ? args.peer_id : undefined,
        tls_ca_or_pin: typeof args.tls_ca_or_pin === "string" ? args.tls_ca_or_pin : null,
      }),
    configure,
    accessStatus: () => host.status(),
    async toggleAccess(args: Record<string, unknown>) {
      const enabled = args.enabled === true;
      if (!enabled) return host.stopGate();
      const opts: RemoteGateStartOptions = {
        listen_mode: (typeof args.listen_mode === "string"
          ? args.listen_mode
          : "loopback") as ListenMode,
        interfaces: Array.isArray(args.interfaces)
          ? args.interfaces.filter((x): x is string => typeof x === "string")
          : undefined,
        confirm_all_interfaces: args.confirm_all_interfaces === true,
        ttl_seconds:
          args.ttl_seconds === null
            ? null
            : typeof args.ttl_seconds === "number"
              ? args.ttl_seconds
              : 8 * 3600,
        confirm_manual_ttl: args.confirm_manual_ttl === true,
        idle_timeout_seconds:
          args.idle_timeout_seconds === null
            ? null
            : typeof args.idle_timeout_seconds === "number"
              ? args.idle_timeout_seconds
              : 2 * 3600,
        port: typeof args.port === "number" ? args.port : undefined,
      };
      return host.startGate(opts);
    },
    generatePairingCode: () => host.generateCode(),
    approvePairing: async (args: Record<string, unknown>) =>
      host.approvePairing({
        pair_request_id: String(args.pair_request_id ?? ""),
        permissions:
          args.permissions && typeof args.permissions === "object"
            ? (args.permissions as Partial<RemotePermissions>)
            : undefined,
        session_scope: args.session_scope === "allowlist" ? "allowlist" : "all",
        session_allowlist: Array.isArray(args.session_allowlist)
          ? args.session_allowlist.filter((s): s is string => typeof s === "string")
          : undefined,
        mask_cwd: typeof args.mask_cwd === "boolean" ? args.mask_cwd : true,
      }),
    rejectPairing: (args: Record<string, unknown>) => ({
      rejected: host.rejectPairing(String(args.pair_request_id ?? "")),
    }),
    updateGrant(args: Record<string, unknown>) {
      const updated = host.updateGrant(String(args.grant_id ?? ""), {
        ...(typeof args.peer_name === "string" ? { peer_name: args.peer_name } : {}),
        ...(args.permissions && typeof args.permissions === "object"
          ? { permissions: args.permissions as RemotePermissions }
          : {}),
        ...(args.session_scope === "all" || args.session_scope === "allowlist"
          ? { session_scope: args.session_scope as RemoteSessionScope }
          : {}),
        ...(Array.isArray(args.session_allowlist)
          ? {
              session_allowlist: args.session_allowlist.filter(
                (s): s is string => typeof s === "string",
              ),
            }
          : {}),
        ...(typeof args.mask_cwd === "boolean" ? { mask_cwd: args.mask_cwd } : {}),
      });
      if (!updated) throw new Error("未找到指定授权记录或已撤销");
      return { grant: updated };
    },
    async revokeGrant(args: Record<string, unknown>) {
      const revoked = host.revokeGrant(String(args.grant_id ?? ""));
      if (!revoked) throw new Error("未找到指定授权记录");
      return { grant: revoked };
    },
    listAudit(args: Record<string, unknown>) {
      const limit =
        typeof args.limit === "number" && Number.isSafeInteger(args.limit) ? args.limit : 100;
      return { items: store.remote.audit.list(limit) };
    },
    reconcileRemoteMessageStatus,
  };
}

export type RemoteManager = ReturnType<typeof createRemoteManager>;
