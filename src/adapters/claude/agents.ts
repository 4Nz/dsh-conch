import type { ClaudeRunner } from "./runner.js";
import type { ClaudeAgentEntry, ListClaudeAgents, ListClaudeAgentsOptions } from "../../services/claude-channel.js";

export interface ClaudeAgentListOptions {
  // 成功结果短缓存窗口（毫秒）；错误结果不缓存。0 表示禁用缓存，仅保留并发合并。
  cacheMs?: number;
  now?: () => number;
}

// `claude agents --json` 的进程视图：pid、当前会话 ID 与忙闲状态。失败时返回原因字符串。
// 支持短 TTL 缓存与并发 single-flight 合并，避免单次发送或并发检查重复拉起多个 CLI 进程；
// 传入 `{ fresh: true }` 时绕过缓存获取实时状态。
export function createClaudeAgentList(
  run: ClaudeRunner,
  timeoutMs = 15_000,
  { cacheMs = 1_000, now = Date.now }: ClaudeAgentListOptions = {},
): ListClaudeAgents {
  let inflight: Promise<ClaudeAgentEntry[] | string> | null = null;
  let cached: { at: number; value: ClaudeAgentEntry[] } | null = null;
  let cachedStartedAt = -1;

  const query = async (): Promise<ClaudeAgentEntry[] | string> => {
    const startedAt = now();
    let result;
    try {
      result = await run(["agents", "--json"], { timeoutMs });
    } catch (error) {
      return `无法执行 claude：${error instanceof Error ? error.message : String(error)}`;
    }
    if (result.timedOut) return "claude agents 超时";
    if (result.code !== 0) {
      const stderr = result.stderr.trim().slice(0, 200);
      return stderr
        ? `claude agents 退出码 ${result.code}：${stderr}`
        : `claude agents 退出码 ${result.code}`;
    }
    let list: unknown;
    try {
      list = JSON.parse(result.stdout);
    } catch {
      return "claude agents 输出无法解析";
    }
    if (!Array.isArray(list)) return "claude agents 输出格式未知";
    const parsed = list
      .filter((item) => typeof item?.sessionId === "string")
      .map((item) => ({
        pid: Number.isSafeInteger(item.pid) ? item.pid : null,
        sessionId: item.sessionId,
        status: typeof item.status === "string" ? item.status : null,
      }));
    if (cacheMs > 0 && startedAt >= cachedStartedAt) {
      cachedStartedAt = startedAt;
      cached = { at: now(), value: parsed };
    }
    return parsed;
  };

  return async (options?: ListClaudeAgentsOptions): Promise<ClaudeAgentEntry[] | string> => {
    const fresh = options?.fresh === true;
    if (!fresh && cacheMs > 0 && cached && now() - cached.at <= cacheMs) {
      return cached.value;
    }
    if (!fresh && inflight) {
      return inflight;
    }
    const pending = query().finally(() => {
      if (inflight === pending) inflight = null;
    });
    inflight = pending;
    return pending;
  };
}
