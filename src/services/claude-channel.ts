import type { RelayStore, Message } from "../storage/index.js";

// Claude Code channel 投递：channel server 随每个 Claude 进程启动，长轮询向 Relay 取消息。
// 登记以 claude 进程 pid 为键：会话内 /clear 会换会话 ID，而 channel server 不知情，
// 投递前用 `claude agents --json` 按 pid 解析该进程当前的会话 ID 和忙闲状态；
// pid 对不上时退回按 channel server 启动时的会话 ID 匹配。

export interface ClaudeAgentEntry {
  pid: number | null;
  sessionId: string;
  status: string | null;
}
export interface ListClaudeAgentsOptions {
  fresh?: boolean;
}
export type ListClaudeAgents = (
  options?: ListClaudeAgentsOptions,
) => Promise<ClaudeAgentEntry[] | string>;

export interface ChannelMessageProgress {
  status: "not_observed" | "observed" | "completed" | "failed" | "unknown";
  reply?: string | null;
}
export type InspectChannelMessage = (
  sessionId: string,
  message: Pick<Message, "id" | "content" | "external_ref" | "created_at" | "sent_at">,
) => Promise<ChannelMessageProgress>;
export type WatchClaudeSession = (
  sessionId: string,
  onChange: () => void,
) => () => void;

export interface ChannelRegistration {
  pid: number;
  // channel server 启动时的会话 ID，仅作初始值、兜底匹配和展示。
  initial_session_id: string | null;
  version: string | null;
  registered_at: number;
  last_seen: number;
}
export interface ChannelPush {
  msg_id: string;
  content: string;
}
export type AcceptResult =
  | { status: "queued" }
  | { status: "rejected"; reason: string };

export const NOT_ENABLED =
  "该会话未启用 Agent Relay channel，请退出后用 claude 重新进入（需先完成前置安装接入）";

