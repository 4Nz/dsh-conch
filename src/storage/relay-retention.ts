import type { DatabaseSync } from "node:sqlite";
import {
  isJobExpired,
  STALE_RECORD_GRACE_MS,
  type BackgroundJob,
} from "../background-jobs.js";
import { relayMessageKey } from "./relay-source.js";

export interface StaleExpiredSummary {
  jobs: number;
  messages: number;
  notices: number;
}

// 文件、投递和回传可能以任意顺序出现。只沿显式关联传播保留标记，不据此合并展示或修改状态。
// 未决/未知/损坏记录在保留期之外享有固定陈旧宽限期，超期后允许整组回收，避免永久钉死。
export function planRelayCleanup(
  cutoff: number,
  jobs: BackgroundJob[],
  db?: DatabaseSync,
  options?: { staleGraceMs?: number },
) {
  const staleCutoff = cutoff - (options?.staleGraceMs ?? STALE_RECORD_GRACE_MS);
  const links = new Map<string, string[]>();
  const keep = new Set<string>();
  function connect(a: string, b: string) {
    if (a === b) return;
    if (!links.has(a)) links.set(a, []);
    if (!links.has(b)) links.set(b, []);
    links.get(a)!.push(b);
    links.get(b)!.push(a);
  }
  function link(key: string, request: string | null, trace?: string | null, parent?: string | null) {
    if (request) {
      connect(key, relayMessageKey(request));
      if (request.endsWith(":result")) connect(key, relayMessageKey(request.slice(0, -7)));
    }
    if (trace) connect(key, "trace:" + trace);
    if (parent) connect(key, relayMessageKey(parent));
  }
  for (const job of jobs) {
    link(job.directory, job.requestId, job.traceId, job.parentId);
    // 即使两份元数据都已损坏，标准目录名仍能保护同一请求的消息。
    if (/^[0-9a-f]{64}$/.test(job.name)) connect(job.directory, "external:" + job.name);
    if (!isJobExpired(job, cutoff, staleCutoff)) keep.add(job.directory);
  }
  const messages: Array<{ id: string; stale: boolean }> = [];
  const notices: Array<{ request: string; stale: boolean }> = [];
  if (db) {
    const rows = db.prepare(`SELECT id, request_id, trace_id, parent_request_id,
      CASE
        WHEN status IN ('sent','failed','rejected')
          AND NOT (coalesce(external_ref,'') LIKE 'channel:%' AND status='sent' AND acked_at IS NULL)
        THEN 0
        ELSE 1
      END AS non_terminal,
      max(created_at,coalesce(sent_at,0),coalesce(acked_at,0)) AS last_at
      FROM relay_message`);
    for (const row of rows.iterate()) {
      const id = String(row.id);
      const nonTerminal = Boolean(row.non_terminal);
      const lastAt = Number(row.last_at);
      link(id, row.request_id as string | null, row.trace_id as string | null, row.parent_request_id as string | null);
      const active = nonTerminal ? lastAt > staleCutoff : lastAt > cutoff;
      if (active) keep.add(id);
      else messages.push({ id, stale: nonTerminal });
    }
    const targets = db.prepare(`SELECT request_id,
      CASE WHEN state IN ('delivered','failed') THEN 0 ELSE 1 END AS non_terminal,
      created_at
      FROM relay_targeted_notification`);
    for (const row of targets.iterate()) {
      const request = String(row.request_id);
      const nonTerminal = Boolean(row.non_terminal);
      const createdAt = Number(row.created_at);
      const key = "target:" + request;
      if (request.endsWith(":result")) link(key, request);
      const active = nonTerminal ? createdAt > staleCutoff : createdAt > cutoff;
      if (active) keep.add(key);
      else notices.push({ request, stale: nonTerminal });
    }
  }
  // Set 迭代会访问新加入的元素，已遍历的节点不会因环路再次入队。
  for (const key of keep) {
    for (const related of links.get(key) ?? []) keep.add(related);
  }
  const expiredJobs = jobs.filter(job => !keep.has(job.directory));
  const expiredMessageRows = messages.filter(entry => !keep.has(entry.id));
  const expiredNoticeRows = notices.filter(entry => !keep.has("target:" + entry.request));
  const staleExpired: StaleExpiredSummary = {
    jobs: expiredJobs.filter(job => !job.terminal).length,
    messages: expiredMessageRows.filter(entry => entry.stale).length,
    notices: expiredNoticeRows.filter(entry => entry.stale).length,
  };
  return {
    staleCutoff,
    expiredJobs,
    expiredMessages: expiredMessageRows.map(entry => entry.id),
    expiredNotices: expiredNoticeRows.map(entry => entry.request),
    staleExpired,
  };
}
