import { agentFilter } from "./agent-filter.js";
import { createElement as h, type ChangeEvent } from "react";
import { agentMark, panelIcon } from "./panel-icons.js";
import { ConchGlyph } from "./notifications.js";
import { Drawer } from "./drawer.js";
import { agentName, date, relAgo } from "./format.js";

import {
  classifyRelayStatus, groupRelayRecords, matchesFilter, recordStatus, relayCounts, relayFilters, replySent,
  type RelayCounts, type RelayFilterState, type RelayGroup, type RelayRecord,
} from "../relay-history.js";

function displayAgent(agent: string): string {
  if (agent === "dsh") return "DSH";
  if (!["claude", "codex", "agy", "hermes", "grok", "doubao", "workbuddy"].includes(agent)) return "来源未知";
  return agentName(agent);
}

function agentDirection(source: string, target: string, reply = false) {
  const endpoint = (agent: string) =>
    h("span", { className: "agent-endpoint", title: displayAgent(agent), "aria-label": displayAgent(agent) }, agentMark(agent), h("span", { className: "agent-label" }, displayAgent(agent)));
  return h("span", { className: "agent-direction", role: "img",
    "aria-label": displayAgent(source) + (reply ? " 回传给 " : " 接力给 ") + displayAgent(target) }, endpoint(source), panelIcon(reply ? "reply" : "arrow", 16), endpoint(target));
}

export function modeLabel(mode: string | null, kind: "launch" | "message"): string {
  if (mode === "desktop") return "桌面可见会话";
  if (mode === "cli") return "离线 CLI 会话";
  if (mode === "channel") return "Channel 队列";
  if (mode === "queue") return "Daemon 队列";
  return kind === "launch" ? "新建会话" : "直接发送";
}