interface Waiter {
  resolve: (messages: ChannelPush[]) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Entry extends ChannelRegistration {
  last_session_id: string | null;
  fallback_pid: number | null;
  waiters: Waiter[];
}

export function createClaudeChannelService({
  store,
  listAgents,
  inspectMessage,
  watchSession,
  now = Date.now,
  onlineMs = 60_000,
  ackTimeoutMs = 30 * 60_000,
  queueTimeoutMs = 24 * 3600_000,
  fastPollIntervalMs = 1_000,
  ackFollowUpDelaysMs = [400, 1_200],
  idleInspectGraceMs = 2_000,
  inspectCooldownMs = 3_000,
  unreceivedTimeoutMs = 60_000,
  onError = () => {},
}: {
  store: Pick<RelayStore, "messages">;
  listAgents: ListClaudeAgents;
  // 可选只读进度核查：用于会话已回落 idle 时识别“已结束但未调 ack”或“长期未写入记录”的队头阻塞。
  inspectMessage?: InspectChannelMessage;
  // 可选会话记录文件监听：存在待发队列时在 JSONL 写入后尽快触发实时检查。
  watchSession?: WatchClaudeSession;
  now?: () => number;
  // 超过该时间没有轮询的登记视为离线。
  onlineMs?: number;
  // 推送后等待 ack 的最长时间，超时记 unknown，不重发。
  ackTimeoutMs?: number;
  // 排队等待会话空闲的最长时间，超时记 failed。
  queueTimeoutMs?: number;
  // 有排队消息时的自适应快轮询间隔。
  fastPollIntervalMs?: number;
  // 收到 ack 后跟进检查的时间点（毫秒）；Claude 调 ack 时通常仍处工具回合（busy），需接住随后的 idle。
  ackFollowUpDelaysMs?: readonly number[];
  // 推送后跳过 transcript 核查的宽限期，避开刚投递尚未切入 busy 的窗口。
  idleInspectGraceMs?: number;
  // 非强制检查时单条队头消息的 transcript 核查最小间隔。
  inspectCooldownMs?: number;
  // 推送后会话持续空闲且始终未在记录中观察到该 channel 消息时提前记为 unknown 的阈值。
  unreceivedTimeoutMs?: number;
  onError?: (error: unknown) => void;
}) {
  const entries = new Map<number, Entry>();
  // 连通测试的探测消息不入库，只在内存中等待 ack。
  const probes = new Map<string, (summary: string | null) => void>();
  // 已在只读会话记录中确认本轮结束（completed/failed）且会话已空闲的消息 ID：
  // 仅用于解除同会话后续队列阻塞，不伪造 acked_at。
  const unblocked = new Set<string>();
  const lastInspectedAt = new Map<string, number>();
  const watchers = new Map<string, () => void>();
  const followUpTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  let ticking: Promise<void> | null = null;
  let again = false;
  let againFresh = false;
  let started = false;
  let activePollIntervalMs = fastPollIntervalMs;
  let fastPollTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function online(entry: Entry) {
    return now() - entry.last_seen <= onlineMs;
  }
  function hasOnlineEntry() {
    for (const entry of entries.values()) if (online(entry)) return true;
    return false;
  }
  function queuedSessionIds(): string[] | null {
    const fn = (store.messages as { queuedSessions?: (agent: string) => string[] }).queuedSessions;
    return typeof fn === "function" ? fn("claude") : null;
  }
  function clearFollowUps(sessionId?: string) {
    if (sessionId !== undefined) {
      const timers = followUpTimers.get(sessionId);
      if (!timers) return;
      for (const timer of timers) clearTimeout(timer);
      followUpTimers.delete(sessionId);
      return;
    }
    for (const timers of followUpTimers.values()) {
      for (const timer of timers) clearTimeout(timer);
    }
    followUpTimers.clear();
  }
  function scheduleFollowUps(sessionId: string) {
    if (disposed || ackFollowUpDelaysMs.length === 0) return;
    clearFollowUps(sessionId);
    const timers = new Set<ReturnType<typeof setTimeout>>();
    followUpTimers.set(sessionId, timers);
    for (const delay of ackFollowUpDelaysMs) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (timers.size === 0) followUpTimers.delete(sessionId);
        if (disposed || !hasOnlineEntry()) return;
        if (store.messages.queued("claude", sessionId).length === 0) return;
        void tick({ fresh: true });
      }, Math.max(0, delay));
      timer.unref?.();
      timers.add(timer);
    }
  }
  function closeAllWatchers() {
    for (const stop of watchers.values()) {
      try {
        stop();
      } catch {
        // 忽略清理异常。
      }
    }
    watchers.clear();
  }
  function syncWatchers(queuedIds: readonly string[]) {
    if (!watchSession || disposed || !hasOnlineEntry() || queuedIds.length === 0) {
      if (watchers.size > 0) closeAllWatchers();
      return;
    }
    const desired = new Set(queuedIds);
    for (const [sessionId, stop] of watchers) {
      if (!desired.has(sessionId)) {
        try {
          stop();
        } catch {
          // 忽略清理异常。
        }
        watchers.delete(sessionId);
      }
    }
    for (const sessionId of desired) {
      if (watchers.has(sessionId)) continue;
      try {
        const stop = watchSession(sessionId, () => {
          if (disposed) return;
          if (store.messages.queued("claude", sessionId).length === 0) return;
          void tick({ fresh: true });
        });
        watchers.set(sessionId, stop);
      } catch {
        // 监听失败由轮询兜底。
      }
    }
  }
  function clearFastPoll() {
    if (fastPollTimer) {
      clearTimeout(fastPollTimer);
      fastPollTimer = null;
    }
  }
  function syncFastPoll(queuedIds: readonly string[] | null) {
    const needFastPoll =
      started &&
      !disposed &&
      hasOnlineEntry() &&
      queuedIds !== null &&
      queuedIds.length > 0;
    if (!needFastPoll) {
      clearFastPoll();
      return;
    }
    if (fastPollTimer) return;
    fastPollTimer = setTimeout(() => {
      fastPollTimer = null;
      if (disposed || !started) return;
      void tick({ fresh: true });
    }, activePollIntervalMs);
    fastPollTimer.unref?.();
  }
  // 交给正在等待的长轮询；没有等待中的轮询时返回 false，消息保持原状态。
  function deliver(entry: Entry, push: ChannelPush) {
    const waiter = entry.waiters.shift();
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    waiter.resolve([push]);
    return true;
  }
  // 记录各在线登记 PID 最近一次在 claude agents 中观测到的真实会话 ID。
  function syncObservedSessions(agents: readonly ClaudeAgentEntry[]) {
    for (const agent of agents) {
      if (agent.pid === null) continue;
      const entry = entries.get(agent.pid);
      if (entry) entry.last_session_id = agent.sessionId;
    }
  }
  // Claude 进程与在线登记的对应：先按 pid；仅当登记 PID 从未按精确 PID 命中过且未在实时列表被占用时，再按启动会话 ID 兜底并绑定该兜底 PID。
  function entryOf(
    agent: ClaudeAgentEntry,
    allAgents: readonly ClaudeAgentEntry[],
    bindFallback = false,
  ): Entry | null {
    const byPid = agent.pid !== null ? entries.get(agent.pid) : undefined;
    if (byPid && online(byPid)) return byPid;
    for (const entry of entries.values()) {
      if (!online(entry) || entry.initial_session_id !== agent.sessionId) continue;
      // 已通过精确 PID 观测过的登记（说明该环境 claude agents 汇报的就是登记 PID），
      // 原进程退出后绝不得回退匹配给新打开同一会话的其它 PID。
      if (agent.pid !== null && entry.last_session_id !== null) continue;
      if (entry.last_session_id !== null && entry.last_session_id !== agent.sessionId) continue;
      if (agent.pid !== null && entry.fallback_pid !== null && entry.fallback_pid !== agent.pid) continue;
      // 兜底匹配必须存在活跃长轮询，或此前已与同一 agent.pid 建立兜底绑定；
      // 从未观测且轮询已结束的旧登记不得兜底匹配给新打开同一会话的其它 PID。
      const activeOrSameFallback =
        entry.waiters.length > 0 || (agent.pid !== null && entry.fallback_pid === agent.pid);
      if (!activeOrSameFallback) continue;
      const pidInUseElsewhere = allAgents.some(
        (other) => other.pid === entry.pid && (agent.pid !== null || other.sessionId !== agent.sessionId),
      );
      if (pidInUseElsewhere) continue;
      if (bindFallback && agent.pid !== null && entry.fallback_pid === null) {
        entry.fallback_pid = agent.pid;
      }
      return entry;
    }
    return null;
  }

  async function resolveBlockingInFlight(
    sessionId: string,
    blocking: Message[],
    fresh: boolean,
  ): Promise<boolean> {
    if (!inspectMessage) return false;
    for (const msg of blocking) {
      const sentAt = msg.sent_at ?? msg.created_at;
      const elapsed = now() - sentAt;
      if (elapsed < idleInspectGraceMs) continue;
      const prevInspect = lastInspectedAt.get(msg.id);
      if (
        !fresh &&
        prevInspect !== undefined &&
        now() - prevInspect < inspectCooldownMs &&
        elapsed < unreceivedTimeoutMs
      ) {
        continue;
      }
      lastInspectedAt.set(msg.id, now());
      const progress = await inspectMessage(sessionId, msg).catch(() => null);
      if (!progress) continue;
      if (progress.status === "completed" || progress.status === "failed") {
        unblocked.add(msg.id);
        lastInspectedAt.delete(msg.id);
      } else if (progress.status === "not_observed" && elapsed >= unreceivedTimeoutMs) {
        store.messages.ackTimeout(
          msg.id,
          "推送后未在会话记录中观察到该消息，可能未启用 channel 参数，结果未知",
        );
        unblocked.delete(msg.id);
        lastInspectedAt.delete(msg.id);
      }
    }
    const remaining = store.messages
      .inFlight("claude", sessionId)
      .filter((m) => !unblocked.has(m.id));
    return remaining.length === 0;
  }

  async function runTick(fresh: boolean) {
    const at = now();
    // 清理长期离线且无挂起等待者的历史登记，防止进程反复重启累积内存。
    for (const [pid, entry] of entries) {
      if (at - entry.last_seen > onlineMs * 10 && entry.waiters.length === 0) {
        entries.delete(pid);
      }
    }
    // ack 超时：结果不明，保留 unknown，不重发。
    for (const message of store.messages.awaitingAck(Math.max(0, at - ackTimeoutMs))) {
      store.messages.ackTimeout(message.id, "推送后超时未收到 Claude 确认，结果未知");
      unblocked.delete(message.id);
      lastInspectedAt.delete(message.id);
    }
    // 排队超时：一直未等到会话空闲或 channel 在线。
    for (const message of store.messages.queuedBefore(Math.max(0, at - queueTimeoutMs)))
      store.messages.transition({
        id: message.id,
        expected_status: "queued",
        status: "failed",
        error: "等待会话空闲超时，消息未送达",
      });
    // 清理已终态或已 ack 的内存去阻塞标记。
    const getMessage = (store.messages as { get?: (id: string) => Message | null }).get;
    if (typeof getMessage === "function" && (unblocked.size > 0 || lastInspectedAt.size > 0)) {
      for (const id of [...unblocked]) {
        const current = getMessage(id);
        if (!current || current.status !== "sent" || current.acked_at !== null) {
          unblocked.delete(id);
        }
      }
      for (const id of [...lastInspectedAt.keys()]) {
        const current = getMessage(id);
        if (!current || current.status !== "sent" || current.acked_at !== null) {
          lastInspectedAt.delete(id);
        }
      }
    }

    const queuedIds = queuedSessionIds();
    if (queuedIds !== null && queuedIds.length === 0) {
      syncWatchers([]);
      clearFollowUps();
      clearFastPoll();
      return;
    }
    if (queuedIds !== null) {
      syncWatchers(queuedIds);
      const queuedSet = new Set(queuedIds);
      for (const sessionId of [...followUpTimers.keys()]) {
        if (!queuedSet.has(sessionId)) clearFollowUps(sessionId);
      }
    }
    if (![...entries.values()].some((e) => online(e) && e.waiters.length)) {
      syncFastPoll(queuedIds);
      return;
    }
    // 有排队消息且存在在线长轮询时，直接拉取实时进程视图，避免用过期缓存里的旧 PID 污染兜底绑定或误拒新进程。
    const currentAgents = await listAgents({ fresh: true });
    if (typeof currentAgents === "string") {
      onError(new Error(`无法查询 Claude 会话状态：${currentAgents}`));
      syncFastPoll(queuedIds);
      return;
    }
    syncObservedSessions(currentAgents);
    let verifiedAgents: ClaudeAgentEntry[] | null = currentAgents;
    for (const agent of currentAgents) {
      if (agent.status !== "idle") continue;
      const entry = entryOf(agent, currentAgents, false);
      if (!entry || !entry.waiters.length) continue;
      const next = store.messages.queued("claude", agent.sessionId)[0];
      if (!next) continue;
      // 每个会话一次只推一条；若队头未 ack 但会话已空闲，经只读记录核查是否已结束或未送达。
      const blocking = store.messages
        .inFlight("claude", agent.sessionId)
        .filter((m) => !unblocked.has(m.id));
      if (blocking.length > 0) {
        const cleared = await resolveBlockingInFlight(agent.sessionId, blocking, fresh);
        verifiedAgents = null;
        if (!cleared || !entry.waiters.length) continue;
      }
      // 异步进度核查后必须重新拉取实时进程视图：避免期间发生 /clear 切换会话/转忙导致错投。
      if (!verifiedAgents) {
        const verified = await listAgents({ fresh: true });
        if (typeof verified === "string") {
          onError(new Error(`无法复核 Claude 会话状态：${verified}`));
          continue;
        }
        syncObservedSessions(verified);
        verifiedAgents = verified;
      }
      const liveAgent =
        verifiedAgents.find(
          (a) => a.sessionId === agent.sessionId && (agent.pid === null || a.pid === agent.pid),
        ) ?? verifiedAgents.find((a) => a.sessionId === agent.sessionId);
      if (!liveAgent || liveAgent.status !== "idle") continue;
      const liveEntry = entryOf(liveAgent, verifiedAgents, true);
      if (!liveEntry || liveEntry.pid !== entry.pid || !liveEntry.waiters.length) continue;
      const ok = store.messages.transition({
        id: next.id,
        expected_status: "queued",
        status: "sent",
        sent_at: now(),
        external_ref: `channel:${next.id}`,
      });
      if (ok) {
        deliver(liveEntry, { msg_id: next.id, content: next.content });
        if (store.messages.queued("claude", agent.sessionId).length === 0) {
          clearFollowUps(agent.sessionId);
        }
      }
    }
    const remainingQueued = queuedSessionIds();
    if (remainingQueued !== null) {
      syncWatchers(remainingQueued);
    }
    syncFastPoll(remainingQueued);
  }

  // 串行执行；执行期间再次触发时在结束后补跑一轮，并保留 fresh 标记。
  function tick(options?: { fresh?: boolean }): Promise<void> {
    if (disposed) return Promise.resolve();
    const fresh = options?.fresh === true;
    if (ticking) {
      again = true;
      if (fresh) againFresh = true;
      return ticking;
    }
    ticking = (async () => {
      let nextFresh = fresh;
      try {
        do {
          again = false;
          await runTick(nextFresh);
          nextFresh = againFresh;
          againFresh = false;
        } while (again && !disposed);
      } catch (error) {
        onError(error);
      } finally {
        ticking = null;
      }
    })();
    return ticking;
  }

  return {
    // channel server 的长轮询：同时作为登记和心跳。有消息时立即返回，否则等到超时返回空数组。
    poll(
      input: { pid: number; session_id: string | null; version: string | null },
      waitMs = 25_000,
      signal?: AbortSignal,
    ): Promise<ChannelPush[]> {
      if (disposed || signal?.aborted) return Promise.resolve([]);
      let entry = entries.get(input.pid);
      if (!entry) {
        entry = { pid: input.pid, initial_session_id: input.session_id, last_session_id: null, fallback_pid: null, version: input.version, registered_at: now(), last_seen: now(), waiters: [] };
        entries.set(input.pid, entry);
      }
      entry.last_seen = now();
      entry.version = input.version;
      const target = entry;
      const result = new Promise<ChannelPush[]>((resolve) => {
        const onAbort = () => {
          const idx = target.waiters.indexOf(waiter);
          if (idx >= 0) target.waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          if (target.waiters.length === 0) target.last_seen = 0;
          resolve([]);
        };
        const waiter: Waiter = {
          resolve: (messages) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(messages);
          },
          timer: setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            target.waiters = target.waiters.filter((w) => w !== waiter);
            target.last_seen = now();
            resolve([]);
          }, waitMs),
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        target.waiters.push(waiter);
      });
      void tick();
      return result;
    },
    // Claude 调用 ack 工具。探测消息只结束连通测试；普通消息记录 acked_at 后尝试推送下一条，
    // 并安排短延迟跟进检查，接住 Claude 结束工具回合回落 idle 的瞬间。
    ack(input: { msg_id: string; summary: string | null }): { ok: boolean; message: string } {
      const probe = probes.get(input.msg_id);
      if (probe) {
        probes.delete(input.msg_id);
        probe(input.summary);
        return { ok: true, message: "已确认" };
      }
      const message: Message | null = store.messages.get(input.msg_id);
      if (!message || message.agent !== "claude" || message.external_ref !== `channel:${message.id}`)
        return { ok: false, message: "消息不存在或不是 channel 投递" };
      const changed = store.messages.ack({
        id: message.id,
        acked_at: now(),
        summary: input.summary?.slice(0, 2000) ?? null,
      });
      unblocked.delete(message.id);
      lastInspectedAt.delete(message.id);
      if (store.messages.queued("claude", message.external_session_id).length > 0) {
        scheduleFollowUps(message.external_session_id);
      }
      void tick({ fresh: true });
      return { ok: true, message: changed ? "已确认" : "此前已确认" };
    },
    // 转发服务调用：被终端持有的 Claude 会话有在线 channel 时允许入队，否则拒绝并说明原因。
    // 始终以实时进程视图核验，避免终端刚退出或 /clear 切走后仍命中短缓存误放行入队。
    async accept(sessionId: string): Promise<AcceptResult> {
      const agents = await listAgents({ fresh: true });
      if (typeof agents === "string")
        return { status: "rejected", reason: `无法确认会话状态：${agents}` };
      syncObservedSessions(agents);
      const matched = agents.filter((a) => a.sessionId === sessionId);
      if (matched.length === 0 || !matched.some((a) => entryOf(a, agents, true)))
        return { status: "rejected", reason: NOT_ENABLED };
      return { status: "queued" };
    },
    tick,
    // 在线登记；用于自检展示和连通测试。
    registrations(): ChannelRegistration[] {
      return [...entries.values()]
        .filter(online)
        .map(({ pid, initial_session_id, version, registered_at, last_seen }) => ({ pid, initial_session_id, version, registered_at, last_seen }));
    },
    // 连通测试：等待符合条件的 channel 登记（如测试开始后新启动的 Claude），推送探测消息并等 ack。
    async probe(
      match: (registration: ChannelRegistration) => boolean,
      content: (msgId: string) => string,
      { registerTimeoutMs = 60_000, ackTimeoutMs: wait = 90_000 } = {},
    ): Promise<{ status: "acked"; summary: string | null } | { status: "not_registered" } | { status: "no_ack" }> {
      const deadline = Date.now() + registerTimeoutMs;
      let entry: Entry | undefined;
      while (Date.now() < deadline && !disposed) {
        entry = [...entries.values()].find((e) => online(e) && match(e) && e.waiters.length);
        if (entry) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!entry) return { status: "not_registered" };
      const msgId = `probe-${entry.pid}-${now()}`;
      const acked = new Promise<string | null>((resolve) => probes.set(msgId, resolve));
      deliver(entry, { msg_id: msgId, content: content(msgId) });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), wait)));
      const result = await Promise.race([acked, timeout]);
      clearTimeout(timer);
      probes.delete(msgId);
      return result === "timeout" ? { status: "no_ack" } : { status: "acked", summary: result };
    },
    // 定时检查：无队列时仅低频处理超时与清理，有队列时启用自适应快轮询。返回停止函数。
    start(intervalMs = 5_000) {
      started = true;
      activePollIntervalMs = Math.max(50, Math.min(fastPollIntervalMs, intervalMs));
      const timer = setInterval(() => void tick({ fresh: true }), intervalMs);
      timer.unref();
      syncFastPoll(queuedSessionIds());
      return () => {
        started = false;
        clearInterval(timer);
        clearFastPoll();
      };
    },
    // 插件停止：结束所有挂起的长轮询、文件监听与跟进定时器，避免 HTTP 服务关闭时等待。
    dispose() {
      disposed = true;
      started = false;
      clearFastPoll();
      clearFollowUps();
      closeAllWatchers();
      for (const entry of entries.values()) {
        for (const waiter of entry.waiters) {
          clearTimeout(waiter.timer);
          waiter.resolve([]);
        }
        entry.waiters = [];
      }
    },
  };
}
export type ClaudeChannelService = ReturnType<typeof createClaudeChannelService>;
