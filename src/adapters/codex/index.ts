import { basename, isAbsolute } from "node:path";
import { realpath, stat } from "node:fs/promises";
import type { CodexBindings } from "../../storage/codex-sessions.js";
import { createHash, randomUUID } from "node:crypto";
import { AdapterError } from "../types.js";
import type {
  AgentAdapter,
  ReceiveProbeResult,
  SendResult,
  SessionCursor,
  SessionInfo,
  Snapshot,
  MessageProgress,
  StartVisibleSessionResult,
} from "../types.js";
import {
  codexEndpoint,
  CodexRpcError,
  CodexTransportError,
  type CodexClient,
} from "./rpc.js";
import {
  connectCodexReader,
  connectCodexDaemon,
  type CodexReaderOptions,
} from "./reader.js";
import {
  connectCodexVisibleStarter,
  connectCodexVisibleWaker,
  type CodexVisibleStarterClient,
  type CodexVisibleStarterOptions,
} from "./stdio.js";

export interface CodexAdapterOptions extends CodexReaderOptions {
  connect?: () => Promise<CodexClient>;
  connectVisibleStarter?: (
    options?: Pick<CodexVisibleStarterOptions, "onNotification" | "onClose">,
  ) => Promise<CodexClient & { closed?: Promise<void> }>;
  connectVisibleWaker?: (
    options?: Pick<CodexVisibleStarterOptions, "onNotification" | "onClose">,
  ) => Promise<CodexClient & { closed?: Promise<void> }>;
  bindings?: CodexBindings;
  bootstrapTimeoutMs?: number;
  // 未加载会话队列唤醒后等待队列开始消费的宽限期、轮次结束后排空防抖、非空队列重试窗口及长任务定期核查间隔。
  wakeStartGraceMs?: number;
  wakeSettleMs?: number;
  wakeNonEmptyWaitMs?: number;
  wakeCheckIntervalMs?: number;
  // delivery="auto" 桌面新建的短生命周期 starter 最长存活时间，防止丢失完成事件长期占用 active writer 锁。
  starterMaxLifetimeMs?: number;
}

const BOOTSTRAP_PROMPT = "会话初始化确认：请仅回复 OK，不要调用任何工具。";
function deriveSessionTitle(content: string, explicit?: string): string | null {
  const clean = (raw: string, max: number) =>
    raw.replace(/\s+/g, " ").trim().slice(0, max).trim();
  if (typeof explicit === "string" && explicit.trim()) {
    const title = clean(explicit, 80);
    return title || null;
  }
  const stripped = content
    .replace(/\n*\[接力来源\][\s\S]*$/, "")
    .replace(/\n*\[接力任务[^\]]*\][\s\S]*$/, "")
    .trim();
  const firstLine = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const title = clean(firstLine, 60);
  return title || null;
}

// 协议边界只接受已验证的必要字段，未知字段忽略，必要字段变化则明确失败。
type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) bad();
  return value as RecordValue;
}
function bad(): never {
  throw new AdapterError("parse_error", "Codex 协议响应格式无法解析");
}
function string(value: unknown): string {
  if (typeof value !== "string") bad();
  return value;
}
function millis(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) bad();
  return value * 1000;
}
function optionalString(value: unknown): string | null {
  return value == null ? null : string(value);
}
function info(
  value: unknown,
  writable = false,
  queryOnly = false,
): SessionInfo {
  const t = object(value);
  const status = string(object(t.status).type);
  return {
    id: string(t.id),
    title: optionalString(t.name),
    cwd: optionalString(t.cwd),
    last_activity_at: millis(t.updatedAt),
    // daemon 不是桌面执行实例，idle/notLoaded 都不能证明原会话空闲。
    runtime: queryOnly
      ? "unknown"
      : status === "active"
        ? "busy"
        : writable && status === "idle"
          ? "idle"
          : "unknown",
    // 兼容旧发送策略的保守占用值，不是实际进程或实时执行状态的证据。
    held: true,
    // 桌面/其他会话经 thread/queue/add 排队投递，可发送；专用会话沿用 turn/start 需 idle/notLoaded。
    send_allowed:
      !queryOnly &&
      (writable ? status === "idle" || status === "notLoaded" : true),
    send_reason: queryOnly
      ? "当前连接仅支持历史查询和订阅；发送消息需要可用的 Codex daemon"
      : writable
        ? status === "active"
          ? "会话处理中"
          : status === "idle" || status === "notLoaded"
            ? ""
            : "无法确认后台会话状态"
        : "",
  };
}
function page(value: unknown): { data: unknown[]; nextCursor: string | null } {
  const p = object(value);
  if (!Array.isArray(p.data)) bad();
  return { data: p.data, nextCursor: optionalString(p.nextCursor) };
}
function checkId(id: string) {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  )
    throw new AdapterError("invalid_input", "Codex 会话 ID 格式无效");
}
const closedSnapshot = (): Snapshot => ({
  closed: true,
  title: null,
  cwd: null,
  cursor: null,
  last_activity_at: null,
  runtime: "unknown",
  held: false,
  runtime_error: null,
  check_error: null,
  finished_turn: null,
  last_reply: null,
});

