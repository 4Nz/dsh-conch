import {
  readBackgroundJobs,
  resolveJobStatus,
} from "../../background-jobs.js";
import { relaySource } from "../../storage/relay-source.js";
import { field, relayBody } from "../../relay-source.js";
export { parseRelayMessageContent } from "../../relay-source.js";
import type { RelayStore, Subscription } from "../../storage/index.js";
import { readProgressStates } from "./progress-state.js";

import type { Page, PageOptions, Message } from "../../storage/index.js";
import { compareGroups, replySent, type RelayPage, type RelayCursor, groupRelayRecords, relayCounts, matchesFilter, type RelayRecord, type RelayFilterState } from "../../relay-history.js";
import { externalMessageId } from "./validators.js";

export type { RelayRecord } from "../../relay-history.js";

function clip(text: string | null | undefined, max = 360): string {
  if (!text) return "";
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function launchRecords(dataDir: string, now: number): RelayRecord[] {
  const items: RelayRecord[] = [];
  for (const job of readBackgroundJobs(dataDir)) {
    if (!job.readable) continue;
    const raw = job.state;
    const source = raw.source as Record<string, unknown> | undefined;
    const created = typeof raw.created_at === "number" && Number.isFinite(raw.created_at) ? raw.created_at : 0;
    const resolved = resolveJobStatus(job, now);
    const title = field(raw.title, 16000);
    const summary = clip(typeof raw.result === "string" ? raw.result : null);
    items.push({
      id: `job:${job.agent}:${job.name}`, kind: "launch",
      request_id: job.requestId, trace_id: job.traceId, trace_title: field(source?.trace_title, 120),
      parent_request_id: job.parentId,
      source_agent: field(source?.agent) ?? "unknown", source_session_id: field(source?.session_id),
      source_title: null, target_agent: job.agent, target_session_id: field(raw.session_id),
      target_title: title, cwd: field(raw.cwd, 16000),
      mode: field(raw.visibility) ?? field(raw.mode), cli_command: field(raw.cli_command, 16000),
      status: resolved.status, execution_status: resolved.status, summary: clip(title) || summary || clip(resolved.error),
      execution_summary: summary || null, reply_summary: null, error: resolved.error,
      created_at: created, updated_at: Math.max(created, job.lastActivity ?? 0),
    });
  }
  return items;
}

function* history<T>(list: (page: PageOptions) => Page<T>) {
  let cursor: PageOptions["cursor"] = null;
  do {
    const page: Page<T> = list({ limit: 100, cursor });
    yield* page.items;
    cursor = page.next_cursor;
  } while (cursor);
}

type SubscriptionMeta = Pick<
  Subscription,
  "id" | "agent" | "external_session_id" | "dsh_session_id" | "external_session_title" | "external_cwd"
>;

function messageRecord(m: Message, sub: SubscriptionMeta | undefined): RelayRecord {
  // 允许只读查看未升级的历史库。升级后的 NULL 表示没有可靠来源。
  const route = m.request_id === undefined ? { ...m, ...relaySource(m) } : m;
  const body = route.request_id && route.source_session_id && route.source_agent
    ? relayBody(m.content) : m.content;
  const mode = m.external_ref?.startsWith("channel:") ? "channel"
    : m.external_ref?.startsWith("queue:") ? "queue" : "direct";
  return {
    id: m.id, request_id: route.request_id, kind: "message",
    trace_id: route.trace_id, trace_title: route.trace_title,
    parent_request_id: route.parent_request_id,
    // 老版外部入口可省略来源，不能把没有尾注的外部派发误标成 DSH。
    source_agent: route.source_agent ?? (m.id.startsWith("external:") && !sub ? "unknown" : "dsh"),
    source_session_id: route.source_session_id ?? sub?.dsh_session_id ?? null,
    source_title: null,
    target_agent: m.agent, target_session_id: m.external_session_id,
    target_title: sub?.external_session_title ?? null,
    cwd: sub?.external_cwd ?? null, mode, cli_command: null,
    status: m.acked_at != null ? "acked" : m.status,
    summary: clip(body), ack_summary: clip(m.ack_summary) || null, reply_summary: null,
    delivery_status: m.acked_at != null ? "acked" : m.status,
    error: m.error, created_at: m.created_at, updated_at: m.acked_at ?? m.sent_at ?? m.created_at,
  };
}

function reverseRoute(task: RelayRecord, reply: RelayRecord) {
  return (!task.trace_id || !reply.trace_id || task.trace_id === reply.trace_id) &&
    !!task.source_session_id && !!task.target_session_id &&
    task.target_agent === reply.source_agent && task.target_session_id === reply.source_session_id &&
    task.source_agent === reply.target_agent && task.source_session_id === reply.target_session_id;
}

function attachReply(task: RelayRecord, status: string, at: number, summary: string, error: string | null) {
  // 已成功回传的事实不被晚到的失败覆盖。同级别取最新一次。
  task.updated_at = Math.max(task.updated_at, at);
  if (task.reply_status && (replySent(task.reply_status) !== replySent(status)
      ? replySent(task.reply_status) : (task.reply_at ?? 0) >= at)) return;
  task.reply_at = at;
  task.reply_status = status;
  task.reply_error = error;
  if (replySent(status)) {
    task.reply_summary = clip(summary, 400);
    if (!["failed", "rejected", "needs_attention"].includes(task.status)) task.status = "replied";
  }
}

export function listRelayRecords({
  store, dataDir, limit = 50, filter = "all", cursor, agents = [], includePageCursors = false, now = Date.now(),
}: {
  store: RelayStore;
  dataDir?: string;
  limit?: number;
  filter?: RelayFilterState;
  agents?: string[];
  cursor?: RelayCursor;
  includePageCursors?: boolean;
  now?: number;
}): RelayPage {
  const snapshot = typeof store.relaySnapshot === "function" ? store.relaySnapshot() : null;
  const subs = new Map<string, SubscriptionMeta>();
  const meta = new Map<string, { title: string | null; cwd: string | null }>();
  function remember(agent: string, session: string, title: string | null, cwd: string | null) {
    const key = JSON.stringify([agent, session]);
    const known = meta.get(key);
    meta.set(key, { title: known?.title || title, cwd: known?.cwd || cwd });
  }
  const allSubs: Iterable<SubscriptionMeta> = snapshot
    ? snapshot.subscriptions
    : history(store.subscriptions.list);
  for (const sub of allSubs) {
    subs.set(sub.id, sub);
    remember(sub.agent, sub.external_session_id, sub.external_session_title, sub.external_cwd);
  }
  const tasks = dataDir ? launchRecords(dataDir, now) : [];
  const launches = new Map<string, RelayRecord | null>();
  const legacyKeys = new Map<string, string>();
  for (const job of tasks) {
    if (job.target_session_id) remember(job.target_agent, job.target_session_id, job.target_title, job.cwd);
    if (job.request_id && job.request_id.length <= 500) {
      const key = JSON.stringify([job.target_agent, job.request_id]);
      legacyKeys.set(externalMessageId(job.request_id), key);
      launches.set(key, launches.has(key) ? null : job);
    }
  }
  const replies: RelayRecord[] = [];
  const allMessages: Iterable<Message> = snapshot
    ? snapshot.messages
    : history(store.messages.list);
  for (const m of allMessages) {
    const message = messageRecord(m, m.subscription_id ? subs.get(m.subscription_id) : undefined);
    // 仅折叠同一次派发的数据库与文件记录。相同正文不是重试证据。
    const key = message.request_id ? JSON.stringify([m.agent, message.request_id]) : legacyKeys.get(m.id);
    const job = key && launches.get(key);
    if (job && job.target_agent === m.agent &&
        (!job.parent_request_id || !message.parent_request_id || job.parent_request_id === message.parent_request_id) && (!job.trace_id || !message.trace_id || job.trace_id === message.trace_id) &&
        (!job.target_session_id || job.target_session_id === m.external_session_id) &&
        (!job.source_session_id || !message.source_session_id ||
          (job.source_agent === message.source_agent && job.source_session_id === message.source_session_id))) {
      launches.delete(key);
      job.delivery_status = message.delivery_status;
      job.delivery_error = message.error;
      job.ack_summary = message.ack_summary;
      job.target_session_id ??= message.target_session_id;
      if (!job.source_session_id && message.source_session_id) {
        job.source_agent = message.source_agent;
        job.source_session_id = message.source_session_id;
      }
      job.trace_id ??= message.trace_id;
      job.trace_title ??= message.trace_title;
      job.parent_request_id ??= message.parent_request_id;
      job.summary = message.summary || job.summary;
      job.updated_at = Math.max(job.updated_at, message.updated_at);
      if (!job.created_at) job.created_at = m.created_at;
      continue;
    }
    if (message.request_id?.endsWith(":result")) replies.push(message);
    else tasks.push(message);
  }

  const byRequest = new Map<string, RelayRecord[]>();
  for (const task of tasks) {
    if (!task.request_id) continue;
    const candidates = byRequest.get(task.request_id) ?? [];
    candidates.push(task);
    byRequest.set(task.request_id, candidates);
  }
  for (const [id, candidates] of byRequest) {
    const task = candidates[0];
    if (candidates.length === 1 && task.source_agent === "dsh" && task.source_session_id) {
      const resultId = id + ":result";
      const notice = snapshot
        ? snapshot.resultNotices.get(resultId) ?? null
        : store.targetedNotifications?.get(resultId);
      if (notice && notice.dsh_session_id === task.source_session_id && notice.agent === task.target_agent &&
          notice.external_session_id === task.target_session_id) {
        attachReply(task, notice.state, notice.created_at, notice.summary, notice.error);
      }
    }
  }
  for (const reply of replies) {
    const originalId = reply.request_id!.slice(0, -":result".length);
    const candidates = byRequest.get(originalId)?.filter(task => reverseRoute(task, reply)) ?? [];
    const task = candidates.length === 1 ? candidates[0] : undefined;
    if (!task) {
      tasks.push({ ...reply, orphan_reply: true });
      continue;
    }
    attachReply(task, reply.status === "acked" ? "sent" : reply.status, reply.updated_at, reply.summary, reply.error);
  }

  const progressStates = dataDir ? readProgressStates(dataDir) : {};
  for (const task of tasks) {
    task.can_check_progress = !task.orphan_reply && (task.kind === "message" || task.mode === "desktop");
    const progress = progressStates[task.id];
    if (!progress || ["completed", "failed", "rejected", "needs_attention", "cancelled"].includes(task.execution_status ?? task.status)) continue;
    task.last_checked_at = progress.checked_at;
    task.next_check_at = progress.next_check_at;
    task.check_stopped = progress.stopped;
    task.check_note = progress.stopped ?? progress.note;
    if (progress.status === "completed" || progress.status === "failed" || progress.status === "observed") {
      task.execution_status = progress.status === "observed" ? "running" : progress.status;
      task.execution_summary = progress.reply;
      task.error = progress.status === "failed" ? progress.note : null;
      if (progress.changed_at) task.updated_at = Math.max(task.updated_at, progress.changed_at);
    }
    if (progress.stopped) task.execution_status = "unknown";
  }

  const groups = groupRelayRecords(tasks).filter(group => !agents.length || group.records.some(
    item => agents.includes(item.source_agent) || agents.includes(item.target_agent),
  ));
  const remaining = groups.filter(group => matchesFilter(group, filter) && (!cursor || compareGroups(group, cursor) > 0));
  const pageSize = Math.max(1, Math.min(100, Math.floor(limit)));
  const page = remaining.slice(0, pageSize);
  // 当前位置之后的分页边界可直接从已排序的组取得，跳页无需逐页读取消息。
  const following: RelayCursor[] = [];
  for (let i = pageSize; i < remaining.length; i += pageSize) {
    const { key, created_at } = remaining[i - 1];
    following.push({ key, created_at });
    if (!includePageCursors) break;
  }
  const items = page.flatMap(group => group.records);
  for (const item of items) {
    const source = meta.get(JSON.stringify([item.source_agent, item.source_session_id]));
    const target = meta.get(JSON.stringify([item.target_agent, item.target_session_id]));
    item.source_title ??= source?.title ?? null;
    item.target_title ??= target?.title ?? null;
    item.cwd ??= target?.cwd ?? null;
  }
  return {
    items, counts: relayCounts(groups),
    next_cursor: following[0] ?? null,
    ...(includePageCursors ? { following_cursors: following } : {}),
  };
}
