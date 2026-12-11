import { createHash } from "node:crypto";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type { Agent } from "../../storage/index.js";
import {
  defaultAgentAliasConfig,
  resolveAgentAlias,
  type AgentAliasStore,
} from "../agent-aliases.js";

export const UUID_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BUILTIN_AGENTS = new Set<string>(["claude", "codex", "agy", "hermes", "doubao"]);

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("参数必须为对象");
  return value as Record<string, unknown>;
}

export function text(value: unknown, name: string, max = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`${name} 必须为非空字符串`);
  return value;
}

export function externalMessageId(requestId: unknown): string {
  return `external:${createHash("sha256").update(text(requestId, "request_id")).digest("hex")}`;
}

export function remoteMessageId(deviceId: string, requestId: unknown): string {
  return `remote:${text(deviceId, "device_id", 128)}:${createHash("sha256").update(text(requestId, "request_id")).digest("hex")}`;
}

export function parseDeviceId(value: unknown): string {
  if (value === undefined || value === null || value === "") return "local";
  const normalized = text(value, "device_id", 128).trim();
  if (!normalized) return "local";
  return normalized;
}

export function messageContent(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError("content 必须为非空字符串");
  if (value.length > 2000)
    throw new TypeError(
      "content 最多 2000 个 UTF-16 码元（普通汉字计 1，部分 emoji 计 2）；请先整理汇总，或将完整内容保存为接收方可访问的文档后发送摘要与路径，不建议分段发送",
    );
  return value;
}

export function startContent(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError("content 必须为非空字符串");
  if (value.length > 16000)
    throw new TypeError("新建会话初始正文最多 16000 个 UTF-16 码元");
  return value;
}

export function integer(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new TypeError(`${name} 必须为 ${min}～${max} 的整数`);
  return value;
}

export function isSupportedAgent(
  value: unknown,
  adapters?: Partial<AdapterRegistry>,
): value is Agent {
  if (typeof value !== "string") return false;
  if (typeof adapters?.has === "function") return adapters.has(value);
  return BUILTIN_AGENTS.has(value);
}

export function parseAgent(
  value: unknown,
  agentAliases?: AgentAliasStore,
  adapters?: Partial<AdapterRegistry>,
): Agent {
  if (isSupportedAgent(value, adapters)) return value;
  const resolved = agentAliases
    ? agentAliases.resolve(value)
    : resolveAgentAlias(value, defaultAgentAliasConfig());
  if (isSupportedAgent(resolved, adapters)) return resolved;
  const supported =
    typeof adapters?.ids === "function" && adapters.ids().length > 0
      ? adapters.ids().join("、")
      : "claude、codex、agy、hermes 或 doubao";
  throw new TypeError(`Agent 必须为 ${supported}`);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 携带 code="conflict" 的错误（如凭证已存在）映射为 conflict，而不是笼统的 unavailable。
export function isConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "conflict"
  );
}