export function createCodexAdapter(
  options: CodexAdapterOptions = {},
): AgentAdapter {
  const endpoint = codexEndpoint(options);
  const bound = (id: string) => options.bindings?.has(id, endpoint) ?? false;
  const metadata = (value: unknown, queryOnly = false) =>
    info(value, bound(string(object(value).id)), queryOnly);
  const connect = options.connect ?? (() => connectCodexReader(options));
  let writeConnection: Promise<CodexClient> | undefined;
  let disposed = false;
  const sending = new Set<string>();
  const activeStarters = new Set<CodexClient>();
  interface AutoStarterHandle {
    readonly closing: boolean;
    onNewQueued(): void;
  }
  const activeAutoStarters = new Map<string, AutoStarterHandle>();
  interface WakerHandle {
    closing: boolean;
    onNewQueued(): void;
    close(): void;
  }
  const activeWakers = new Map<string, WakerHandle>();
  const rewakeRequested = new Set<string>();
  const canWakeUnloaded = Boolean(options.connectVisibleWaker) || !options.connect;
  const wakeStartGraceMs = options.wakeStartGraceMs ?? 3_000;
  const wakeSettleMs = options.wakeSettleMs ?? 400;
  // Codex 官方队列失败重试间隔约 10 秒，非空队列空闲等待窗口需覆盖至少一次重试。
  const wakeNonEmptyWaitMs = options.wakeNonEmptyWaitMs ?? 15_000;
  const nonEmptyPollMs = Math.max(wakeSettleMs, Math.min(2_000, Math.ceil(wakeNonEmptyWaitMs / 4)));
  const wakeCheckIntervalMs = options.wakeCheckIntervalMs ?? 5 * 60_000;
  const openVisibleStarter = (
    hooks?: Pick<CodexVisibleStarterOptions, "onNotification" | "onClose">,
  ): Promise<CodexClient & { closed?: Promise<void> }> => {
    if (options.connectVisibleStarter) return options.connectVisibleStarter(hooks);
    if (options.connect) return options.connect();
    return connectCodexVisibleStarter({ ...options, ...hooks }) as Promise<CodexVisibleStarterClient>;
  };
  const openVisibleWaker = (
    hooks?: Pick<CodexVisibleStarterOptions, "onNotification" | "onClose">,
  ): Promise<CodexClient & { closed?: Promise<void> }> => {
    if (options.connectVisibleWaker) return options.connectVisibleWaker(hooks);
    return connectCodexVisibleWaker({ ...options, ...hooks }) as Promise<CodexVisibleStarterClient>;
  };

  // 向已有非专用会话入队后异步唤醒未加载（notLoaded）的会话：
  // 通过短生命周期 stdio app-server 调 thread/resume——若桌面已持有则立即收到 active writer 拒绝并退出，
  // 若无人持有则由 Codex 官方队列机制自动消费队列项，排空回落 idle 后立即退出释放写锁。
  function wakeUnloadedThread(sessionId: string): void {
    if (disposed || !canWakeUnloaded) return;
    const activeStarter = activeAutoStarters.get(sessionId);
    if (activeStarter) {
      // 本适配器刚创建的 auto 启动器仍在场：若尚未进入关闭则直接通知其继续消费队列，
      // 避免首轮完成时提前关闭中断已开始执行的追发轮次；若已进入关闭则待其退出释放锁后补拉起唤醒器。
      if (activeStarter.closing) rewakeRequested.add(sessionId);
      else activeStarter.onNewQueued();
      return;
    }
    const existing = activeWakers.get(sessionId);
    if (existing) {
      if (existing.closing) rewakeRequested.add(sessionId);
      else existing.onNewQueued();
      return;
    }

    let waker: (CodexClient & { closed?: Promise<void> }) | undefined;
    let resumed = false;
    let activeTurn = false;
    let checking = false;
    let cleanedUp = false;
    let hasUnverifiedQueued = false;
    let generation = 0;
    let nonEmptySince: number | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let checkTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = undefined; }
    };
    const clearSettleTimer = () => {
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
    };
    const clearGraceTimer = () => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
    };

    const finalizeCleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimers();
      handle.closing = true;
      const done = waker?.closed ?? Promise.resolve();
      void done.finally(() => {
        if (activeWakers.get(sessionId) === handle) activeWakers.delete(sessionId);
        if (!disposed && rewakeRequested.delete(sessionId)) {
          wakeUnloadedThread(sessionId);
        }
      });
    };

    const releaseWaker = () => {
      if (handle.closing) return;
      handle.closing = true;
      clearTimers();
      if (waker) {
        try {
          waker.close();
        } catch {
          /* 忽略重复关闭 */
        }
      }
      finalizeCleanup();
    };

    const scheduleSettleCheck = (delayMs = wakeSettleMs) => {
      if (disposed || handle.closing || !resumed) return;
      clearSettleTimer();
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        void checkDrainAndRelease();
      }, delayMs);
      settleTimer.unref?.();
    };

    const schedulePeriodicCheck = () => {
      if (disposed || handle.closing || !resumed || wakeCheckIntervalMs <= 0) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        checkTimer = undefined;
        void checkDrainAndRelease(true).finally(() => {
          if (!disposed && !handle.closing) schedulePeriodicCheck();
        });
      }, wakeCheckIntervalMs);
      checkTimer.unref?.();
    };

    const checkDrainAndRelease = async (force = false) => {
      if (disposed || handle.closing || !waker || !resumed || checking || (!force && activeTurn)) return;
      checking = true;
      const snapGen = generation;
      try {
        const readRes = object(
          object(await waker.request("thread/read", { threadId: sessionId, includeTurns: false })).thread,
        );
        const statusType = string(object(readRes.status).type);
        if (statusType === "active") {
          activeTurn = true;
          nonEmptySince = null;
          return;
        }
        activeTurn = false;
        const queueRes = object(
          await waker.request("thread/queue/list", { threadId: sessionId }),
        );
        const queuedItems = Array.isArray(queueRes.data) ? queueRes.data : [];
        if (generation !== snapGen) {
          scheduleSettleCheck();
          return;
        }
        if (queuedItems.length > 0) {
          const at = Date.now();
          if (nonEmptySince === null) nonEmptySince = at;
          if (at - nonEmptySince < wakeNonEmptyWaitMs) {
            scheduleSettleCheck(nonEmptyPollMs);
            return;
          }
        } else {
          nonEmptySince = null;
          hasUnverifiedQueued = false;
        }
        releaseWaker();
      } catch (error) {
        if (error instanceof CodexTransportError && error.connectionAlive) {
          // 单次探活请求超时但子进程仍存活，不误杀正在消费队列的唤醒器；空闲态顺延复查，执行态交由事件或周期检查跟进。
          if (!activeTurn) scheduleSettleCheck();
          return;
        }
        releaseWaker();
      } finally {
        checking = false;
      }
    };

    const handle: WakerHandle = {
      closing: false,
      onNewQueued() {
        hasUnverifiedQueued = true;
        generation++;
        nonEmptySince = null;
        clearSettleTimer();
        if (resumed && !activeTurn) {
          clearGraceTimer();
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            void checkDrainAndRelease();
          }, wakeStartGraceMs);
          graceTimer.unref?.();
        }
      },
      close() {
        rewakeRequested.delete(sessionId);
        releaseWaker();
      },
    };
    activeWakers.set(sessionId, handle);

    void (async () => {
      try {
        waker = await openVisibleWaker({
          onNotification: (method, params) => {
            const payload =
              params && typeof params === "object" && !Array.isArray(params)
                ? (params as RecordValue)
                : null;
            const tid = typeof payload?.threadId === "string" ? payload.threadId : null;
            if (tid !== sessionId) return;
            if (method === "turn/started") {
              activeTurn = true;
              generation++;
              nonEmptySince = null;
              clearSettleTimer();
              clearGraceTimer();
              return;
            }
            if (method === "thread/queue/changed") {
              generation++;
              nonEmptySince = null;
              clearSettleTimer();
              if (resumed && !activeTurn) scheduleSettleCheck();
              return;
            }
            if (method === "thread/status/changed") {
              const statusObj =
                payload?.status && typeof payload.status === "object" && !Array.isArray(payload.status)
                  ? (payload.status as RecordValue)
                  : null;
              const statusType = typeof statusObj?.type === "string" ? statusObj.type : null;
              if (statusType === "active") {
                activeTurn = true;
                generation++;
                nonEmptySince = null;
                clearSettleTimer();
                clearGraceTimer();
              } else if (statusType === "idle" || statusType === "systemError") {
                activeTurn = false;
                if (resumed) scheduleSettleCheck();
              }
              return;
            }
            if (method === "turn/completed") {
              activeTurn = false;
              if (resumed) scheduleSettleCheck();
            }
          },
          onClose: () => {
            if (!handle.closing && resumed && hasUnverifiedQueued) {
              // 唤醒器已恢复会话且存在尚未确认排空的追发消息时发生异常断开：
              // 登记一次性补唤醒，待旧进程彻底退出释放写锁后拉起新唤醒器继续消费队列。
              rewakeRequested.add(sessionId);
            }
            finalizeCleanup();
          },
        });
      } catch {
        finalizeCleanup();
        return;
      }
      if (disposed || handle.closing) {
        try {
          waker.close();
        } catch {
          /* 忽略重复关闭 */
        }
        finalizeCleanup();
        return;
      }
      try {
        // 显式传 excludeTurns: true，避免长会话把全部历史轮次塞进单条 JSON-RPC 响应触发 16MB 帧上限或超时而中断唤醒。
        const resumeRes = object(
          await waker.request("thread/resume", { threadId: sessionId, excludeTurns: true }),
        );
        const threadObj =
          resumeRes.thread && typeof resumeRes.thread === "object" && !Array.isArray(resumeRes.thread)
            ? (resumeRes.thread as RecordValue)
            : null;
        const statusObj =
          threadObj?.status && typeof threadObj.status === "object" && !Array.isArray(threadObj.status)
            ? (threadObj.status as RecordValue)
            : null;
        if (statusObj?.type === "active") activeTurn = true;
        resumed = true;
        schedulePeriodicCheck();
        if (!activeTurn) {
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            void checkDrainAndRelease();
          }, wakeStartGraceMs);
          graceTimer.unref?.();
        }
      } catch (error) {
        if (error instanceof CodexTransportError && error.connectionAlive) {
          // thread/resume 单次请求超时但子进程仍存活：服务端可能已完成恢复并开始消费队列（甚至已发出 turn/started），
          // 不得直接关闭唤醒器中断执行，转入状态/队列核查流程直至确认空闲且排空后再释放。
          resumed = true;
          schedulePeriodicCheck();
          if (!activeTurn) {
            graceTimer = setTimeout(() => {
              graceTimer = undefined;
              void checkDrainAndRelease();
            }, wakeStartGraceMs);
            graceTimer.unref?.();
          }
          return;
        }
        // 目标若已被桌面持有（already has an active writer），原活跃实例会自动消费队列，无需重试；
        // 但若此时恰有本适配器的 auto 启动器在场，保留待唤醒标记待其退出后补拉起。
        if (!activeAutoStarters.has(sessionId)) rewakeRequested.delete(sessionId);
        releaseWaker();
      }
    })();
  }
  function writer(): Promise<CodexClient> {
    if (disposed) return Promise.reject(new AdapterError("unavailable", "Codex Adapter 已停止"));
    if (!writeConnection) {
      const attempt = options.connect
        ? options.connect()
        : connectCodexDaemon({
            ...options,
            writable: true,
            onClose: () => {
              if (writeConnection === attempt) writeConnection = undefined;
            },
          });
      writeConnection = attempt;
      void attempt.catch(() => {
        if (writeConnection === attempt) writeConnection = undefined;
      });
    }
    return writeConnection;
  }
  // 仅关闭本次失败操作实际使用的连接，且只在全局缓存仍指向同一实例时清空，防止误关并发新建的健康连接。
  function dropBrokenWriter(
    attempt: Promise<CodexClient> | undefined,
    client: CodexClient | undefined,
  ) {
    if (attempt && writeConnection === attempt) {
      writeConnection = undefined;
    }
    if (client) {
      try {
        client.close();
      } catch {
        /* 忽略重复关闭 */
      }
    }
  }
  async function writableState(
    client: CodexClient,
    id: string,
  ): Promise<string | null> {
    for await (const session of sessions(client, true))
      if (session.id === id) return "外部会话已归档";
    const current = object(
      object(await client.request("thread/read", { threadId: id, includeTurns: false })).thread,
    );
    if (string(current.id) !== id) bad();
    const status = string(object(current.status).type);
    if (status === "active") return "会话处理中";
    if (status === "idle") return null;
    if (status !== "notLoaded") return "无法确认后台会话状态";
    // 只恢复由 Relay 创建且登记到此端点的专用会话，不恢复任意历史会话。
    const resumed = object(
      object(
        await client.request("thread/resume", {
          threadId: id,
          excludeTurns: true,
        }),
      ).thread,
    );
    if (string(resumed.id) !== id) bad();
    const live = string(object(resumed.status).type);
    return live === "idle"
      ? null
      : live === "active"
        ? "会话处理中"
        : "无法确认后台会话空闲";
  }
  async function using<T>(
    operation: (client: CodexClient) => Promise<T>,
  ): Promise<T> {
    let client: CodexClient | undefined;
    try {
      client = await connect();
      return await operation(client);
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      // 不把协议错误的正文写进错误信息，避免意外携带会话内容。
      throw new AdapterError(
        "unavailable",
        error instanceof CodexRpcError
          ? `Codex 查询失败（协议错误 ${error.code}）`
          : "Codex 连接或查询失败",
      );
    } finally {
      client?.close();
    }
  }
  async function* sessions(client: CodexClient, archived: boolean) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let n = 0; n < 1000; n++) {
      const p = page(
        await client.request("thread/list", {
          archived,
          cursor,
          limit: 100,
          sortKey: "updated_at",
          sortDirection: "desc",
          modelProviders: [],
          sourceKinds: [
            "cli",
            "vscode",
            "exec",
            "appServer",
            "subAgent",
            "subAgentReview",
            "subAgentCompact",
            "subAgentThreadSpawn",
            "subAgentOther",
            "unknown",
          ],
        }),
      );
      for (const item of p.data)
        yield metadata(item, client.transport === "stdio");
      if (!p.nextCursor) return;
      if (seen.has(p.nextCursor)) bad();
      seen.add(p.nextCursor);
      cursor = p.nextCursor;
    }
    throw new AdapterError("unavailable", "Codex 会话分页超过查询上限");
  }
  return {
    agent: "codex",
    capabilities: () => ({
      listSessions: true,
      snapshot: true,
      sendMessage: !!options.bindings,
      runPrompt: false,
      ...(options.bindings ? { createSession: true, receiveProbe: true } : {}),
    }),
    async probeReceive(sessionId, probeOptions): Promise<ReceiveProbeResult> {
      const checkedAt = Date.now();
      if (!options.bindings) {
        return {
          status: "unsupported",
          method: "codex_daemon_probe",
          reason: "Codex 未启用发送绑定",
          checked_at: checkedAt,
        };
      }
      checkId(sessionId);
      if (probeOptions?.visibleOnly && bound(sessionId)) {
        return {
          status: "unready",
          method: "codex_daemon_probe",
          reason: "目标是 Relay 专用后台会话，请提供 Codex 桌面或 CLI 会话 ID",
          checked_at: checkedAt,
        };
      }
      if (sending.has(sessionId)) {
        return {
          status: "unready",
          method: "codex_daemon_probe",
          reason: "此会话正在发送消息",
          blocked: {
            message_id: "",
            reason: "serial_busy",
            message: "同会话正在发送消息",
            waiting_seconds: 0,
            since: checkedAt,
          },
          checked_at: checkedAt,
        };
      }
      try {
        return await using(async (client) => {
          if (client.transport === "stdio") {
            return {
              status: "unready",
              method: "codex_daemon_probe",
              reason: "当前连接仅支持历史查询，本机 Codex daemon 不可达",
              hint: "请启动 Codex 桌面端或确认 Codex daemon 在线后重试",
              checked_at: checkedAt,
            };
          }
          const current = object(
            object(
              await client.request("thread/read", {
                threadId: sessionId,
                includeTurns: false,
              }),
            ).thread,
          );
          if (string(current.id) !== sessionId) bad();
          const status = string(object(current.status).type);
          if (bound(sessionId) && status === "active") {
            return {
              status: "unready",
              method: "codex_daemon_probe",
              reason: "目标 Relay 专用 Codex 会话正在处理中",
              process_key: `codex:${endpoint}:${sessionId}`,
              blocked: {
                message_id: "",
                reason: "busy",
                message: "专用会话正在执行轮次",
                waiting_seconds: 0,
                since: checkedAt,
              },
              checked_at: checkedAt,
            };
          }
          return {
            status: "ready",
            method: "codex_daemon_probe",
            process_key: `codex:${endpoint}:${sessionId}`,
            blocked: null,
            checked_at: checkedAt,
          };
        });
      } catch (error) {
        if (error instanceof CodexRpcError && [-32600, -32602, -32001].includes(error.code)) {
          return {
            status: "unready",
            method: "codex_daemon_probe",
            reason: "Codex 会话不存在或当前不可接收消息",
            checked_at: checkedAt,
          };
        }
        return {
          status: "uncertain",
          method: "codex_daemon_probe",
          reason: error instanceof Error ? error.message : "无法探测 Codex daemon 状态",
          checked_at: checkedAt,
        };
      }
    },
    async dispose() {
      disposed = true;
      for (const starter of activeStarters) {
        try {
          starter.close();
        } catch {
          /* 已断开的连接无需重试。 */
        }
      }
      activeStarters.clear();
      activeAutoStarters.clear();
      rewakeRequested.clear();
      for (const waker of activeWakers.values()) {
        try {
          waker.close();
        } catch {
          /* 已断开的连接无需重试。 */
        }
      }
      activeWakers.clear();
      const pending = writeConnection;
      writeConnection = undefined;
      if (pending) {
        try {
          (await pending).close();
        } catch {
          /* 已断开的连接无需重试。 */
        }
      }
    },
    async createSession({ cwd }) {
      if (!options.bindings)
        throw new AdapterError("invalid_input", "Codex 未启用专用会话创建");
      if (typeof cwd !== "string" || !isAbsolute(cwd))
        throw new AdapterError("invalid_input", "工作目录必须为绝对路径");
      let directory: string;
      try {
        directory = await realpath(cwd);
        if (!(await stat(directory)).isDirectory()) throw new Error();
      } catch {
        throw new AdapterError("invalid_input", "工作目录不存在或不可访问");
      }
      const client = await writer();
      let created: unknown;
      try {
        created = object(
          await client.request("thread/start", { cwd: directory }),
        ).thread;
      } catch {
        throw new AdapterError(
          "unavailable",
          "Codex 专用会话创建未确认，请先检查会话列表，不自动重试",
        );
      }
      const id = string(object(created).id);
      checkId(id);
      options.bindings.register({
        session_id: id,
        endpoint,
        created_at: Date.now(),
      });
      return metadata(created);
    },
    async startVisibleSession({
      cwd,
      content,
      title,
      delivery = "auto",
    }): Promise<StartVisibleSessionResult> {
      if (disposed)
        return { status: "rejected", reason: "Codex Adapter 已停止" };
      if (typeof cwd !== "string" || !isAbsolute(cwd))
        throw new AdapterError("invalid_input", "工作目录必须为绝对路径");
      if (typeof content !== "string" || !content.trim())
        throw new AdapterError("invalid_input", "消息不能为空");
      if (delivery !== "auto" && delivery !== "queue")
        throw new AdapterError("invalid_input", "delivery 仅支持 auto 或 queue");
      let directory: string;
      try {
        directory = await realpath(cwd);
        if (!(await stat(directory)).isDirectory()) throw new Error();
      } catch {
        throw new AdapterError("invalid_input", "工作目录不存在或不可访问");
      }
      let daemonAttempt: Promise<CodexClient> | undefined;
      let daemonForQueue: CodexClient | undefined;
      if (delivery === "queue") {
        // 先确认本机 daemon 可达，避免建出空白会话后才发现无法入队。
        try {
          daemonAttempt = writer();
          daemonForQueue = await daemonAttempt;
        } catch {
          return {
            status: "rejected",
            reason: "Codex 本机 daemon 未在线，无法使用桌面无锁排队模式",
          };
        }
      }
      const sessionTitle = deriveSessionTitle(content, title);
      let targetThreadId: string | null = null;
      let targetTurnId: string | null = null;
      let seenActive = false;
      let titleApplied = false;
      let closingStarter = false;
      let starterActiveTurn = false;
      let starterFollowUp = false;
      let starterGeneration = 0;
      let starterChecking = false;
      let starterNonEmptySince: number | null = null;
      let starterSettleTimer: ReturnType<typeof setTimeout> | undefined;
      const completedTurns = new Set<string>();
      const starterMaxLifetimeMs = options.starterMaxLifetimeMs ?? 30 * 60_000;
      let starterLifetimeTimer: ReturnType<typeof setTimeout> | undefined;
      let resolveBootstrap: (() => void) | undefined;
      let starter: (CodexClient & { closed?: Promise<void> }) | undefined;
      let autoStarterSettled = false;
      function clearStarterTimer() {
        if (starterLifetimeTimer) {
          clearTimeout(starterLifetimeTimer);
          starterLifetimeTimer = undefined;
        }
      }
      function clearStarterSettle() {
        if (starterSettleTimer) {
          clearTimeout(starterSettleTimer);
          starterSettleTimer = undefined;
        }
      }
      const autoStarterHandle: AutoStarterHandle = {
        get closing() {
          return closingStarter;
        },
        onNewQueued() {
          starterFollowUp = true;
          starterGeneration++;
          starterNonEmptySince = null;
          clearStarterSettle();
          if (targetTurnId && !starterActiveTurn) {
            scheduleStarterDrainCheck(wakeStartGraceMs);
          }
        },
      };
      function finishAutoStarter() {
        if (autoStarterSettled) return;
        autoStarterSettled = true;
        clearStarterTimer();
        clearStarterSettle();
        const tid = targetThreadId;
        if (tid && activeAutoStarters.get(tid) === autoStarterHandle) {
          activeAutoStarters.delete(tid);
        }
        if (!disposed && tid && rewakeRequested.delete(tid)) {
          wakeUnloadedThread(tid);
        }
      }
      async function applyTitleOnce(client: CodexClient, tid: string) {
        if (!sessionTitle || titleApplied) return;
        try {
          await client.request("thread/name/set", { threadId: tid, name: sessionTitle });
          titleApplied = true;
        } catch {
          /* 设置标题为尽力操作，不影响会话创建与任务执行。 */
        }
      }
      function releaseStarter() {
        clearStarterTimer();
        if (closingStarter || !starter) return;
        closingStarter = true;
        clearStarterSettle();
        const current = starter;
        void (async () => {
          if (targetThreadId) await applyTitleOnce(current, targetThreadId);
          current.close();
        })().catch(() => {
          try { current.close(); } catch { /* 忽略重复关闭 */ }
        });
      }
      function scheduleStarterDrainCheck(delayMs = wakeSettleMs) {
        if (delivery !== "auto" || closingStarter || disposed || !starter) return;
        clearStarterSettle();
        starterSettleTimer = setTimeout(() => {
          starterSettleTimer = undefined;
          void checkStarterBeforeRelease();
        }, delayMs);
        starterSettleTimer.unref?.();
      }
      async function checkStarterBeforeRelease() {
        if (delivery !== "auto" || closingStarter || disposed || !starter || !targetThreadId || starterChecking) return;
        starterChecking = true;
        const current = starter;
        const tid = targetThreadId;
        const snapGen = starterGeneration;
        let shouldRelease = false;
        try {
          const readRes = object(
            object(await current.request("thread/read", { threadId: tid, includeTurns: false })).thread,
          );
          const statusType = string(object(readRes.status).type);
          if (statusType === "active") {
            starterActiveTurn = true;
            starterFollowUp = true;
            starterNonEmptySince = null;
            return;
          }
          starterActiveTurn = false;
          const queueRes = object(
            await current.request("thread/queue/list", { threadId: tid }),
          );
          const queuedItems = Array.isArray(queueRes.data) ? queueRes.data : [];
          if (starterGeneration !== snapGen) {
            scheduleStarterDrainCheck(wakeSettleMs);
            return;
          }
          if (queuedItems.length > 0) {
            starterFollowUp = true;
            const at = Date.now();
            if (starterNonEmptySince === null) starterNonEmptySince = at;
            if (at - starterNonEmptySince < wakeNonEmptyWaitMs) {
              scheduleStarterDrainCheck(nonEmptyPollMs);
              return;
            }
          } else {
            starterNonEmptySince = null;
          }
          shouldRelease = !starterActiveTurn && starterGeneration === snapGen;
        } catch (error) {
          if (error instanceof CodexTransportError && error.connectionAlive) {
            // 单次探活超时但子进程仍存活，顺延复查而不误杀可能已开始的追发轮次。
            scheduleStarterDrainCheck(wakeSettleMs);
            return;
          }
          // 轻量 mock 或不支持只读核查的客户端：仅当期间无新事件/新轮次时释放。
          shouldRelease = !starterActiveTurn && starterGeneration === snapGen;
        } finally {
          starterChecking = false;
        }
        if (shouldRelease) releaseStarter();
      }
      try {
        starter = await openVisibleStarter({
          onNotification: (method, params) => {
            const payload =
              params && typeof params === "object" && !Array.isArray(params)
                ? (params as RecordValue)
                : null;
            const tid = typeof payload?.threadId === "string" ? payload.threadId : null;
            if (method === "turn/started") {
              if (!tid || (targetThreadId && tid !== targetThreadId)) return;
              const turnObj =
                payload?.turn && typeof payload.turn === "object" && !Array.isArray(payload.turn)
                  ? (payload.turn as RecordValue)
                  : null;
              const startedId = typeof turnObj?.id === "string" ? turnObj.id : null;
              seenActive = true;
              starterActiveTurn = true;
              starterGeneration++;
              starterNonEmptySince = null;
              clearStarterSettle();
              if (targetTurnId && startedId && startedId !== targetTurnId) {
                starterFollowUp = true;
              }
              return;
            }
            if (method === "thread/queue/changed") {
              if (!tid || (targetThreadId && tid !== targetThreadId)) return;
              starterFollowUp = true;
              starterGeneration++;
              starterNonEmptySince = null;
              clearStarterSettle();
              if (delivery === "auto" && targetTurnId && !starterActiveTurn) {
                scheduleStarterDrainCheck(wakeSettleMs);
              }
              return;
            }
            if (method === "turn/completed") {
              if (!tid || (targetThreadId && tid !== targetThreadId)) return;
              const turnObj =
                payload?.turn && typeof payload.turn === "object" && !Array.isArray(payload.turn)
                  ? (payload.turn as RecordValue)
                  : null;
              const doneId = typeof turnObj?.id === "string" ? turnObj.id : null;
              if (doneId) completedTurns.add(doneId);
              starterActiveTurn = false;
              if (delivery === "queue") {
                if (!targetTurnId || !doneId || doneId === targetTurnId) resolveBootstrap?.();
              } else if (targetTurnId) {
                if (starterFollowUp) {
                  // 已知有追发消息或后续轮次：经短防抖核查状态与队列，避免中断 Codex 已出队并启动的下一轮。
                  scheduleStarterDrainCheck(wakeSettleMs);
                } else if (!doneId || doneId === targetTurnId) {
                  void checkStarterBeforeRelease();
                }
              }
              return;
            }
            if (method === "thread/status/changed") {
              if (!tid || !targetThreadId || tid !== targetThreadId) return;
              const statusObj =
                payload?.status && typeof payload.status === "object" && !Array.isArray(payload.status)
                  ? (payload.status as RecordValue)
                  : null;
              const statusType = typeof statusObj?.type === "string" ? statusObj.type : null;
              if (statusType === "active") {
                seenActive = true;
                starterActiveTurn = true;
                starterGeneration++;
                starterNonEmptySince = null;
                clearStarterSettle();
              } else if (seenActive && targetTurnId && (statusType === "idle" || statusType === "systemError")) {
                starterActiveTurn = false;
                if (delivery === "queue") resolveBootstrap?.();
                else if (starterFollowUp) scheduleStarterDrainCheck(wakeSettleMs);
                else void checkStarterBeforeRelease();
              }
            }
          },
          onClose: () => {
            if (!closingStarter && delivery === "auto" && targetThreadId && starterFollowUp) {
              // auto 启动器异常断开前已收到追发消息：登记补唤醒，待进程彻底退出释放写锁后拉起新唤醒器。
              rewakeRequested.add(targetThreadId);
            }
            closingStarter = true;
            clearStarterTimer();
            clearStarterSettle();
            if (starter) activeStarters.delete(starter);
            if (delivery === "auto" && !starter?.closed) finishAutoStarter();
            resolveBootstrap?.();
          },
        });
      } catch {
        return {
          status: "rejected",
          reason: "无法启动本机 Codex CLI，无法创建桌面可见会话",
        };
      }
      if (disposed) {
        try {
          starter.close();
        } catch {
          /* 忽略重复关闭 */
        }
        return { status: "rejected", reason: "Codex Adapter 已停止" };
      }
      activeStarters.add(starter);

      let id: string;
      try {
        // 使用短生命周期 stdio app-server 创建桌面可见会话（source: vscode），首轮结束后退出进程释放 active writer 锁。
        const created = object(
          await starter.request("thread/start", { cwd: directory, sandbox: "workspace-write" }),
        ).thread;
        id = string(object(created).id);
        checkId(id);
        targetThreadId = id;
        if (delivery === "auto") {
          activeAutoStarters.set(id, autoStarterHandle);
          if (starter.closed) {
            void starter.closed.finally(finishAutoStarter);
          }
        }
      } catch (error) {
        starter.close();
        activeStarters.delete(starter);
        if (!starter.closed) finishAutoStarter();
        if (error instanceof CodexTransportError && !error.dispatched) {
          return {
            status: "rejected",
            reason: "无法连接本机 Codex 启动进程，无法创建桌面可见会话",
          };
        }
        return {
          status: "unknown",
          error: "Codex 桌面会话创建结果未知，请先在 Codex Desktop 核对，不自动回退或重发",
        };
      }

      if (delivery === "queue") {
        // 两阶段无锁模式：简短初始化首轮落盘 + 设标题 + 立即退出释放锁 → 经 daemon thread/queue/add 入队真实任务。
        let bootstrapDone = false;
        const bootstrapFinished = new Promise<void>((resolve) => {
          resolveBootstrap = () => {
            bootstrapDone = true;
            resolve();
          };
        });
        try {
          const boot = object(
            await starter.request("turn/start", {
              threadId: id,
              input: [{ type: "text", text: BOOTSTRAP_PROMPT }],
            }),
          );
          const bootTurnId = string(object(boot.turn).id);
          if (!bootTurnId.trim()) bad();
          targetTurnId = bootTurnId;
          if (!completedTurns.has(bootTurnId)) {
            const timeoutMs = options.bootstrapTimeoutMs ?? 25_000;
            await Promise.race([
              bootstrapFinished,
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, timeoutMs);
                timer.unref?.();
              }),
            ]);
          } else {
            bootstrapDone = true;
          }
          await applyTitleOnce(starter, id);
        } catch {
          starter.close();
          activeStarters.delete(starter);
          return {
            status: "failed",
            error: `Codex 桌面会话（${id}）初始化阶段失败，未提交任务`,
          };
        }
        starter.close();
        activeStarters.delete(starter);
        if (starter.closed) {
          await Promise.race([
            starter.closed,
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              timer.unref?.();
            }),
          ]);
        }
        if (!bootstrapDone) {
          return {
            status: "failed",
            error: `Codex 桌面会话（${id}）初始化等待超时，未入队真实任务，请在 Codex Desktop 核对`,
          };
        }
        try {
          const queued = object(
            await daemonForQueue!.request("thread/queue/add", {
              threadId: id,
              input: [{ type: "text", text: content }],
              clientUserMessageId: randomUUID(),
            }),
          );
          const queueId = string(object(queued.queuedSubmission).id);
          if (!queueId.trim()) bad();
          return {
            status: "started",
            session_id: id,
            external_ref: queueId,
            project_name: basename(directory) || null,
            delivery: "queue",
            title: sessionTitle,
          };
        } catch (error) {
          if (error instanceof CodexTransportError && !error.connectionAlive) {
            dropBrokenWriter(daemonAttempt, daemonForQueue);
          }
          const rejected =
            error instanceof CodexRpcError &&
            [-32600, -32601, -32602, -32001].includes(error.code);
          return rejected
            ? {
                status: "failed",
                error: `Codex 无锁桌面会话（${id}）已创建，但任务入队被拒绝`,
              }
            : {
                status: "unknown",
                error: `Codex 无锁桌面会话（${id}）任务入队结果未知，请先核对目标队列，不要重复提交`,
              };
        }
      }

      try {
        const result = object(
          await starter.request("turn/start", {
            threadId: id,
            input: [{ type: "text", text: content }],
          }),
        );
        const turnId = string(object(result.turn).id);
        if (!turnId.trim()) bad();
        targetTurnId = turnId;
        starterActiveTurn = !completedTurns.has(turnId);
        await applyTitleOnce(starter, id);
        const scheduleStarterCheck = () => {
          if (closingStarter || disposed || !starter || starterMaxLifetimeMs <= 0) return;
          clearStarterTimer();
          starterLifetimeTimer = setTimeout(() => {
            starterLifetimeTimer = undefined;
            if (closingStarter || disposed || !starter) return;
            const current = starter;
            void (async () => {
              try {
                const thread = object(
                  object(await current.request("thread/read", { threadId: id, includeTurns: false })).thread,
                );
                const statusType = string(object(thread.status).type);
                if (statusType === "active") {
                  // 首轮或后续轮次仍在执行中，不强制终止启动器进程，顺延复查直至空闲。
                  starterActiveTurn = true;
                  scheduleStarterCheck();
                  return;
                }
                starterActiveTurn = false;
                if (starterFollowUp) {
                  await checkStarterBeforeRelease();
                  if (!closingStarter && !disposed && starter) scheduleStarterCheck();
                  return;
                }
              } catch (error) {
                if (error instanceof CodexTransportError && error.connectionAlive) {
                  // 单次状态探活超时但子进程仍存活，顺延复查而不误杀正在执行的任务。
                  scheduleStarterCheck();
                  return;
                }
                // 进程已断开或协议异常时按兜底释放启动器。
              }
              releaseStarter();
            })();
          }, starterMaxLifetimeMs);
          starterLifetimeTimer.unref?.();
        };
        if (completedTurns.has(turnId)) {
          if (starterFollowUp) {
            scheduleStarterDrainCheck(wakeSettleMs);
            scheduleStarterCheck();
          } else {
            void checkStarterBeforeRelease();
          }
        } else {
          scheduleStarterCheck();
        }
        return {
          status: "started",
          session_id: id,
          external_ref: turnId,
          project_name: basename(directory) || null,
          delivery: "auto",
          title: sessionTitle,
        };
      } catch (error) {
        clearStarterTimer();
        starter.close();
        activeStarters.delete(starter);
        if (!starter.closed) finishAutoStarter();
        const rejected =
          error instanceof CodexRpcError &&
          [-32600, -32601, -32602, -32001].includes(error.code);
        return rejected
          ? {
              status: "failed",
              error: `Codex 桌面会话（${id}）已创建，但首轮提交被拒绝`,
            }
          : {
              status: "unknown",
              error: `Codex 桌面会话（${id}）首轮提交结果未知，请先核对目标轮次，不要重复提交`,
            };
      }
    },
    async sendMessage(sessionId, text, sendOptions): Promise<SendResult> {
      if (!options.bindings)
        return { status: "rejected", reason: "Codex 第一版不支持发送消息" };
      checkId(sessionId);
      if (typeof text !== "string" || !text.trim())
        return { status: "rejected", reason: "消息不能为空" };
      if (sendOptions?.visibleOnly && bound(sessionId))
        return { status: "rejected", reason: "目标是 Relay 专用后台会话，请提供 Codex 桌面或 CLI 会话 ID" };
      if (sending.has(sessionId))
        return { status: "rejected", reason: "此会话正在发送消息" };
      sending.add(sessionId);
      let starting = false;
      let clientAttempt: Promise<CodexClient> | undefined;
      let client: CodexClient | undefined;
      try {
        clientAttempt = writer();
        client = await clientAttempt;
        if (bound(sessionId)) {
          // 专用后台会话：沿用 turn/start，需先确认空闲可写。
          const reason = await writableState(client, sessionId);
          if (reason) return { status: "rejected", reason };
          starting = true;
          const result = object(
            await client.request("turn/start", {
              threadId: sessionId,
              input: [{ type: "text", text }],
            }),
          );
          const turnId = string(object(result.turn).id);
          if (!turnId.trim()) bad();
          return { status: "sent", external_ref: turnId };
        }
        // 桌面/其他会话：thread/queue/add 排队投递，绕过桌面 active writer 独占，agent 醒来后消费。
        starting = true;
        const result = object(
          await client.request("thread/queue/add", {
            threadId: sessionId,
            input: [{ type: "text", text }],
            clientUserMessageId: randomUUID(),
          }),
        );
        const queueId = string(object(result.queuedSubmission).id);
        if (!queueId.trim()) bad();
        // 若目标会话当前未被桌面加载（notLoaded），后台经短生命周期 thread/resume 唤醒消费并在排空后自动释放写锁。
        wakeUnloadedThread(sessionId);
        return { status: "sent", external_ref: queueId };
      } catch (error) {
        if (error instanceof CodexTransportError && !error.connectionAlive) {
          dropBrokenWriter(clientAttempt, client);
        }
        // 请求已经发出却缺少可靠回执（包括畸形响应），不能当作未发送。
        const rejected =
          error instanceof CodexRpcError &&
          [-32600, -32601, -32602, -32001].includes(error.code);
        const unknown =
          starting &&
          !rejected &&
          (!(error instanceof CodexTransportError) || error.dispatched);
        return unknown
          ? {
              status: "unknown",
              error: "Codex 接收结果未知，请核对目标轮次；不要重复发送",
            }
          : {
              status: "failed",
              error:
                "Codex 连接、会话恢复或发送被拒绝，请检查后台实例和原权限配置",
            };
      } finally {
        sending.delete(sessionId);
      }
    },
    async runPrompt() {
      return {
        status: "rejected",
        reason: "Codex 开新会话执行安装为后续版本预留",
      };
    },
    async listSessions({ limit = 50 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
        throw new AdapterError(
          "invalid_input",
          "会话数量必须为 1～1000 的整数",
        );
      return using(async (client) => {
        const result = new Map<string, SessionInfo>();
        for await (const session of sessions(client, false)) {
          result.set(session.id, session);
          if (result.size >= limit) break;
        }
        return [...result.values()];
      });
    },
    async incremental(sessionId, baseline = null) {
      const snap = await this.snapshot(sessionId, baseline, {
        incremental: true,
      });
      return {
        title: snap.check_error ? undefined : snap.title,
        events: snap.events ?? [],
        cursor: snap.cursor,
        has_more: false,
        closed: snap.closed,
      };
    },
    async messageProgress(sessionId, message) {
      checkId(sessionId);
      return using(async client => {
        const matches: RecordValue[] = [];
        let exactMatch: RecordValue | null = null;
        let next: string | null = null, incomplete = false, uncertain = false;
        const seen = new Set<string>();
        const note = "只读持久化历史；轮次结束不等于业务完成，未观察到或 interrupted 不证明任务未执行。";
        // 排队回执不是 turn ID；按落库时间和原正文核对，多个匹配时不猜测。新建可见会话的首轮 external_ref 即 turn ID，可精确匹配。
        for (let n = 0; n < 20; n++) {
          let turns: { data: unknown[]; nextCursor: string | null };
          try {
            turns = page(await client.request("thread/turns/list", {
              threadId: sessionId, limit: 50, cursor: next, sortDirection: "desc", itemsView: "full",
            }));
          } catch (error) {
            if (
              n === 0 &&
              error instanceof CodexRpcError &&
              error.code === -32600 &&
              error.message.startsWith(`thread ${sessionId} is not materialized yet;`)
            ) {
              return { status: "not_observed", turn_id: null, reply: null, truncated: false, note };
            }
            throw error;
          }
          let before = false;
          for (const raw of turns.data) {
            const candidate = object(raw);
            if (!Array.isArray(candidate.items)) bad();
            if (message.external_ref && candidate.id === message.external_ref) {
              exactMatch = candidate;
              break;
            }
            const started = candidate.startedAt == null ? null : millis(candidate.startedAt);
            // CLI 时间为秒精度，允许当前秒；正文相同时仍做歧义检查。
            if (started !== null && started < Math.floor(message.created_at / 1000) * 1000) { before = true; continue; }
            const prompts = candidate.items.map(object).filter(item => item.type === "userMessage");
            const matching = prompts.filter(item => Array.isArray(item.content) && item.content.map(object)
              .filter(block => block.type === "text").map(block => string(block.text)).join("\n").trim() === message.content.trim());
            if (matching.some(item => typeof item.startedAtMs === "number" && item.startedAtMs >= message.created_at)) {
              if (prompts.length !== 1) uncertain = true;
              matches.push(candidate);
            } else if (matching.some(item => item.startedAtMs == null)) {
              // 只有秒精度的轮次时间，无法排除同秒旧消息。
              uncertain = true;
            }
          }
          if (exactMatch || before || !turns.nextCursor) break;
          if (seen.has(turns.nextCursor)) bad();
          seen.add(turns.nextCursor); next = turns.nextCursor;
          if (n === 19) incomplete = true;
        }
        if (!exactMatch && (incomplete || uncertain || matches.length > 1)) return {
          status: "unknown", turn_id: null, reply: null, truncated: false,
          note: incomplete ? "查询达到上限，无法唯一关联本次任务" : "匹配存在歧义或缺少时间证据，无法唯一关联本次任务",
        };
        const selected = exactMatch ?? matches[0];
        if (!selected) return { status: "not_observed", turn_id: null, reply: null, truncated: false, note };
        const messages = (selected.items as unknown[]).map(object).filter(item => item.type === "agentMessage");
        const finals = messages.filter(item => item.phase === "final_answer");
        const chosen = (finals.length ? finals : messages).at(-1);
        const reply = chosen ? string(chosen.text) : null;
        const status: MessageProgress["status"] = selected.status === "completed" ? "completed"
          : selected.status === "failed" ? "failed" : selected.status === "inProgress" ? "observed" : "unknown";
        return { status, turn_id: string(selected.id), reply: reply?.slice(0, 16000) ?? null,
          truncated: (reply?.length ?? 0) > 16000, note };
      });
    },
    async snapshot(sessionId, baseline = null, readOptions = {}) {
      checkId(sessionId);
      if (
        baseline !== null &&
        (typeof baseline !== "object" ||
          (baseline.target_turn_id !== undefined &&
            (typeof baseline.target_turn_id !== "string" ||
              !baseline.target_turn_id.trim())) ||
          (baseline.turn_status !== undefined &&
            typeof baseline.turn_status !== "string") ||
          typeof baseline.uuid !== "string" ||
          !baseline.uuid.startsWith("codex:") ||
          !Number.isFinite(baseline.timestamp) ||
          baseline.timestamp < 0)
      )
        throw new AdapterError("invalid_input", "Codex 快照基线格式无效");
      return using(async (client) => {
        // read 本身不暴露归档标志，因此通过完整归档分页确认，不依赖不稳定的文件路径。
        for await (const session of sessions(client, true))
          if (session.id === sessionId) return closedSnapshot();
        let metadata: SessionInfo;
        try {
          metadata = info(
            object(
              await client.request("thread/read", {
                threadId: sessionId,
                includeTurns: false,
              }),
            ).thread,
            bound(sessionId),
            client.transport === "stdio",
          );
        } catch (error) {
          // 只有明确的不存在错误且活动列表也找不到时，才认定删除。
          if (
            !(error instanceof CodexRpcError) ||
            error.code !== -32600 ||
            !/^(thread not found|thread not loaded|no rollout found for thread id)/i.test(
              error.message,
            )
          )
            throw error;
          for await (const session of sessions(client, false))
            if (session.id === sessionId) throw error;
          return closedSnapshot();
        }
        if (metadata.id !== sessionId) bad();
        const statusContext: NonNullable<Snapshot["status_context"]> = {
          runtime_source: client.transport === "stdio" ? "codex_history_reader" : "codex_daemon",
          turn_status_source: "persisted_history",
          turn_status_scope: "historical",
          note: "轮次状态来自持久化历史，不代表当前执行状态；interrupted、runtime=unknown 和 held 不能单独证明卡住或需要用户。新增内容需结合正文判断；活动时间变化只说明会话有更新。事件游标时间不是消息产生时间。",
        };
        const target = baseline?.target_turn_id;
        const increment: NonNullable<Snapshot["events"]> = [];
        let latest: RecordValue | null = null;
        let completedTurn: RecordValue | null = null;
        let next: string | null = null;
        const seen = new Set<string>();
        for (let n = 0; n < 1000; n++) {
          let turns: { data: unknown[]; nextCursor: string | null };
          try {
            turns = page(
              await client.request("thread/turns/list", {
                threadId: sessionId,
                limit: target || baseline || readOptions.incremental ? 50 : 1,
                cursor: next,
                sortDirection: "desc",
                itemsView: "full",
              }),
            );
          } catch (error) {
            // daemon 在首条消息前尚未物化历史；仅对已登记且确认为 idle 的空会话接受这一精确错误。
            if (
              bound(sessionId) &&
              metadata.runtime === "idle" &&
              !target &&
              error instanceof CodexRpcError &&
              error.code === -32600 &&
              error.message.startsWith(
                `thread ${sessionId} is not materialized yet;`,
              )
            )
              turns = { data: [], nextCursor: null };
            else throw error;
          }
          let reachedBaseline = false;
          for (const value of turns.data) {
            const candidate = object(value),
              id = string(candidate.id),
              status = string(candidate.status);
            if (target && id !== target) continue;
            latest ??= candidate;
            const sameTurn = baseline?.uuid.startsWith(`codex:${id}:`) ?? false;
            const started =
              candidate.startedAt == null ? null : millis(candidate.startedAt);
            const ended =
              candidate.completedAt == null
                ? null
                : millis(candidate.completedAt);
            // 独立历史实例会把桌面正在执行的轮次读成 interrupted，不能仅接受 inProgress 基线。
            const after =
              !baseline ||
              (!sameTurn &&
                started !== null &&
                started >= baseline.timestamp) ||
              (sameTurn &&
                (baseline.turn_status === "inProgress" ||
                  (baseline.turn_status === "interrupted" &&
                    ended !== null &&
                    ended >= baseline.timestamp)));
            const digest = createHash("sha256")
              .update(JSON.stringify([status, candidate.items]))
              .digest("hex")
              .slice(0, 24);
            const eventCursor = {
              uuid: `codex:${id}:${digest}`,
              timestamp: ended ?? started ?? metadata.last_activity_at!,
              turn_status: status,
            };
            if (
              (!sameTurn || baseline?.uuid !== eventCursor.uuid) &&
              (after || sameTurn)
            ) {
              if (!Array.isArray(candidate.items)) bad();
              const turnEvents: typeof increment = [];
              for (const [itemIndex, raw] of candidate.items.entries()) {
                const item = object(raw);
                if (
                  item.type === "agentMessage" &&
                  typeof item.text === "string"
                )
                  turnEvents.push({
                    id: `${id}:${String(item.id ?? itemIndex)}:${createHash("sha256").update(item.text).digest("hex")}`,
                    kind: "assistant",
                    text: item.text,
                    cursor: eventCursor,
                  });
              }
              turnEvents.push({
                id: `turn:${id}:${status}`,
                kind: "turn",
                text: JSON.stringify({ turn_id: id, status, status_context: statusContext }),
                cursor: eventCursor,
              });
              increment.unshift(...turnEvents);
            }
            const terminal =
              status === "completed" ||
              status === "failed" ||
              (target && status === "interrupted");
            // 新一轮开始不应掩盖订阅后已结束的上一轮；当前忙碌仅阻止把最新轮次误判为空闲。
            if (
              (target || after) &&
              terminal &&
              (target || metadata.runtime !== "busy" || candidate !== latest)
            ) {
              completedTurn ??= candidate;
            }
            if (target || (!baseline && !readOptions.incremental) || sameTurn) {
              reachedBaseline = true;
              break;
            }
          }
          if (reachedBaseline || !turns.nextCursor) break;
          if (seen.has(turns.nextCursor)) bad();
          seen.add(turns.nextCursor);
          next = turns.nextCursor;
          if (n === 999)
            throw new AdapterError("unavailable", "目标轮次分页超过查询上限");
        }
        let cursor: SessionCursor | null = null;
        let finished: Snapshot["finished_turn"] = null;
        let reply: string | null = null;
        let activity = metadata.last_activity_at!;
        if (latest) {
          const id = string(latest.id),
            status = string(latest.status);
          if (!Array.isArray(latest.items)) bad();
          const started =
            latest.startedAt == null ? null : millis(latest.startedAt);
          const completed =
            latest.completedAt == null ? null : millis(latest.completedAt);
          activity = Math.max(activity, completed ?? started ?? 0);
          const messages = latest.items
            .map(object)
            .filter((item) => item.type === "agentMessage");
          for (const item of messages) reply = string(item.text).slice(0, 1000);
          // 轮次 ID 与内容摘要都进入游标，刷新同一轮的状态/回复也能观察到变化。
          const digest = createHash("sha256")
            .update(JSON.stringify([status, latest.items]))
            .digest("hex")
            .slice(0, 24);
          cursor = {
            uuid: `codex:${id}:${digest}`,
            timestamp: activity,
            turn_status: status,
          };
        }
        if (completedTurn) {
          if (!Array.isArray(completedTurn.items)) bad();
          const messages = completedTurn.items
            .map(object)
            .filter((item) => item.type === "agentMessage");
          const finals = messages.filter(
            (item) => item.phase === "final_answer",
          );
          const chosen = (finals.length ? finals : messages).at(-1);
          reply = chosen ? string(chosen.text).slice(0, 1000) : null;
          finished = {
            result:
              completedTurn.status === "completed" ? "completed" : "failed",
            external_ref: string(completedTurn.id),
          };
        }
        return {
          ...metadata,
          closed: false,
          cursor,
          last_activity_at: activity,
          status_context: statusContext,
          runtime_error: null,
          runtime_note:
            metadata.runtime === "unknown"
              ? client.transport === "stdio"
                ? "当前读取持久化历史，无法确认桌面会话的实时运行状态"
                : bound(sessionId)
                  ? "专用后台会话尚未加载，发送前将重新核对状态"
                  : "daemon 无法确认桌面会话的实时运行状态"
              : null,
          check_error: null,
          finished_turn: finished,
          last_reply: reply,
          events: increment,
        };
      });
    },
  };
}
