import type { EncryptedEnvelope } from "./crypto.js";
import { REMOTE_PROTOCOL_VERSION } from "./crypto.js";

export const MAX_ENCRYPTED_REQUEST_BYTES = 128 * 1024; // 128KB
export const MAX_ENCRYPTED_RESPONSE_BYTES = 1_536 * 1024; // 1.5MB
export const MAX_PLAINTEXT_RESPONSE_BYTES = 1_024 * 1024; // 1MB
export const MAX_PAIR_REQUEST_BYTES = 8 * 1024; // 8KB
export const MAX_REMOTE_MESSAGE_CODE_UNITS = 2000;

export const REMOTE_RPC_ACTIONS = [
  "pair.confirm",
  "device.ping",
  "sessions.list",
  "sessions.resolve",
  "sessions.snapshot",
  "sessions.incremental",
  "message.send",
  "message.status",
  "message.progress",
  "outbox.pull",
  "outbox.ack",
] as const;

export type RemoteRpcAction = (typeof REMOTE_RPC_ACTIONS)[number];

export interface RemoteRpcRequest {
  protocol_version: number;
  action: RemoteRpcAction;
  params: Record<string, unknown>;
}

export type RemoteRpcResponse =
  | {
      ok: true;
      protocol_version: number;
      data: unknown;
    }
  | {
      ok: false;
      protocol_version: number;
      error: {
        code: string;
        message: string;
        retryable: boolean;
        server_time_ms?: number;
      };
    };

export class RemoteProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly extra?: { server_time_ms?: number; http_status?: number },
  ) {
    super(message);
    this.name = "RemoteProtocolError";
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function validateEncryptedEnvelope(raw: unknown): EncryptedEnvelope {
  if (!isPlainObject(raw)) {
    throw new RemoteProtocolError("invalid_payload", "密文信封必须为 JSON 对象");
  }
  if (raw.v !== 1) {
    throw new RemoteProtocolError(
      "protocol_incompatible",
      `不支持的密文信封版本：${String(raw.v)}`,
    );
  }
  if (
    typeof raw.iv !== "string" ||
    typeof raw.ct !== "string" ||
    typeof raw.tag !== "string" ||
    !raw.iv ||
    !raw.ct ||
    !raw.tag
  ) {
    throw new RemoteProtocolError("invalid_payload", "密文信封缺少 iv/ct/tag");
  }
  return { v: 1, iv: raw.iv, ct: raw.ct, tag: raw.tag };
}

export function validateRpcRequest(raw: unknown): RemoteRpcRequest {
  if (!isPlainObject(raw)) {
    throw new RemoteProtocolError("invalid_payload", "RPC 请求必须为对象");
  }
  if (raw.protocol_version !== REMOTE_PROTOCOL_VERSION) {
    throw new RemoteProtocolError(
      "protocol_incompatible",
      `协议版本不兼容：期望 ${REMOTE_PROTOCOL_VERSION}，实际 ${String(raw.protocol_version)}`,
    );
  }
  if (
    typeof raw.action !== "string" ||
    !(REMOTE_RPC_ACTIONS as readonly string[]).includes(raw.action)
  ) {
    throw new RemoteProtocolError("invalid_payload", `不支持的远程动作：${String(raw.action)}`);
  }
  if (!isPlainObject(raw.params)) {
    throw new RemoteProtocolError("invalid_payload", "RPC params 必须为对象");
  }
  return {
    protocol_version: REMOTE_PROTOCOL_VERSION,
    action: raw.action as RemoteRpcAction,
    params: raw.params,
  };
}

export function validateRpcResponse(raw: unknown): RemoteRpcResponse {
  if (!isPlainObject(raw)) {
    throw new RemoteProtocolError("invalid_payload", "RPC 响应必须为对象");
  }
  if (raw.protocol_version !== REMOTE_PROTOCOL_VERSION) {
    throw new RemoteProtocolError(
      "protocol_incompatible",
      `远端协议版本不兼容：${String(raw.protocol_version)}`,
    );
  }
  if (raw.ok === true) {
    return {
      ok: true,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      data: raw.data,
    };
  }
  if (raw.ok === false && isPlainObject(raw.error)) {
    const code = typeof raw.error.code === "string" && raw.error.code ? raw.error.code : "unavailable";
    const message =
      typeof raw.error.message === "string" && raw.error.message
        ? raw.error.message
        : "远端返回未知错误";
    const retryable = raw.error.retryable === true;
    const serverTime =
      typeof raw.error.server_time_ms === "number" ? raw.error.server_time_ms : undefined;
    return {
      ok: false,
      protocol_version: REMOTE_PROTOCOL_VERSION,
      error: {
        code,
        message,
        retryable,
        ...(serverTime !== undefined ? { server_time_ms: serverTime } : {}),
      },
    };
  }
  throw new RemoteProtocolError("invalid_payload", "RPC 响应信封格式无效");
}

const AGENT_PATTERN = /^[a-z0-9_-]{1,32}$/;

export function validateRemoteAgentId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_PATTERN.test(value)) {
    throw new RemoteProtocolError("invalid_payload", "agent 标识符格式无效");
  }
  return value;
}

export function validateNonEmptyString(value: unknown, field: string, maxLen = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLen) {
    throw new RemoteProtocolError("invalid_payload", `${field} 必须为非空字符串`);
  }
  return value;
}

export function validateRemoteSendContent(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RemoteProtocolError("invalid_payload", "发送正文不能为空");
  }
  if (value.length > MAX_REMOTE_MESSAGE_CODE_UNITS) {
    throw new RemoteProtocolError(
      "invalid_payload",
      `远端已有会话发送正文最多 ${MAX_REMOTE_MESSAGE_CODE_UNITS} 个 UTF-16 码元`,
    );
  }
  return value;
}
