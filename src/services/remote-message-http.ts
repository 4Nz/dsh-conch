import type { RelayStore, Message } from "../storage/index.js";
import type { RelayService } from "./relay.js";

export const REMOTE_MESSAGE_PATH = "/api/agent-relay/remote/messages";
export const REMOTE_MESSAGE_STATUS_PATH = "/api/agent-relay/remote/messages/status";
export const REMOTE_MESSAGE_PROGRESS_PATH = "/api/agent-relay/remote/messages/progress";
export const REMOTE_SESSION_RESOLVE_PATH = "/api/agent-relay/remote/sessions/resolve";

// 跨设备接力专用本机 HTTP 入口：旧版 0.4.0 无此路径（返回 404），彻底杜绝混装时静默降级为本机发送。
// 同时强制检查目标远程设备已显式开启 allow_local_skill_relay（默认关闭），防本机 token 横向越权。
export function createRemoteMessageRoutes({
  relay,
  store,
  credentials,
}: {
  relay: RelayService;
  store: RelayStore;
  credentials: { verify(token: string): boolean };
}): Record<string, (request: Request) => Promise<Response>> {
  function resolveAllowedPeer(deviceInput: unknown): { ok: true; deviceId: string } | { ok: false; status: number; message: string } {
    if (typeof deviceInput !== "string" || !deviceInput.trim()) {
      return { ok: false, status: 400, message: "跨设备接力入口必须显式指定 device_id 或唯一设备名" };
    }
    const raw = deviceInput.trim();
    if (raw === "local") {
      return { ok: false, status: 400, message: "跨设备接力入口不接受 local，请改用本机接力入口" };
    }
    const byRemoteId = store.remote.peers.getByRemoteDeviceId(raw);
    const byPeerId = !byRemoteId ? store.remote.peers.get(raw) : null;
    const byName = !byRemoteId && !byPeerId ? store.remote.peers.findByName(raw) : [];
    const peer = byRemoteId ?? byPeerId ?? (byName.length === 1 ? byName[0]! : null);
    if (!peer) {
      if (byName.length > 1) {
        return { ok: false, status: 409, message: `存在多个名为「${raw}」的远程设备，请指定具体 device_id` };
      }
      return { ok: false, status: 404, message: `未找到远程设备：${raw}（不会静默回退到本机）` };
    }
    if (!peer.allow_local_skill_relay) {
      return {
        ok: false,
        status: 403,
        message: `远程设备「${peer.name}」未开启本机外部 Agent Skill 跨机转发开关，请在「设置 → 设备连接」中显式开启`,
      };
    }
    return { ok: true, deviceId: peer.remote_device_id };
  }

  function handler(mode: "send" | "status" | "resolve" | "progress") {
    return async (request: Request): Promise<Response> => {
      if (request.method !== "POST") return new Response("方法不支持", { status: 405 });
      const token = (request.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
      if (!credentials.verify(token)) return new Response("凭证无效", { status: 401 });
      if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
        return new Response("需要 application/json", { status: 415 });
      let input: Record<string, unknown>;
      try {
        input = await request.json();
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
      } catch {
        return new Response("JSON 无效", { status: 400 });
      }
      const target = resolveAllowedPeer(input.device_id);
      if (!target.ok) {
        return Response.json({ error: target.message }, { status: target.status });
      }
      if (mode === "resolve") {
        const result = await relay.call("resolve_session", {
          device_id: target.deviceId,
          agent: input.agent,
          session_name: input.session_name,
        });
        return result.ok
          ? Response.json(result.value)
          : Response.json(
              { error: result.error.message },
              { status: result.error.code === "invalid_input" ? 400 : 503 },
            );
      }
      if (typeof input.request_id !== "string" || !input.request_id.trim() || input.request_id.length > 500)
        return new Response("需要稳定的 request_id", { status: 400 });
      if (mode === "progress") {
        const result = await relay.call("message_progress", {
          device_id: target.deviceId,
          request_id: input.request_id,
        });
        if (!result.ok)
          return Response.json(
            { error: result.error.message },
            { status: result.error.code === "invalid_input" ? 400 : 503 },
          );
        return result.value
          ? Response.json(result.value)
          : new Response("未找到原跨设备发送请求，不会自动发送或新建", { status: 404 });
      }
      const result = await relay.call(
        mode === "status" ? "message_status" : "send",
        mode === "status"
          ? { device_id: target.deviceId, request_id: input.request_id }
          : {
              device_id: target.deviceId,
              request_id: input.request_id,
              agent: input.agent,
              external_session_id: input.external_session_id,
              content: input.content,
              visible_only: true,
              ...(input.deep_think !== undefined ? { deep_think: input.deep_think } : {}),
            },
      );
      if (!result.ok)
        return Response.json(
          { error: result.error.message },
          { status: result.error.code === "invalid_input" ? 400 : 503 },
        );
      const { message, duplicate, remote_reconciliation } = result.value as {
        message: Message | null;
        duplicate?: boolean;
        remote_reconciliation?: unknown;
      };
      if (!message)
        return new Response("未找到跨设备请求记录；请核对原请求，不要盲目重发", { status: 404 });
      return Response.json(
        {
          accepted: true,
          device_id: target.deviceId,
          duplicate: duplicate === true,
          message_id: message.id,
          status: message.status,
          external_ref: message.external_ref,
          error: message.error,
          acked_at: message.acked_at,
          ack_summary: message.ack_summary,
          ...(remote_reconciliation ? { remote_reconciliation } : {}),
        },
        { status: mode === "status" ? 200 : 202 },
      );
    };
  }

  return {
    [REMOTE_MESSAGE_PATH]: handler("send"),
    [REMOTE_MESSAGE_STATUS_PATH]: handler("status"),
    [REMOTE_MESSAGE_PROGRESS_PATH]: handler("progress"),
    [REMOTE_SESSION_RESOLVE_PATH]: handler("resolve"),
  };
}
