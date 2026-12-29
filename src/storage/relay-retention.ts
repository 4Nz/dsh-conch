import type { DatabaseSync } from "node:sqlite";
import type { BackgroundJob } from "../background-jobs.js";
import { relayMessageKey } from "./relay-source.js";

// 文件、投递和回传可能以任意顺序出现。只沿显式关联传播保留标记，不据此合并展示或修改状态。
export function planRelayCleanup(cutoff: number, jobs: BackgroundJob[], db?: DatabaseSync) {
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
    if (!job.terminal || job.lastActivity === null || job.lastActivity > cutoff) keep.add(job.directory);
  }
  const messages: string[] = [];
  const notices: string[] = [];
  if (db) {
    const rows = db.prepare(`SELECT id, request_id, trace_id, parent_request_id,
      status NOT IN ('sent','failed','rejected') OR
      (external_ref LIKE 'channel:%' AND status='sent' AND acked_at IS NULL) OR
      max(created_at,coalesce(sent_at,0),coalesce(acked_at,0)) > ? AS active
      FROM relay_message`);
    for (const row of rows.iterate(cutoff)) {
      const id = String(row.id);
      link(id, row.request_id as string | null, row.trace_id as string | null, row.parent_request_id as string | null);
      if (row.active) keep.add(id);
      else messages.push(id);
    }
    const targets = db.prepare(`SELECT request_id, state NOT IN ('delivered','failed') OR created_at > ? AS active
      FROM relay_targeted_notification`);
    for (const row of targets.iterate(cutoff)) {
      const request = String(row.request_id);
      const key = "target:" + request;
      if (request.endsWith(":result")) link(key, request);
      if (row.active) keep.add(key);
      else notices.push(request);
    }
  }
  // Set 迭代会访问新加入的元素，已遍历的节点不会因环路再次入队。
  for (const key of keep) {
    for (const related of links.get(key) ?? []) keep.add(related);
  }
  return {
    expiredJobs: jobs.filter(job => !keep.has(job.directory)),
    expiredMessages: messages.filter(id => !keep.has(id)),
    expiredNotices: notices.filter(request => !keep.has("target:" + request)),
  };
}
