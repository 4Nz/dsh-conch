import { parseRelayMessageContent, type RelaySource } from "../relay-source.js";
import { createHash } from "node:crypto";

export function relayMessageKey(requestId: string) {
  return `external:${createHash("sha256").update(requestId).digest("hex")}`;
}

// 发送入口的请求 ID 优先。旧记录若带外部消息主键，还需要验证尾注与其一致。
export function relaySource(input: { id: string; content: string; request_id?: string | null }): RelaySource | null {
  const { body, ...source } = parseRelayMessageContent(input.content);
  if (!source.request_id ||
      (input.request_id !== undefined && input.request_id !== source.request_id) ||
      (input.id.startsWith("external:") && input.id !== relayMessageKey(source.request_id))) return null;
  return source;
}
