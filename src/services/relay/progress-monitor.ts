import { createHash } from "node:crypto";
import { readBackgroundJobs, updateDesktopJobState, type BackgroundJob } from "../../background-jobs.js";
import type { AdapterRegistry } from "../../adapters/registry.js";
import type { RelayStore, Message } from "../../storage/index.js";
import { field } from "../../relay-source.js";
import { externalMessageId } from "./validators.js";
import { readProgressStates, writeProgressStates, type ProgressState } from "./progress-state.js";

const STOP = new Set(["completed", "failed", "rejected", "needs_attention", "cancelled"]);
const INTERVALS = [15_000, 30_000, 60_000, 120_000];
const LEGACY_AGE = 24 * 60 * 60_000;
const NO_PROGRESS = 30 * 60_000;
interface Candidate {
  id: string;
  agent: string;
  session: string | null;
  status: string;
  created: number;
  message?: Message;
  job?: BackgroundJob;
}

export function createRelayProgressMonitor({ dataDir, store, adapters, now = Date.now, onError = () => {} }: {
  dataDir: string;
  store: RelayStore;
  adapters: Pick<AdapterRegistry, "has" | "get">;
  now?: () => number;
  onError?: (error: unknown) => void;
}) {
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let ticking = false;
  const manual = new Map<string, Promise<void>>();

  function candidates(): Candidate[] {
    const jobs = readBackgroundJobs(dataDir);
    const linked = new Set<string>();
    const result: Candidate[] = [];
    for (const job of jobs) {
      if (job.requestId && job.requestId.length <= 500) linked.add(JSON.stringify([job.agent, externalMessageId(job.requestId)]));
      if (!job.readable || (job.state.mode !== "desktop" && job.state.visibility !== "desktop")) continue;
      const message = job.requestId && job.requestId.length <= 500 ? store.messages.get(externalMessageId(job.requestId)) ?? undefined : undefined;
      result.push({ id: `job:${job.agent}:${job.name}`, agent: job.agent,
        session: field(job.state.session_id) ?? message?.external_session_id ?? null,
        status: message && ["failed", "rejected"].includes(message.status) ? message.status : field(job.state.status) ?? "unknown",
        created: typeof job.state.created_at === "number" ? job.state.created_at : message?.created_at ?? job.activityAt ?? 0,
        message, job });
    }
    let cursor: { id: string; created_at: number } | null = null;
    do {
      const page = store.messages.list({ limit: 100, cursor });
      for (const m of page.items) {
        if (linked.has(JSON.stringify([m.agent, m.id])) || m.request_id?.endsWith(":result") || m.id.endsWith(":result")) continue;
        result.push({ id: m.id, agent: m.agent, session: m.external_session_id,
          status: m.status, created: m.created_at, message: m });
      }
      cursor = page.next_cursor;
    } while (cursor);
    return result;
  }
  function fresh(created: number): ProgressState {
    const time = now();
    const old = time - created > LEGACY_AGE;
    return { checked_at: null, next_check_at: old ? null : time, changed_at: null,
      unchanged_since: time, failures: 0, unknowns: 0, unchanged: 0,
      fingerprint: null, status: null, reply: null, note: null,
      stopped: old ? "历史任务超过 24 小时未确认，请手动核对进度" : null };
  }
  async function run(id?: string) {
    if (stopped) return;
    const states = readProgressStates(dataDir);
    const before = JSON.stringify(states);
    const all = candidates();
    const ids = new Set(all.map(item => item.id));
    for (const key of Object.keys(states)) if (!ids.has(key)) delete states[key];
    const eligible = all.filter(item => !STOP.has(item.status));
    for (const item of eligible) states[item.id] ??= fresh(item.created);
    for (const item of all) {
      if (STOP.has(item.status) && states[item.id]) {
        states[item.id].next_check_at = null;
      }
    }
    const due = id ? eligible.filter(item => item.id === id) : eligible.filter(item => {
      const state = states[item.id];
      return !state.stopped && state.next_check_at !== null && state.next_check_at <= now();
    }).sort((a, b) => states[a.id].next_check_at! - states[b.id].next_check_at! || a.created - b.created || a.id.localeCompare(b.id)).slice(0, 5);
    if (id && !all.some(item => item.id === id)) throw new TypeError("接力记录不存在或不支持进度核对");
    for (const item of due) {
      if (stopped) break;
      const state = states[item.id];
      if (state.status === "completed" || state.status === "failed") continue;
      // 手动核对仅执行一次；非终态不会重新开启已暂停的自动查询。
      const paused = state.stopped;
      if (!item.session || item.session.startsWith("pending:") || !adapters.has(item.agent) || !adapters.get(item.agent).messageProgress) {
        state.checked_at = now();
        state.unknowns++;
        state.note = "暂未取得可查询的目标会话或 Agent，请等待初始化或核对接入";
        state.stopped = paused ?? (state.unknowns >= 5 ? "连续 5 次仍不具备查询条件，请手动核对目标会话或 Agent 接入" : null);
        state.next_check_at = state.stopped ? null : now() + INTERVALS[Math.min(state.unknowns - 1, 3)];
        continue;
      }
      state.checked_at = now();
      try {
        const progress = await adapters.get(item.agent).messageProgress!(item.session, {
          message_id: item.message?.id ?? item.job?.requestId ?? item.id,
          content: item.message?.content ?? field(item.job?.state.title, 16000) ?? "",
          external_ref: item.message?.external_ref ?? null,
          created_at: item.created,
        });
        const fingerprint = createHash("sha256").update(JSON.stringify([progress.status, progress.turn_id, progress.reply])).digest("hex");
        const changed = fingerprint !== state.fingerprint;
        if (changed) {
          if (["observed", "completed", "failed"].includes(progress.status)) state.changed_at = now();
          state.unchanged_since = now();
          state.unchanged = 0;
          state.fingerprint = fingerprint;
          state.status = progress.status;
          state.reply = progress.reply?.slice(0, 4000) ?? null;
        } else state.unchanged++;
        state.note = progress.note || null;
        state.failures = 0;
        state.unknowns = progress.status === "unknown" || progress.status === "not_observed" ? state.unknowns + 1 : 0;
        if (progress.status === "completed" || progress.status === "failed") {
          state.next_check_at = null;
          state.stopped = null;
          if (item.job) updateDesktopJobState(item.job, {
            status: progress.status, session_id: item.session, result: progress.reply,
            result_truncated: progress.truncated, error: progress.status === "failed" ? progress.note : null, now: now(),
          });
        } else {
          state.stopped = paused ?? (state.unknowns >= 5 ? "连续 5 次未能确认执行进度，请手动核对" :
            now() - state.unchanged_since >= NO_PROGRESS ? "超过 30 分钟无新进展，请手动核对" : null);
          state.next_check_at = state.stopped ? null : now() + INTERVALS[Math.min(state.unchanged, 3)];
        }
      } catch {
        state.failures++;
        state.stopped = paused ?? (state.failures >= 3 ? "连续 3 次查询失败，请手动核对" : null);
        state.note = "进度查询失败，原投递及执行事实保持不变";
        state.next_check_at = state.stopped ? null : now() + INTERVALS[Math.min(state.failures - 1, 3)];
      }
    }
    if (JSON.stringify(states) !== before) writeProgressStates(dataDir, states);
  }
  return {
    tick(): Promise<unknown> {
      if (stopped || ticking) return tail;
      ticking = true;
      const task = tail.then(() => run());
      tail = task.catch(onError).finally(() => { ticking = false; });
      return tail;
    },
    check(id: string): Promise<void> {
      if (stopped) return Promise.reject(new Error("进度调度器已停止"));
      const existing = manual.get(id);
      if (existing) return existing;
      const task = tail.then(() => run(id));
      manual.set(id, task);
      tail = task.catch(() => {});
      void task.finally(() => manual.delete(id)).catch(() => {});
      return task;
    },
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void this.tick(), 15_000);
      timer.unref?.();
      void this.tick();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await tail;
    },
  };
}
export type RelayProgressMonitor = ReturnType<typeof createRelayProgressMonitor>;
