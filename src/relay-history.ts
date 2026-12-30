export interface RelayRecord {
  id: string;
  last_checked_at?: number | null;
  next_check_at?: number | null;
  check_stopped?: string | null;
  check_note?: string | null;
  can_check_progress?: boolean;
  trace_id?: string | null;
  trace_title?: string | null;
  parent_request_id?: string | null;
  reply_status?: string;
  reply_at?: number;
  reply_error?: string | null;
  orphan_reply?: boolean;
  delivery_status?: string;
  delivery_error?: string | null;
  execution_status?: string;
  execution_summary?: string | null;
  ack_summary?: string | null;
  request_id: string | null;
  kind: "launch" | "message";
  source_agent: string;
  source_session_id: string | null;
  source_title: string | null;
  target_agent: string;
  target_session_id: string | null;
  target_title: string | null;
  cwd: string | null;
  mode: string | null;
  cli_command: string | null;
  status: string;
  summary: string;
  reply_summary: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export const relayFilters = ["all", "running", "sent", "done", "warn"] as const;
export type RelayFilterState = typeof relayFilters[number];
export type RelayCounts = Record<RelayFilterState, number>;
export interface RelayCursor { created_at: number; key: string }
export interface RelayPage {
  items: RelayRecord[];
  counts: RelayCounts;
  next_cursor: RelayCursor | null;
  /** 从下一页起的各页起点，按筛选后的任务组计算。 */
  following_cursors?: RelayCursor[];
}

export function classifyRelayStatus(status: string) {
  switch (status) {
    case "replied": return { bucket: "done", dot: "ok", label: "已回传" };
    case "completed": return { bucket: "done", dot: "ok", label: "已完成" };
    case "acked": return { bucket: "sent", dot: "ok", label: "已确认" };
    case "sent":
    case "delivered": return { bucket: "sent", dot: "sent", label: "已送达" };
    case "running":
    case "starting": return { bucket: "running", dot: "run", label: "执行中" };
    case "prepared":
    case "queued":
    case "sending":
    case "pending":
    case "delivering": return { bucket: "running", dot: "run", label: "排队中" };
    case "failed": return { bucket: "warn", dot: "warn", label: "失败" };
    case "rejected": return { bucket: "warn", dot: "warn", label: "被拒绝" };
    case "needs_attention": return { bucket: "warn", dot: "warn", label: "需处理" };
    default: return { bucket: "warn", dot: "warn", label: "待核对" };
  }
}

export function replySent(status?: string) {
  return status === "sent" || status === "delivered";
}

export function recordStatus(record: RelayRecord) {
  if (record.orphan_reply) return { bucket: "warn", dot: "warn", label: "未关联回传" };
  const status = classifyRelayStatus(record.execution_status ?? record.status);
  if (record.delivery_status === "failed" || record.delivery_status === "rejected")
    return classifyRelayStatus(record.delivery_status);
  if (!record.reply_status || status.bucket === "warn" && (record.execution_status ?? record.status) !== "unknown") return status;
  if (record.check_stopped || record.execution_status && !["completed", "failed"].includes(record.execution_status)) return status;
  if (replySent(record.reply_status)) return classifyRelayStatus("replied");
  const reply = classifyRelayStatus(record.reply_status);
  return { ...reply, label: reply.bucket === "running" ? "回传中" :
    record.reply_status === "unknown" ? "回传待核对" : "回传失败" };
}

export interface RelayGroup {
  key: string;
  roots: RelayRecord[];
  records: RelayRecord[];
  created_at: number;
  updated_at: number;
}

export function compareGroups(a: RelayCursor, b: RelayCursor) {
  return b.created_at - a.created_at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

// 只信任能唯一定位且上下游会话吻合的父请求。缺失、冲突、循环都保留独立行。
export function groupRelayRecords(items: RelayRecord[]): RelayGroup[] {
  const index = new Map<string, RelayRecord | null>();
  for (const item of items) {
    if (item.request_id) index.set(item.request_id, index.has(item.request_id) ? null : item);
  }
  const resolved = new Map<RelayRecord, RelayRecord>();
  function rootOf(item: RelayRecord) {
    const path = new Set<RelayRecord>();
    let node = item;
    while (node.parent_request_id) {
      const known = resolved.get(node);
      if (known) { node = known; break; }
      if (path.has(node)) return item;
      path.add(node);
      const parent = index.get(node.parent_request_id);
      if (!parent || !node.source_session_id || !node.trace_id || node.trace_id !== parent.trace_id ||
          node.source_agent !== parent.target_agent || node.source_session_id !== parent.target_session_id ||
          node.orphan_reply || parent.orphan_reply) return item;
      node = parent;
    }
    for (const member of path) resolved.set(member, node);
    return node;
  }

  const groups = new Map<string, RelayGroup>();
  for (const item of items) {
    const root = rootOf(item);
    const key = root.trace_id && root.source_session_id && !root.parent_request_id && !root.orphan_reply
      ? JSON.stringify([root.source_agent, root.source_session_id, root.trace_id])
      : "single:" + root.id;
    let group = groups.get(key);
    if (!group) {
      group = { key, roots: [], records: [], created_at: root.created_at, updated_at: item.updated_at };
      groups.set(key, group);
    }
    if (root === item) group.roots.push(item);
    // 以最早根任务的发起时间固定组位置，下游进展不改变排序。
    group.created_at = Math.min(group.created_at, root.created_at);
    group.records.push(item);
    group.updated_at = Math.max(group.updated_at, item.updated_at);
  }
  return Array.from(groups.values()).sort(compareGroups);
}

export function matchesFilter(group: RelayGroup, filter: RelayFilterState) {
  return filter === "all" || group.records.some(item => recordStatus(item).bucket === filter);
}

export function relayCounts(groups: RelayGroup[]): RelayCounts {
  const counts = { all: groups.length, running: 0, sent: 0, done: 0, warn: 0 };
  for (const group of groups) {
    for (const filter of relayFilters) {
      if (filter !== "all" && matchesFilter(group, filter)) counts[filter]++;
    }
  }
  return counts;
}