function readableTitle(value: string | null, sessionId: string | null, summary = false) {
  if (!value) return "";
  const text = value.slice(0, 400)
    .replace(/\[(?:接力来源|接力任务\s)[\s\S]*$/, "")
    .replace(/^\s*(?:>\s*|#{1,6}\s+|[-*+]\s+|\d+[.)、]\s*)+/u, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|~~|`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const id = text.replace(/^(?:会话|session)\s*[:：]?\s*/i, "").replace(/(?:…|\.\.\.)$/, "");
  if (!id || (sessionId && (sessionId === id || (id.length >= 6 && sessionId.startsWith(id)))) ||
      /^(?:[a-f\d]{8,}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(id)) return "";
  if (/^(?:[\[{]|https?:\/\/|\/|[a-z]:[\\/]|未命名(?:会话)?$)/i.test(text)) return "";
  if (!summary && text.length <= 40 && !/[。！？\n]|\*\*|^#/.test(value)) return text;
  const sentence = text
    .split(/[。！？；]|[.!?]\s|\s+(?:#{1,6}\s|\d+[、)]|(?:仓库|工作目录|路径)[:：]?\s*[\/\\])/u, 1)[0]
    .replace(/^(评审结论|审查结论|结论)\s+/, "$1：")
    .trim();
  const chars = Array.from(sentence);
  return chars.length > 32 ? `${chars.slice(0, 31).join("")}…` : sentence;
}

function projectName(cwd: string | null) {
  return cwd?.split(/[\\/]+/).filter(Boolean).at(-1) ?? "";
}

function shortSessionId(value: string | null) {
  if (!value) return "";
  if (value.length <= 12) return value;
  return `${value.slice(0, 8)}…`;
}

function taskTitle(record: RelayRecord) {
  const project = projectName(record.cwd);
  const fallback = record.kind === "launch" ? "新建会话" : "会话消息";
  const summary = record.summary !== record.error && readableTitle(record.summary, record.target_session_id, true);
  // 消息的正文才是本次接力的任务，目标会话标题只作为上下文。否则同一会话里的多条消息会被显示成同一个标题。
  const sessionTitle = readableTitle(record.target_title, record.target_session_id);
  return (record.orphan_reply && summary) ||
    (record.kind === "message" ? summary || sessionTitle : sessionTitle || summary) ||
    readableTitle(record.source_title, record.source_session_id) ||
    (project ? `${project} · ${fallback}` : fallback);
}

interface TaskMeta {
  kind: string;
  context: string;
  session?: string;
}

function taskMeta(record: RelayRecord, title: string, repeated: boolean): TaskMeta {
  const sessionTitle = readableTitle(record.target_title, record.target_session_id, true);
  const context = sessionTitle && sessionTitle !== title ? sessionTitle : projectName(record.cwd);
  const started = repeated && record.created_at
    ? new Date(record.created_at).toLocaleTimeString("zh-CN", { hour12: false }) + " 发起" : "";
  const session = record.target_session_id ? `会话 · ${shortSessionId(record.target_session_id)}` : "";
  return {
    kind: record.orphan_reply ? "回传" : record.kind === "launch" ? modeLabel(record.mode, record.kind) : "直接消息",
    context: [started, context].filter(Boolean).join(" · "),
    session,
  };
}

function taskCell(title: string, meta: TaskMeta) {
  return h("span", { className: "relay-task-cell" },
    h("strong", { className: "row-title", title }, title),
    h("span", { className: "relay-row-meta" },
      h("span", { className: "relay-kind" }, meta.kind),
      meta.context && h("span", { className: "relay-context", title: meta.context }, meta.context),
      meta.session && h("span", { className: "relay-session", title: meta.session }, meta.session)),
  );
}

function groupTitle(group: RelayGroup) {
  const first = group.roots[0];
  if (group.roots.length === 1) return taskTitle(first);
  const title = group.roots.find(item => item.trace_title)?.trace_title;
  return readableTitle(title ?? null, null) || readableTitle(first.source_title, first.source_session_id) ||
    `${projectName(first.cwd) || displayAgent(first.source_agent)} · 多方接力`;
}

function destinations(group: RelayGroup) {
  const targets = [...new Set(group.roots.map(item => item.target_agent))];
  const source = group.roots[0].source_agent;
  return h("span", { className: "agent-direction", role: "img",
    "aria-label": displayAgent(source) + " 接力给 " + targets.map(displayAgent).join("、"),
    title: targets.map(displayAgent).join("、") },
    h("span", { className: "agent-endpoint", "aria-label": displayAgent(source) }, agentMark(source), h("span", { className: "agent-label" }, displayAgent(source))), panelIcon("arrow", 16),
    h("span", { className: "relay-destinations" },
    ...targets.slice(0, 2).map((agent, i) => h("span", { className: "agent-endpoint", key: i, "aria-label": displayAgent(agent) },
      agentMark(agent), h("span", { className: "relay-target" }, displayAgent(agent)))),
    targets.length > 2 && h("span", null, "+" + (targets.length - 2))));
}

function groupStatus(group: RelayGroup) {
  const { roots, records } = group;
  const replied = roots.filter(item => replySent(item.reply_status) && recordStatus(item).bucket === "done").length;
  const done = roots.filter(item => recordStatus(item).bucket === "done").length;
  const running = records.some(item => recordStatus(item).bucket === "running");
  const warning = records.some(item => recordStatus(item).bucket === "warn");
  const progress =
    done === 0
      ? running
        ? "进行中"
        : `0/${roots.length} 有结果`
      : replied === done
        ? `${replied}/${roots.length} 已回传`
        : `${done}/${roots.length} 有结果`;
  return { dot: warning ? "warn" : done === roots.length ? "ok" : running ? "run" : "sent",
    label: warning ? "需关注" : progress, progress };
}

function groupMeta(group: RelayGroup) {
  const downstream = group.records.length - group.roots.length;
  return {
    kind: `${group.roots.length} 个分支`,
    context: downstream > 0 ? `${downstream} 条下游接力` : "",
  };
}

function statusBadge(status: { dot: string; label: string }) {
  return h("span", { className: "status-inline" },
    h("span", { className: "status-dot dot-" + status.dot }), status.label);
}

function stageSummary(record: RelayRecord) {
  const stages = [
    ["投递", record.delivery_status || (record.kind === "message" ? record.status : undefined)],
    ["执行", record.execution_status || (record.kind === "launch" ? record.status : undefined)],
    ["回传", record.reply_status],
  ].filter(([, status]) => status);
  if (stages.length < 2) return null;
  return h("div", { className: "relay-stages" },
    ...stages.map(([label, status]) => h("div", { key: label },
      h("span", { className: "muted small" }, label),
      statusBadge(label === "回传" && replySent(status)
        ? classifyRelayStatus("replied") : classifyRelayStatus(status!)))));
}

// 分组已校验父请求、上下游会话和环路。单根任务展开时只列下游，避免再画一遍根。
function branchRows(group: RelayGroup) {
  const children = new Map<string, RelayRecord[]>();
  for (const item of group.records) {
    if (!item.parent_request_id) continue;
    const list = children.get(item.parent_request_id) ?? [];
    list.push(item);
    children.set(item.parent_request_id, list);
  }
  type Branch = { item: RelayRecord; depth: number; guides: number[] };
  const rows: Branch[] = [];
  const stack: Branch[] = [];
  // 只有同层还有后续兄弟时，才让竖线穿过本行及其子树。
  function push(items: RelayRecord[], depth: number, guides: number[]) {
    for (let i = items.length - 1; i >= 0; i--) {
      stack.push({ item: items[i], depth,
        guides: i < items.length - 1 && depth < 4 ? [...guides, depth] : guides });
    }
  }
  push(group.roots, group.roots.length === 1 ? -1 : 0, []);
  const seen = new Set<string>();
  while (stack.length) {
    const entry = stack.pop()!;
    if (seen.has(entry.item.id)) continue;
    seen.add(entry.item.id);
    if (entry.depth >= 0) rows.push(entry);
    if (!entry.item.request_id) continue;
    push(children.get(entry.item.request_id) ?? [], entry.depth + 1, entry.guides);
  }
  return rows;
}

const filterNames = { all: "全部", running: "进行中", sent: "已送达", done: "有结果", warn: "需关注" };

interface RelayPagination {
  page: number;
  pageSize: number;
  pageCount?: number;
  hasNext: boolean;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}

function relayPagination(
  { page, pageSize, pageCount, hasNext, onPage, onPageSize }: RelayPagination,
  total: number, loading: boolean,
) {
  const pages = pageCount ?? Math.max(page + Number(hasNext), Math.ceil(total / pageSize));
  const position = `第 ${page} / ${pages} 页`;
  return h("nav", { className: "relay-pagination", "aria-label": "接力分页" },
    h("div", { className: "row" },
      h("span", { className: "muted small", role: "status", "aria-label": position }, `共 ${total} 个任务`),
      h("select", {
        "aria-label": "每页接力任务数", disabled: loading, value: pageSize,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => onPageSize(Number(event.target.value)),
      }, ...[10, 20, 50].map(size => h("option", { key: size, value: size }, `${size} 条/页`)))),
    h("div", { className: "row relay-page-controls" },
      h("button", { type: "button", disabled: loading || page === 1, onClick: () => onPage(page - 1) }, "上一页"),
      pages > 1 && pageCount !== undefined
        ? h("select", {
            "aria-label": "跳转到接力页", disabled: loading, value: page,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => onPage(Number(event.target.value)),
          }, ...Array.from({ length: pages }, (_, i) =>
            h("option", { key: i, value: i + 1 }, `第 ${i + 1} / ${pages} 页`)))
        : h("span", { className: "small" }, position),
      h("button", { type: "button", disabled: loading || !hasNext, onClick: () => onPage(page + 1) }, "下一页")));
}

export function renderRelayTab({
  records, loading, error, filter, expanded, counts, agents, onChangeAgents, onChangeFilter, onToggleGroup, onSelectBranch, ...pagination
}: {
  records: RelayRecord[];
  loading: boolean;
  error: string;
  filter: RelayFilterState;
  expanded: string[];
  counts?: RelayCounts;
  agents: string[];
  onChangeAgents: (agents: string[]) => void;
  onChangeFilter: (next: RelayFilterState) => void;
  onToggleGroup: (groupKey: string) => void;
  onSelectBranch: (group: RelayGroup, branch: RelayRecord | null) => void;
} & RelayPagination) {
  const all = groupRelayRecords(records);
  const totals = counts ?? relayCounts(all);
  const groups = all.filter(group => matchesFilter(group, filter));
  // 只在同页有重名任务时补充发起时间，避免用会话编号占据标题。
  const titles = new Map<string, number>();
  const titleKey = (item: RelayRecord, title: string) => JSON.stringify([item.source_agent, item.target_agent, title]);
  for (const group of groups) {
    for (const item of group.records) {
      const key = titleKey(item, taskTitle(item));
      titles.set(key, (titles.get(key) ?? 0) + 1);
    }
  }

  function row(group: RelayGroup, item: RelayRecord | null, depth = -1, guides: number[] = []) {
    const child = depth >= 0;
    const title = item ? taskTitle(item) : groupTitle(group);
    const created = child ? item!.created_at : group.created_at;
    const warning = !child && group.records.some(record => !group.roots.includes(record) && recordStatus(record).bucket === "warn");
    const status = item ? recordStatus(item) : groupStatus(group);
    const shown = warning && status.dot !== "warn" ? { dot: "warn", label: "下游异常" } : status;
    return h("button", {
      type: "button", key: item?.id ?? group.key, className: "relay-grid " + (child ? "branch-row" : "list-row"),
      "data-depth": child ? Math.min(depth, 3) : undefined,
      "data-dsh-part": child ? "relay-branch" : item ? "relay-row" : "relay-parent",
      onClick: () => onSelectBranch(group, item),
    },
    ...guides.map(level => h("span", { className: "branch-guide", "aria-hidden": true, key: level, "data-depth": level })),
    taskCell(title, item ? taskMeta(item, title, (titles.get(titleKey(item, title)) ?? 0) > 1) : groupMeta(group)),
    item ? agentDirection(item.source_agent, item.target_agent, item.orphan_reply) : destinations(group),
    statusBadge(shown),
    h("time", { title: date(created) }, created ? relAgo(created) : "—"),
    h("span", { className: "chev" }, panelIcon("next")));
  }

  return h("div", { className: "relay-history", "data-dsh-part": "relay-tab" },
    h("div", { className: "toolbar" },
      h("div", { className: "filter-pills", role: "group", "aria-label": "接力状态筛选" },
        ...relayFilters.map(key => h("button", {
          key, type: "button", className: "filter-pill" + (filter === key ? " active" : ""),
          "aria-pressed": filter === key, onClick: () => onChangeFilter(key),
        }, filterNames[key], h("span", null, totals[key])))),
      pagination.page > 1
        ? h("button", { type: "button", className: "btn-subtle", disabled: loading,
            title: "回到第一页并恢复自动刷新", onClick: () => pagination.onPage(1) }, "回到最新")
        : h("span", { className: "small muted row", title: "任一分支符合时展示整个任务" }, panelIcon("history", 16), loading ? "加载中…" : "最近创建优先")),
    agentFilter({ selected: agents, onChange: onChangeAgents, relay: true }),
    error && h("div", { className: "error small", role: "alert" }, error),
    !loading && !error && !groups.length && h("div", { className: "list-box empty-minimal" },
      h("span", { className: "empty-conch-logo", "aria-hidden": true }, ConchGlyph({ size: 40 })),
      h("strong", null, totals.all || agents.length || filter !== "all" ? "没有符合条件的接力" : "暂无接力记录"),
      (filter !== "all" || agents.length > 0) && h("button", { type: "button", onClick: () => { onChangeFilter("all"); onChangeAgents([]); } }, "清除筛选")),
    groups.length > 0 && h("div", { className: "list-box" },
      h("div", { className: "relay-grid list-head" }, h("span", null, "任务"), h("span", null, "接力方向"),
        h("span", null, "状态"), h("span", null, "创建于")),
      ...groups.map(group => {
        if (group.records.length === 1) return row(group, group.roots[0]);
        const open = expanded.includes(group.key);
        return h("div", { className: "relay-group", key: group.key, "data-dsh-part": "relay-group" },
          h("div", { className: "relay-parent" },
            h("button", { type: "button", className: "relay-toggle", "aria-expanded": open,
              "data-dsh-part": "relay-toggle",
              "aria-label": (open ? "收起" : "展开") + groupTitle(group),
              onClick: () => onToggleGroup(group.key) }, panelIcon(open ? "down" : "next")),
            row(group, group.roots.length === 1 ? group.roots[0] : null)),
          open && h("div", { className: "branch-list" }, ...branchRows(group).map(({ item, depth, guides }) => row(group, item, depth, guides))));
      })),
    groups.length > 0 && relayPagination(pagination, totals[filter], loading));
}

function timeline(group: RelayGroup, selected: RelayRecord | null) {
  const events = group.records.flatMap(record => {
    const current = record.id === selected?.id;
    const result = [{ at: record.created_at, from: record.source_agent, to: record.target_agent,
      label: taskTitle(record), reply: !!record.orphan_reply, current, state: classifyRelayStatus(record.delivery_status ?? record.execution_status ?? record.status).label }];
    if (record.reply_at && record.reply_status) result.push({
      at: record.reply_at, from: record.target_agent, to: record.source_agent, current, reply: true,
      state: replySent(record.reply_status) ? "已回传" : classifyRelayStatus(record.reply_status).label, label: record.reply_error || record.reply_summary || "回传结果",
    });
    return result;
  }).sort((a, b) => a.at - b.at);
  if (events.length < 2) return null;
  return h("details", { className: "relay-trace" }, h("summary", null, panelIcon("next"),
    h("strong", null, "接力过程"), h("span", null, `${events.length} 次往来`)),
    ...events.map((event, index) => h("div", { key: index, className: "relay-event" + (event.current ? " current" : "") },
      h("time", { title: date(event.at) }, event.at ? new Date(event.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "—"),
      h("div", null, agentDirection(event.from, event.to, event.reply),
        h("div", { className: "event-caption", title: event.label }, event.label),
        h("span", { className: "muted small" }, event.state)))));
}

export function renderRelayDetailDrawer({
  group, branch, records, error, loading, onRefresh, onCheck, onClose,
}: {
  group: RelayGroup;
  branch: RelayRecord | null;
  records: RelayRecord[];
  error: string;
  loading: boolean;
  onRefresh: () => void;
  onCheck: (id: string) => void;
  onClose: () => void;
}) {
  const current = groupRelayRecords(records).find(entry => entry.key === group.key);
  const found = branch ? current?.records.find(item => item.id === branch.id) : current;
  const origin = current && found ? current : group;
  const item = branch ? origin.records.find(entry => entry.id === branch.id) ?? branch : null;
  const status = item ? recordStatus(item) : groupStatus(origin);
  const title = item ? taskTitle(item) : groupTitle(origin);
  const stages = item && stageSummary(item);
  const sameResult = item?.execution_summary && item.execution_summary === item.reply_summary && replySent(item.reply_status);
  const latest = item?.updated_at ?? origin.updated_at;

  function section(title: string, content: string, reply?: RelayRecord) {
    return h("section", { key: title, className: reply ? "relay-section result" : "relay-section" }, h("strong", null, title),
      h("p", null, content));
  }

  return h(Drawer, { title: "接力详情", onClose, className: "drawer relay-drawer" },
    error && h("p", { className: "error small", role: "alert" }, "刷新失败：" + error),
    !found && !loading && !error && h("p", { className: "warn small", role: "status" }, "此任务不在当前列表，以下为打开时的快照。"),
    h("section", { className: "relay-section" },
      h("h3", null, title),
      h("div", { className: "row between" }, item ? agentDirection(item.source_agent, item.target_agent, item.orphan_reply) : destinations(origin), !stages && statusBadge(status)),
      h("div", { className: "muted small relay-description" },
        item ? modeLabel(item.mode, item.kind) : groupMeta(origin).kind,
        h("span", null, date(latest))),
      item?.source_agent === "unknown" && h("p", { className: "warn small relay-description" }, "这条记录创建时没有保存来源会话元数据，当前无法仅凭记录确认发送方。"),
      stages),
    item ? [
      item.summary && (item.orphan_reply || item.summary !== title) && section(item.orphan_reply ? "未关联的回传" : "任务内容", item.summary),
      item.execution_summary && !sameResult && item.execution_summary !== item.summary && section("执行结果", item.execution_summary),
      item.ack_summary && section("确认摘要", item.ack_summary),
      item.delivery_error && section("投递说明", item.delivery_error),
      item.reply_summary && section(sameResult ? "执行与回传结果" : replySent(item.reply_status) ? "回传结果" : "执行 / 确认摘要", item.reply_summary, replySent(item.reply_status) ? item : undefined),
      item.error && section("状态说明", item.error),
      item.check_note && section("进度核对", item.check_note),
      item.last_checked_at && section("上次核对", date(item.last_checked_at)),
      item.reply_error && section("回传说明", item.reply_error),
    ] : origin.roots.map(child => {
      const name = taskTitle(child);
      const description = child.reply_error || child.error || child.delivery_error || child.reply_summary || child.execution_summary || child.summary;
      return h("section", { key: child.id, className: "relay-section" },
        h("div", { className: "row between" }, agentDirection(child.source_agent, child.target_agent), statusBadge(recordStatus(child))),
        h("strong", null, name), description && description !== name && h("p", null, description));
    }),
    timeline(origin, item),
    item && h("details", { className: "detail-ids" },
      h("summary", null, panelIcon("next"), "会话标识与工作目录"),
      h("dl", { className: "detail" },
        h("dt", null, "发起时间"), h("dd", null, date(item.created_at)),
        item.source_session_id && h("dt", null, "发起会话"),
        item.source_session_id && h("dd", null, ...(item.source_title ? [item.source_title, "\n", item.source_session_id] : [item.source_session_id])),
        item.target_session_id && h("dt", null, "目标会话"),
        item.target_session_id && h("dd", null, ...(item.target_title ? [item.target_title, "\n", item.target_session_id] : [item.target_session_id])),
        item.request_id && h("dt", null, "请求 ID"), item.request_id && h("dd", null, item.request_id),
        item.trace_id && h("dt", null, "链路 ID"), item.trace_id && h("dd", null, item.trace_id),
        item.parent_request_id && h("dt", null, "上游请求"), item.parent_request_id && h("dd", null, item.parent_request_id),
        item.cwd && h("dt", null, "工作目录"), item.cwd && h("dd", null, item.cwd),
        item.cli_command && h("dt", null, "终端命令"), item.cli_command && h("dd", null, item.cli_command))),
    h("footer", null,
      item?.can_check_progress && !["completed", "failed", "rejected", "needs_attention", "cancelled"].includes(item.execution_status ?? item.status) &&
        h("button", { type: "button", disabled: loading, onClick: () => onCheck(item.id) }, "手动核对进度"),
      h("button", { type: "button", disabled: loading, onClick: onRefresh }, loading ? "刷新中…" : "只读刷新"),
      h("button", { type: "button", className: "primary", onClick: onClose }, "关闭")));
}
