import type {
  AgentAdapter,
  IncrementalPage,
  MessageProgress,
  SendResult,
  SessionCursor,
  SessionInfo,
  Snapshot,
} from "../../adapters/types.js";
import type { Agent, RelayStore } from "../../storage/index.js";
import type { RemoteClient } from "./client.js";
import { RemoteProtocolError } from "./protocol.js";

// 将远端设备上的某个 Agent 包装为标准 AgentAdapter，复用现有 bridge / subscriptions / checks 链路。
export function createRemoteAdapterProxy({
  store,
  client,
  remoteDeviceId,
  agent,
}: {
  store: RelayStore;
  client: RemoteClient;
  remoteDeviceId: string;
  agent: Agent;
}): AgentAdapter {
  function requirePeer() {
    const peer = store.remote.peers.getByRemoteDeviceId(remoteDeviceId);
    if (!peer) {
      throw new RemoteProtocolError("not_found", `未找到远程设备：${remoteDeviceId}`);
    }
    return peer;
  }

  return {
    agent,
    capabilities() {
      const peer = store.remote.peers.getByRemoteDeviceId(remoteDeviceId);
      const canRead = Boolean(peer && peer.status !== "credential_revoked" && peer.permissions.read);
      const canSend = Boolean(peer && peer.status !== "credential_revoked" && peer.permissions.send);
      return {
        listSessions: canRead,
        snapshot: canRead,
        sendMessage: canSend,
        runPrompt: false,
        createSession: false,
      };
    },
    async listSessions(options?: { limit?: number }): Promise<SessionInfo[]> {
      const peer = requirePeer();
      const data = await client.callPeerRpc<{ items: SessionInfo[] }>(peer, "sessions.list", {
        agent,
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      });
      const items = Array.isArray(data?.items) ? data.items : [];
      // 远端路径在 A 侧隔离，防止当作本机目录误操作
      return items.map((item) => ({
        ...item,
        cwd: null,
      }));
    },
    async snapshot(
      sessionId: string,
      baseline?: SessionCursor | null,
      options?: { incremental?: boolean; fresh?: boolean },
    ): Promise<Snapshot> {
      const peer = requirePeer();
      const snap = await client.callPeerRpc<Snapshot>(peer, "sessions.snapshot", {
        agent,
        external_session_id: sessionId,
        ...(baseline ? { baseline } : {}),
        ...(options?.fresh ? { fresh: true } : {}),
      });
      return {
        ...snap,
        cwd: null,
      };
    },
    async incremental(
      sessionId: string,
      baseline?: SessionCursor | null,
    ): Promise<IncrementalPage> {
      const peer = requirePeer();
      return client.callPeerRpc<IncrementalPage>(peer, "sessions.incremental", {
        agent,
        external_session_id: sessionId,
        ...(baseline ? { baseline } : {}),
      });
    },
    async sendMessage(
      sessionId: string,
      text: string,
      options?: { visibleOnly?: boolean; deepThink?: boolean; messageId?: string },
    ): Promise<SendResult> {
      const peer = requirePeer();
      const requestId = options?.messageId ?? `send-${Date.now()}`;
      try {
        const res = await client.callPeerRpc<{
          accepted: boolean;
          duplicate: boolean;
          status: SendResult["status"];
          external_ref: string | null;
          error: string | null;
        }>(peer, "message.send", {
          request_id: requestId,
          agent,
          external_session_id: sessionId,
          content: text,
          ...(options?.deepThink ? { deep_think: true } : {}),
        });
        if (res.status === "sent") {
          return { status: "sent", external_ref: res.external_ref ?? null };
        }
        if (res.status === "queued") {
          return { status: "queued" };
        }
        if (res.status === "rejected") {
          return { status: "rejected", reason: res.error ?? "远程设备拒绝发送" };
        }
        if (res.status === "failed") {
          return { status: "failed", error: res.error ?? "远程设备发送失败" };
        }
        return { status: "unknown", error: res.error ?? "远程设备投递状态未知" };
      } catch (err) {
        if (
          err instanceof RemoteProtocolError &&
          (err.code === "permission_denied" ||
            err.code === "session_not_authorized" ||
            err.code === "invalid_payload" ||
            err.code === "credential_revoked")
        ) {
          return { status: "rejected", reason: err.message };
        }
        // 网络超时/断开等传输层异常绝不能视为失败，必须记 unknown 供原 request_id 对账！
        return {
          status: "unknown",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async messageProgress(
      sessionId: string,
      message: {
        message_id: string;
        content: string;
        external_ref: string | null;
        created_at: number;
      },
    ): Promise<MessageProgress> {
      const peer = requirePeer();
      void sessionId;
      return client.callPeerRpc<MessageProgress>(peer, "message.progress", {
        request_id: message.message_id,
      });
    },
    async runPrompt() {
      return { status: "rejected", reason: "首版不支持跨设备 runPrompt" };
    },
  };
}
